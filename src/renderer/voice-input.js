'use strict';

(function () {
  const features = (window.Features = window.Features || {});
  const { VoiceSegments, level, prepare, cleanTranscript } = window.VoiceSegments;
  const autoStop = window.VoiceAutoStop || null;
  const AUTO_STOP_KEY = 'cocode.voiceAutoStop';
  const ENGINE_KEY = 'cocode.voiceEngine';
  const CLOUD_CONSENT_KEY = 'cocode.voiceCloudConsent';
  const MAX_MS = 300000;
  const WAIT_MS = 180000;
  const CLOUD_STOP_MS = 8000;
  // Takeover keeps one Tencent socket open across utterances (its VAD splits
  // sentences). Renew well before the provider's per-session cap.
  const CLOUD_REUSE_MS = 240000;
  const CLOUD_RETRY_MS = 60000;
  const HANDOFF_SECONDS = 12;
  const CLOUD_RENEW_QUIET_MS = 2000;
  const QUICK_PREVIEW_MS = 240;
  const MODEL_FAILURE = '本地语音转写失败，请重试。如果仍然失败，请通过 CoCode 发送反馈。';
  const MIC = '<path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Z"/><path d="M5 11a7 7 0 0 0 14 0m-7 7v3m-3 0h6"/>';
  const BARS = [4, 8, 12, 16, 20].map((x, i) => `<line x1="${x}" x2="${x}" y1="${[6, 4, 2, 4, 6][i]}" y2="${[18, 20, 22, 20, 18][i]}"/>`).join('');
  let job;
  let voiceBinding = null; // the composer wiring; takeover listening reuses it
  let takeoverVoice = false; // takeover mode: keep the microphone open
  let takeoverVoicePaused = false; // the user pressed the mic button while in takeover
  let takeoverVoiceBlocked = false; // consent or the microphone failed; do not auto-retry
  let takeoverRestartTimer = null;
  let worker;
  let modelReady = false;
  let localDownload = null;
  const consentKey = 'cocode.voiceConsent';
  const languageKey = 'cocode.voiceLanguage';
  let consentPrompt;
  let streamSeq = 0;

  function voiceAutoStopEnabled() {
    try { return localStorage.getItem(AUTO_STOP_KEY) === '1'; } catch (_) { return false; }
  }

  function voiceLanguageSetting() {
    const value = localStorage.getItem(languageKey);
    return value === 'zh' || value === 'en' ? value : 'auto';
  }

  // 'auto' uses Tencent realtime ASR when a CoCode account is signed in;
  // 'local' always keeps audio on this device.
  function voiceEngineSetting() {
    try { return localStorage.getItem(ENGINE_KEY) === 'local' ? 'local' : 'auto'; } catch (_) { return 'auto'; }
  }

  const ASR_HOST = 'asr.cloud.tencent.com';
  function regionDialog(dialog, tr) {
    const { h } = window.UI;
    const copy = h('button.btn.small', { type: 'button', text: tr('复制'), onclick: async () => {
      try {
        await window.agent.copy(ASR_HOST);
        copy.textContent = tr('已复制');
      } catch (_) { copy.textContent = tr('复制失败'); }
    } });
    // Enter belongs to the focused button, not the dialog's default action.
    copy.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.stopPropagation(); });
    return dialog({
      title: tr('当前网络在境外'),
      body: tr('语音转写仅限中国大陆网络。请关闭代理服务，或将以下域名设为直连。'),
      content: h('div.row', { style: 'justify-content:space-between;gap:12px' },
        h('code', { text: ASR_HOST, style: 'user-select:text' }), copy),
      choices: [{ value: 'close', label: tr('知道了'), primary: true }]
    });
  }

  async function checkVoiceRegion(dialog, tr, current) {
    const api = window.agent?.voice;
    const region = await api?.region?.().catch(() => null);
    if (!current()) return false;
    if (region?.country === 'CN' && region.allowed === true) return true;
    if (region?.country && region.country !== 'CN' && region.country !== 'XX') {
      await regionDialog(dialog, tr);
    } else {
      window.UI.toast(tr('无法确认当前网络地区，请稍后重试。'), { kind: 'error' });
    }
    return false;
  }

  // Only an explicit settings action can start a transfer. Opening settings,
  // pressing the mic, or losing a cloud connection must never download a model.
  function setVoiceEngineSetting(value) {
    const local = value === 'local';
    try { localStorage.setItem(ENGINE_KEY, local ? 'local' : 'auto'); } catch (_) { return; }
    if (job) finish(job);
    if (!local) {
      if (localDownload) window.agent.voice.cancelDownload().catch(() => {});
      return;
    }
    if (localDownload) return localDownload;
    const current = () => voiceEngineSetting() === 'local';
    const { dialog, toast } = window.UI;
    const tr = window.I18N.t;
    localDownload = (async () => {
      if (!await checkVoiceRegion(dialog, tr, current) || !current()) return;
      await window.agent.voice.downloadModel();
    })().catch(() => {
      if (current()) toast(tr('语音模型下载失败，请检查网络后重试。'), { kind: 'error' });
    }).finally(() => { localDownload = null; });
    return localDownload;
  }

  function voiceLanguage() {
    const setting = voiceLanguageSetting();
    return setting === 'zh' || setting === 'en' ? setting : '';
  }

  async function voiceConsent(dialog, tr, cloud) {
    const key = cloud ? CLOUD_CONSENT_KEY : consentKey;
    const saved = localStorage.getItem(key);
    if (saved === '1' || saved === '0') return saved === '1';
    consentPrompt ||= dialog({
      title: tr(cloud ? '开启腾讯云实时转写？' : '开启语音输入？'),
      body: tr(cloud
        ? '录音会实时发送到腾讯云进行转写，不会自动发送。'
        : '录音只在此设备转写，不会上传，也不会自动发送。'),
      confirmText: tr('继续')
    }).then((ok) => {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, ok ? '1' : '0');
      // Accepting the stronger cloud consent also enables the master voice switch;
      // the local model is the less invasive fallback.
      if (ok && cloud && localStorage.getItem(consentKey) === null) localStorage.setItem(consentKey, '1');
      return localStorage.getItem(key) === '1';
    }).finally(() => { consentPrompt = null; });
    return consentPrompt;
  }

  function voiceWorker() {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.sandbox = 'allow-scripts allow-same-origin';
    frame.title = 'Local speech recognition';
    const channel = new MessageChannel();
    frame.addEventListener('load', () => {
      frame.contentWindow.postMessage('cocode:voice-connect', 'cocode-voice://local', [channel.port2]);
    }, { once: true });
    frame.src = 'cocode-voice://local/';
    document.body.appendChild(frame);
    channel.port1.start();
    return {
      port: channel.port1,
      terminate() { channel.port1.close(); frame.remove(); }
    };
  }

  function concatAudio(frames) {
    let length = 0;
    for (const frame of frames) length += frame.length;
    const out = new Float32Array(length);
    let offset = 0;
    for (const frame of frames) { out.set(frame, offset); offset += frame.length; }
    return out;
  }

  async function startCloud(run) {
    const api = window.agent && window.agent.voice;
    if (!api || typeof api.startStream !== 'function' || typeof api.onStreamEvent !== 'function') return false;
    run.lastFinalIndex = -1;
    run.partialIndex = null;
    run.previewStopped = false;
    run.lastPartialAt = 0;
    run.cloudSamples = 0;
    run.discardBeforeMs = 0;
    run.discardThroughSample = 0;
    const stream = run.streamGeneration = ++streamSeq;
    run.cloudEvents = api.onStreamEvent((payload) => {
      // The shared IPC channel can deliver a previous socket's last event
      // to the new listener even after the old listener was removed.
      if (run.streamGeneration !== stream || (payload?.streamId != null && payload.streamId !== stream)) return;
      onCloudEvent(run, payload);
    });
    try {
      await api.startStream({ language: run.language, streamId: stream, ...(run.continuous ? { scene: 'takeover' } : {}) });
      if (run.streamGeneration !== stream || !live(run)) return false;
      run.cloud = true;
      run.cloudStarted = true;
      run.cloudStartedAt = Date.now();
      return true;
    } catch (err) {
      try { run.cloudEvents(); } catch (_) {}
      run.cloudEvents = null;
      if (live(run) && /境外|代理/.test(err?.message || '')) {
        run.regionDenied = true;
        await regionDialog(run.dialog, run.tr);
      }
      console.warn('[voice] Cloud transcription unavailable');
      return false;
    }
  }

  // Tencent end_time is relative to this socket. Keep audio already recorded
  // for the NEXT sentence while its predecessor was in flight.
  function discardFinalAudio(run, endMs) {
    const cut = endMs > 0 ? Math.round(endMs * run.cloudRate / 1000) : run.cloudSamples;
    let drop = Math.min(run.cloudAudioLen, cut - (run.cloudSamples - run.cloudAudioLen));
    let count = 0;
    while (drop > 0 && count < run.cloudAudio.length) {
      const frame = run.cloudAudio[count];
      const n = Math.min(frame.length, drop);
      if (n < frame.length) run.cloudAudio[count] = frame.subarray(n);
      else count++;
      run.cloudAudioLen -= n;
      drop -= n;
    }
    if (count) run.cloudAudio.splice(0, count);
    if (cut >= run.cloudSamples - run.cloudAudioLen) run.cloudTruncated = false;
  }

  function onCloudEvent(run, payload) {
    if (job !== run || !payload) return;
    const indexed = Number.isInteger(payload.index) && payload.index >= 0;
    if (indexed && payload.index <= run.lastFinalIndex) return;
    // A stop can precede even the first preview of an in-flight phrase.
    if (run.continuous && run.discardBeforeMs > 0 && (payload.type === 'partial' || payload.type === 'final') &&
        (payload.startMs < run.discardBeforeMs || payload.endMs <= run.discardBeforeMs ||
         (payload.startMs == null && payload.endMs == null && run.cloudSamples <= run.discardThroughSample))) {
      if (payload.type === 'final') {
        if (indexed) run.lastFinalIndex = payload.index;
        discardFinalAudio(run, payload.endMs);
        run.previewStopped = false;
        run.lastPartialAt = 0;
        run.partialIndex = null;
        run.hudText = '';
        run.hudPhase = 'listening';
      }
      return;
    }
    if (payload.type === 'partial') {
      if (indexed && run.partialIndex != null && payload.index !== run.partialIndex) run.previewStopped = false;
      run.partialIndex = indexed ? payload.index : null;
      run.lastPartialAt = Date.now();
      showPartial(run, cleanTranscript(payload.text || ''));
      return;
    }
    if (payload.type === 'final') {
      const text = cleanTranscript(payload.text || '');
      if (indexed && run.partialIndex != null && payload.index !== run.partialIndex) run.previewStopped = false;
      run.partialIndex = null;
      if (indexed) run.lastFinalIndex = payload.index;
      run.lastPartialAt = 0;
      // A socket spans many sentences. Never re-transcribe an already
      // dispatched command if the cloud connection subsequently drops.
      if (run.continuous) {
        discardFinalAudio(run, payload.endMs);
        run.hudText = '';
        run.hudPhase = 'listening';
      }
      if (!text) { run.previewStopped = false; return; }
      run.recognized = true;
      // Submit synchronously, even if "done" arrives in the same event loop.
      // The takeover session owns ordering and lets stop bypass its queue.
      commitTranscript(run, text).catch(() => fail(run, '语音转写结果未能送达，请重试'));
      return;
    }
    if (payload.type === 'done') {
      if (run.continuous && run.phase === 'recording') {
        void renewCloud(run);
        return;
      }
      run.cloudDone = true;
      drain(run);
      return;
    }
    if (payload.type === 'error') {
      if (run.continuous && run.phase === 'recording' && run.cloud && !run.renewing && payload.retryable &&
          (!run.lastCloudRetry || Date.now() - run.lastCloudRetry >= CLOUD_RETRY_MS)) {
        run.lastCloudRetry = Date.now();
        void renewCloud(run, { retry: true });
        return;
      }
      run.cloudError = payload.message || '腾讯云语音转写失败';
      drain(run);
    }
  }

  function stopCloud(run) {
    run.streamGeneration++;
    if (run.cloudEvents) {
      try { run.cloudEvents(); } catch (_) {}
      run.cloudEvents = null;
    }
    try { window.agent?.voice?.cancelStream?.(); } catch (_) {}
    run.cloud = false;
  }

  /** Keep recording while changing sockets or handing uncommitted speech to local ASR. */
  async function renewCloud(run, { local = false, retry = false, initial = false } = {}) {
    if (run.renewing || (!initial && !run.cloud) || job !== run) return;
    run.renewing = true;
    // Finals remove committed samples. A transport retry can reuse the
    // unfinished sentence but must never replay a fragment missing its start.
    const resume = (local || retry) && !run.previewStopped && !run.cloudTruncated;
    run.reconnectAudio = resume ? run.cloudAudio : [];
    run.reconnectLen = 0;
    try {
      if (!initial) stopCloud(run);
      run.cloudStarted = false;
      run.cloudTruncated = false;
      run.cloudAudio = [];
      run.cloudAudioLen = 0;
      run.cloudDone = false;
      run.cloudError = '';
      const connected = !local && await startCloud(run);
      if (!live(run)) return;
      if (run.regionDenied) return blockVoice(run);
      if (!connected) {
        run.lastPartialAt = 0;
        run.partialIndex = null;
        run.hudText = '';
        if (!run.recoverAudio || !await localModelReady(run)) return blockVoice(run, '云端转写中断，请稍后重试。');
        watchWorker(run).then((ok) => { if (ok && live(run)) drain(run); }).catch(() => fail(run, MODEL_FAILURE));
        if (run.phase === 'recording') startPreviews(run);
      }
      // Skip leading silence so a slow handshake does not add a permanent
      // delay. Keep a short lead-in so the start of the first word survives.
      if (connected && run.reconnectAudio.length) {
        let first = run.reconnectAudio.findIndex((samples) => level(samples) >= .0008);
        if (first < 0) first = run.reconnectAudio.length;
        let lead = run.cloudRate * .24;
        while (first > 0 && lead > 0) lead -= run.reconnectAudio[--first].length;
        if (first > 0) run.reconnectAudio.splice(0, first);
      }
      for (const samples of run.reconnectAudio) {
        if (!live(run)) return;
        if (connected) {
          if (!pushCloudFrame(run, samples, run.cloudRate)) return;
        } else {
          const chunk = run.segments.push(samples, level(samples));
          if (chunk) queueLocal(run, chunk);
        }
      }
    } finally {
      run.renewing = false;
      run.reconnectAudio = null;
      if (live(run) && run.captureDone) finishCapture(run);
    }
  }

  function pushCloudFrame(run, samples, rate) {
    run.cloudRate = rate;
    run.cloudSamples += samples.length;
    if (run.recoverAudio || run.continuous) {
      run.cloudAudio.push(samples);
      run.cloudAudioLen += samples.length;
      const cap = rate * (run.continuous ? HANDOFF_SECONDS : 300);
      while (run.cloudAudioLen > cap && run.cloudAudio.length > 1) {
        const frame = run.cloudAudio.shift();
        if (run.continuous && level(frame) >= .0008) run.cloudTruncated = true;
        run.cloudAudioLen -= frame.length;
      }
    }
    try {
      window.agent.voice.pushStream(samples, rate);
      return true;
    } catch (_) {
      run.cloudError = '语音服务发送失败';
      drain(run);
      return false;
    }
  }

  function fallbackCloud(run) {
    if (!run.cloudStarted) return;
    const wasRecording = run.phase === 'recording';
    if (wasRecording && run.continuous && !run.renewing) {
      if (!run.recoverAudio) return blockVoice(run, '云端转写中断，请稍后重试。');
      return void renewCloud(run, { local: true });
    }
    stopCloud(run);
    run.cloudError = '';
    if (wasRecording) {
      pause(run);
      return;
    }
    void finishCloudFallback(run);
  }

  async function localModelReady(run) {
    const api = window.agent?.voice;
    if (!api) return false;
    if (localDownload) await localDownload;
    if (!live(run)) return false;
    const status = await api.modelStatus().catch(() => null);
    return live(run) && status?.ready === true;
  }

  async function finishCloudFallback(run) {
    if (run.fallbackStarted) return;
    run.fallbackStarted = true;
    const epoch = run.speechEpoch;
    clearTimeout(run.cloudDeadline);
    if (!await localModelReady(run)) return fail(run, '云端转写中断，请稍后重试。');
    const audio = concatAudio(run.cloudAudio);
    run.cloudAudio = [];
    run.cloudAudioLen = 0;
    run.pending.length = 0;
    if (!audio.length && run.continuous && run.recognized) return finish(run);
    if (!audio.length) return fail(run, '没有录到可转写的语音，请再试一次');
    try {
      const samples = await prepare({ audio, rate: run.cloudRate || 48000 });
      if (epoch !== run.speechEpoch || run.previewStopped) return finish(run);
      run.pending.push({ audio: samples, rate: 16000 });
    } catch (_) {
      return fail(run, '无法读取录音，请再试一次');
    }
    run.cloudStarted = false;
    const ok = await watchWorker(run).catch(() => false);
    if (!ok) return fail(run, MODEL_FAILURE);
    drain(run);
  }

  function stopTracks(stream) {
    stream?.getTracks().forEach((track) => track.stop());
  }

  function paint(run, state) {
    const { button, tr } = run;
    const label = tr({
      idle: '语音输入',
      starting: '正在准备语音输入，点击取消',
      recording: '正在边录边转写，点击暂停录音',
      stopping: '正在结束录音…',
      transcribing: run.cloud ? '正在转写…' : '正在本地转写…'
    }[state]);
    button.dataset.voiceState = state;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(state === 'recording'));
  }

  const HUD_PHASES = new Set(['idle', 'listening', 'hearing', 'transcribing']);

  /** Normalise the dictation HUD payload; also exposed for the bridge tests. */
  function buildVoiceHudPayload(active, text, opts) {
    const options = opts || {};
    const on = Boolean(active);
    const rawLevel = typeof options.level === 'number' && Number.isFinite(options.level) ? options.level : 0;
    const level = Math.min(1, Math.max(0, rawLevel));
    const phase = HUD_PHASES.has(options.phase) ? options.phase : (on ? 'listening' : 'idle');
    return { active: on, text: String(text || '').slice(0, 240), level, phase };
  }
  window.VoiceHudPayload = buildVoiceHudPayload;

  /** Tell the takeover HUD at the top of the screen what is being dictated. */
  function reportHudVoice(active, text, opts) {
    try {
      const report = window.agent && window.agent.screen && window.agent.screen.voiceHud;
      if (typeof report === 'function') report(buildVoiceHudPayload(active, text, opts));
    } catch (_) {}
  }

  /** Tell the takeover session whether its microphone is open. */
  function announceTakeoverVoice() {
    if (typeof features.onTakeoverVoice !== 'function') return;
    const mic = !takeoverVoice || takeoverVoicePaused ? 'off' : takeoverVoiceBlocked ? 'blocked' : 'on';
    features.onTakeoverVoice({ mic, live: Boolean(job && job.continuous && job.phase === 'recording') });
  }

  function finish(run) {
    if (job !== run) return;
    clearTimeout(run.cloudDeadline);
    if (run.cloudEvents) {
      try { run.cloudEvents(); } catch (_) {}
      run.cloudEvents = null;
    }
    if (run.cloud || run.cloudStarted || run.renewing) {
      try { window.agent?.voice?.cancelStream?.(); } catch (_) {}
    }
    run.cloud = false;
    run.cloudStarted = false;
    run.cloudDone = false;
    run.cloudError = '';
    run.cloudStartedAt = 0;
    run.cloudAudio = [];
    run.cloudAudioLen = 0;
    job = null;
    run.hudText = '';
    run.hudPhase = 'idle';
    run.hudLevel = 0;
    run.hudLevelAt = 0;
    reportHudVoice(false, '', { level: 0, phase: 'idle' });
    clearTimeout(run.timer);
    clearTimeout(run.deadline);
    clearTimeout(run.captureTimeout);
    clearInterval(run.streamTimer);
    hidePartial(run);
    run.resolveModel?.(false);
    run.resolveModel = null;
    closeCapture(run);
    if (run.native) run.native.cancel().catch(() => {});
    if (worker) {
      if (run.onMessage) worker.port.removeEventListener('message', run.onMessage);
      // A continuous takeover run keeps the model loaded for the next
      // utterance; an ordinary dictation releases its WASM memory at once.
      const keepWarm = run.continuous && takeoverVoice && !takeoverVoicePaused && run.recorded;
      if (!keepWarm) {
        worker.terminate();
        worker = null;
        modelReady = false;
      }
    }
    paint(run, 'idle');
    if (run.continuous && !run.recorded) takeoverVoiceBlocked = true;
    if (takeoverVoice && !takeoverVoicePaused && (run.startTakeover || (run.continuous && run.recorded))) {
      scheduleTakeoverRestart(run.startTakeover ? 0 : 250);
    }
    if (run.continuous) announceTakeoverVoice();
  }

  function fail(run, key) {
    if (job !== run) return;
    finish(run);
    run.toast(run.tr(key), { kind: 'error' });
  }

  // A permanent denial or an exhausted retry must not repeatedly request
  // paid sessions. The mic button starts a new attempt explicitly.
  function blockVoice(run, key) {
    if (job !== run) return;
    run.recorded = false;
    if (key) fail(run, key);
    else finish(run);
  }

  function microphoneFailure(run, err) {
    if (err && err.name !== 'NotAllowedError') return fail(run, '无法启动麦克风，请检查设备后重试。');
    if (window.agent?.platform === 'win32') Promise.resolve(window.agent?.showMicrophoneHelp?.()).catch(() => {});
    return fail(run, window.agent?.platform === 'linux'
      ? '无法使用麦克风，请检查系统声音设置（PipeWire / PulseAudio）是否允许应用录音。'
      : '麦克风权限未开启，请在系统设置中允许 CoCode 使用麦克风。');
  }

  function closeCapture(run) {
    stopTracks(run.stream);
    if (!run.context) return;
    run.source?.disconnect();
    run.capture?.disconnect();
    run.capture?.port.close();
    run.context.close().catch(() => {});
    run.context = null;
  }

  function live(run) {
    // Takeover listens for its own session, whatever the window is showing.
    if (run.continuous) return job === run;
    return job === run && run.input.isConnected && !run.input.closest('[hidden]') && run.owner() === run.ownerAtStart;
  }

  // Short commands benefit from an earlier first preview. Slow down on long
  // phrases, since every offline preview decodes the entire buffer again.
  function startPreviews(run) {
    const period = run.continuous && !run.native ? QUICK_PREVIEW_MS : 400;
    run.streamTimer = setInterval(() => maybePartial(run), period);
  }

  function hidePartial(run) {
    if (run.partialEl) {
      run.partialEl.remove();
      run.partialEl = null;
    }
  }

  function joinTranscript(prefix, text) {
    if (!prefix) return text;
    const space = /[a-z0-9]$/i.test(prefix) && /^[a-z0-9]/i.test(text) ? ' ' : '';
    return prefix + space + text;
  }

  // Live preview floats above the mic; the composer only receives the final
  // transcript, so typing during dictation is never overwritten.
  function showPartial(run, text) {
    if (!text) return hidePartial(run);
    run.hudText = joinTranscript(run.localText, text);
    run.hudPhase = 'hearing';
    if (live(run) && run.phase === 'recording') reportHudVoice(true, run.hudText, { level: run.hudLevel ?? 0, phase: 'hearing' });
    // A preview can still grow into a negation or a longer instruction.
    // Only an emergency stop may interrupt before the final decode.
    if (run.continuous && !run.previewStopped && live(run) && run.phase === 'recording') {
      run.previewStopped = Boolean(features.takeoverStopPreview?.(text));
    }
    if (run.continuous) return; // the HUD shows it
    if (!run.partialEl) {
      run.partialEl = document.createElement('div');
      run.partialEl.className = 'voice-partial';
      document.body.appendChild(run.partialEl);
    }
    run.partialEl.textContent = text;
    const r = run.button.getBoundingClientRect();
    run.partialEl.style.left = `${Math.max(8, r.left - 12)}px`;
    run.partialEl.style.bottom = `${Math.max(8, window.innerHeight - r.top + 10)}px`;
  }

  async function maybePartial(run) {
    if (run.cloud) return;
    if (!live(run) || run.phase !== 'recording' || run.partialBusy || !run.context) return;
    // Heartbeat for the takeover HUD: listening with no speech yet keeps its line.
    run.hudBeat = (run.hudBeat || 0) + 1;
    if (run.hudBeat % 8 === 1) reportHudVoice(true, run.hudText || '', { level: run.hudLevel ?? 0, phase: run.hudPhase || 'listening' });
    // Tencent realtime ASR sends its own partial/final events; do not resample
    // and re-decode the local buffer every 400 ms behind a live cloud stream.
    if (run.cloud || run.cloudStarted || run.renewing || run.processing || run.nativePreviewFailed) return;
    // Silence can last minutes in takeover. Don't re-decode the last sentence
    // while waiting, or queue a preview behind an already pending final.
    if (run.continuous && (!run.segments.hasSpeech() || run.pending.length || run.previewStopped)) return;
    // The user started editing mid-dictation: stop the preview rather than
    // replacing their text; the final transcript will be inserted at the caret.
    if (run.userEdited) return;
    if (!run.continuous && run.draft && run.input.value !== run.draft) {
      run.userEdited = true;
      clearInterval(run.streamTimer);
      return;
    }
    const rate = run.context.sampleRate;
    // A takeover preview needs only this phrase and its short lead-in.
    const length = run.continuous ? run.segments.length : run.liveLen;
    if (run.continuous && !run.native) {
      if (!run.segments.hasDynamics() || length < rate * QUICK_PREVIEW_MS / 1000) return;
      if (length > rate && length - run.lastPreviewLength < rate * .4) return;
      run.lastPreviewLength = length;
    } else if (length < rate * .4) return;
    const audio = concatAudio(run.continuous ? run.segments.frames : run.live);
    const id = ++streamSeq;
    run.partialId = id;
    run.partialBusy = true;
    try {
      const samples = await prepare({ audio, rate });
      if (!live(run) || run.phase !== 'recording' || run.partialId !== id) return;
      if (run.native) {
        const text = await run.native.transcribe(run.nativeLanguage, samples).catch(() => null);
        if (run.partialId === id && live(run) && run.phase === 'recording') {
          // Null means the native service failed. A valid but empty preview
          // is common while a word is still being spoken.
          if (text === null) {
            run.nativePreviewFailed = true;
            return;
          }
          showPartial(run, cleanTranscript(text || ''));
        }
        return;
      }
      if (!worker || !modelReady) return;
      worker.port.postMessage({ samples, language: run.language, id, partial: true }, [samples.buffer]);
      return;
    } catch (_) {
      // A failed preview leaves the final transcript untouched.
    } finally {
      if (run.partialId === id && (run.native || !modelReady)) run.partialBusy = false;
    }
  }

  function insert(run, text) {
    const { input } = run;
    // Don't replace newly typed text between recognition updates, and never let
    // a stale select-all range wipe the draft (voice-range.js).
    const { start, end } = window.VoiceRange
      ? window.VoiceRange.insertionRange(input, run)
      : { start: input.selectionStart, end: input.selectionEnd };
    const prefix = /[\w]$/.test(input.value.slice(0, start)) && /^[\w]/.test(text) ? ' ' : '';
    const suffix = /^[\w]/.test(input.value.slice(end)) && /[\w.!?,;:]$/.test(text) ? ' ' : '';
    const available = input.maxLength < 0 ? Infinity : Math.max(0, input.maxLength - input.value.length + end - start);
    const next = `${prefix}${text}`.slice(0, available);
    const tail = suffix.slice(0, Math.max(0, available - next.length));
    if (!next.length) {
      if (!run.limitWarned) run.toast(run.tr('草稿已达长度上限'), { kind: 'warn' });
      run.limitWarned = true;
      return;
    }
    const selection = input.selectionStart === start && input.selectionEnd === end ? 'end' : 'preserve';
    input.setRangeText(next + tail, start, end, selection);
    run.insertAt = start + next.length;
    run.replaceTo = run.insertAt + tail.length;
    run.draft = input.value;
    run.programmatic = true;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    run.programmatic = false;
    if (next.length < prefix.length + text.length && !run.limitWarned) {
      run.limitWarned = true;
      run.toast(run.tr('草稿已达长度上限'), { kind: 'warn' });
    }
  }

  // Keep takeover speech out of an unrelated conversation's draft.
  function deliverTranscript(run, text) {
    if (run.continuous && window.App && typeof window.App.voiceSubmit === 'function') {
      try {
        if (window.App.voiceSubmit(text)) return;
      } catch (_) {}
      return;
    }
    if (!run.continuous) insert(run, text);
  }

  async function commitTranscript(run, text) {
    if (!live(run)) return;
    const stopped = run.previewStopped;
    run.previewStopped = false;
    // A revision of the same sentence cannot lift the emergency stop.
    if (stopped) return;
    deliverTranscript(run, text);
  }

  function resetLocalPreview(run) {
    // The Windows recognizer accepts one request at a time. A preview must
    // never make it report the final decode as unavailable.
    if (run.native && run.partialBusy) run.native.cancel().catch(() => {});
    run.live.length = 0;
    run.liveLen = 0;
    run.partialId = 0;
    run.partialBusy = false;
    run.lastPreviewLength = 0;
    run.hudText = '';
    if (run.phase === 'recording') run.hudPhase = 'listening';
  }

  // Capture and decoding run independently. A pause in speech seals a
  // sentence without closing the microphone or waiting for its transcript.
  function queueLocal(run, chunk) {
    if (run.continuous) {
      resetLocalPreview(run);
      if (run.previewStopped) {
        if (!chunk?.continues) run.previewStopped = false;
        return drain(run);
      }
    }
    if (chunk && (run.continuous || !chunk.boundary)) run.pending.push(chunk);
    drain(run);
  }

  function finishLocalChunk(run, text) {
    run.processing = false;
    if (run.decodeEpoch !== run.speechEpoch) return drain(run);
    if (run.continuous) {
      text = joinTranscript(run.localText, text);
      run.localText = run.moreSpeech ? text : '';
      if (run.moreSpeech) return drain(run);
    }
    if (text) {
      run.recognized = true;
      deliverTranscript(run, text);
    }
    return drain(run);
  }

  async function watchWorker(run) {
    if (run.onMessage) return modelReady;
    worker ||= voiceWorker();
    run.onMessage = ({ data }) => {
      if (data.partial || (data.id !== undefined && data.id === run.partialId)) {
        if (data.id !== run.partialId) return;
        run.partialBusy = false;
        if (data.error) return;
        if (live(run) && run.phase === 'recording') showPartial(run, cleanTranscript(data.text || ''));
        return;
      }
      if (!live(run)) return finish(run);
      if (data.unavailable) return fail(run, '本地语音识别组件不可用，请重新安装 CoCode。');
      if (data.error) return fail(run, MODEL_FAILURE);
      if (data.ready) {
        if (run.resolveModel) {
          clearTimeout(run.deadline);
          modelReady = true;
          run.resolveModel(true);
          run.resolveModel = null;
        }
        return;
      }
      if (data.id !== undefined && data.id !== run.finalId) return;
      if (!modelReady || !run.processing) return;
      clearTimeout(run.deadline);
      finishLocalChunk(run, cleanTranscript(data.text));
    };
    worker.port.addEventListener('message', run.onMessage);
    if (modelReady) return true;
    return new Promise((resolve) => {
      run.resolveModel = resolve;
      run.deadline = setTimeout(() => fail(run, MODEL_FAILURE), WAIT_MS);
      worker.port.postMessage({ warmup: true, language: run.language });
    });
  }

  async function drain(run) {
    if (!live(run)) return finish(run);
    if (run.cloud) {
      if (run.cloudError) { fallbackCloud(run); return; }
      if (run.captureDone && run.cloudDone) {
        clearTimeout(run.cloudDeadline);
        finish(run);
        if (!run.recognized) run.toast(run.tr('没有转出文字，请再试一次'), { kind: 'warn' });
      }
      return;
    }
    if (run.cloudStarted || run.renewing) return;
    if (!run.processing && !run.pending.length && run.captureDone) {
      finish(run);
      if (!run.recognized && !run.continuous) run.toast(run.tr(run.hadAudio
        ? '录到了声音，但没有转出文字。请靠近麦克风再试一次。'
        : '没有检测到语音，请再试一次'), { kind: 'warn' });
      return;
    }
    if (run.phase === 'draining' && (run.processing || run.pending.length || run.segments.hasSpeech())) paint(run, 'transcribing');
    if ((!run.native && !modelReady) || run.processing || !run.pending.length) return;
    run.processing = true;
    const chunk = run.pending.shift();
    run.decodeEpoch = run.speechEpoch;
    run.moreSpeech = chunk.continues;
    if (chunk.boundary) return finishLocalChunk(run, '');
    let samples;
    try {
      samples = await prepare(chunk);
    } catch (_) {
      return fail(run, '无法读取录音，请再试一次');
    }
    if (!live(run)) return finish(run);
    if (run.decodeEpoch !== run.speechEpoch) return finishLocalChunk(run, '');
    run.hadAudio = true;
    try {
      if (run.native && run.nativePreviewFailed && await localModelReady(run)) {
        run.native = null;
        run.nativePreviewFailed = false;
        if (!await watchWorker(run)) return;
      }
      if (!live(run)) return finish(run);
      if (run.native) {
        const text = await run.native.transcribe(run.nativeLanguage, samples).catch(() => null);
        if (!live(run)) return finish(run);
        if (text || run.decodeEpoch !== run.speechEpoch) return finishLocalChunk(run, text);
        if (text === null) run.native = null;
        // An installed recognizer can still miss a phrase. Retry the same audio locally.
        if (!await localModelReady(run)) return fail(run, MODEL_FAILURE);
        if (!await watchWorker(run)) return;
      }
      if (!live(run)) return finish(run);
      run.deadline = setTimeout(() => fail(run, '本地语音转写超时，请重试'), WAIT_MS);
      run.finalId = ++streamSeq;
      worker.port.postMessage({ samples, language: run.language, id: run.finalId }, [samples.buffer]);
    } catch (_) {
      fail(run, MODEL_FAILURE);
    }
  }

  function endCapture(run) {
    if (job !== run || run.captureDone) return;
    run.captureDone = true;
    clearTimeout(run.captureTimeout);
    closeCapture(run);
    if (!run.renewing) finishCapture(run);
  }

  function finishCapture(run) {
    if (run.cloud) {
      const stopping = window.agent?.voice?.stopStream?.();
      if (stopping && typeof stopping.catch === 'function') {
        stopping.catch(() => { run.cloudError = '语音服务结束失败'; drain(run); });
      }
      clearTimeout(run.cloudDeadline);
      run.cloudDeadline = setTimeout(() => {
        run.cloudError = '语音服务返回结果超时';
        drain(run);
      }, CLOUD_STOP_MS);
      return;
    }
    if (run.cloudStarted) {
      void finishCloudFallback(run);
      return;
    }
    queueLocal(run, run.segments.flush());
  }

  function pause(run, opts) {
    if (job !== run || run.phase !== 'recording') return;
    // Both engines keep listening between sentences. Only the local one
    // needs a tail flush here; Tencent owns its own sentence boundaries.
    if (opts?.keepOpen && run.continuous && !run.cloudError && (run.cloud || !run.cloudStarted)) {
      if (!run.cloud && !run.renewing) queueLocal(run, run.segments.flush());
      run.autoStop = { hadSpeech: false, quietMs: 0 };
      run.hudPhase = 'listening';
      run.hudLevel = 0;
      run.hudLevelAt = 0;
      reportHudVoice(true, '', { level: 0, phase: 'listening' });
      clearTimeout(run.timer);
      run.timer = setTimeout(() => pause(run, opts), MAX_MS);
      return;
    }
    run.phase = 'draining';
    run.hudPhase = 'transcribing';
    run.hudLevel = 0;
    reportHudVoice(true, run.hudText || '', { level: 0, phase: 'transcribing' });
    clearTimeout(run.timer);
    clearInterval(run.streamTimer);
    run.capture.port.postMessage('stop');
    stopTracks(run.stream);
    run.captureTimeout = setTimeout(() => endCapture(run), 500);
    paint(run, 'stopping');
    drain(run);
  }

  function meter(run, rms) {
    const amplitude = Math.min(1, Math.sqrt(rms * 5));
    if (run.phase === 'recording') {
      run.hudLevel = amplitude;
      const stamp = Date.now();
      if (!run.hudLevelAt || stamp - run.hudLevelAt >= 100) {
        run.hudLevelAt = stamp;
        reportHudVoice(true, run.hudText || '', { level: amplitude, phase: run.hudPhase || 'listening' });
      }
    }
    run.levels.unshift(amplitude);
    run.levels.length = 3;
    const [now, last, before] = run.levels;
    const bands = [before * .8, last * .92, now, Math.max(now * .6, last * .8), before * .72];
    run.bars.forEach((bar, i) => bar.style.setProperty('--voice-level', (.14 + bands[i] * .86).toFixed(3)));
  }

  async function start(run, dialog) {
    job = run;
    run.phase = 'starting';
    paint(run, 'starting');
    try {
      const previouslyDisabled = localStorage.getItem(consentKey) === '0';
      if (previouslyDisabled) return fail(run, '语音输入已关闭，可在「设置 › 安全」中开启。');
      if (!await checkVoiceRegion(dialog, run.tr, () => live(run))) return finish(run);
      const api = window.agent?.voice;
      const status = voiceEngineSetting() !== 'local' && api ? await api.status().catch(() => null) : null;
      if (!live(run)) return finish(run);
      const useCloud = status?.available === true;
      run.recoverAudio = status?.hasLocal === true;
      if (!await voiceConsent(dialog, run.tr, useCloud)) return finish(run);
      if (!live(run)) return finish(run);
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) return fail(run, '当前系统无法使用麦克风');
      try {
        if (useCloud && !run.continuous && !await startCloud(run)) {
          if (run.regionDenied || !live(run)) return finish(run);
          if (!run.recoverAudio) return fail(run, '云端转写暂不可用，请稍后重试。');
        }
        if (!run.cloudStarted && !(useCloud && run.continuous)) {
          if (window.agent?.platform === 'win32' && window.agent.windowsVoice) {
            run.native = window.agent.windowsVoice;
            // System.Speech expects "chinese"/"english". The other engines
            // take language tags or auto, including after native fallback.
            run.nativeLanguage = window.VoiceLanguage.whisperLanguage(run.language, navigator.language);
            const available = await run.native.available(run.nativeLanguage).catch(() => false);
            if (!live(run)) return finish(run);
            if (!available) run.native = null;
          }
          if (!run.native) {
            if (!await localModelReady(run)) return fail(run, '请在「设置 › 安全」中选择「仅本地」下载语音模型。');
            // Load the model while the microphone opens; recorded chunks queue
            // in run.pending and are drained as soon as the worker is ready.
            watchWorker(run).then((ok) => {
              if (ok && live(run)) drain(run);
            }).catch(() => {});
          }
        }
      } catch (_) {
        return fail(run, MODEL_FAILURE);
      }
      if (!live(run)) return finish(run);
      const allowed = await window.agent?.requestMicrophone?.();
      if (!live(run)) return finish(run);
      if (allowed === false) return microphoneFailure(run);
      run.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
      if (!live(run)) { stopTracks(run.stream); return finish(run); }
      let context;
      try {
        context = run.context = new AudioContext(useCloud ? { sampleRate: 16000 } : undefined);
      } catch (_) {
        context = run.context = new AudioContext();
      }
      await context.audioWorklet.addModule(new URL('voice/voice-capture.js', document.baseURI));
      if (!live(run)) return finish(run);
      await context.resume();
      // Losing focus (the agent is operating another app) can suspend the graph;
      // resume while the user is still recording so a long dictation never dies.
      context.onstatechange = () => {
        if (run.context === context && context.state === 'suspended' && run.phase === 'recording') {
          context.resume().catch(() => {});
        }
      };
      if (!live(run)) return finish(run);
      run.segments = new VoiceSegments(context.sampleRate);
      run.cloudRate = context.sampleRate;
      run.source = context.createMediaStreamSource(run.stream);
      run.capture = new AudioWorkletNode(context, 'cocode-voice-capture', { channelCount: 1, channelCountMode: 'explicit',
        processorOptions: { cloudTakeover: useCloud && run.continuous } });
      run.capture.port.onmessage = ({ data }) => {
        if (!live(run)) return finish(run);
        if (data.stopped) return endCapture(run);
        const rms = level(data.samples);
        if (run.phase === 'recording') {
          meter(run, rms);
          if (autoStop && (voiceAutoStopEnabled() || run.continuous)) {
            const amplitude = Math.min(1, Math.sqrt(rms * 5));
            const blockMs = (data.samples.length / context.sampleRate) * 1000;
            const holdMs = run.cloudStarted ? 600 : 900;
            const next = autoStop.nextQuiet(run.autoStop, amplitude, blockMs, run.continuous ? { holdMs } : undefined);
            run.autoStop = next;
            if (next.stop) {
              pause(run, { keepOpen: true });
              if (run.phase !== 'recording') return;
            }
            // A live socket can go silent without a close event. Flush the
            // sentence through stopStream, never submit a preview as final.
            if (run.continuous && run.cloud && run.lastPartialAt && !run.autoStop.hadSpeech &&
                Date.now() - run.lastPartialAt >= CLOUD_STOP_MS) {
              pause(run);
              return;
            }
          }
        }
        if (run.renewing) {
          // Never mix temporary local segments with a replacement cloud
          // stream. Bound the backlog if the network fails to reconnect.
          run.reconnectLen += data.samples.length;
          if (run.reconnectLen > context.sampleRate * HANDOFF_SECONDS) return blockVoice(run, '云端转写中断，请稍后重试。');
          run.reconnectAudio.push(data.samples);
          return;
        }
        if (run.phase === 'recording' && !run.cloudStarted && !run.continuous) {
          run.live.push(data.samples);
          run.liveLen += data.samples.length;
          const cap = context.sampleRate * 8;
          while (run.liveLen > cap && run.live.length > 1) run.liveLen -= run.live.shift().length;
        }
        if (run.cloud) {
          if (rms >= .0008) run.lastSpeechAt = Date.now();
          if (!pushCloudFrame(run, data.samples, context.sampleRate)) return;
          // The local silence meter resets before Tencent emits the final.
          // Don't rotate a socket in that gap or while a manual mute drains.
          if (run.continuous && run.phase === 'recording' && run.cloudStartedAt &&
              Date.now() - run.cloudStartedAt >= CLOUD_REUSE_MS && !run.autoStop?.hadSpeech &&
              !run.lastPartialAt && Date.now() - (run.lastSpeechAt || 0) >= CLOUD_RENEW_QUIET_MS) {
            void renewCloud(run);
          }
        } else if (!run.cloudStarted) {
          const chunk = run.segments.push(data.samples, rms);
          if (chunk) queueLocal(run, chunk);
        }
      };
      run.capture.addEventListener('processorerror', () => fail(run, '无法读取录音，请再试一次'));
      run.stream.getAudioTracks().forEach((track) => track.addEventListener('ended', () => {
        if (job !== run) return;
        run.toast(run.tr('麦克风连接已断开，请重新点击语音输入'), { kind: 'warn' });
        pause(run);
      }));
      run.source.connect(run.capture);
      // The output is silent; connecting it makes Chromium render the capture graph.
      run.capture.connect(context.destination);
      run.phase = 'recording';
      run.recorded = true;
      run.hudPhase = 'listening';
      run.hudLevel = 0;
      run.hudLevelAt = 0;
      reportHudVoice(true, run.hudText || '', { level: 0, phase: 'listening' });
      run.timer = setTimeout(() => pause(run, { keepOpen: true }), MAX_MS);
      // Start capturing straight after consent. Signing and connecting run
      // while the user speaks, with no audio sent until the socket is ready.
      if (useCloud && run.continuous) void renewCloud(run, { initial: true });
      else if (!run.cloud) startPreviews(run);
      paint(run, 'recording');
      if (run.continuous) announceTakeoverVoice();
    } catch (err) {
      microphoneFailure(run, err);
    }
  }

  function buildVoiceRun(binding, continuous) {
    const { input, button, owner, tr, toast, dialog } = binding;
    return {
      input, button, owner, ownerAtStart: owner(), tr, toast, dialog, pending: [], levels: [0, 0, 0],
      draft: input.value, insertAt: input.selectionStart, replaceTo: input.selectionEnd,
      bars: [...button.querySelectorAll('.voice-wave line')],
      hudText: '', hudPhase: 'idle', hudLevel: 0, hudLevelAt: 0,
      live: [], liveLen: 0, partialBusy: false, partialId: 0, finalId: 0,
      partialEl: null, streamTimer: 0, continuous: Boolean(continuous), recorded: false,
      speechEpoch: 0, localText: '', lastPreviewLength: 0,
      cloud: false, cloudStarted: false, cloudDone: false, cloudError: '', cloudEvents: null,
      cloudAudio: [], cloudAudioLen: 0, cloudRate: 0, cloudDeadline: 0, cloudStartedAt: 0, renewing: false, fallbackStarted: false,
      language: voiceLanguage()
    };
  }

  function scheduleTakeoverRestart(delay) {
    clearTimeout(takeoverRestartTimer);
    takeoverRestartTimer = setTimeout(() => {
      takeoverRestartTimer = null;
      if (!takeoverVoice || takeoverVoicePaused || job || !voiceBinding) return;
      start(buildVoiceRun(voiceBinding, true), voiceBinding.dialog);
    }, delay);
    if (takeoverRestartTimer.unref) takeoverRestartTimer.unref();
  }

  features.voiceInput = ({ input, button = document.createElement('button'), owner = () => null }) => {
    const tr = window.I18N.t;
    const { toast, dialog } = window.UI;
    button.type = 'button';
    button.classList.add('voice-input');
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" class="voice-mic">${MIC}</svg>
      <svg viewBox="0 0 24 24" aria-hidden="true" class="voice-wave">${BARS}</svg>
      <svg viewBox="0 0 24 24" aria-hidden="true" class="voice-spinner"><circle cx="12" cy="12" r="6.4"/></svg>`;
    paint({ button, tr }, 'idle');
    const binding = (voiceBinding = { input, button, owner, tr, toast, dialog });
    button.addEventListener('click', () => {
      if (job?.button === button) {
        // Pressing the mic is always the user pausing voice input, including
        // the microphone takeover keeps open.
        if (takeoverVoice) { takeoverVoicePaused = true; announceTakeoverVoice(); }
        if (job.phase === 'recording') return pause(job);
        // A second click used to cancel a run that was still draining and drop
        // its pending transcript — reopening voice input looked like it wiped
        // the text. Let draining/transcribing finish; the next click starts a
        // fresh run.
        if (job.phase === 'starting') return finish(job);
        if (!job.busyHinted) {
          job.busyHinted = true;
          toast(tr('正在转写，请稍候…'), { kind: 'info' });
        }
        return;
      }
      if (job) finish(job);
      const continuous = takeoverVoice;
      if (continuous) { takeoverVoicePaused = false; takeoverVoiceBlocked = false; }
      start(buildVoiceRun(binding, continuous), dialog);
    });
    return button;
  };

  /** A single capture spans takeover utterances. Exit drops unfinished speech. */
  features.setTakeoverVoice = (enabled) => {
    const wanted = Boolean(enabled);
    if (wanted === takeoverVoice) {
      // Already on: only cover the case where the composer wiring arrived after
      // the mode was set. A manual pause stays respected.
      if (wanted && !job && !takeoverVoicePaused && !takeoverVoiceBlocked && voiceBinding) start(buildVoiceRun(voiceBinding, true), voiceBinding.dialog);
      return;
    }
    takeoverVoice = wanted;
    takeoverVoicePaused = false;
    takeoverVoiceBlocked = false;
    clearTimeout(takeoverRestartTimer);
    takeoverRestartTimer = null;
    if (wanted) {
      if (!voiceBinding) return;
      if (job) {
        // Speech already dictated into the composer must never become a
        // screen command. Drain it to the original draft before listening.
        job.startTakeover = true;
        if (job.phase === 'recording') pause(job);
        else if (job.phase === 'starting') finish(job);
        announceTakeoverVoice();
        return;
      }
      start(buildVoiceRun(voiceBinding, true), voiceBinding.dialog);
      announceTakeoverVoice();
      return;
    }
    if (job && job.continuous) finish(job);
  };
  /** The HUD's microphone button. Muting still sends what was already said. */
  features.toggleTakeoverVoice = () => {
    if (!takeoverVoice || !voiceBinding) return;
    const listening = !takeoverVoicePaused && !takeoverVoiceBlocked;
    takeoverVoicePaused = listening;
    takeoverVoiceBlocked = false;
    if (listening) {
      clearTimeout(takeoverRestartTimer);
      takeoverRestartTimer = null;
      if (job && job.continuous) {
        if (job.phase === 'recording') pause(job);
        else if (job.phase === 'starting') finish(job);
      }
    } else if (!job) start(buildVoiceRun(voiceBinding, true), voiceBinding.dialog);
    announceTakeoverVoice();
  };
  features.discardPendingSpeech = () => {
    if (!job?.continuous) return;
    if (job.lastPartialAt || (!job.cloud && (job.segments?.hasSpeech() || job.segments?.continuing))) job.previewStopped = true;
    job.speechEpoch = (job.speechEpoch || 0) + 1;
    if (job.pending) job.pending.length = 0;
    job.localText = '';
    if (!job.cloud && job.live) resetLocalPreview(job);
    if (job.cloud && job.cloudRate) {
      job.discardThroughSample = job.cloudSamples;
      job.discardBeforeMs = job.cloudSamples * 1000 / job.cloudRate;
    }
    if (job.reconnectAudio) {
      job.reconnectAudio.length = 0;
      job.reconnectLen = 0;
    }
    job.cloudAudio = [];
    job.cloudAudioLen = 0;
    job.cloudTruncated = false;
  };
  features.cancelVoiceInput = () => { if (job) finish(job); };
  features.voiceInputEnabled = () => localStorage.getItem(consentKey) === '1';
  features.voiceAutoStopEnabled = voiceAutoStopEnabled;
  features.setVoiceAutoStop = (enabled) => { try { localStorage.setItem(AUTO_STOP_KEY, enabled ? '1' : '0'); } catch (_) {} };
  features.setVoiceInputEnabled = (enabled) => {
    localStorage.setItem(consentKey, enabled ? '1' : '0');
    if (!enabled) features.cancelVoiceInput();
  };
  features.voiceLanguageSetting = voiceLanguageSetting;
  features.voiceEngineSetting = voiceEngineSetting;
  features.voiceModelDownload = () => localDownload;
  features.setVoiceEngineSetting = setVoiceEngineSetting;
  features.setVoiceLanguageSetting = (value) => {
    const next = value === 'zh' || value === 'en' ? value : 'auto';
    if (next === voiceLanguageSetting()) return;
    localStorage.setItem(languageKey, next);
    // SenseVoice binds the spoken language when the recognizer is created, so a
    // changed setting takes effect in a fresh worker.
    if (job) finish(job);
    else if (worker) {
      worker.terminate();
      worker = null;
      modelReady = false;
    }
  };
  features.localVoiceWorker = voiceWorker;
})();

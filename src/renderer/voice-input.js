'use strict';

(function () {
  const features = (window.Features = window.Features || {});
  const { VoiceSegments, level, prepare, cleanTranscript } = window.VoiceSegments;
  const MAX_MS = 60000;
  const WAIT_MS = 180000;
  const MODEL_FAILURE = '本地语音转写失败，请重试。如果仍然失败，请通过 CoCode 发送反馈。';
  const MIC = '<path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Z"/><path d="M5 11a7 7 0 0 0 14 0m-7 7v3m-3 0h6"/>';
  const BARS = [4, 8, 12, 16, 20].map((x, i) => `<line x1="${x}" x2="${x}" y1="${[6, 4, 2, 4, 6][i]}" y2="${[18, 20, 22, 20, 18][i]}"/>`).join('');
  let job;
  let worker;
  let modelReady = false;
  let loadHintShown = false;
  let loadTip = null;
  let loadTipAnchor = null;
  let loadTipTimer = null;
  const consentKey = 'cocode.voiceConsent';
  const languageKey = 'cocode.voiceLanguage';
  let consentPrompt;

  function voiceLanguageSetting() {
    const value = localStorage.getItem(languageKey);
    return value === 'zh' || value === 'en' ? value : 'auto';
  }

  function voiceLanguage() {
    const setting = voiceLanguageSetting();
    return setting === 'zh' || setting === 'en' ? setting : '';
  }

  async function voiceConsent(dialog, tr) {
    const saved = localStorage.getItem(consentKey);
    if (saved === '1' || saved === '0') return saved === '1';
    consentPrompt ||= dialog({
      title: tr('开启语音输入？'),
      body: tr('录音只在此设备转写，不会上传，也不会自动发送。'),
      confirmText: tr('继续')
    }).then((ok) => {
      if (localStorage.getItem(consentKey) === null) localStorage.setItem(consentKey, ok ? '1' : '0');
      return localStorage.getItem(consentKey) === '1';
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

  function stopTracks(stream) {
    stream?.getTracks().forEach((track) => track.stop());
  }

  function placeLoadTip() {
    if (!loadTip || !loadTipAnchor) return;
    const r = loadTipAnchor.getBoundingClientRect();
    loadTip.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    loadTip.style.bottom = `${Math.max(8, window.innerHeight - r.top + 10)}px`;
    loadTip.style.setProperty('--tip-arrow-right', `${Math.max(12, r.width / 2 - 6)}px`);
  }

  function dismissLoadTip() {
    clearTimeout(loadTipTimer);
    loadTipTimer = null;
    window.removeEventListener('resize', placeLoadTip);
    if (!loadTip) return;
    const el = loadTip;
    loadTip = null;
    loadTipAnchor = null;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 160);
  }

  /** A quiet, self-dismissing hint beside the mic; never a toast. */
  function showLoadTip(run) {
    if (loadTip || !run.button.isConnected) return;
    const el = document.createElement('div');
    el.className = 'voice-tip';
    el.setAttribute('role', 'status');
    el.textContent = run.tr('正在本机加载语音模型，通常几秒；录音已开始，加载完成后自动转写。');
    document.body.appendChild(el);
    loadTip = el;
    loadTipAnchor = run.button;
    placeLoadTip();
    window.addEventListener('resize', placeLoadTip);
    loadTipTimer = setTimeout(dismissLoadTip, 10000);
  }

  function paint(run, state) {
    const { button, tr } = run;
    const label = tr({
      idle: '语音输入',
      starting: '正在准备语音输入，点击取消',
      recording: '正在边录边转写，点击暂停录音',
      stopping: '正在结束录音…',
      transcribing: '正在本地转写…'
    }[state]);
    button.dataset.voiceState = state;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(state === 'recording'));
  }

  function finish(run) {
    if (job !== run) return;
    job = null;
    if (loadTipAnchor === run.button) dismissLoadTip();
    clearTimeout(run.timer);
    clearTimeout(run.deadline);
    clearTimeout(run.captureTimeout);
    run.resolveModel?.(false);
    run.resolveModel = null;
    closeCapture(run);
    if (run.native) run.native.cancel().catch(() => {});
    if (worker) {
      if (run.onMessage) worker.port.removeEventListener('message', run.onMessage);
      // A model is loaded for one dictation only; release its WASM memory as
      // soon as the transcript is complete (or the run is cancelled).
      worker.terminate();
      worker = null;
      modelReady = false;
    }
    paint(run, 'idle');
  }

  function fail(run, key) {
    if (job !== run) return;
    finish(run);
    run.toast(run.tr(key), { kind: 'error' });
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
    return job === run && run.input.isConnected && !run.input.closest('[hidden]') && run.owner() === run.ownerAtStart;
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
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (next.length < prefix.length + text.length && !run.limitWarned) {
      run.limitWarned = true;
      run.toast(run.tr('草稿已达长度上限'), { kind: 'warn' });
    }
  }

  async function watchWorker(run) {
    if (run.onMessage) return modelReady;
    worker ||= voiceWorker();
    run.onMessage = ({ data }) => {
      if (!live(run)) return finish(run);
      if (data.unavailable) return fail(run, '本地语音识别组件不可用，请重新安装 CoCode。');
      if (data.error) return fail(run, MODEL_FAILURE);
      if (data.ready) {
        dismissLoadTip();
        if (run.resolveModel) {
          clearTimeout(run.deadline);
          modelReady = true;
          run.resolveModel(true);
          run.resolveModel = null;
        }
        return;
      }
      if (!modelReady || !run.processing) return;
      clearTimeout(run.deadline);
      run.processing = false;
      const text = cleanTranscript(data.text);
      if (text) { run.recognized = true; insert(run, text); }
      drain(run);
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
    if (!run.processing && !run.pending.length && run.captureDone) {
      finish(run);
      if (!run.recognized) run.toast(run.tr(run.hadAudio
        ? '录到了声音，但没有转出文字。请靠近麦克风再试一次。'
        : '没有检测到语音，请再试一次'), { kind: 'warn' });
      return;
    }
    if (run.phase === 'draining' && (run.processing || run.pending.length || run.segments.hasSpeech())) paint(run, 'transcribing');
    if ((!run.native && !modelReady) || run.processing || !run.pending.length) return;
    run.processing = true;
    let samples;
    try {
      samples = await prepare(run.pending.shift());
    } catch (_) {
      return fail(run, '无法读取录音，请再试一次');
    }
    if (!live(run)) return finish(run);
    run.hadAudio = true;
    try {
      if (run.native) {
        const text = await run.native.transcribe(run.language, samples).catch(() => null);
        if (!live(run)) return finish(run);
        if (text) {
          run.recognized = true;
          insert(run, text);
          run.processing = false;
          return drain(run);
        }
        if (text === null) run.native = null;
        // An installed recognizer can still miss a phrase. Retry the same audio locally.
        if (!await watchWorker(run)) return;
      }
      if (!live(run)) return finish(run);
      run.deadline = setTimeout(() => fail(run, '本地语音转写超时，请重试'), WAIT_MS);
      worker.port.postMessage({ samples, language: run.language }, [samples.buffer]);
    } catch (_) {
      fail(run, MODEL_FAILURE);
    }
  }

  function endCapture(run) {
    if (job !== run || run.captureDone) return;
    run.captureDone = true;
    clearTimeout(run.captureTimeout);
    closeCapture(run);
    const tail = run.segments.flush();
    if (tail) run.pending.push(tail);
    drain(run);
  }

  function pause(run) {
    if (job !== run || run.phase !== 'recording') return;
    run.phase = 'draining';
    clearTimeout(run.timer);
    run.capture.port.postMessage('stop');
    stopTracks(run.stream);
    run.captureTimeout = setTimeout(() => endCapture(run), 500);
    paint(run, 'stopping');
    drain(run);
  }

  function meter(run, rms) {
    const amplitude = Math.min(1, Math.sqrt(rms * 5));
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
      if (!await voiceConsent(dialog, run.tr)) {
        if (previouslyDisabled) return fail(run, '语音输入已关闭，可在「设置 › 安全」中开启。');
        return finish(run);
      }
      if (!live(run)) return finish(run);
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) return fail(run, '当前系统无法使用麦克风');
      try {
        if (window.agent?.platform === 'win32' && window.agent.windowsVoice) {
          run.native = window.agent.windowsVoice;
          const available = await run.native.available(run.language).catch(() => false);
          if (!live(run)) return finish(run);
          if (!available) run.native = null;
        }
        if (!run.native) {
          if (!loadHintShown) {
            loadHintShown = true;
            showLoadTip(run);
          }
          // Load the model while the microphone opens; recorded chunks queue
          // in run.pending and are drained as soon as the worker is ready.
          watchWorker(run).then((ok) => {
            if (ok && live(run)) drain(run);
          }).catch(() => {});
        }
      } catch (_) {
        return fail(run, MODEL_FAILURE);
      }
      if (!live(run)) return finish(run);
      const allowed = await window.agent?.requestMicrophone?.();
      if (!live(run)) return finish(run);
      if (allowed === false) return fail(run, '麦克风权限未开启，请在系统设置中允许 CoCode 使用麦克风。');
      run.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
      if (!live(run)) { stopTracks(run.stream); return finish(run); }
      const context = run.context = new AudioContext();
      await context.audioWorklet.addModule(new URL('voice/voice-capture.js', document.baseURI));
      if (!live(run)) return finish(run);
      await context.resume();
      if (!live(run)) return finish(run);
      run.segments = new VoiceSegments(context.sampleRate);
      run.source = context.createMediaStreamSource(run.stream);
      run.capture = new AudioWorkletNode(context, 'cocode-voice-capture', { channelCount: 1, channelCountMode: 'explicit' });
      run.capture.port.onmessage = ({ data }) => {
        if (!live(run)) return finish(run);
        if (data.stopped) return endCapture(run);
        const rms = level(data.samples);
        if (run.phase === 'recording') meter(run, rms);
        const chunk = run.segments.push(data.samples, rms);
        if (chunk) { run.pending.push(chunk); drain(run); }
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
      run.timer = setTimeout(() => pause(run), MAX_MS);
      paint(run, 'recording');
    } catch (err) {
      fail(run, err.name === 'NotAllowedError' ? '麦克风权限未开启，请在系统设置中允许 CoCode 使用麦克风。' : '无法启动麦克风，请检查设备后重试。');
    }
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
    button.addEventListener('click', () => {
      if (job?.button === button) {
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
      start({ input, button, owner, ownerAtStart: owner(), tr, toast, pending: [], levels: [0, 0, 0],
        draft: input.value, insertAt: input.selectionStart, replaceTo: input.selectionEnd,
        bars: [...button.querySelectorAll('.voice-wave line')],
        language: voiceLanguage() }, dialog);
    });
    return button;
  };
  features.cancelVoiceInput = () => { if (job) finish(job); };
  features.voiceInputEnabled = () => localStorage.getItem(consentKey) === '1';
  features.setVoiceInputEnabled = (enabled) => {
    localStorage.setItem(consentKey, enabled ? '1' : '0');
    if (!enabled) features.cancelVoiceInput();
  };
  features.voiceLanguageSetting = voiceLanguageSetting;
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

'use strict';

/*
 * Takeover: a voice session of its own, started from the sidebar or a system-wide
 * key. It has its own conversation, created with the first thing the user says,
 * so it keeps running while another conversation is open. The composer's
 * 屏幕操作 pill is a separate, window-level permission.
 *
 * S.takeover is the session: { threadId, mic, sending, … } or null. It is never
 * saved, so a restart cannot open the microphone or hand over the screen.
 */
(function () {
  const features = (window.Features = window.Features || {});

  // Owner of the grant until the engine has created the conversation.
  const DRAFT_OWNER = 'takeover-draft';
  const ACK_KEY = 'cocode:takeover-ack';
  // How long the answer stays on the HUD once the turn is over.
  const REPLY_KEEP_MS = 15000;
  const STOP_WORDS = /^(?:(?:先|请)?(?:停(?:止|下)?(?:一下)?|暂停(?:一下)?|别动|等一下|停止操作|停止接管操作)|停[，,\s]*停(?:[，,\s]*停)?|(?:please\s+)?(?:stop(?: now)?|pause|hold on|wait a second))$/i;
  const commandText = (text) => String(text || '').trim().replace(/[。！？!?,，.\s]+$/g, '');
  features.isTakeoverStop = (text) => STOP_WORDS.test(commandText(text));
  const EXIT_WORDS = /^(?:退出|结束|关闭)接管(?:模式)?$|^(?:exit|end|stop) takeover$/i;

  features.takeover = function ({
    S, $, api, dialog, toast, tr,
    PERMISSIONS, activeProject, adoptPlaceholder, approvalPolicyFor, engineReady,
    fastTierFor, loadThread, newView, openThread, rememberThreadPref, rememberThreadPermission,
    rememberThreadScreenMode, renderHooks, renderSidebar, screenRules, startComposerTurn, summaryForSend, threadConfig,
    threadPref, updateComposerState
  }) {
    let starting = false;
    let replyShown = false;
    let replyTimer = null;
    let reported = '';
    let shortcutText = '';

    const screen = api.screen || {};
    const quiet = (promise) => Promise.resolve(promise).catch(() => {});
    const acknowledged = () => { try { return localStorage.getItem(ACK_KEY) === '1'; } catch (_) { return false; } };
    const acknowledge = () => { try { localStorage.setItem(ACK_KEY, '1'); } catch (_) {} };
    const owns = (threadId) => Boolean(S.takeover && threadId && S.takeover.threadId === threadId);

    // Takeover runs on its own default model and thinking level (设置 › 模型服务),
    // independent of whatever the open conversation uses. A light model keeps the
    // voice loop quick; a saved choice always wins over the defaults.
    const DEFAULT_TAKEOVER_MODEL = 'Deepseek-v4.1-flash';
    const DEFAULT_TAKEOVER_EFFORT = 'medium';
    const takeoverChoice = () => {
      const settings = S.settings || {};
      return {
        model: (typeof settings.takeoverModel === 'string' && settings.takeoverModel.trim()) || DEFAULT_TAKEOVER_MODEL,
        effort: (typeof settings.takeoverEffort === 'string' && settings.takeoverEffort.trim()) || DEFAULT_TAKEOVER_EFFORT
      };
    };
    const modelLabel = (id) => {
      const found = (S.models || []).find((m) => m && m.id === id);
      return (found && found.displayName) || id;
    };
    const takeoverModelIsMedia = () => {
      const { model } = takeoverChoice();
      const info = (S.models || []).find((m) => m && m.id === model);
      if (info && (info.isImage === true || info.imageOptions || info.isVideo === true || info.videoOptions)) return true;
      return /^gpt-image/i.test(model);
    };
    // Some models (DeepSeek, Kimi, GLM) have no literal `medium` level and codex
    // rejects a level the catalog does not advertise. "中" therefore means the
    // model's own balanced default there; exact `medium` is used everywhere else.
    const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const resolveTakeoverEffort = (modelId, wanted) => {
      const info = (S.models || []).find((m) => m && m.id === modelId);
      const levels = info && Array.isArray(info.efforts) ? info.efforts : [];
      if (!levels.length || levels.includes(wanted)) return wanted;
      const target = EFFORT_ORDER.indexOf(wanted);
      const ranked = levels.filter((level) => EFFORT_ORDER.includes(level));
      if (target < 0 || !ranked.length) return levels[0];
      const rank = (level) => EFFORT_ORDER.indexOf(level);
      const lower = ranked.filter((level) => rank(level) <= target).sort((a, b) => rank(b) - rank(a))[0];
      const upper = ranked.filter((level) => rank(level) >= target).sort((a, b) => rank(a) - rank(b))[0];
      if (!lower) return upper;
      if (!upper) return lower;
      const toLower = Math.abs(rank(lower) - target);
      const toUpper = Math.abs(rank(upper) - target);
      // A tie between two levels means "中": use the model's own default when
      // it is one of them (DeepSeek: high); otherwise take the faster level.
      if (toLower === toUpper && info.defaultEffort && (info.defaultEffort === lower || info.defaultEffort === upper)) {
        return info.defaultEffort;
      }
      return toLower <= toUpper ? lower : upper;
    };

    // ---- what the user sees --------------------------------------------------

    function paint() {
      const button = $('btn-takeover');
      if (!button) return;
      const on = Boolean(S.takeover);
      const text = tr(on ? '退出接管模式' : '接管模式：用语音或打字让 AI 操作整个屏幕');
      button.classList.toggle('on', on);
      button.classList.toggle('busy', starting);
      button.setAttribute('aria-pressed', String(on));
      button.setAttribute('aria-label', text);
      button.title = shortcutText && !on ? `${text} (${shortcutText})` : text;
    }

    /** Keep the button and the HUD in step with the session. */
    function sync() {
      const session = S.takeover;
      // The global switch is the ceiling for takeover as well.
      if (session && !(S.settings && S.settings.screenControl && S.settings.screenControl.enabled)) return end();
      paint();
      const state = session
        ? { active: true, mic: session.mic, turn: Boolean(session.sending || (session.threadId && S.runningThreads.has(session.threadId))) }
        : { active: false };
      const next = JSON.stringify(state);
      if (next === reported) return;
      reported = next;
      if (typeof screen.takeoverHud === 'function') quiet(screen.takeoverHud(state));
    }

    /** The answer on the HUD while it is being written. */
    function showReply(text) {
      if (!S.takeover || typeof screen.replyHud !== 'function') return;
      clearTimeout(replyTimer);
      replyShown = true;
      // 400 is REPLY_HUD_LIMIT in screen-indicator.cjs: any more and the newest words are cut there.
      quiet(screen.replyHud({ active: true, text: String(text || '').slice(-400) }));
    }

    function hideReply() {
      clearTimeout(replyTimer);
      if (!replyShown) return;
      replyShown = false;
      if (typeof screen.replyHud === 'function') quiet(screen.replyHud({ active: false, text: '' }));
    }

    function turnStarted(threadId) {
      if (!owns(threadId)) return;
      hideReply();
      sync();
    }

    function turnEnded(threadId, error) {
      if (!owns(threadId)) return;
      if (error) showReply(tr('没有完成：{0}', [error]));
      clearTimeout(replyTimer);
      if (replyShown) replyTimer = setTimeout(hideReply, REPLY_KEEP_MS);
      sync();
    }

    /** A question needs the window: the HUD cannot show an approval card. */
    function needsAnswer(threadId) {
      if (!owns(threadId)) return;
      showReply(tr('需要你确认，请在 CoCode 窗口里选择'));
      quiet(screen.takeoverWindow?.('show'));
      if (S.activeThreadId !== threadId) quiet(openThread(threadId));
    }

    // ---- starting and ending ---------------------------------------------------

    async function start() {
      if (S.takeover || starting) return;
      // The key also works during sign-in, when there is no model to talk to.
      if (!$('onboarding').hidden || !$('profile-wizard').hidden) {
        quiet(screen.takeoverWindow?.('show'));
        return;
      }
      if (!(S.settings && S.settings.screenControl && S.settings.screenControl.enabled)) {
        quiet(screen.takeoverWindow?.('show'));
        toast(tr('请先在 设置 › 通用 打开 Cocode-cua 组件'), { kind: 'warn', timeout: 6000 });
        return;
      }
      // The model list decides how "中" resolves for a model without that exact
      // level, so make sure it is present before the session starts.
      if (!(S.models || []).length && window.App && typeof window.App.reloadModels === 'function') {
        await Promise.resolve(window.App.reloadModels({ quiet: true })).catch(() => {});
      }
      if (takeoverModelIsMedia()) {
        quiet(screen.takeoverWindow?.('show'));
        toast(tr('图片或视频模型不能操作屏幕，请先在 设置 › 模型服务 换一个接管模式模型'), { kind: 'warn', timeout: 6000 });
        return;
      }
      starting = true;
      paint();
      try {
        let status = await screen.status();
        if (!status || !status.installed) {
          toast(tr('正在安装屏幕操作组件…'));
          await screen.install();
          status = await screen.status();
        }
        if (api.platform === 'darwin') {
          const granted = status.permissions || {};
          const missing = granted.accessibility !== true || granted.screenRecording !== true;
          if (missing || !acknowledged()) {
            // The guide explains the mode, walks through the grants and calls
            // begin() itself once the user presses 开始接管. The first run also
            // says where the takeover model can be changed.
            await screen.takeoverWindow?.('show');
            if (!acknowledged()) {
              toast(tr('可在 设置 › 模型服务 内更改接管模式默认模型，当前默认模型 {0}', [modelLabel(takeoverChoice().model)]), { kind: 'info', timeout: 8000 });
            }
            await screen.requestPermissions('takeover');
            return;
          }
          if (status.needsRelaunch) {
            quiet(screen.takeoverWindow?.('show'));
            toast(tr('系统权限需要重启 CoCode 后生效，重启后才能使用接管模式'), { kind: 'warn', timeout: 6000 });
            return;
          }
        } else if (!acknowledged()) {
          await screen.takeoverWindow?.('show');
          toast(tr('可在 设置 › 模型服务 内更改接管模式默认模型，当前默认模型 {0}', [modelLabel(takeoverChoice().model)]), { kind: 'info', timeout: 8000 });
          const ok = await dialog({
            title: tr('开启接管模式？'),
            body: [
              tr('AI 会看到并操作整个屏幕，移动真实鼠标。你随时可以动键鼠拿回控制，或按悬浮条上的停止。'),
              tr('屏幕截图会发送给你选择的模型服务商。付款、密码、发送消息和删除数据前会先问你。'),
              tr('接管期间麦克风会一直听你说话，可以随时在悬浮条上关闭。')
            ].join('\n\n'),
            confirmText: tr('开始接管'),
            cancelText: tr('取消')
          });
          if (!ok) return;
          acknowledge();
        }
        await begin();
      } catch (err) {
        toast(tr('接管模式开启失败：{0}', [err.message || String(err)]), { kind: 'error' });
      } finally {
        starting = false;
        paint();
      }
    }

    /** The guide is done: everything needed is granted. */
    async function begin() {
      if (S.takeover) return;
      acknowledge();
      const granted = await screen.setMode('takeover', DRAFT_OWNER);
      if (granted && granted.accepted === false) throw new Error(tr('屏幕正被另一个接管会话使用'));
      quiet(screen.setPaused(false));
      quiet(screen.ensureDaemon());
      S.takeover = { threadId: null, mic: 'off', sending: 0, minimized: false, stepAside: true,
        generation: 0, chain: Promise.resolve() };
      reported = '';
      sync();
      updateComposerState();
      window.Features.setTakeoverVoice?.(true);
    }

    function cancelPending() {
      if (!S.takeover) return;
      S.takeover.generation++;
      S.takeover.sending = 0;
      features.discardPendingSpeech?.();
      hideReply();
      sync();
    }

    features.takeoverStopPreview = (text) => {
      // “等一下要打开…” is often a question. Only treat it as a pause once
      // the whole sentence arrives, just like a single ambiguous syllable.
      if (!S.takeover || !features.isTakeoverStop(text) || /^(?:停|(?:先|请)?等一下|wait a second)$/i.test(commandText(text))) return false;
      return send(text);
    };

    function end() {
      const session = S.takeover;
      if (!session) return;
      S.takeover = null;
      window.Features.setTakeoverVoice?.(false);
      hideReply();
      sync();
      const view = session.threadId && S.views.get(session.threadId);
      const turn = view && [...view.turns].reverse().find((t) => t.status === 'inProgress');
      if (turn && turn._placeholder) turn._interruptRequested = true;
      else if (turn) quiet(api.rpc('turn/interrupt', { threadId: session.threadId, turnId: turn.id }));
      if (session.minimized) quiet(screen.takeoverWindow?.('show'));
      updateComposerState();
    }

    const toggle = () => (S.takeover ? end() : start());

    /** Microphone changes reported by voice-input.js. */
    window.Features.onTakeoverVoice = ({ mic, live }) => {
      const session = S.takeover;
      if (!session) return;
      session.mic = mic;
      // The microphone is open, so every dialog has been answered: leave the
      // desktop to the user, once per session.
      if (live && session.stepAside) {
        session.stepAside = false;
        Promise.resolve(screen.takeoverWindow?.('minimize')).then((done) => {
          if (done && S.takeover === session) session.minimized = true;
        }).catch(() => {});
      }
      sync();
    };

    // ---- the conversation ------------------------------------------------------

    async function createThread(session, text) {
      // The takeover model and effort come from 设置 › 模型服务, not from the
      // conversation that happens to be open behind the HUD.
      const choice = takeoverChoice();
      const selection = { model: choice.model, reasoningEffort: resolveTakeoverEffort(choice.model, choice.effort) };
      const native = /gemini|gemma|双子/i.test(String(selection.model || ''));
      if (!native) await engineReady();
      const permission = PERMISSIONS[S.settings.permissionMode] ? S.settings.permissionMode : 'default';
      const perm = PERMISSIONS[permission];
      const project = activeProject();
      const cwd = project ? project.path : (S.info && S.info.home) || null;
      if (!cwd) throw new Error(tr('找不到可用的工作目录'));
      // thread/started fires before thread/start returns; the flag keeps the
      // sidebar from adding this session before its name marker exists.
      session.creating = true;
      let res;
      try {
        res = await api.rpc('thread/start', {
          cwd,
          model: selection.model || null,
          approvalPolicy: approvalPolicyFor(perm),
          ...(perm.sandbox ? { sandbox: perm.sandbox } : {}),
          developerInstructions: [window.Personas.contextLine(S.settings.profile), screenRules(null, 'takeover')].filter(Boolean).join('\n\n') || null,
          config: threadConfig(selection.model)
        });
      } finally {
        session.creating = false;
      }
      if (S.takeover !== session) return null;
      const threadId = res.thread.id;
      // A takeover conversation is a session, not history. The stored name
      // carries the marker thread lists filter on, and this thread is never
      // added to the sidebar's own lists.
      const name = window.ScreenRules && typeof window.ScreenRules.takeoverThreadName === 'function'
        ? window.ScreenRules.takeoverThreadName(text)
        : `接管 · ${String(text || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '接管会话'}`;
      res.thread.name = name;
      await quiet(api.rpc('thread/name/set', { threadId, name }));
      const view = newView(res.thread);
      view.cwd = res.cwd || res.thread.cwd || cwd;
      view.loaded = true;
      view.resumed = true;
      S.views.set(threadId, view);
      if (!res.thread.preview) res.thread.preview = text;
      rememberThreadPref(threadId, selection);
      rememberThreadPermission(threadId, permission);
      rememberThreadScreenMode(threadId, 'off');
      session.threadId = threadId;
      // An empty new conversation makes room; anything else stays open.
      if (!S.activeThreadId && !S.submitting && !$('prompt').value.trim()) await quiet(openThread(threadId));
      return threadId;
    }

    /** The turn a new message can join. A turn that is only just starting has no id yet. */
    async function runningTurn(view) {
      for (let i = 0; i < 50; i++) {
        const turn = S.runningThreads.has(view.id) ? [...view.turns].reverse().find((t) => t.status === 'inProgress') : null;
        if (!turn || !turn._placeholder) return turn;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return null;
    }

    async function deliver(session, text, current) {
      // A shortcut must never race a model's active input sequence. In that
      // case the new instruction steers the turn in the usual way.
      if (screen.quickCommand && text.length <= 40 && !S.runningThreads.has(session.threadId)) {
        const utteranceId = `quick_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const result = await screen.quickCommand({ text, utteranceId });
        if (!current()) return;
        if (result?.handled || result?.blocked) {
          const target = result.app ? `${result.app} · ${result.action}` : result.action;
          showReply(result.handled ? tr('已发出操作：{0}', [target]) : tr('未确认操作结果，请检查当前窗口'));
          replyTimer = setTimeout(hideReply, 3000);
          return;
        }
      }
      const threadId = session.threadId || await createThread(session, text);
      if (!current()) return;
      let view = S.views.get(threadId);
      if (!view || !view.resumed) {
        await loadThread(threadId);
        view = S.views.get(threadId);
      }
      if (!current()) return;
      const id = `v_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const input = [{ type: 'text', text, text_elements: [] }];
      const active = await runningTurn(view);
      if (!current()) return;
      const message = { type: 'userMessage', id, clientId: id, content: input, at: ((active && active.items) || []).length, _enterAt: Date.now() };
      const draw = (turnId) => { if (S.activeThreadId === threadId) window.ThreadRender.rerenderTurn(view, turnId, renderHooks); };
      if (active) {
        // A new turn resumes in startComposerTurn. Steering skips that path.
        await screen.setPaused(false);
        if (!current()) return;
        active._pendingUser = [...(active._pendingUser || []), message];
        draw(active.id);
        try {
          await api.rpc('turn/steer', { threadId, input, clientUserMessageId: id, expectedTurnId: active.id });
          return;
        } catch (err) {
          active._pendingUser = active._pendingUser.filter((item) => item !== message);
          draw(active.id);
          // The turn ended while the user was speaking: start the next one.
          if (await runningTurn(view)) throw err;
          if (!current()) return;
        }
      }

      // The composer can change this conversation's model, but only within the
      // engine it was created on.
      const pref = threadPref(threadId) || {};
      const wanted = pref.model || S.settings.model;
      const model = window.Handoff?.needsHandoff(view.meta, wanted, S.settings.claudeNative) ? view.meta.model : wanted;
      const effort = pref.effort || null;
      const perm = PERMISSIONS[pref.permissionMode] || PERMISSIONS.default;
      const turn = { id: `pending_${id}`, status: 'inProgress', items: [], _model: model, _pendingUser: [{ ...message, at: 0 }], _localStart: Date.now(), _placeholder: true };
      view.turns.push(turn);
      S.runningThreads.add(threadId);
      draw(turn.id);
      renderSidebar();
      updateComposerState();
      sync();
      try {
        const res = await startComposerTurn({
          threadId,
          input,
          clientUserMessageId: id,
          model: model || null,
          effort,
          ...fastTierFor(model, threadId),
          summary: summaryForSend(),
          approvalPolicy: approvalPolicyFor(perm),
          ...(perm.sandboxPolicy ? { sandboxPolicy: perm.sandboxPolicy } : {})
        }, () => turn._interruptRequested || !current());
        if (res) {
          adoptPlaceholder(view, turn, res.turn);
          return;
        }
        turn.status = 'interrupted';
      } catch (err) {
        turn.status = 'failed';
        turn.error = { message: err.message };
        throw err;
      } finally {
        if (turn.status !== 'inProgress') {
          turn._placeholder = false;
          S.runningThreads.delete(threadId);
          draw(turn.id);
          renderSidebar();
          updateComposerState();
        }
      }
    }

    /** One message at a time, in the order they were said. */
    function send(value) {
      const text = String(value || '').trim();
      const session = S.takeover;
      if (!session || !text) return false;
      if (EXIT_WORDS.test(commandText(text))) { end(); return true; }
      // Hands-free stop: it must not depend on the model reading a message.
      if (features.isTakeoverStop(text)) {
        cancelPending();
        quiet(screen.stop());
        return true;
      }
      const generation = session.generation;
      const current = () => S.takeover === session && generation === session.generation;
      session.sending += 1;
      sync();
      session.chain = session.chain.then(() => (current() ? deliver(session, text, current) : null)).catch((err) => {
        if (!current()) return;
        showReply(tr('没有发送成功：{0}', [err.message]));
        toast(tr('发送失败：{0}', [err.message]), { kind: 'error' });
      }).finally(() => {
        if (current()) session.sending -= 1;
        sync();
      });
      return true;
    }

    // ---- wiring ------------------------------------------------------------------

    async function refreshShortcut() {
      const key = await Promise.resolve(screen.takeoverShortcut?.()).catch(() => null);
      shortcutText = key && key.active ? features.takeoverShortcutLabel(key.accelerator, api.platform) : '';
      paint();
    }

    function bind() {
      $('btn-takeover')?.addEventListener('click', () => { void toggle(); });
      api.on.takeoverToggle?.(() => { void toggle(); });
      api.on.takeoverAction?.((event) => {
        const action = event && event.action;
        if (action === 'exit') end();
        else if (action === 'mic') window.Features.toggleTakeoverVoice?.();
        else if (action === 'send') send(event.text);
      });
      // A reloaded page has no session: whatever the previous one held is over.
      sync();
      void refreshShortcut();
    }

    return { bind, begin, cancelPending, end, needsAnswer, acknowledge, owns, refreshShortcut, send, showReply, hideReply, start, sync, toggle, turnEnded, turnStarted };
  };

  /** "Alt+Shift+Space" as the platform writes it. */
  features.takeoverShortcutLabel = (accelerator, platform) => {
    const parts = String(accelerator || '').split('+').filter(Boolean);
    if (platform !== 'darwin') return parts.map((p) => (p === 'Control' ? 'Ctrl' : p)).join('+');
    const mark = { Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘' };
    return parts.map((p) => mark[p] || p).join('');
  };
})();

'use strict';

/*
 * What the main-process guards report about a running turn: reconnect attempts
 * (retry-guard.cjs) and compact-and-retry after a context overflow
 * (context-guard.cjs).
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.retryBanners = function ({ S, renderHooks, scheduleTurnRender, toast, tr }) {
    /** The engine is retrying a dropped stream: show progress instead of a frozen turn. */
    function onRetryUpdate({ threadId, turnId, attempt, maxAttempts, message }) {
      const view = S.views.get(threadId);
      if (!view) return;
      view.retryNotice = tr('连接中断，正在重试…（{0}/{1}）', [attempt, maxAttempts]);
      const turn = turnId ? view.turns.find((t) => t.id === turnId) : null;
      if (turn) turn._retryMessage = message || '';
      if (threadId === S.activeThreadId) {
        if (turnId) scheduleTurnRender(threadId, turnId);
        else window.ThreadRender.renderAll(view, renderHooks);
      }
    }

    /** The stream came back: the turn is running again, so the banner is a lie. */
    function onRetryRecovered({ threadId }) {
      const view = S.views.get(threadId);
      if (!view || !view.retryNotice) return;
      view.retryNotice = null;
      if (threadId === S.activeThreadId) window.ThreadRender.renderAll(view, renderHooks);
    }

    /** The retry budget is gone: the main process interrupted the turn. */
    /** A turn ran out of context: the main process compacts and re-sends it (context-guard.cjs). */
    function onContextRecovery({ threadId, phase }) {
      if (phase === 'recovering') toast(tr('对话超出了模型的上下文上限，正在压缩较早的对话后重试…'), { timeout: 5000 });
      else if (phase === 'failed' && threadId === S.activeThreadId) toast(tr('压缩后这一轮仍然放不下，请新建会话继续。'), { kind: 'error', timeout: 6000 });
      // Gemini / DeepSeek: CoCode never compacts on its own; the user decides.
      else if (phase === 'manual') toast(tr('对话超出了模型的上下文上限。CoCode 不会替你压缩：可以点上下文圆环里的「立即压缩」后重发，或新建会话继续。'), { kind: 'error', timeout: 9000 });
    }

    // Also used by the stall watchdog and the exploration budget (explore-guard.cjs),
    // which adds `additionalDetails` (the last tool calls) under the message.
    function onRetryExhausted({ threadId, turnId, code, message, additionalDetails }) {
      const view = S.views.get(threadId);
      if (view) {
        view.retryNotice = null;
        const turn = (turnId && view.turns.find((t) => t.id === turnId))
          || [...view.turns].reverse().find((t) => t.status === 'inProgress');
        if (turn) {
          turn._retryFailed = true;
          turn.error = additionalDetails ? { message, code, additionalDetails } : { message, code };
        }
        if (threadId === S.activeThreadId) window.ThreadRender.renderAll(view, renderHooks);
      }
      toast(message, { kind: 'error', timeout: 5000 });
    }

    return { onContextRecovery, onRetryExhausted, onRetryRecovered, onRetryUpdate };
  };
})();

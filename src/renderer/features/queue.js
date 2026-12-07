'use strict';

/*
 * Messages typed while the agent is working (Settings › 运行中发消息 = 排队):
 * the bar above the composer, edit / remove / steer-now, and sending them in order
 * once the turn ends.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.queue = function ({ $, S, api, autoresize, h, icon, renderHooks, submit, toast, tr, updateComposerState }) {
    // ---- queued follow-ups ---------------------------------------------------

    /** Draw the messages waiting above the composer for the active thread. */
    function renderQueue() {
      const bar = $('queue-bar');
      const threadId = S.activeThreadId;
      const list = (threadId && S.queues.get(threadId)) || [];
      if (!list.length) {
        bar.hidden = true;
        bar.textContent = '';
        return;
      }
      bar.hidden = false;
      bar.textContent = '';
      for (const item of list) {
        const row = h('div.queue-item');
        row.appendChild(h('span.queue-item-text', { text: item.preview || tr('（消息）') }));
        row.appendChild(h('span.queue-item-hint', { text: tr('本轮结束后发送') }));
        row.appendChild(
          h('button.mini-btn', {
            type: 'button',
            title: tr('复制'),
            html: icon('copy'),
            onclick: () => {
              api.copy(item.text || item.preview || '');
              toast(tr('已复制'));
            }
          })
        );
        row.appendChild(
          h('button.mini-btn', {
            type: 'button',
            title: tr('取回编辑'),
            html: icon('pencil'),
            onclick: () => {
              const removed = removeFromQueue(S.activeThreadId, item.id);
              if (!removed) return;
              const body = removed.text || removed.preview || '';
              const ta = $('prompt');
              // Append rather than replace: the user may already be typing the next
              // message while this one waits in the queue.
              ta.value = ta.value.trim() ? `${ta.value.replace(/\s+$/, '')}\n${body}` : body;
              autoresize();
              updateComposerState();
              ta.focus();
            }
          })
        );
        row.appendChild(
          h('button.mini-btn', {
            type: 'button',
            title: tr('立即发送：插入当前这一轮'),
            text: '↑',
            onclick: () => steerQueued(item.id)
          })
        );
        row.appendChild(
          h('button.mini-btn', {
            type: 'button',
            title: tr('移除'),
            html: icon('x'),
            onclick: () => dropQueued(item.id)
          })
        );
        bar.appendChild(row);
      }
    }

    function removeFromQueue(threadId, id) {
      const list = S.queues.get(threadId) || [];
      const idx = list.findIndex((x) => x.id === id);
      if (idx < 0) return null;
      const [item] = list.splice(idx, 1);
      if (list.length) S.queues.set(threadId, list);
      else S.queues.delete(threadId);
      if (threadId === S.activeThreadId) renderQueue();
      return item;
    }

    function dropQueued(id) {
      removeFromQueue(S.activeThreadId, id);
    }

    /** Push a queued message into the turn that is still running. */
    async function steerQueued(id) {
      const threadId = S.activeThreadId;
      const view = S.views.get(threadId);
      const activeTurn = view && [...view.turns].reverse().find((t) => t.status === 'inProgress');
      const item = removeFromQueue(threadId, id);
      if (!item) return;
      if (!activeTurn || !S.runningThreads.has(threadId)) {
        // The turn ended while the row was sitting there: send it normally.
        await submit(item);
        return;
      }
      // `at` is where in the transcript the message was inserted. The timeline
      // uses it to close the work group above the message, so continued thinking
      // opens a fresh group underneath instead of piling onto the old one.
      const pendingUser = { type: 'userMessage', id: item.id, clientId: item.id, content: item.input, at: (activeTurn.items || []).length, _enterAt: Date.now() };
      activeTurn._pendingUser = [...(activeTurn._pendingUser || []), pendingUser];
      renderHooks.rerenderTurn(activeTurn.id);
      try {
        await api.rpc('turn/steer', { threadId, input: item.input, clientUserMessageId: item.id, expectedTurnId: activeTurn.id });
      } catch (err) {
        toast(tr("插入失败：{0}", [err.message]), { kind: 'error' });
      }
    }

    /** After a turn completes, send whatever was queued behind it. */
    async function flushQueue(threadId) {
      const list = S.queues.get(threadId) || [];
      if (!list.length) return;
      const item = removeFromQueue(threadId, list[0].id);
      if (item) await submit(item);
    }

    return { flushQueue, renderQueue };
  };
})();

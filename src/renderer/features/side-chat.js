'use strict';

/*
 * Side chats (right panel): ask about a passage selected in a message without
 * interrupting the conversation on screen.
 *
 * The tab is owned by panel.js; this module owns the conversation state, the
 * composer and the transcript. The engine work happens in main/side-chat.cjs,
 * on a separate thread that never shows up in the sidebar.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.sideChat = function ({ tr, h, icon, toast, api, panel, app, markdown }) {
    const chats = new Map(); // side chat id -> state
    let counter = 0;

    function newId() {
      return `sc_${Date.now().toString(36)}_${(counter += 1).toString(36)}`;
    }

    function clip(text, max) {
      const value = String(text || '');
      return value.length > max ? `${value.slice(0, max)}…` : value;
    }

    function stateOf(tab) {
      return tab && tab.sideChatId ? chats.get(tab.sideChatId) || null : null;
    }

    function open(input) {
      const quote = String(input && input.text || '').trim();
      if (!quote) return null;
      const context = app() && app().sideChatTarget ? app().sideChatTarget() : null;
      if (!context || !context.threadId) {
        toast(tr('请先打开一个会话，再在侧边栏提问'), { kind: 'error' });
        return null;
      }
      const id = newId();
      const state = {
        id,
        parentThreadId: context.threadId,
        cwd: context.cwd || null,
        model: context.model || null,
        effort: context.effort || null,
        title: tr('侧边聊天'),
        parentTitle: context.title || '',
        messages: [],
        quote,
        source: clip(input && input.messageText || '', 8000),
        draft: '',
        running: false,
        started: false,
        error: '',
        paintScheduled: false,
        el: null,
        tab: null,
        pane: null
      };
      chats.set(id, state);
      const tab = panel().openSideChat({ sideChatId: id, title: state.title });
      state.tab = tab;
      return tab;
    }

    function messageEl(msg) {
      const row = h(`div.sidechat-msg.${msg.role === 'user' ? 'user' : 'assistant'}`);
      if (msg.role === 'user') {
        if (msg.quote) row.appendChild(h('div.sidechat-msg-quote', { text: `“${msg.quote}”` }));
        row.appendChild(h('div.sidechat-msg-text', { text: msg.text }));
      } else {
        const body = h('div.sidechat-msg-md.md');
        body.innerHTML = markdown.render(msg.text || '');
        row.appendChild(body);
      }
      return row;
    }

    function syncComposer(state) {
      const el = state.el;
      if (!el) return;
      el.send.disabled = !el.input.value.trim() || state.running;
      if (!state.quote && el.quoteBar) {
        el.quoteBar.hidden = true;
        el.quoteBar.innerHTML = '';
      }
    }

    function renderMessages(state) {
      syncComposer(state);
      const log = state.el && state.el.log;
      if (!log) return;
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
      log.innerHTML = '';
      if (!state.messages.length && !state.running) {
        log.appendChild(h('div.sidechat-empty', null,
          h('div.sidechat-empty-title', { text: tr('侧边聊天') }),
          h('div.sidechat-empty-desc', { text: tr('这里继续提问，不会打断主聊天') })
        ));
      }
      for (const msg of state.messages) log.appendChild(messageEl(msg));
      if (state.running) {
        log.appendChild(h('div.sidechat-typing', null,
          h('span.sidechat-dots', null, h('i'), h('i'), h('i')),
          h('span', { text: tr('正在回答…') }),
          h('button.sidechat-stop', { type: 'button', text: tr('停止'), onclick: () => stop(state) })
        ));
      }
      if (state.error) log.appendChild(h('div.sidechat-error', { text: state.error }));
      if (atBottom) log.scrollTop = log.scrollHeight;
    }

    function schedulePaint(state) {
      if (state.paintScheduled) return;
      state.paintScheduled = true;
      requestAnimationFrame(() => {
        state.paintScheduled = false;
        renderMessages(state);
      });
    }

    function agentMessage(state) {
      let msg = state.messages[state.messages.length - 1];
      if (!msg || msg.role !== 'assistant' || msg.done) {
        msg = { role: 'assistant', text: '', done: false };
        state.messages.push(msg);
      }
      return msg;
    }

    function stop(state) {
      if (!state.running) return;
      api.sideChat.interrupt(state.id).catch(() => {});
      state.running = false;
      renderMessages(state);
    }

    async function submit(state) {
      const input = state.el && state.el.input;
      const text = String(input ? input.value : state.draft || '').trim();
      if (!text || state.running) return;
      const first = !state.started;
      let prompt = text;
      if (first) {
        const blocks = [];
        if (state.quote) blocks.push(`用户引用（第 1 段）：\n“${clip(state.quote, 12000)}”`);
        if (state.source && state.source !== state.quote) {
          blocks.push(`主对话里的完整回复（供参考，节选）：\n${state.source}`);
        }
        prompt = blocks.length ? `${blocks.join('\n\n')}\n说明：${text}` : text;
      }
      const userMsg = { role: 'user', text, quote: first ? state.quote : '' };
      state.messages.push(userMsg);
      state.draft = '';
      if (input) {
        input.value = '';
        input.style.height = 'auto';
      }
      state.quote = '';
      state.source = '';
      state.started = true;
      state.running = true;
      state.error = '';
      render(state.tab, state.pane);
      try {
        await api.sideChat.ask({
          id: state.id,
          threadId: state.parentThreadId,
          cwd: state.cwd,
          model: state.model,
          effort: state.effort,
          title: state.parentTitle,
          text: prompt
        });
      } catch (err) {
        state.running = false;
        state.error = err && err.message ? err.message : tr('侧边聊天没有回答');
        renderMessages(state);
      }
    }

    function autoGrow(input) {
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
    }

    function render(tab, pane) {
      const state = stateOf(tab);
      if (!state) return;
      if (state.pane === pane && state.el && pane.firstChild) {
        renderMessages(state);
        return;
      }
      state.pane = pane;
      pane.innerHTML = '';
      const root = h('div.sidechat');
      const log = h('div.sidechat-log');
      const input = h('textarea.sidechat-input', {
        rows: '1', placeholder: tr('就所选内容提问…'), spellcheck: 'false'
      });
      input.value = state.draft || '';
      const send = h('button.sidechat-send', { type: 'button', title: tr('发送'), html: icon('arrowUp') });
      const composer = h('div.sidechat-composer');
      const quoteBar = h('div.sidechat-quote-bar');
      if (state.quote) {
        quoteBar.hidden = false;
        quoteBar.appendChild(h('div.sidechat-quote-text', { text: `“${state.quote}”` }));
        quoteBar.appendChild(h('button.sidechat-quote-x', {
          type: 'button', title: tr('移除所选内容'), html: icon('x'),
          onclick: () => {
            state.quote = '';
            quoteBar.hidden = true;
            quoteBar.innerHTML = '';
            input.focus();
          }
        }));
      } else {
        quoteBar.hidden = true;
      }
      composer.append(quoteBar, h('div.sidechat-input-row', null, input, send));
      root.append(log, composer);
      pane.appendChild(root);
      state.el = { log, input, send, quoteBar };
      const sync = () => {
        state.draft = input.value;
        autoGrow(input);
        send.disabled = !input.value.trim() || state.running;
      };
      input.addEventListener('input', sync);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          submit(state);
        }
      });
      send.addEventListener('click', () => submit(state));
      syncComposer(state);
      renderMessages(state);
      if (!state.messages.length) setTimeout(() => input.focus(), 0);
    }

    function dispose(tab) {
      const state = stateOf(tab);
      if (!state) return;
      chats.delete(state.id);
      if (state.running) api.sideChat.interrupt(state.id).catch(() => {});
      api.sideChat.dispose(state.id).catch(() => {});
    }

    api.on.sideChatEvent((payload) => {
      const state = payload && chats.get(payload.id);
      if (!state) return;
      const method = payload.method;
      const params = payload.params || {};
      if (method === 'turn/started') {
        state.running = true;
        state.error = '';
        renderMessages(state);
        return;
      }
      if (method === 'item/agentMessage/delta') {
        const msg = agentMessage(state);
        msg.text += String(params.delta || '');
        schedulePaint(state);
        return;
      }
      if (method === 'item/completed') {
        const item = params.item;
        if (item && item.type === 'agentMessage') {
          const msg = agentMessage(state);
          if (typeof item.text === 'string' && item.text) msg.text = item.text;
          msg.done = true;
          schedulePaint(state);
        }
        return;
      }
      if (method === 'turn/completed') {
        state.running = false;
        const status = params.turn && params.turn.status;
        const last = [...state.messages].reverse().find((m) => m.role === 'assistant');
        if (status && status !== 'completed' && !(last && last.text)) {
          state.error = (params.turn && params.turn.error && params.turn.error.message) || tr('侧边聊天没有回答');
        }
        renderMessages(state);
        return;
      }
      if (method === 'error') {
        state.running = false;
        state.error = params.message || (params.error && params.error.message) || tr('侧边聊天没有回答');
        renderMessages(state);
      }
    });

    return { open, render, dispose };
  };
})();

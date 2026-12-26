'use strict';

const { loadSettings } = require('./settings.cjs');
const contextWindows = require('./context-windows.cjs');

// Stored thread names start with this marker so a side chat left behind by a
// crash never shows up as a normal conversation after a restart.
const NAME_PREFIX = '侧聊 · ';
const MAX_TEXT = 32_000;
const NOTE = [
  '这是一条从主对话里分出来的侧边聊天：用户选中了主对话中的一段内容，想在这里单独提问。',
  '只回答用户的问题，不要继续主对话里的任务，也不要修改文件。回答保持简洁，除非用户要求展开。'
].join('\n');

const isName = (name) => typeof name === 'string' && name.startsWith(NAME_PREFIX);

/**
 * Owns the app-server threads behind right-panel side chats.
 *
 * A side chat is deliberately invisible to the rest of the window: its thread
 * is created here, its notifications are routed to one renderer channel, and
 * it is archived when its tab closes. That keeps the parent conversation (and
 * its prompt cache) untouched while still letting the model read files on the
 * same workspace in read-only mode.
 */
class SideChats {
  constructor({ rpc, notify, translate }) {
    this.rpc = rpc;
    this.notify = notify;
    this.t = translate || ((text) => text);
    this.chats = new Map(); // renderer id -> chat
    this.byThread = new Map(); // thread id -> chat
    this.creating = 0;
    this.startedDuringCreate = [];
    this.swept = new Set();
  }

  _chat(id) {
    const chat = typeof id === 'string' ? this.chats.get(id) : null;
    if (!chat) throw new Error(this.t('这个侧边聊天已关闭'));
    return chat;
  }

  _target(input) {
    const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : null;
    if (!cwd) throw new Error(this.t('缺少工作文件夹'));
    const model = typeof input.model === 'string' && input.model ? input.model : null;
    const effort = typeof input.effort === 'string' && input.effort ? input.effort : null;
    return { cwd, model, effort };
  }

  async _startThread(chat) {
    this.creating += 1;
    let res;
    try {
      res = await this.rpc('thread/start', {
        cwd: chat.cwd,
        model: chat.model,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        developerInstructions: NOTE,
        config: contextWindows.threadConfig(loadSettings(), chat.model)
      });
    } finally {
      this.creating -= 1;
    }
    const thread = res && res.thread;
    if (!thread || !thread.id) throw new Error(this.t('侧边聊天启动失败'));
    chat.threadId = thread.id;
    this.byThread.set(thread.id, chat);
    // Drop the buffered `thread/started` for this thread. Anything else that
    // raced with the start is forwarded as a normal notification so a parallel
    // conversation is not silently lost.
    const buffered = this.startedDuringCreate;
    this.startedDuringCreate = [];
    for (const params of buffered) {
      if (params?.thread?.id === thread.id) continue;
      this.notify('codex:notification', { method: 'thread/started', params });
    }
    const title = (chat.title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    this.rpc('thread/name/set', { threadId: thread.id, name: NAME_PREFIX + (title || this.t('侧边聊天')) }).catch(() => {});
    return thread.id;
  }

  async ask(input) {
    const id = typeof input?.id === 'string' ? input.id : '';
    if (!id) throw new Error(this.t('缺少侧边聊天标识'));
    const text = typeof input?.text === 'string' ? input.text.trim() : '';
    if (!text) throw new Error(this.t('请输入问题'));
    if (text.length > MAX_TEXT) throw new Error(this.t('这段内容太长，请缩短后再提问'));
    let chat = this.chats.get(id);
    if (!chat) {
      const target = this._target(input);
      chat = {
        id,
        kind: typeof input.kind === 'string' && input.kind ? input.kind : '',
        parentThreadId: typeof input.threadId === 'string' ? input.threadId : null,
        ...target,
        title: typeof input.title === 'string' ? input.title : '',
        threadId: null,
        turnId: null,
        running: false,
        createdAt: Date.now()
      };
      this.chats.set(id, chat);
    } else {
      const target = this._target(input);
      chat.cwd = target.cwd;
      chat.model = target.model;
      chat.effort = target.effort;
    }
    if (chat.running) throw new Error(this.t('侧边聊天还在回答，请先停止'));
    if (!chat.threadId) await this._startThread(chat);
    chat.running = true;
    try {
      const res = await this.rpc('turn/start', {
        threadId: chat.threadId,
        input: [{ type: 'text', text, text_elements: [] }],
        model: chat.model,
        effort: chat.effort,
        summary: 'auto',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly', networkAccess: true }
      });
      chat.turnId = (res && res.turn && res.turn.id) || null;
      return { threadId: chat.threadId, turnId: chat.turnId };
    } catch (err) {
      chat.running = false;
      throw err;
    }
  }

  async interrupt(id) {
    const chat = typeof id === 'string' ? this.chats.get(id) : null;
    if (!chat || !chat.threadId) return { interrupted: false };
    const params = { threadId: chat.threadId };
    if (chat.turnId) params.turnId = chat.turnId;
    chat.running = false;
    await this.rpc('turn/interrupt', params).catch(() => {});
    return { interrupted: true };
  }

  async dispose(id) {
    const chat = typeof id === 'string' ? this.chats.get(id) : null;
    if (!chat) return { closed: false };
    this.chats.delete(id);
    if (chat.threadId) {
      if (chat.running || chat.turnId) await this.rpc('turn/interrupt', { threadId: chat.threadId, turnId: chat.turnId }).catch(() => {});
      // Archive rather than delete: a side chat is disposable, but keeping its
      // transcript is friendlier if the app crashed and the tab comes back.
      // Keep the id mapped until the archive settles so its own notifications
      // (archived, late turn completion) do not reach the main window.
      await this.rpc('thread/archive', { threadId: chat.threadId }).catch(() => {});
      this.byThread.delete(chat.threadId);
    }
    return { closed: true };
  }

  /** True while `threadId` belongs to a side chat (hidden from list/search). */
  owns(threadId) {
    return typeof threadId === 'string' && this.byThread.has(threadId);
  }

  /** Thread that a crash left behind, recognised by its stored name. */
  orphan(thread) {
    return Boolean(thread && isName(thread.name));
  }

  /** Archive leftovers from a previous run once, the first time they are listed. */
  archiveOrphan(threadId) {
    if (!threadId || this.swept.has(threadId)) return;
    this.swept.add(threadId);
    this.rpc('thread/archive', { threadId }).catch(() => {});
  }

  /**
   * Route one engine notification. Returns true when it belongs to a side
   * chat and must not reach the main window's conversation plumbing.
   */
  handleNotification(method, params) {
    if (this.creating && method === 'thread/started') {
      this.startedDuringCreate.push(params);
      return true;
    }
    const threadId = params && params.threadId;
    const chat = typeof threadId === 'string' ? this.byThread.get(threadId) : null;
    if (!chat) return false;
    if (method === 'turn/started') {
      chat.running = true;
      if (params.turn && params.turn.id) chat.turnId = params.turn.id;
    } else if (method === 'turn/completed') {
      chat.running = false;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const type = params.item && params.item.type;
      if (type !== 'agentMessage') return true;
    } else if (method !== 'turn/started' && method !== 'turn/completed' && method !== 'item/agentMessage/delta' && method !== 'error') {
      // Token usage, renames and tool traffic stay internal to the side chat.
      return true;
    }
    this.notify('side-chat:event', { id: chat.id, method, params });
    return true;
  }
}

function createSideChats(options) {
  return new SideChats(options);
}

module.exports = { createSideChats, SideChats, NAME_PREFIX };

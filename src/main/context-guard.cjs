'use strict';

const { EventEmitter } = require('events');

/*
 * Recover a turn that ran out of context.
 *
 * Auto-compaction is set at a percentage of the window the app *believes* the
 * model has. When a provider's real window is smaller (a user's own API key on a
 * 128K model), the conversation hits the provider's limit first and codex fails
 * the turn with `contextWindowExceeded` — it does not compact by itself
 * (measured on 0.162). The local gateway makes sure every provider's overflow
 * arrives in that recognised form (account/overflow.cjs) and records the real
 * window (context-windows.cjs).
 *
 * This guard then does what the user would: compact the conversation and send
 * the same message again. One automatic attempt per message, so a request that
 * cannot fit even after compaction (a single huge paste) fails visibly instead
 * of looping. The learned window takes effect as the thread's compaction point
 * the next time the thread is opened (codex reads it at thread/start · resume;
 * turn/start has no config).
 *
 * Models whose family forbids silent compaction (model-profiles.cjs ·
 * allowsSilentCompaction: Gemini, DeepSeek) are never compacted here: the turn
 * stays failed and the user is told to compact or start a new conversation.
 *
 * Events: 'recovering' { threadId }, 'recovered' { threadId }, 'failed' { threadId, message },
 *         'manual' { threadId } (overflow left for the user to resolve)
 */

const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;

function isContextExceeded(turn) {
  const e = turn && turn.error;
  if (!e) return false;
  if (e.codexErrorInfo === 'contextWindowExceeded') return true;
  return typeof e.message === 'string' && /ran out of room in the model's context window/i.test(e.message);
}

class ContextGuard extends EventEmitter {
  /**
   * @param {object} opts
   * @param {{ on: Function, off?: Function, request: Function }} opts.engine
   * @param {(params: object) => boolean} [opts.mayCompact]  false: never compact this turn's thread automatically
   */
  constructor({ engine, mayCompact = () => true }) {
    super();
    this.engine = engine;
    this.mayCompact = mayCompact;
    this.last = new Map(); // threadId -> { params, retried }
    this.busy = new Set(); // threads being recovered
    engine.on('notification', (method, params) => this._onNotification(method, params));
  }

  /** Called for every user turn/start that goes to codex. */
  remember(params, { retry = false } = {}) {
    if (!params || !params.threadId) return;
    this.last.set(params.threadId, { params, retried: retry });
  }

  _onNotification(method, params) {
    if (method !== 'turn/completed' || !params || !params.threadId) return;
    const { threadId, turn } = params;
    if (this.busy.has(threadId) || !isContextExceeded(turn)) return;
    const rec = this.last.get(threadId);
    if (rec && !rec.retried && !this.mayCompact(rec.params)) {
      this.emit('manual', { threadId });
      return;
    }
    if (!rec || rec.retried) {
      this.emit('failed', { threadId, message: 'context still too long after compaction' });
      return;
    }
    rec.retried = true;
    this._recover(threadId, rec).catch((err) => {
      console.error('[context-guard]', err.message);
      this.emit('failed', { threadId, message: err.message });
    });
  }

  _nextCompletion(threadId) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.engine.off && this.engine.off('notification', onNote);
        reject(new Error('compaction timed out'));
      }, COMPACT_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      const onNote = (method, p) => {
        if (method !== 'turn/completed' || !p || p.threadId !== threadId) return;
        clearTimeout(timer);
        this.engine.off && this.engine.off('notification', onNote);
        resolve(p.turn || {});
      };
      this.engine.on('notification', onNote);
    });
  }

  async _recover(threadId, rec) {
    this.busy.add(threadId);
    this.emit('recovering', { threadId });
    try {
      const done = this._nextCompletion(threadId);
      await this.engine.request('thread/compact/start', { threadId }, 30000);
      const compacted = await done;
      if (compacted.status !== 'completed') throw new Error((compacted.error && compacted.error.message) || 'compaction failed');
      const params = { ...rec.params };
      // A new user item, not the failed turn's: the renderer would otherwise
      // fold it into the original message.
      delete params.clientUserMessageId;
      this.remember(params, { retry: true });
      await this.engine.request('turn/start', params, 60000);
      this.emit('recovered', { threadId });
    } finally {
      this.busy.delete(threadId);
    }
  }
}

module.exports = { ContextGuard, isContextExceeded };

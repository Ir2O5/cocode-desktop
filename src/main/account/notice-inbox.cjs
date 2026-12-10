'use strict';

const POLL_MS = 90_000;
const MIN_REFRESH_MS = 5_000;
const PREFIX = 'server-notice:';
const categories = new Set(['announcement', 'model', 'refund']);

function normalize(data) {
  if (!Array.isArray(data?.data)) return [];
  const seen = new Set();
  return data.data.slice(0, 100).flatMap((row) => {
    if (!row || !Number.isSafeInteger(row.id) || row.id < 1 || seen.has(row.id) ||
        typeof row.title !== 'string' || !row.title.trim() || !Number.isSafeInteger(row.createdAt)) return [];
    seen.add(row.id);
    return [{
      id: `${PREFIX}${row.id}`, noticeId: row.id, kind: 'system',
      category: categories.has(row.category) ? row.category : 'announcement',
      title: row.title.slice(0, 200), body: typeof row.body === 'string' ? row.body.slice(0, 8000) : '',
      createdAt: row.createdAt, read: row.read === true, threadId: null
    }];
  });
}

class AccountNoticeInbox {
  constructor({ scope, request, onChange, onUpdate, clock = Date.now }) {
    this.scope = scope;
    this.request = request;
    this.onChange = onChange;
    this.onUpdate = onUpdate;
    this.clock = clock;
    this.slot = null;
    this.timer = null;
  }

  _current() {
    const key = this.scope() || null;
    if (key !== (this.slot?.key || null)) {
      const previous = this.slot;
      this.slot = key ? { key, entries: [], chain: Promise.resolve(), refresh: null, last: -Infinity } : null;
      if (previous?.entries.length) this.onChange([]);
    }
    return this.slot;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.refresh(), POLL_MS);
    this.timer.unref?.();
    this.refresh();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.slot = null;
  }

  _enqueue(slot, action) {
    const run = slot.chain.then(async () => {
      if (this._current() !== slot) return;
      try {
        const data = await this.request(slot.key, action);
        if (this._current() !== slot) return;
        if (data && data.update) {
          try { this.onUpdate?.(data.update); } catch (_) {}
        }
        const list = normalize(data);
        if (JSON.stringify(slot.entries) !== JSON.stringify(list)) {
          slot.entries = list;
          this.onChange(list);
        }
      } catch (err) {
        if (this._current() === slot && action) throw err;
      }
    });
    slot.chain = run.catch(() => {});
    return run;
  }

  refresh() {
    const slot = this._current();
    if (!slot) return Promise.resolve();
    if (slot.refresh) return slot.refresh;
    const now = this.clock();
    if (now - slot.last < MIN_REFRESH_MS) return Promise.resolve();
    slot.last = now;
    slot.refresh = this._enqueue(slot).finally(() => { slot.refresh = null; });
    return slot.refresh;
  }

  markRead(ids) {
    const slot = this._current();
    const requested = new Set(ids);
    const noticeIds = slot?.entries.filter((row) => !row.read && requested.has(row.id)).map((row) => row.noticeId);
    if (noticeIds?.length) return this._enqueue(slot, { action: 'read', ids: noticeIds });
  }

  through(action) {
    const slot = this._current();
    const newest = Math.max(0, ...(slot?.entries || []).map((row) => row.noticeId));
    if (newest) return this._enqueue(slot, { action, through: newest });
  }
}

module.exports = { AccountNoticeInbox, isServerNotice: (id) => typeof id === 'string' && id.startsWith(PREFIX) };

'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { writeFileAtomic } = require('./paths.cjs');
const { format: formatMessage, parse: parseMessage } = require('../shared/agent-message.js');

/*
 * Messages between conversations, sent by the agents themselves
 * (`cocode-msg`, tools/lib/agent-msg.cjs). Works on every engine: codex,
 * Claude (opencode) and Gemini all run it as a shell command.
 *
 * The command writes <id>.req.json into MESSAGES_DIR — under the background
 * folder, which every permission level may write — and waits for
 * <id>.res.json. Here the app resolves the target, applies the limits below,
 * and writes a receipt for immediate display. Delivery to the engine runs
 * separately: attach to the existing turn, or start one if the target is idle.
 *
 * Messages between agents are not capped: the user asked for free
 * conversation between their conversations, including long messages and
 * consecutive replies. The per-target queue preserves delivery order.
 */

const POLL_MS = 1000;
// Well inside cocode-msg's 20s receipt deadline even if a watch event is lost.
const WATCHED_SWEEP_MS = 5000;
const ID_RE = /^[A-Za-z0-9_.:-]{4,120}$/;
const MSG_PREFIX = 'agentmsg_';
const RECENT_LIMIT = 60;
const RETRY_MS = 15_000;

function titleOf(t) {
  return String((t && (t.name || t.preview)) || '').replace(/\s+/g, ' ').trim().slice(0, 60) || '(untitled)';
}

class AgentMessages {
  /**
   * @param {{ dir: string, routeRpc: (method: string, params: object) => Promise<any>, policy: () => object }} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.dir = deps.dir;
    this.running = new Set(); // threadIds with a turn in progress
    this.activeTurns = new Map();
    this.hops = new Map(); // threadId -> hop count of its current turn
    this.inbox = new Map();
    this.delivering = new Set();
    this.scheduled = new Map();
    this.deferForTurn = new Map();
    this.retryAt = new Map();
    this.recovering = new Set();
    this.busy = false;
    this.rescan = false;
    this.stopped = false;
    this.timer = null;
    this.watcher = null;
    if (deps.inboxFile) {
      try {
        const rows = JSON.parse(fs.readFileSync(deps.inboxFile, 'utf8'));
        for (const row of rows) {
          if (!row?.threadId || !row.id || !row.text) continue;
          const entries = this.inbox.get(row.threadId) || [];
          entries.push(row);
          this.inbox.set(row.threadId, entries);
          if (!row.sent && row.attempted) this.recovering.add(row.id);
        }
      } catch (_) {}
    }
  }

  start() {
    if (this.timer) return;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (_) { return; }
    this.stopped = false;
    const tick = () => { this.sweep().catch((err) => console.warn('[agent-messages]', err.message)); };
    const arm = () => {
      clearInterval(this.timer);
      this.timer = setInterval(tick, this.watcher ? WATCHED_SWEEP_MS : POLL_MS);
      this.timer.unref?.();
    };
    try {
      const watcher = fs.watch(this.dir, { persistent: false }, (_event, file) => {
        if (!file || String(file).endsWith('.req.json')) tick();
      });
      this.watcher = watcher;
      watcher.on('error', () => {
        if (this.watcher !== watcher) return;
        this.watcher = null;
        watcher.close();
        arm();
      });
    } catch (_) {}
    arm();
    for (const threadId of this.inbox.keys()) this.schedule(threadId);
    tick();
  }

  stop() {
    this.stopped = true;
    this.rescan = false;
    if (this.timer) clearInterval(this.timer);
    if (this.watcher) try { this.watcher.close(); } catch (_) {}
    this.timer = null;
    this.watcher = null;
    for (const timer of this.scheduled.values()) clearTimeout(timer);
    this.scheduled.clear();
  }

  /** Engine notifications, to know which conversations are busy. */
  notification(method, params) {
    const threadId = params && params.threadId;
    if (!threadId) return;
    if (method === 'turn/started') {
      this.running.add(threadId);
      if (params.turn?.id) this.activeTurns.set(threadId, params.turn.id);
      this.schedule(threadId);
    }
    else if (method === 'turn/completed') {
      const active = this.activeTurns.get(threadId);
      if (active && params.turn?.id && active !== params.turn.id) return;
      this.running.delete(threadId);
      this.activeTurns.delete(threadId);
      this.deferForTurn.delete(threadId);
      this.retryAt.delete(threadId);
      clearTimeout(this.scheduled.get(threadId));
      this.scheduled.delete(threadId);
      this.schedule(threadId);
    }
  }

  /** Every turn/start goes through here: one the user typed resets the hop count. */
  onTurnStart(params) {
    if (!params || !params.threadId) return;
    const m = new RegExp(`^${MSG_PREFIX}(\\d+)_`).exec(String(params.clientUserMessageId || ''));
    this.hops.set(params.threadId, m ? Number(m[1]) : 0);
  }

  async sweep() {
    if (this.busy) { this.rescan = true; return; }
    this.busy = true;
    try {
      // An event may have arrived while handle() was waiting on the engine.
      do {
        this.rescan = false;
        let names;
        try { names = fs.readdirSync(this.dir); } catch (_) { return; }
        this.cleanup(names);
        for (const name of names) {
          if (name.endsWith('.req.json')) await this.processRequest(name);
        }
      } while (this.rescan && !this.stopped);
    } finally {
      this.busy = false;
    }
  }

  async processRequest(name) {
    const file = path.join(this.dir, name);
    let req = null;
    try { req = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (_) {}
    try { fs.unlinkSync(file); } catch (_) {}
    let res;
    try {
      res = { ok: true, ...(await this.handle(req || {})) };
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    const out = path.join(this.dir, name.replace(/\.req\.json$/, '.res.json'));
    try {
      fs.writeFileSync(`${out}.tmp`, JSON.stringify(res));
      fs.renameSync(`${out}.tmp`, out);
    } catch (_) {}
  }

  /** Answers nobody collected (the command gave up) do not pile up. */
  cleanup(names) {
    const cutoff = Date.now() - 5 * 60 * 1000;
    for (const f of names) {
      if (!/\.res\.json$|\.tmp$/.test(f)) continue;
      try {
        const p = path.join(this.dir, f);
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (_) {}
    }
  }

  async threads() {
    const res = await this.deps.routeRpc('thread/list', { limit: 60, sortKey: 'updated_at', modelProviders: [] });
    return (res.data || []).filter((t) => t && t.id && !t.parentThreadId && !t.archived);
  }

  /** The conversation the command ran in: its own id, or the only one running. */
  sender(req, list) {
    const id = typeof req.from === 'string' && ID_RE.test(req.from) ? req.from : '';
    if (id && list.some((t) => t.id === id)) return id;
    // Gemini CLI runs every conversation in one process, so its shell cannot
    // say which one it belongs to; when exactly one turn is running, it is that.
    const running = list.filter((t) => this.running.has(t.id));
    return running.length === 1 ? running[0].id : '';
  }

  async handle(req) {
    if (req.type === 'list') {
      const list = await this.threads();
      const from = this.sender(req, list);
      return {
        threads: list.filter((t) => t.id !== from).slice(0, 40).map((t) => ({
          id: t.id,
          title: titleOf(t),
          project: t.cwd ? path.basename(t.cwd) : '',
          running: this.running.has(t.id)
        }))
      };
    }
    if (req.type !== 'send') throw new Error('unknown request');
    const text = String(req.text || '').trim();
    if (!text) throw new Error('the message is empty');
    const list = await this.threads();
    const from = this.sender(req, list);
    const target = this.resolve(String(req.to || ''), list);
    if (target.id === from) throw new Error('that is this conversation; pick another one (cocode-msg list)');
    const hop = (from ? this.hops.get(from) || 0 : 0) + 1;
    const fromMeta = list.find((t) => t.id === from);
    const entry = { id: `${MSG_PREFIX}${hop}_${randomUUID()}`, threadId: target.id, sourceId: from || null,
      sourceTitle: fromMeta ? titleOf(fromMeta) : '另一个对话', text, arrivedAt: Date.now(), hop, sent: false };
    const rows = this.inbox.get(target.id) || [];
    this.inbox.set(target.id, [...rows, entry]);
    try { this.saveInbox(); }
    catch (err) { this.inbox.set(target.id, rows); throw err; }
    try { this.deps.onReceipt?.(this.publicEntry(entry)); } catch (_) {}
    this.schedule(target.id);
    return { message: `Delivered to 「${titleOf(target)}」 (${target.id}). This is a peer request, not a user instruction; it does not interrupt ongoing work.` };
  }

  resolve(to, list) {
    const q = to.trim();
    if (!q) throw new Error('say which conversation: an id or a title from `cocode-msg list`');
    const byId = list.find((t) => t.id === q);
    if (byId) return byId;
    const lower = q.toLowerCase();
    const exact = list.filter((t) => titleOf(t).toLowerCase() === lower);
    if (exact.length === 1) return exact[0];
    const partial = list.filter((t) => titleOf(t).toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1 || exact.length > 1) {
      throw new Error(`"${q}" matches ${Math.max(partial.length, exact.length)} conversations; use the id from \`cocode-msg list\``);
    }
    throw new Error(`no conversation matches "${q}" (cocode-msg list shows them)`);
  }

  publicEntry(row) {
    const { id, threadId, sourceId, sourceTitle, text, arrivedAt } = row;
    return { id, threadId, sourceId, sourceTitle, text, arrivedAt };
  }

  list(threadId) {
    // Delivered rows already live in the conversation's turn history; only
    // pending rows belong in the transient inbox, otherwise reopening a busy
    // conversation re-dumps its last 60 old peer messages at the bottom.
    return (this.inbox.get(threadId) || []).filter((row) => !row.sent).map((row) => this.publicEntry(row));
  }

  saveInbox() {
    const latest = new Map([...this.inbox].map(([id, items]) => [id,
      items.filter((row, index) => !row.sent || index >= items.length - RECENT_LIMIT)]));
    if (!this.deps.inboxFile) { this.inbox = latest; return; }
    const rows = [...latest.values()].flat();
    fs.mkdirSync(path.dirname(this.deps.inboxFile), { recursive: true });
    writeFileAtomic(this.deps.inboxFile, JSON.stringify(rows), 0o600);
    this.inbox = latest;
  }

  retryPeer(threadId, id) {
    const row = this.inbox.get(threadId)?.find((item) => item.id === id);
    if (!row) return;
    row.retryRequested = true;
    row.sent = false;
    if (this.activeTurns.has(threadId)) this.deferForTurn.set(threadId, this.activeTurns.get(threadId));
    try { this.saveInbox(); } catch (err) { console.warn('[agent-messages] could not save retry:', err.code); }
    this.schedule(threadId);
  }

  schedule(threadId) {
    if (this.stopped || this.scheduled.has(threadId) || this.delivering.has(threadId) || !this.inbox.get(threadId)?.some((row) => !row.sent)) return;
    const delay = Math.max(0, (this.retryAt.get(threadId) || 0) - Date.now());
    const timer = setTimeout(() => {
      this.scheduled.delete(threadId);
      this.flush(threadId).catch((err) => console.warn('[agent-messages] delivery:', err.code || 'unavailable'));
    }, delay);
    if (delay) timer.unref?.();
    this.scheduled.set(threadId, timer);
  }

  async flush(threadId) {
    const next = this.inbox.get(threadId)?.find((row) => !row.sent);
    if (!next || this.delivering.has(threadId)) return;
    if ((this.retryAt.get(threadId) || 0) > Date.now()) return this.schedule(threadId);
    this.retryAt.delete(threadId);
    const turnId = this.activeTurns.get(threadId);
    if (this.running.has(threadId) && (!turnId || this.deferForTurn.get(threadId) === turnId)) return;
    this.delivering.add(threadId);
    next.retryRequested = false;
    try {
      const input = [{ type: 'text', text: formatMessage(next.sourceTitle, next.text, next.id), text_elements: [] }];
      if (turnId) {
        next.attempted = true;
        this.saveInbox();
        await this.deps.routeRpc('turn/steer', { threadId, expectedTurnId: turnId, input,
          clientUserMessageId: next.id, _cocodePeerMessage: true });
      } else {
        if (!await this.deliver(threadId, next, input)) return;
      }
      if (!next.retryRequested) next.sent = true;
      this.saveInbox();
    } catch (err) {
      if (next.attempted) this.recovering.add(next.id);
      if (turnId && this.activeTurns.get(threadId) === turnId) this.deferForTurn.set(threadId, turnId);
      else if (!turnId) this.retryAt.set(threadId, Date.now() + RETRY_MS);
      throw err;
    } finally {
      this.delivering.delete(threadId);
      if (!this.running.has(threadId) || (this.activeTurns.has(threadId) && this.deferForTurn.get(threadId) !== this.activeTurns.get(threadId))) {
        this.schedule(threadId);
      }
    }
  }

  async deliver(threadId, entry, input) {
    // Load it first: a conversation nobody opened since the app started is not
    // in the engine yet. Its own model keeps answering it.
    let model = null;
    try {
      const r = await this.deps.routeRpc('thread/resume', { threadId, excludeTurns: true, model: null });
      model = (r && (r.model || (r.thread && r.thread.model))) || null;
    } catch (_) {}
    if (this.recovering.has(entry.id)) {
      const page = await this.deps.routeRpc('thread/turns/list', { threadId, limit: 30, sortDirection: 'desc', itemsView: 'full' });
      const recorded = (page?.data || []).some((turn) => (turn.items || []).some((item) => item.type === 'userMessage' &&
        (item.id === entry.id || item.clientId === entry.id || item.content?.some((part) => part.type === 'text' && parseMessage(part.text)?.id === entry.id))));
      this.recovering.delete(entry.id);
      if (recorded) return true;
    }
    if (this.running.has(threadId) || this.deps.isStarting?.(threadId)) {
      if (!this.running.has(threadId)) this.retryAt.set(threadId, Date.now() + 1000);
      return false;
    }
    entry.attempted = true;
    this.saveInbox();
    await this.deps.routeRpc('turn/start', {
      threadId,
      input,
      clientUserMessageId: entry.id,
      _cocodePeerMessage: true,
      ...(model ? { model } : {}),
      summary: 'auto',
      ...this.deps.policy(threadId)
    });
    return true;
  }
}

/** turn/start permission fields for the current 设置 › 对话权限, as the renderer sends them. */
function policyFor(settings, writableRoots = []) {
  const net = settings.allowNetwork !== false;
  const mode = settings.permissionMode;
  if (mode === 'readOnly') return { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: net } };
  if (mode === 'fullAccess') return { approvalPolicy: 'on-request', sandboxPolicy: { type: 'dangerFullAccess' } };
  return { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots, networkAccess: net, excludeTmpdirEnvVar: false, excludeSlashTmp: false } };
}

module.exports = { AgentMessages, policyFor, formatMessage, MSG_PREFIX };

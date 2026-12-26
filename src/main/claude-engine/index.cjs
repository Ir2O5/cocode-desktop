'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { execFileSync, execFile } = require('child_process');
const { ensureDir, writeFileAtomic } = require('../paths.cjs');
const { historyIndex, pageOf, readTurnPage } = require('../turn-pages.cjs');
const { pageOfThreads } = require('../thread-list.cjs');
const pendingTurns = require('../unsaved-turns.cjs');
const { TurnWriter } = require('../turn-writer.cjs');
const { AcpConnection, safeAcpDiagnostic } = require('./acp-connection.cjs');
const mcpServers = require('../mcp/servers.cjs');
const runtime = require('./runtime.cjs');
const { languageDirective } = require('../thinking-language.cjs');
const screenRules = require('../../shared/screen-rules.js');
const { isBrowserToolCall } = require('../../shared/browser-tools.js');
const { userInstructionBlock } = require('../user-instructions.cjs');
const eventLog = require('../event-log.cjs');
// Pure, DOM-free comparison shared with the renderer (public-text.js).
const { sameModelId } = require('../../renderer/public-text.js');

/*
 * Claude-native engine: runs Claude models on opencode (Anthropic Messages API,
 * prompt caching, preserved thinking) over ACP, and speaks the same app-server
 * dialect as codex towards the renderer, so conversations look and behave alike.
 *
 * Threads are opencode sessions. Their list and the translated turns are kept
 * here (threads.json, turns/<id>.json), so history renders without replaying.
 */

const STORE = path.join(runtime.ENGINE_DIR, 'threads.json');
const TURNS_DIR = path.join(runtime.ENGINE_DIR, 'turns');
const turnsPath = (id) => path.join(TURNS_DIR, `${id.replace(/[^\w-]/g, '')}.json`);
// opencode keeps its own sqlite here (XDG_DATA_HOME is redirected in runtime.cjs).
const OPENCODE_DB = path.join(runtime.ENGINE_DIR, 'home', 'data', 'opencode', 'opencode.db');
const { forOpencode } = require('../effort.cjs');
const { RECOVERY_PROMPT, OUTPUT_CHANNEL_RULES } = require('./reasoning-policy.cjs');
const { ToolBudget, LOOP_NUDGE_PROMPT, stopError } = require('../tool-budget.cjs');
const MODE_BY_SANDBOX = { readOnly: 'readOnly', workspaceWrite: 'default', dangerFullAccess: 'fullAccess' };
// `thread/fork` carries codex's sandbox string, not a policy object.
const SANDBOX_TYPE = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };

/**
 * 默认权限 reads the whole computer and writes only inside the project.
 * opencode has one `external_directory` question for both, so the engine
 * answers it here for reads, searches and shell commands (the OS sandbox
 * still blocks a command's writes outside the project). Edits outside the
 * project reach the user. opencode sends the question with the tool call's
 * metadata as input: `{filepath, parentDir}` or `{command, directories}`.
 */
function readsOutsideProject(mode, item, input) {
  if (mode !== 'default' || !input || !(input.parentDir || input.directories)) return false;
  if (item) return item.type !== 'fileChange';
  return Boolean(input.command);
}

// opencode has no deadline of its own. When the provider stops answering, or an
// approval request was never shown to the user, `session/prompt` simply never
// settles: the renderer spins forever and the agent sits idle holding the
// session. Measured 2026-10-26: a Claude turn stayed silent for 40+ minutes with
// a live process that had no upstream connection at all.
const IDLE_LIMIT_MS = Number(process.env.COCODE_CLAUDE_IDLE_MS) || 600000;
// After `session/cancel` the agent gets this long to wind down before the turn is
// closed by us and the process recycled. An agent blocked on a permission answer
// never replies, so waiting for it is what made "stop" look broken.
const CANCEL_GRACE_MS = Number(process.env.COCODE_CLAUDE_CANCEL_MS) || 8000;
// Watchdog tick: fine enough to notice a dead turn quickly, coarse enough to be
// free. Tests shrink the limits, so the tick follows them.
const WATCH_TICK_MS = Math.min(5000, Math.max(20, Math.round(IDLE_LIMIT_MS / 4)));
// Mid-turn usage refresh: opencode records each model call as it ends, so a few
// seconds of lag is all the ring needs; reading sqlite on every chunk is waste.
const USAGE_REFRESH_MS = Number(process.env.COCODE_CLAUDE_USAGE_MS) || 4000;
// The engine process stays up between turns: ~220MB resident (570MB as the OS
// counts it) for as long as the app is open, whether or not anyone is talking to
// Claude. After this long with nothing running it is stopped, and started again
// (session/resume, a second or two) by the next message. Never while a turn, an
// approval, or any work the user left running under it is still alive.
const RECYCLE_AFTER_MS = Number(process.env.COCODE_CLAUDE_RECYCLE_MS) || 15 * 60 * 1000;
const RECYCLE_SWEEP_MS = Math.min(60000, Math.max(20, Math.round(RECYCLE_AFTER_MS / 4)));
// What the engine starts for itself and takes down with it. Anything else under
// it (a dev server left in the background, say) is the user's.
const OWN_CHILD_RE = /mcp-image-relay|cocode-cua|Cocode-cua|CocodeCua|cua-driver|CuaDriver|opencode/;

// Most Windows installations have no sqlite3 CLI. Repeatedly searching PATH
// for a missing executable blocks the main thread even when the spawn fails.
let sqliteRetryAt = 0;
function missingSqlite(err) {
  if (process.platform !== 'win32') return false;
  if (err?.code === 'ENOENT') sqliteRetryAt = Date.now() + 5 * 60 * 1000;
  return Date.now() < sqliteRetryAt;
}

function usageQuery(sessionId, db = OPENCODE_DB) {
  // A sub-agent runs in a child session (`session.parent_id`) and opencode
  // books its model calls there. Summing only the parent hid about two thirds
  // of the spend on a task-heavy turn (measured 2026-11-06), so walk the whole
  // session tree.
  const id = String(sessionId).replace(/'/g, "''");
  return ['-readonly', '-cmd', '.timeout 2000', db,
    `with recursive tree(id) as (select '${id}' union all select s.id from session s join tree t on s.parent_id = t.id) select m.data from message m join tree t on m.session_id = t.id`];
}

/**
 * opencode names its SQLite file after the project directory. The bundled engine
 * currently writes `opencode-.db`, while older sessions live in `opencode.db`.
 * Reading only the hard-coded one returned no rows for a live session, so the
 * ring fell back to a transcript estimate for the whole turn.
 */
function opencodeDbFiles() {
  const dir = path.dirname(OPENCODE_DB);
  try {
    return fs.readdirSync(dir)
      .filter((f) => /^opencode.*\.db$/.test(f))
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  } catch (_) {
    return [OPENCODE_DB];
  }
}

/** A free loopback port for the engine's HTTP side channel. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * The opencode user message a turn starts with: the first one created at or
 * after the turn began. `startedAt` is floored to seconds before the prompt is
 * sent, so the message can never predate it. A turn that failed before
 * reaching opencode resolves to the next turn's message, which is exactly the
 * right cut point when everything from this turn on is being dropped.
 */
function firstUserMessageFrom(messages, startedAtSec) {
  const from = Number(startedAtSec) * 1000;
  const users = messages
    .map((m) => (m && m.info) || m)
    .filter((i) => i && i.role === 'user' && i.time && Number(i.time.created) >= from)
    .sort((a, b) => Number(a.time.created) - Number(b.time.created));
  return users.length ? users[0] : null;
}


const now = () => Math.floor(Date.now() / 1000);
const rid = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;

function unifiedDiff(file, oldText, newText) {
  const a = oldText ? String(oldText).replace(/\n$/, '').split('\n') : [];
  const b = newText ? String(newText).replace(/\n$/, '').split('\n') : [];
  return [`--- ${oldText == null ? '/dev/null' : `a/${file}`}`, `+++ b/${file}`, `@@ -1,${a.length} +1,${b.length} @@`, ...a.map((l) => `-${l}`), ...b.map((l) => `+${l}`)].join('\n');
}

const contentText = (content) => (content || [])
  .map((c) => (c && c.type === 'content' && c.content && c.content.type === 'text' ? c.content.text : ''))
  .join('');

class ClaudeEngine extends EventEmitter {
  _idleLimitMs() {
    try {
      const s = this.deps && this.deps.settings ? this.deps.settings() : null;
      const sec = s && s.retry && s.retry.stallTimeoutSec;
      if (Number.isFinite(sec) && sec > 0) return Math.max(sec * 1000, 300000);
    } catch (_) {}
    return IDLE_LIMIT_MS;
  }
  /**
   * @param {{ app, resolveBinary: () => string|null, endpoint: () => Promise<{baseURL, apiKey}>, baseEnv: () => Promise<object>, settings: () => object, extraWritable: () => string[] }} deps
   */
  constructor(deps) {
    super();
    this.deps = deps;
    this.conns = new Map(); // key -> { conn, key, mode, sessions: Set }
    this.sessionConn = new Map(); // threadId -> conn entry
    this.state = new Map(); // threadId -> live turn state
    this.unsavedTurns = pendingTurns.loadPending(TURNS_DIR); // finished turns awaiting a history write
    this.historyWritten = pendingTurns.loadWritten(TURNS_DIR);
    this.freshThreads = new Set();
    this.memoryOnlyUnsaved = new Set();
    this._writer = deps.backgroundPersistence ? new TurnWriter() : null;
    this.requests = new Map(); // public request id -> { entry, rawId, threadId, options, toolCallId }
    this.watchdogs = new Map(); // threadId -> interval that closes a silent turn
    this._screenState = new Map(); // threadId -> { entry, mode } last screen note sent on this connection
    this._usageAt = new Map(); // threadId -> last mid-turn usage read (ms)
    this._usageBusy = new Set(); // threadIds with a usage read in flight
    this.threads = this._readStore();
    this._migrateHistoryMarkers();
    this.prompt = '';
  }

  // ---- persistence ---------------------------------------------------------------

  /**
   * Drop every cached connection so the next turn rebuilds the prompt from the
   * current settings. Called when the user edits their custom instructions: the
   * prompt is hashed into the connection key, but a running process would keep
   * the old one until it idled out.
   */
  invalidate() {
    // A busy process is left alone: killing it mid-turn would drop the reply the
    // user is waiting for. It exits on its own key change at the next attach.
    for (const [mode, entry] of [...this.conns.entries()]) {
      if (entry.busy) continue;
      entry.conn.kill();
      this.conns.delete(mode);
    }
    for (const [threadId, entry] of [...this.sessionConn.entries()]) {
      if (!this.conns.has(entry.mode)) this.sessionConn.delete(threadId);
    }
  }

  // ---- idle recycling ------------------------------------------------------------

  _armRecycle() {
    if (this._recycleTimer || this.quitting) return;
    this._recycleTimer = setInterval(() => this._sweepRecycle().catch(() => {}), RECYCLE_SWEEP_MS);
    if (this._recycleTimer.unref) this._recycleTimer.unref();
  }

  _disarmRecycle() {
    clearInterval(this._recycleTimer);
    this._recycleTimer = null;
  }

  /** True while the process is doing, or waiting on someone to decide, anything. */
  _inUse(entry) {
    if (entry.initializing || entry.busy > 0) return true;
    if (process.platform === 'win32' && (entry.conn.pending?.size || entry.permissionPolling)) return true;
    for (const st of this.state.values()) if (st.entry === entry) return true;
    for (const r of this.requests.values()) if (r.entry === entry) return true;
    return false;
  }

  /**
   * Is anything under the engine process that it did not start for itself? When
   * that cannot be told (no `ps` or unverifiable owner) keep the process.
   */
  _hasUserProcesses(entry) {
    const child = entry.conn?.child;
    if (process.platform === 'win32' && child?.spawnfile) {
      return require('./windows-idle.cjs').hasWindowsWork(child, { app: this.deps.app });
    }
    const pid = child?.pid;
    if (!pid || process.platform === 'win32') return Promise.resolve(true);
    return new Promise((resolve) => {
      execFile('ps', ['-axo', 'pid=,ppid=,command='], { maxBuffer: 8 * 1024 * 1024, timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(true);
        const kids = new Map();
        const command = new Map();
        for (const line of String(stdout).split('\n')) {
          const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (!m) continue;
          const child = Number(m[1]);
          const parent = Number(m[2]);
          command.set(child, m[3]);
          if (!kids.has(parent)) kids.set(parent, []);
          kids.get(parent).push(child);
        }
        const stack = [pid];
        while (stack.length) {
          for (const child of kids.get(stack.pop()) || []) {
            if (!OWN_CHILD_RE.test(command.get(child) || '')) return resolve(true);
            stack.push(child);
          }
        }
        resolve(false);
      });
    });
  }

  async _sweepRecycle() {
    if (!this.conns.size) {
      this._disarmRecycle();
      return;
    }
    for (const [mode, entry] of [...this.conns.entries()]) {
      const now = Date.now();
      if (this._inUse(entry)) {
        entry.touched = now;
        continue;
      }
      if (now - (entry.touched || 0) < RECYCLE_AFTER_MS) continue;
      const touched = entry.touched;
      const hasWork = await this._hasUserProcesses(entry);
      // Do not reset a new turn's idle clock with a stale probe result.
      if (this.conns.get(mode) !== entry || this._inUse(entry) || entry.touched !== touched) continue;
      if (hasWork) {
        // Look again in half a period, not on every sweep: `ps` is not free.
        entry.touched = now - RECYCLE_AFTER_MS / 2;
        continue;
      }
      if (Date.now() - (entry.touched || 0) < RECYCLE_AFTER_MS) continue;
      this.conns.delete(mode);
      for (const [threadId, e] of [...this.sessionConn.entries()]) if (e === entry) this.sessionConn.delete(threadId);
      entry.conn.kill();
    }
    if (!this.conns.size) this._disarmRecycle();
  }

  _readStore() {
    try {
      return JSON.parse(fs.readFileSync(STORE, 'utf-8'));
    } catch (_) {
      return [];
    }
  }

  _saveStore() {
    ensureDir(runtime.ENGINE_DIR);
    writeFileAtomic(STORE, JSON.stringify(this.threads, null, 2));
  }

  _migrateHistoryMarkers() {
    let changed = false;
    for (const t of this.threads || []) {
      if (!t || this.historyWritten.has(t.id)) continue;
      try {
        if (fs.statSync(turnsPath(t.id)).isFile()) { this.historyWritten.add(t.id); changed = true; }
      } catch (_) {}
    }
    if (changed) pendingTurns.saveWritten(TURNS_DIR, this.historyWritten);
  }

  _allowsMissingHistory(id) {
    // A conversation without a written-history marker may save its first
    // reply even after a restart. Once a file has been recorded, a missing one
    // is treated as lost history instead of being recreated from a new turn.
    return !this.historyWritten.has(id);
  }

  _markHistoryWritten(id) {
    this.freshThreads.delete(id);
    if (this.historyWritten.has(id)) return;
    this.historyWritten.add(id);
    pendingTurns.saveWritten(TURNS_DIR, this.historyWritten);
  }

  _unmarkHistoryWritten(id) {
    this.freshThreads.delete(id);
    if (!this.historyWritten.delete(id)) return;
    pendingTurns.saveWritten(TURNS_DIR, this.historyWritten);
  }

  _readTurnsStrict(id) {
    let raw;
    try { raw = fs.readFileSync(turnsPath(id), 'utf-8'); }
    catch (err) {
      if (err.code === 'ENOENT') {
        if (this._allowsMissingHistory(id)) return [];
        const missing = new Error(`Claude 历史文件不存在或无法访问：${id}`);
        missing.code = 'HISTORY_MISSING';
        throw missing;
      }
      throw err;
    }
    let data;
    try { data = JSON.parse(raw); }
    catch (err) {
      const corrupt = new Error(`Claude 历史记录损坏：${err.message}`);
      corrupt.code = 'HISTORY_CORRUPT';
      throw corrupt;
    }
    if (!Array.isArray(data)) {
      const wrong = new Error('Claude 历史记录根节点不是数组');
      wrong.code = 'HISTORY_FORMAT';
      throw wrong;
    }
    return data;
  }

  _turns(id, { strict = false } = {}) {
    const pending = this.unsavedTurns.get(id) || [];
    try {
      return pendingTurns.mergeTurns(this._readTurnsStrict(id), pending);
    } catch (err) {
      if (strict) throw err;
      return pendingTurns.mergeTurns([], pending);
    }
  }

  _saveTurns(id, turns) {
    ensureDir(TURNS_DIR);
    const data = pendingTurns.mergeTurns(turns, []);
    writeFileAtomic(turnsPath(id), JSON.stringify(data));
    this._markHistoryWritten(id);
    pendingTurns.forgetPending(TURNS_DIR, this.unsavedTurns, id);
    this.memoryOnlyUnsaved.delete(id);
    return data.length;
  }

  _rememberUnsaved(threadId, turn) {
    const persisted = pendingTurns.rememberPending(TURNS_DIR, this.unsavedTurns, threadId, turn);
    if (persisted) this.memoryOnlyUnsaved.delete(threadId);
    else this.memoryOnlyUnsaved.add(threadId);
    return persisted;
  }

  _forgetPending(threadId, ids = null) {
    pendingTurns.forgetPending(TURNS_DIR, this.unsavedTurns, threadId, ids);
    if (!this.unsavedTurns.has(threadId)) this.memoryOnlyUnsaved.delete(threadId);
  }

  _writerKey(id) { return `claude:${id}`; }

  async _waitPersist(id) {
    if (this._writer) await this._writer.waitFor(this._writerKey(id));
  }

  flushPersistence() { return this._writer ? this._writer.drain() : Promise.resolve(); }

  closePersistence() { return this._writer ? this._writer.close() : Promise.resolve(); }

  retryUnsavedHistory(threadId) {
    const ids = threadId == null ? [...this.unsavedTurns.keys()] : [threadId];
    let saved = true, remaining = 0;
    for (const id of ids) {
      if (!this.unsavedTurns.has(id)) continue;
      try {
        const merged = this._turns(id, { strict: true });
        this._saveTurns(id, merged);
        this._forgetPending(id);
        const t = this.thread(id);
        if (t) { t.updatedAt = now(); try { this._saveStore(); } catch (_) {} }
      } catch (err) {
        saved = false;
        remaining += (this.unsavedTurns.get(id) || []).length;
      }
    }
    return { saved, remaining };
  }

  /**
   * Exact token totals for one opencode session.
   *
   * ACP only reports context usage (`usage_update`), so the Claude channel used to
   * show no spend at all while DeepSeek showed real numbers. opencode records the
   * billed tokens of every assistant message in its own sqlite file; summing them
   * gives input / cache-write / cache-read / output for the whole session, which
   * is exactly what the provider meters. Best effort: without a sqlite3 binary
   * (Windows) this returns null and the UI keeps using the context figure.
   */
  _usageFor(sessionId) {
    // During quit the sqlite3 spawn would only delay shutdown; the turn is being
    // closed anyway and the next launch recomputes the totals from scratch.
    if (this.quitting) return null;
    if (!sessionId || missingSqlite()) return null;
    for (const db of opencodeDbFiles()) {
      let raw;
      try {
        raw = execFileSync('sqlite3', usageQuery(sessionId, db), { encoding: 'utf-8', timeout: 4000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      } catch (err) {
        if (missingSqlite(err)) return null;
        continue;
      }
      const usage = ClaudeEngine.parseUsageRows(raw);
      if (usage) return usage;
    }
    return null;
  }

  /**
   * Same as `_usageFor`, without blocking the main process. Used while a turn
   * is running and when the popover asks for a refresh: a long session's
   * message table is megabytes, and a synchronous read there freezes the UI.
   */
  _usageForAsync(sessionId) {
    if (this.quitting || !sessionId || missingSqlite()) return Promise.resolve(null);
    const files = opencodeDbFiles();
    return new Promise((resolve) => {
      const next = (i) => {
        if (i >= files.length) return resolve(null);
        execFile('sqlite3', usageQuery(sessionId, files[i]), { encoding: 'utf-8', timeout: 4000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out) => {
          if (err && missingSqlite(err)) return resolve(null);
          if (err) return next(i + 1);
          const usage = ClaudeEngine.parseUsageRows(out);
          if (usage) return resolve(usage);
          next(i + 1);
        });
      };
      next(0);
    });
  }

  /** ACP versions may collapse a provider's token-limit stop into end_turn. */
  _lastCompletionForAsync(sessionId, startedAt) {
    if (this.quitting || missingSqlite()) return Promise.resolve(null);
    const id = String(sessionId).replace(/'/g, "''");
    const since = Math.floor(Number(startedAt) / 1000) * 1000;
    if (!Number.isFinite(since)) return Promise.resolve(null);
    const query = `select json_object('finish',json_extract(data,'$.finish'),'output',json_extract(data,'$.tokens.output')) from message where session_id='${id}' and time_created>=${since} and json_extract(data,'$.role')='assistant' order by time_created desc,id desc limit 1`;
    const files = opencodeDbFiles();
    return new Promise((resolve) => {
      const next = (i) => {
        if (i >= files.length) return resolve(null);
        execFile('sqlite3', ['-readonly', '-cmd', '.timeout 2000', files[i], query], { encoding: 'utf-8', timeout: 4000, maxBuffer: 4096, windowsHide: true }, (err, out) => {
          if (err && missingSqlite(err)) return resolve(null);
          if (err) return next(i + 1);
          try {
            const value = JSON.parse(out.trim());
            if (value) return resolve(value);
          } catch (_) {}
          next(i + 1);
        });
      };
      next(0);
    });
  }

  /**
   * Push fresh usage mid-turn. opencode writes each assistant step's tokens to
   * sqlite as soon as that model call ends, but neither ACP's `usage_update` nor
   * `_finishTurn` fires until the whole prompt resolves — so a long agentic turn
   * left the ring on a transcript estimate ("170 / 950K") for its entire run.
   * Throttled: one read at most every few seconds, and never two in flight.
   */
  _refreshUsageSoon(threadId) {
    const now = Date.now();
    const last = this._usageAt.get(threadId) || 0;
    if (this._usageBusy.has(threadId) || now - last < USAGE_REFRESH_MS) return;
    this._usageBusy.add(threadId);
    this._usageAt.set(threadId, now);
    this._usageForAsync(threadId)
      .then((u) => { if (u) this._emitUsage(threadId, u); })
      .catch(() => {})
      .finally(() => this._usageBusy.delete(threadId));
  }

  /** Re-read usage now (popover opened). Resolves once the renderer has been told. */
  async _refreshUsageNow(threadId) {
    const u = await this._usageForAsync(threadId);
    if (u) {
      this._usageAt.set(threadId, Date.now());
      this._emitUsage(threadId, u);
    }
    return { refreshed: Boolean(u), context: u ? u.lastContext : null };
  }

  static parseUsageRows(raw) {
    const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let lastContext = 0;
    let seen = false;
    let cacheReported = false;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch (_) { continue; }
      if (!m || m.role !== 'assistant') continue;
      const t = m.tokens || {};
      const c = t.cache || {};
      const input = Number(t.input) || 0;
      const output = Number(t.output) || 0;
      const read = Number(c.read) || 0;
      const write = Number(c.write) || 0;
      // The CLI only carries cache counters when the provider returned them.
      const cacheFields = Boolean(c && typeof c === 'object' && ('read' in c || 'write' in c));
      sum.input += input;
      sum.output += output;
      sum.cacheRead += read;
      sum.cacheWrite += write;
      const ctx = input + read + write;
      // An aborted or empty message can carry zero counts; keep the last real one.
      // The report flag follows the newest real call, so switching to a provider
      // that stops returning cache fields is reflected immediately.
      if (ctx > 0) {
        lastContext = ctx;
        cacheReported = cacheFields;
      }
      seen = true;
    }
    if (!seen) return null;
    const total = sum.input + sum.output + sum.cacheRead + sum.cacheWrite;
    return { ...sum, total, lastContext, cacheReported };
  }

  /** Push exact usage to the renderer so the ring and the popover show real tokens. */
  _emitUsage(threadId, u = this._usageFor(threadId)) {
    if (!u) return null;
    const t = this.thread(threadId);
    this.emit('notification', 'thread/tokenUsage/updated', {
      threadId,
      tokenUsage: {
        total: { totalTokens: u.total, inputTokens: u.input + u.cacheRead + u.cacheWrite, cachedInputTokens: u.cacheRead },
        last: { inputTokens: u.lastContext, totalTokens: u.lastContext },
        cacheReported: u.cacheReported === true,
        modelContextWindow: (t && t.contextWindow) || null
      }
    });
    return u;
  }

  owns(threadId) {
    return this.threads.some((t) => t.id === threadId);
  }

  thread(id) {
    return this.threads.find((t) => t.id === id) || null;
  }

  // ---- processes -------------------------------------------------------------------

  async _connection(mode, developerInstructions, extraModel) {
    const bin = this.deps.resolveBinary();
    if (!bin) throw new Error('Claude 原生引擎尚未安装');
    if (!runtime.supports(mode)) throw new Error('当前系统暂不支持在受限权限下运行 Claude 原生引擎');
    const ep = await this.deps.endpoint();
    if (developerInstructions !== undefined) this.prompt = developerInstructions;
    const s = this.deps.settings();
    // Order matches the codex catalog: base prompt, per-conversation developer
    // instructions, then the user's standing instructions, then the reasoning
    // language last. Keeping the two engines in the same order means a persona
    // behaves identically whichever engine a conversation happens to run on.
    const shell = runtime.shellFor(this.deps.app, mode, this.deps.extraWritable());
    const rawScreenRules = screenRules.rules();
    const takeoverRules = screenRules.takeover();
    const deniedScreenRules = screenRules.denied();
    const threadRaw = this.prompt ? String(this.prompt) : '';
    // Only a conversation started with the screen grant gets the rules in its
    // system prompt; takeover adds its own discipline block. A denied
    // conversation keeps the short "do not call" note app.js put in
    // developerInstructions, and never the rules.
    const threadScreenAllowed = threadRaw.includes(rawScreenRules) && !threadRaw.includes(deniedScreenRules);
    const threadTakeover = threadRaw.includes(takeoverRules);
    const threadPrompt = threadRaw.split(rawScreenRules).join('').split(takeoverRules).join('').replace(/\n{3,}/g, '\n\n').trim();
    const screenPrompt = threadScreenAllowed
      ? [screenRules.text(s, undefined, process.platform), threadTakeover ? takeoverRules : ''].filter(Boolean).join('\n\n')
      : '';
    const prompt = [
      runtime.basePrompt(s, extraModel),
      require('../prompt-store.cjs').localSystemPrompt(s),
      OUTPUT_CHANNEL_RULES,
      runtime.windowsShellNote(shell),
      threadPrompt,
      userInstructionBlock(s.developerInstructions),
      screenPrompt,
      languageDirective(s)
    ].filter(Boolean).join('\n\n');
    // One entry per model, even when a thread still carries the old routing id
    // and the picker now uses the public one. Prefer the model being opened so
    // a renamed thread registers its public id, not the retired alias.
    const routing = require('../model-catalog.cjs').readOfferedModels();
    const offered = routing.map((row) => row.id);
    const models = [];
    for (const m of [extraModel, s.model, ...this.threads.map((t) => t.model), ...offered.filter((id) => /claude|anthropic/i.test(id))]) {
      if (!/claude|anthropic/i.test(m || '')) continue;
      if (!models.some((x) => sameModelId(x, m))) models.push(m);
    }
    // Skills the user switched on, plus the compatibility plugin that guards
    // irreversible commands and records the tool dialect the model actually uses.
    const skills = runtime.skillConfig(this.deps.app);
    runtime.installCompatPlugin(undefined, true, this.deps.app);
    const config = runtime.buildConfig({
      mode,
      baseURL: ep.baseURL,
      apiKey: ep.apiKey,
      models,
      prompt,
      shell,
      contextWindow: s.contextWindow,
      autoCompactPercent: s.autoCompactPercent,
      skills: skills.sources,
      skillDeny: skills.deny,
      multiAgent: s.multiAgent,
      customAgents: s.multiAgent === false ? [] : require('../custom-agents.cjs').allAgents(s, routing, { channel: 'claude' }),
      offered,
      subagentModel: s.subagentModel,
      subagentEffort: s.subagentEffort,
      cacheTtl: s.claudeCacheTtl || '5m'
    });
    const winSandbox = runtime.windowsSandbox(this.deps.app, mode, this.deps.extraWritable());
    const key = crypto.createHash('sha1').update(JSON.stringify({ mode, config, winSandbox, skillsSignature: skills.signature })).digest('hex');
    let existing = this.conns.get(mode);
    if (existing && existing.key === key && existing.conn.alive) {
      existing.touched = Date.now();
      return existing.ready;
    }

    // processEnv needs the app's resolved environment: it carries the login-shell
    // PATH plus the bundled office and native-tool directories.
    const env = runtime.processEnv(config, await this.deps.baseEnv(), undefined, s);
    if (ep.account) env.COCODE_CLAUDE_COST_SESSION = '1';
    else delete env.COCODE_CLAUDE_COST_SESSION;
    if (winSandbox) env.COCODE_WIN_SANDBOX = winSandbox;
    else delete env.COCODE_WIN_SANDBOX;
    // ACP has no revert and only forks at the end, but `opencode acp` also serves
    // opencode's HTTP API, which has both. Pin its port and lock it with a
    // per-process password so we can reach it and nothing else on the machine can.
    const http = { port: await freePort(), password: crypto.randomBytes(18).toString('hex') };
    // Another caller may have started the engine while we were reserving a
    // port. Never send session/new on a child that hasn't finished initialize.
    while ((existing = this.conns.get(mode)) && existing.conn.alive) {
      if (existing.key === key) return existing.ready;
      if (!existing.initializing) break;
      await existing.ready.catch(() => {});
    }
    if (this.quitting) throw new Error('Claude 引擎正在关闭');
    if (existing?.conn.alive && !existing.busy) existing.conn.kill();
    env.OPENCODE_SERVER_PASSWORD = http.password;
    env.OPENCODE_SERVER_USERNAME = 'opencode';
    const conn = new AcpConnection({ command: bin, args: ['acp', '--port', String(http.port)], cwd: process.cwd(), env });
    const entry = { conn, key, mode, sessions: new Set(), busy: 0, http, touched: Date.now(), initializing: true };
    conn.on('notification', (method, params) => this._onNotification(entry, method, params));
    conn.on('request', (id, method, params) => this._onRequest(entry, id, method, params));
    eventLog.log('engine', 'spawn', { pid: conn.child.pid, mode, replacing: Boolean(existing), replacedBusy: Boolean(existing && existing.busy) });
    conn.on('exit', (reason) => {
      clearInterval(entry.permissionPoll);
      eventLog.log('engine', 'exit', { pid: conn.child.pid, mode, reason, sessions: entry.sessions.size });
      if (this.conns.get(mode) === entry) this.conns.delete(mode);
      for (const [tid, e] of this.sessionConn) if (e === entry) this.sessionConn.delete(tid);
      for (const [tid, st] of this.state) if (st.entry === entry) this._finishTurn(tid, 'failed', { message: `Claude 引擎意外退出：${conn.stderrTail.trim().split('\n').slice(-2).join(' ') || '未知原因'}` });
    });
    this.conns.set(mode, entry);
    this._armRecycle();
    entry.ready = this._initialize(entry);
    return entry.ready;
  }

  async _initialize(entry) {
    const { conn, mode } = entry;
    const started = Date.now();
    let init;
    try {
      init = await conn.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60000);
      if (this.conns.get(mode) !== entry || !conn.alive) throw new Error('Claude 引擎启动已取消');
    } catch (err) {
      if (this.conns.get(mode) === entry) this.conns.delete(mode);
      if (conn.alive) conn.kill();
      const timedOut = err.code === 'ETIMEDOUT';
      eventLog.log('engine', 'initialize-failed', { durationMs: Date.now() - started, reason: timedOut ? 'timeout' : 'startup-failure' });
      if (timedOut) throw new Error('Claude 引擎启动超时，消息尚未发送。请重试以重新启动引擎。', { cause: err });
      throw err;
    } finally {
      entry.initializing = false;
    }
    // Remote (http) connectors are only sent to an agent that says it can reach them;
    // an unsupported entry would fail the whole session/new.
    const caps = (init && init.agentCapabilities && init.agentCapabilities.mcpCapabilities) || {};
    entry.mcpHttp = Boolean(caps.http);
    // ACP advertises SSE separately; sending an sse entry to an agent that only
    // lists `http` fails the whole session/new instead of one connector.
    entry.mcpSse = Boolean(caps.sse);
    return entry;
  }

  _beginPrompt(entry) {
    entry.busy++;
    if (entry.permissionPoll) return;
    // OpenCode ACP can omit permission events from task child sessions. Its
    // authenticated native API still lists them; bridge only verified children
    // of active CoCode turns, leaving the root ACP flow untouched.
    entry.permissionPoll = setInterval(() => {
      if (this.quitting || !entry.conn.alive || entry.permissionPolling || !entry.busy) return;
      entry.permissionPolling = true;
      this._pollChildApprovals(entry).catch((err) => {
        eventLog.log('approval', 'child-poll-failed', { mode: entry.mode, error: err.message });
      }).finally(() => { entry.permissionPolling = false; });
    }, 750);
    entry.permissionPoll.unref?.();
  }

  _endPrompt(entry) {
    entry.busy = Math.max(0, entry.busy - 1);
    if (entry.busy) return;
    clearInterval(entry.permissionPoll);
    entry.permissionPoll = null;
  }

  /** The user's connectors plus screen control, so Claude conversations see the same tools as codex ones. */
  _mcpServers(entry) {
    const sc = this.deps.screenServer && this.deps.screenServer();
    const extra = (this.deps.extraServers && this.deps.extraServers()) || [];
    const settings = (this.deps.settings && this.deps.settings()) || {};
    return mcpServers.acpList(settings, [sc, ...extra].filter(Boolean)).filter((m) => {
      if (m.type === 'http') return Boolean(entry && entry.mcpHttp);
      if (m.type === 'sse') return Boolean(entry && entry.mcpSse);
      return true;
    });
  }

  /** Make sure `threadId` is open in the process for `mode`. */
  async _attach(threadId, mode, developerInstructions) {
    const t = this.thread(threadId);
    const instructions = developerInstructions !== undefined ? developerInstructions : (t && t.developerInstructions) || '';
    const entry = await this._connection(mode, instructions, t && t.model);
    if (!entry.sessions.has(threadId)) {
      this.loading = this.loading || new Set();
      this.loading.add(threadId);
      try {
        await entry.conn.request('session/resume', { sessionId: threadId, cwd: t.cwd, mcpServers: this._mcpServers(entry) }, 60000)
          .catch(() => entry.conn.request('session/load', { sessionId: threadId, cwd: t.cwd, mcpServers: this._mcpServers(entry) }, 120000));
      } finally {
        this.loading.delete(threadId);
      }
      entry.sessions.add(threadId);
      // A resumed session comes back with opencode's stored options, not ours;
      // drop the cache so the next turn re-applies the level the user picked.
      t.appliedModel = null;
      t.appliedEffort = null;
    }
    this.sessionConn.set(threadId, entry);
    entry.touched = Date.now();
    return entry;
  }

  /**
   * Push one config option and report whether it stuck.
   *
   * These calls used to end in a bare `.catch(() => {})`: when the engine rejected
   * a value (or the session was not ready yet) the level silently stayed at
   * whatever opencode had, and the only trace was a `variant` in a sqlite row.
   */
  async _setOption(entry, threadId, configId, value, { quiet = false, timeoutMs = 20000 } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await entry.conn.request('session/set_config_option', { sessionId: threadId, configId, value }, timeoutMs);
        return true;
      } catch (err) {
        const message = String((err && err.message) || '');
        const permanent = /unknown model|model[_ ]?not|invalid model|不支持|不存在/i.test(message);
        // The engine may have just restarted and still be booting; one retry
        // covers the transient timeout without replaying a rejected model.
        if (attempt === 0 && !permanent && entry.conn && entry.conn.alive) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        // Never log the value or the engine's message: both can quote the
        // upstream model id. The user only needs to know what failed.
        if (!quiet) {
          console.warn(`[claude-engine] ${configId} 设置失败（${(err && err.code) || 'error'}）`);
          this.emit('notice', { message: configId === 'effort' ? '没能切换思考等级，这一轮未发送。' : '没能切换到所选模型，这一轮未发送。' });
        }
        return false;
      }
    }
    return false;
  }

  async _setOptions(entry, threadId, model, effort, { fallbackModel = null } = {}) {
    const t = this.thread(threadId);
    if (model && t.appliedModel !== model) {
      // After a process restart `appliedModel` is unknown; the conversation's
      // previous model is the best evidence of what the resumed session holds.
      const current = t.appliedModel || fallbackModel;
      // The same model can be stored under an old routing id and its public
      // display id. Renaming it is not a model switch: a rejected rename must
      // not block the turn, because the engine is already on that model.
      if (sameModelId(current, model)) {
        const renamed = await this._setOption(entry, threadId, 'model', `anthropic/${model}`, { quiet: true, timeoutMs: 5000 });
        t.appliedModel = model;
        // Only a successful rename resets opencode's effort to its default.
        if (renamed) t.appliedEffort = null;
      } else {
        // A rejected model used to be reported and then the turn went out
        // anyway, on whatever model opencode still had, and usually died there
        // with "OpenCode service failure". Stop before sending.
        if (!await this._setOption(entry, threadId, 'model', `anthropic/${model}`)) {
          throw new Error('没能切换到所选模型，未发送请求，以免用错误的模型继续消耗。');
        }
        t.appliedModel = model;
        // opencode resets the effort to the new model's default when the model
        // changes, so forget ours and re-send it below.
        t.appliedEffort = null;
      }
    }
    const e = forOpencode(effort);
    if (e && t.appliedEffort !== e) {
      if (!await this._setOption(entry, threadId, 'effort', e)) {
        throw new Error(`Claude 思考等级「${e}」设置失败，未发送请求，以免使用错误等级继续消耗。`);
      }
      t.appliedEffort = e;
    }
  }

  // ---- app-server dialect ------------------------------------------------------------

  async request(method, params = {}) {
    switch (method) {
      case 'thread/start': return this._threadStart(params);
      case 'turn/start': return this._turnStart(params);
      case 'turn/interrupt': {
        const st = this.state.get(params.threadId);
        if (!st) {
          const turn = params.turnId ? this._turns(params.threadId).find((t) => t.id === params.turnId) : null;
          // Compaction does not register a normal prompt state.
          if (!turn && params.turnId?.startsWith('compact-')) return {};
          return { inactive: true, turn: turn || null };
        }
        // A delayed stop for an old turn must not cancel its replacement.
        if (params.turnId && params.turnId !== st.turnId) return {};
        this._cancelAndClose(params.threadId, st, {
          status: 'interrupted',
          graceMs: CANCEL_GRACE_MS
        });
        return {};
      }
      case 'turn/steer': {
        const st = this.state.get(params.threadId);
        if (!st) throw new Error('没有正在运行的对话');
        const peer = params._cocodePeerMessage === true;
        if (peer && params.expectedTurnId !== st.turnId) throw new Error('当前回合已变化');
        const item = { type: 'userMessage', id: params.clientUserMessageId || rid('user'), content: params.input || [] };
        const record = () => {
          st.items.push(item);
          this.emit('notification', 'item/completed', { threadId: params.threadId, turnId: st.turnId, item });
        };
        if (!peer) record();
        // opencode accepts a second `session/prompt` while a turn is running and
        // folds it into the very next model call of that turn (verified against
        // 1.19.3 with a scripted provider: call #3 carried the steer text, and
        // both prompts resolved together when the turn ended). The old code held
        // the text until the turn finished — so "立刻引导" behaved like a queue —
        // and dropped it outright if that turn was interrupted.
        const prompt = this._promptFrom(params.input || []);
        if (!prompt.length) return {};
        st.steerPending = (st.steerPending || 0) + 1;
        const sent = st.entry.conn.request('session/prompt', { sessionId: params.threadId, prompt })
          .then((res) => {
            if (peer && (st.cancelled || res?.stopReason === 'cancelled')) throw new Error('同行消息未被处理');
            if (peer) record();
            return res;
          })
          .catch((err) => {
            if (peer) {
              this.emit('peerMessageFailed', { threadId: params.threadId, id: item.id });
              return;
            }
            // Delivery failed (engine restarted, session closed): fall back to
            // sending it as the next turn, so the message is never lost.
            console.warn('[claude-engine] steer delivery failed, queueing:', err.message);
            st.steer = (st.steer || []).concat(params.input || []);
          })
          .finally(() => { st.steerPending = Math.max(0, (st.steerPending || 1) - 1); });
        // A steer that lands just as the turn ends makes opencode run one more
        // loop for it. The turn must stay open until that loop answers too, or
        // its reply would arrive after the state is gone and be dropped.
        st.steerWait = Promise.all([st.steerWait, sent]);
        return {};
      }
      case 'thread/resume': {
        const t = this.thread(params.threadId);
        if (!t) throw new Error('会话不存在');
        // A restored/resumed thread has no live turn, so nothing ever pushed its
        // usage to the renderer — the ring then fell back to a transcript
        // estimate and showed a wrong number right after every restore. The
        // exact totals are one sqlite read away; push them on resume.
        if (process.platform === 'win32') this._refreshUsageSoon(params.threadId);
        else setImmediate(() => { try { this._emitUsage(params.threadId); } catch (_) {} });
        return { thread: this._public(t), cwd: t.cwd };
      }
      case 'thread/read': return { thread: this._public(this.thread(params.threadId)) };
      case 'thread/tokenUsage/refresh': return this._refreshUsageNow(params.threadId);
      case 'thread/turns/list': {
        const id = params.threadId;
        if (this._writer) await this._waitPersist(id);
        const file = turnsPath(id);
        const page = !this.unsavedTurns.has(id) && await readTurnPage(file, historyIndex(file), params);
        // A failed write can leave newer turns in memory, even during the read.
        if (this.unsavedTurns.has(id)) return { ...pageOf(this._turns(id), params), unsaved: true };
        return page || pageOf(this._turns(id), params);
      }
      case 'thread/list':
        return pageOfThreads(this.threads, params, (t) => this._public(t));
      case 'thread/name/set': {
        const t = this.thread(params.threadId);
        if (t) {
          t.name = params.name;
          this._saveStore();
          this.emit('notification', 'thread/name/updated', { threadId: t.id, threadName: params.name });
        }
        return {};
      }
      case 'thread/archive':
      case 'thread/unarchive': {
        const t = this.thread(params.threadId);
        if (t) {
          t.archived = method === 'thread/archive';
          this._saveStore();
          this.emit('notification', method === 'thread/archive' ? 'thread/archived' : 'thread/unarchived', { threadId: t.id });
        }
        return {};
      }
      case 'thread/fork': return this._fork(params);
      case 'thread/delete': return this._delete(params.threadId);
      case 'thread/revert': return this._revert(params);
      case 'thread/compact/start': return this._compact(params);
      case 'thread/unsubscribe': return {};
      default: throw new Error(`Claude 对话不支持 ${method}`);
    }
  }

  _public(t) {
    if (!t) return null;
    const { appliedModel, appliedEffort, developerInstructions, ...rest } = t;
    return { ...rest, modelProvider: 'cocode-claude', engine: 'claude', canRevert: true, status: { type: this.state.has(t.id) ? 'active' : 'idle' } };
  }

  async _threadStart(params) {
    const mode = params.sandbox === 'read-only' ? 'readOnly' : params.sandbox === 'danger-full-access' ? 'fullAccess' : 'default';
    const entry = await this._connection(mode, params.developerInstructions || '', params.model || '');
    const res = await entry.conn.request('session/new', { cwd: params.cwd, mcpServers: this._mcpServers(entry) }, 60000);
    const t = { id: res.sessionId, name: null, preview: '', cwd: params.cwd, model: params.model || '', developerInstructions: typeof params.developerInstructions === 'string' ? params.developerInstructions : '', createdAt: now(), updatedAt: now(), archived: false };
    this.threads.push(t);
    this.freshThreads.add(t.id);
    this._saveStore();
    entry.sessions.add(t.id);
    this.sessionConn.set(t.id, entry);
    await this._setOptions(entry, t.id, t.model, null);
    this.emit('notification', 'thread/started', { thread: this._public(t) });
    return { thread: this._public(t), cwd: t.cwd, model: t.model };
  }

  async _fork(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    await this._waitPersist(t.id);
    const turns = this._turns(t.id, { strict: true });
    const entry = await this._attach(t.id, MODE_BY_SANDBOX[params.sandbox] || MODE_BY_SANDBOX[SANDBOX_TYPE[params.sandbox]] || 'default');
    // Forking at the newest turn is what ACP does natively. Anything earlier
    // needs opencode's HTTP fork, which copies only the messages before a cut.
    const cut = params.lastTurnId ? turns.findIndex((x) => x.id === params.lastTurnId) : turns.length - 1;
    if (params.lastTurnId && cut < 0) throw new Error('找不到要分支的那一轮');
    let id;
    let kept = turns;
    if (cut === turns.length - 1) {
      const res = await entry.conn.request('session/fork', { sessionId: t.id, cwd: t.cwd, mcpServers: this._mcpServers(entry) }, 60000);
      id = res.sessionId;
    } else {
      kept = turns.slice(0, cut + 1);
      const next = turns[cut + 1];
      const msgs = await this._http(entry, 'GET', `/session/${encodeURIComponent(t.id)}/message`, t.cwd);
      const from = firstUserMessageFrom(msgs || [], next.startedAt);
      const res = await this._http(entry, 'POST', `/session/${encodeURIComponent(t.id)}/fork`, t.cwd, from ? { messageID: from.id } : {});
      id = res && res.id;
      if (!id) throw new Error('分支失败：引擎没有返回新会话');
      // The HTTP fork created the session behind ACP's back; open it there too.
      await entry.conn.request('session/load', { sessionId: id, cwd: t.cwd, mcpServers: this._mcpServers(entry) }, 120000);
    }
    const f = { ...t, id, name: null, createdAt: now(), updatedAt: now(), appliedModel: undefined, appliedEffort: undefined };
    this.threads.push(f);
    this._saveStore();
    this._saveTurns(f.id, kept);
    entry.sessions.add(f.id);
    this.sessionConn.set(f.id, entry);
    return { thread: this._public(f), cwd: f.cwd };
  }

  /**
   * Drop `beforeTurnId` and every turn after it, in opencode as well as here,
   * so the edited message is sent into a conversation that never saw the
   * original. Files the agent changed are left as they are (same as codex).
   */
  async _revert(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    if (this.state.has(t.id)) throw new Error('请先停止当前任务，再编辑消息');
    await this._waitPersist(t.id);
    const turns = this._turns(t.id, { strict: true });
    const idx = turns.findIndex((x) => x.id === params.beforeTurnId);
    if (idx < 0) throw new Error('找不到要编辑的那一轮');
    const entry = await this._attach(t.id, 'default');
    const base = `/session/${encodeURIComponent(t.id)}/message`;
    const msgs = (await this._http(entry, 'GET', base, t.cwd)) || [];
    const from = firstUserMessageFrom(msgs, turns[idx].startedAt);
    if (from) {
      const doomed = msgs
        .map((m) => (m && m.info) || m)
        .filter((i) => i && i.time && Number(i.time.created) >= Number(from.time.created))
        .sort((a, b) => Number(b.time.created) - Number(a.time.created));
      for (const m of doomed) await this._http(entry, 'DELETE', `${base}/${encodeURIComponent(m.id)}`, t.cwd);
    }
    this._saveTurns(t.id, turns.slice(0, idx));
    t.updatedAt = now();
    this._saveStore();
    // The context just shrank; push the new figure instead of the stale one.
    this._usageForAsync(t.id).then((u) => { if (u) this._emitUsage(t.id, u); }).catch(() => {});
    return {};
  }

  /** Call opencode's HTTP API on the engine process that holds the session. */
  /**
   * "立即压缩": opencode's own summarize (the same routine as its auto-compaction),
   * shown as a compaction divider exactly like a codex thread's.
   */
  async _compact(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    if (this.state.has(t.id)) throw new Error('当前任务结束后才能压缩');
    await this._waitPersist(t.id);
    const entry = this.sessionConn.get(t.id) || await this._attach(t.id, 'default');
    const startedAt = Date.now();
    const turnId = `compact-${startedAt.toString(36)}`;
    const item = { type: 'contextCompaction', id: `${turnId}:item` };
    this.emit('notification', 'turn/started', { threadId: t.id, turn: { id: turnId, status: 'inProgress', items: [], startedAt: Math.floor(startedAt / 1000) } });
    this.emit('notification', 'item/started', { threadId: t.id, turnId, item });
    let error = null;
    try {
      // Summarizing is a model call over the whole conversation: allow minutes, not 30 s.
      await this._http(entry, 'POST', `/session/${encodeURIComponent(t.id)}/summarize`, t.cwd, { providerID: 'anthropic', modelID: t.model, auto: false }, 10 * 60 * 1000);
    } catch (err) {
      error = { message: `压缩失败：${err.message}` };
    }
    if (!error) t.projectContextSent = false;
    const turn = {
      id: turnId, status: error ? 'failed' : 'completed', items: [item],
      startedAt: Math.floor(startedAt / 1000), completedAt: now(), durationMs: Date.now() - startedAt, error, usage: null
    };
    const remember = this._rememberFinishedTurn(t.id, turn);
    const finish = () => {
      this.emit('notification', 'item/completed', { threadId: t.id, turnId, item });
      const historySaved = !this.unsavedTurns.has(t.id);
      this.emit('notification', 'turn/completed', { threadId: t.id, turn, historySaved });
      if (!historySaved) this.emit('notice', { threadId: t.id, turnId, kind: 'history', message: '压缩结果尚未保存到历史文件；已保留待写记录，原会话文件未被覆盖。' });
      // The context just shrank; re-read it so the ring drops right away.
      this._refreshUsageNow(t.id).catch(() => {});
    };
    if (remember && typeof remember.then === 'function') await remember.then(finish, finish);
    else finish();
    if (error) throw new Error(error.message);
    return {};
  }

  async _http(entry, method, route, directory, body, timeoutMs = 30000) {
    if (!entry || !entry.http) throw new Error('Claude 引擎需要重启后才能使用此功能');
    const url = `http://127.0.0.1:${entry.http.port}${route}?directory=${encodeURIComponent(directory || '')}`;
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${entry.http.password}`).toString('base64')}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`引擎返回 ${res.status}${text ? `：${text.slice(0, 160)}` : ''}`);
    try { return text ? JSON.parse(text) : null; } catch (_) { return null; }
  }

  /** App-server input items → ACP prompt blocks. */
  _promptFrom(input) {
    const prompt = [];
    for (const c of input) {
      if (c.type === 'text') {
        let text = String(c.text || '');
        // opencode reads a leading "/" as a slash command and returns an empty
        // turn without calling the model (confirmed 2026-11-04 with a pasted
        // absolute path). CoCode has no slash-command surface, so keep every
        // leading-slash prompt as text. The zero-width space is invisible.
        if (text.startsWith('/')) text = `\u200B${text}`;
        prompt.push({ type: 'text', text });
      }
      else if (c.type === 'localImage') {
        try {
          const ext = path.extname(c.path).slice(1).toLowerCase().replace('jpg', 'jpeg');
          prompt.push({ type: 'image', mimeType: `image/${ext}`, data: fs.readFileSync(c.path).toString('base64') });
        } catch (_) {}
      }
    }
    return prompt;
  }

  async _turnStart(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    await this._waitPersist(t.id);
    const live = this.state.get(t.id);
    if (live) {
      if (params._cocodePeerMessage) throw new Error('上一轮还在运行');
      // A turn whose promise is still pending but which stopped producing events
      // is dead — the agent will never answer it. Close it instead of locking the
      // conversation out with "上一轮还在运行" for the rest of the session.
      const silent = Date.now() - (live.lastEvent || live.startedAt);
      if (silent < this._idleLimitMs()) throw new Error('上一轮还在运行');
      const entry = this.sessionConn.get(t.id);
      if (entry && entry.conn && entry.conn.alive) {
        try { entry.conn.notify('session/cancel', { sessionId: t.id }); } catch (_) {}
      }
      this._finishTurn(t.id, 'interrupted');
      this._killThreadConn(t.id);
    }
    const mode = MODE_BY_SANDBOX[params.sandboxPolicy && params.sandboxPolicy.type] || 'default';
    // Adopt the model before opening the process: the opencode config is a
    // snapshot, so a model that is not in `models` cannot be selected from it.
    const previousModel = t.model;
    const model = params.model || t.model;
    if (model && model !== t.model) t.model = model;
    const phase = { startedAt: Date.now(), freshProcess: !this.conns.get(mode), resumed: !(this.conns.get(mode) && this.conns.get(mode).sessions.has(t.id)) };
    let entry = await this._attach(t.id, mode);
    phase.attachMs = Date.now() - phase.startedAt;
    const effort = forOpencode(params.effort || t.requestedEffort || t.appliedEffort || this.deps.settings()?.reasoningEffort) || 'medium';
    try {
      await this._setOptions(entry, t.id, model, effort, { fallbackModel: previousModel });
    } catch (err) {
      // A process that died between resume and the option call is rebuilt once;
      // an invalid model on a live process is a real failure and is not retried.
      if (entry.conn && entry.conn.alive) {
        t.model = previousModel;
        throw err;
      }
      entry = await this._attach(t.id, mode);
      try {
        await this._setOptions(entry, t.id, model, effort, { fallbackModel: previousModel });
      } catch (again) {
        t.model = previousModel;
        throw again;
      }
    }
    if (!entry.conn || !entry.conn.alive) {
      t.model = previousModel;
      throw new Error('Claude 引擎已退出，请重试。');
    }
    t.requestedEffort = effort;
    const prepMs = Date.now() - phase.startedAt;
    // A message that takes a minute to leave is invisible afterwards: the model
    // sees it arrive on time. Record where the time went before the prompt is sent.
    eventLog.log('turn', 'start', {
      thread: t.id, model, mode, effort, freshProcess: phase.freshProcess, resumedSession: phase.resumed,
      attachMs: phase.attachMs, optionsMs: prepMs - phase.attachMs, prepMs
    });

    const turnId = rid('turn');
    const prompt = this._promptFrom(params.input || []);
    // Screen control is granted per conversation in three states. The system
    // prompt is fixed when the connection opens, so a switch mid-conversation
    // is delivered as a short context block ahead of the user's message; the
    // visible bubble still shows only params.input. Each connection starts from
    // what its system prompt says (thread developerInstructions), then tracks
    // what it was told.
    const screenTurn = screenRules.turnState(params);
    if (screenTurn !== null) {
      const threadText = typeof t.developerInstructions === 'string' ? t.developerInstructions : '';
      const threadMode = threadText.includes(screenRules.takeover())
        ? 'takeover'
        : threadText.includes(screenRules.rules()) ? 'window' : 'off';
      const states = this._screenState || (this._screenState = new Map());
      const seen = states.get(t.id);
      const previous = seen && seen.entry === entry ? seen.mode : threadMode;
      if (screenTurn !== previous) {
        const text = screenTurn === 'takeover'
          ? [screenRules.rules(), screenRules.takeover()].join('\n\n')
          : screenTurn === 'window' ? screenRules.rules() : screenRules.denied();
        prompt.unshift({ type: 'text', text: `<screen_control>\n${text}\n</screen_control>` });
      }
      states.set(t.id, { entry, mode: screenTurn });
    }
    // The project's AGENTS.md / CLAUDE.md, once per session (and again after a
    // compaction, which may summarise it away). The user's message bubble shows
    // only what they typed.
    if (!t.projectContextSent) {
      const project = runtime.projectInstructions(t.cwd);
      if (project) prompt.unshift({ type: 'text', text: project });
      t.projectContextSent = true;
    }
    const userItem = params._noUserItem ? null : require('../memory-transport.cjs').publicView({ type: 'userMessage', id: params.clientUserMessageId || rid('user'), content: params.input || [] });
    const st = { entry, turnId, model, items: userItem ? [userItem] : [], open: new Map(), current: null, startedAt: Date.now(), lastEvent: Date.now(), cancelled: false, steer: null, activeEffort: effort, reasoningSince: 0, budget: new ToolBudget() };
    // Context blocks CoCode puts before the user's words are not the conversation's title.
    const typed = (userItem?.content || []).filter((c) => c.type === 'text').map((c) => String(c.text || '')).join('\n')
      .replace(/<(previous_conversation|plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g, '').trim();
    if (!t.preview && typed) t.preview = typed.slice(0, 200);
    t.updatedAt = now();
    this._saveStore();
    this.state.set(t.id, st);
    this._armWatchdog(t.id, st);
    this._beginPrompt(entry);

    this.emit('notification', 'turn/started', { threadId: t.id, turn: { id: turnId, model, status: 'inProgress', items: [], startedAt: now() } });
    this.emit('notification', 'thread/status/changed', { threadId: t.id, status: { type: 'active' } });
    if (userItem) this.emit('notification', 'item/completed', { threadId: t.id, turnId, item: userItem });

    // At most one additional call: an empty-response retry or an announced,
    // lower-effort recovery, never a raw replay of expensive reasoning.
    const attempt = (n, attemptPrompt = prompt) => {
      st.attemptStarted = Date.now();
      st.settling = false;
      return entry.conn.request('session/prompt', { sessionId: t.id, prompt: attemptPrompt })
      // Steers sent during the turn share its lifetime (see turn/steer).
      .then(async (res) => {
        while (st.steerPending && !st.cancelled) await st.steerWait;
        return res;
      })
      .then(async (res) => {
        if (this.state.get(t.id) !== st) return;
        if (st.cancelled) return this._finishTurn(t.id, 'interrupted');
        st.settling = true;
        clearTimeout(st.reasoningCancelTimer);
        const cancelled = res && res.stopReason === 'cancelled';
        if (cancelled && !st.reasoningTimedOut) return this._finishTurn(t.id, 'interrupted');
        const stopReason = res && res.stopReason;
        const completion = ['max_tokens', 'length', 'max_output_tokens'].includes(stopReason)
          ? { finish: stopReason }
          : await this._lastCompletionForAsync(t.id, st.attemptStarted);
        if (this.state.get(t.id) !== st) return;
        if (st.cancelled) return this._finishTurn(t.id, 'interrupted');
        const onlyReasoning = !this._hasContent(st) && st.items.some((i) => i.type === 'reasoning' && (i.summary || []).some((s) => String(s).trim()));
        // The turn did real work and its last step was thinking alone: the model
        // stopped without another tool call or a word to the user. Measured
        // 2026-10-30: after 53 steps and a 760k-token context, a Claude turn
        // ended on a bare thought and was filed as "completed", so the user just
        // saw the agent go quiet. `onlyReasoning` above only looks at the whole
        // turn, so this slipped through. A length, turn-limit or refusal stop is
        // reported as what it is further down, not retried here.
        const lengthStop = ['max_tokens', 'length', 'max_output_tokens'].includes(completion?.finish);
        // The provider's own content filter blocked the reply: zero output, finish
        // reason `content-filter`, and a bare thought left behind. Measured
        // 2026-10-30: both "the agent just stopped" cases in one long conversation
        // were this, filed as a normal ending. It is neither retried (the same
        // context would be blocked again) nor passed off as completion.
        const filtered = completion?.finish === 'content-filter';
        const bareTail = !onlyReasoning && !lengthStop && !filtered && !st.reasoningTimedOut && !cancelled
          && !['max_turn_requests', 'refusal'].includes(stopReason) && this._endsOnBareReasoning(st);
        // A different prompt and a confirmed lower effort, once only. Never
        // replay a turn that has performed work, or silently keep the old level.
        if (!filtered && (onlyReasoning || bareTail) && n === 0 && stopReason !== 'max_turn_requests' && (bareTail || st.activeEffort !== 'low') && this.deps.settings()?.retry?.reasoningRecovery !== false) {
          st.recovering = true;
          this.emit('notice', {
            threadId: t.id,
            message: bareTail
              ? '模型在最后一步只给出了思考，没有继续执行或回复；已自动让它接着做一次。本轮临时使用 low，下轮恢复原选等级，不重放已执行的工具。'
              : '检测到持续思考但没有正文或工具执行；正在尝试一次低思考恢复。本轮临时使用 low，下轮恢复原选等级，不重放已执行的工具。'
          });
          // Already at low there is nothing to confirm, and nothing was asked of it.
          const applied = st.activeEffort === 'low' ? true : await this._setOption(entry, t.id, 'effort', 'low');
          st.recovering = false;
          if (!applied) {
            return this._finishTurn(t.id, 'failed', { code: 'effort_control_failed', message: '无法确认低思考等级已生效，已停止自动恢复，未发送重复请求。' });
          }
          if (this.state.get(t.id) !== st || st.cancelled) return;
          st.recovery = { kind: 'reasoning', from: effort, to: 'low', attempts: 1 };
          st.activeEffort = 'low';
          t.appliedEffort = 'low';
          for (const item of [...st.open.values()]) this._complete(t.id, st, item);
          st.current = null;
          st.textPrefix = 'recovery1:';
          st.reasoningSince = 0;
          st.reasoningTimedOut = false;
          st.lastEvent = Date.now();
          return attempt(1, [{ type: 'text', text: RECOVERY_PROMPT }]);
        }
        if (st.reasoningTimedOut) {
          return this._finishTurn(t.id, 'failed', { code: 'reasoning_no_progress', message: '模型持续思考但没有实际进展，已中断并保留记录；不再自动恢复，请拆分任务或换模型。' });
        }
        if (filtered) {
          return this._finishTurn(t.id, 'failed', {
            code: 'content_filtered',
            message: '这一步的回复被模型服务商的内容过滤拦截了（不是 CoCode 出的问题），没有产生任何输出。之前的记录都已保留。可以换个说法发「继续」；如果反复被拦，建议新开一个对话，或换一个模型继续。'
          });
        }
        if (['max_tokens', 'length', 'max_output_tokens'].includes(completion?.finish)) {
          return this._finishTurn(t.id, 'failed', {
            code: 'output_limit',
            message: `模型达到单次输出上限${completion.output ? `（${completion.output} token）` : ''}，响应被截断，任务未完成。已保留收到的内容，不再自动重试；请降低思考等级或拆分任务后再继续。`
          });
        }
        if (stopReason === 'max_turn_requests') {
          return this._finishTurn(t.id, 'failed', { code: 'turn_limit', message: '模型达到本轮请求次数上限，任务未完成。已保留收到的内容。' });
        }
        if (onlyReasoning) {
          return this._finishTurn(t.id, 'failed', {
            code: 'reasoning_only',
            message: '模型只返回了思考，没有正文或工具执行，任务未完成。已保留思考记录，不再自动重试；请降低思考等级或换一个模型。'
          });
        }
        if (bareTail) {
          // Already given one nudge (or recovery is off): say so, never end in silence.
          return this._finishTurn(t.id, 'failed', {
            code: 'reasoning_tail',
            message: '模型在最后一步只返回了思考，没有继续执行或回复。已保留之前的全部记录；发送「继续」就能接着做。'
          });
        }
        if (!cancelled && n === 0 && !this._hasContent(st)) {
          // The ACP session can be created but never carry a prompt (seen
          // 2026-11-04: session/new succeeded, session/prompt returned an empty
          // turn and opencode's own log had no model call). Rebuild the
          // connection before the one retry instead of resending into a dead one.
          console.warn('[claude-engine] empty answer from provider, rebuilding the session once');
          for (const item of st.items) if (item.type === 'reasoning') this._complete(t.id, st, item, 'completed');
          st.items = st.items.filter((i) => i.type === 'userMessage');
          st.open.clear();
          st.current = null;
          try {
            this._killThreadConn(t.id);
            const next = await this._attach(t.id, mode);
            if (entry !== next) {
              this._endPrompt(entry);
              entry = next;
              this._beginPrompt(entry);
            }
            st.entry = entry;
            await this._setOptions(entry, t.id, model, effort, { fallbackModel: previousModel });
          } catch (err) {
            return this._finishTurn(t.id, 'failed', { code: 'engine_reconnect_failed', message: `Claude 引擎重连失败：${err.message}` });
          }
          return attempt(1);
        }
        return this._finishTurn(t.id, cancelled ? 'interrupted' : 'completed');
      })
      .catch((err) => {
        if (this.state.get(t.id) !== st) return;
        const acp = safeAcpDiagnostic({ code: err.code, service: err.data?.service, errorName: err.data?.errorName });
        this._finishTurn(t.id, st.cancelled ? 'interrupted' : 'failed', { message: err.message, ...(acp ? { acp } : {}) });
      });
    };
    attempt(0).finally(() => this._endPrompt(entry));
    return { turn: { id: turnId, status: 'inProgress', items: [] } };
  }

  /**
   * True when the turn ends on thinking alone straight after tool work — the
   * model went quiet instead of carrying on or answering. A reply followed by
   * thought is fine, and a turn with no work at all is the `onlyReasoning` case.
   */
  _endsOnBareReasoning(st) {
    const items = st.items || [];
    if (!items.length || items[items.length - 1].type !== 'reasoning') return false;
    for (let i = items.length - 2; i >= 0; i--) {
      const it = items[i];
      if (it.type === 'reasoning') continue;
      return it.type !== 'agentMessage' && it.type !== 'userMessage';
    }
    return false;
  }

  /** True when the turn produced something the user can actually read or see. */
  _hasContent(st) {
    return st.items.some((i) => {
      if (i.type === 'agentMessage') return String(i.text || '').trim().length > 0;
      // Thinking alone is not task completion and must not become an answer.
      if (i.type === 'reasoning' || i.type === 'userMessage') return false;
      return true;
    });
  }

  _finishTurn(threadId, status, error) {
    const st = this.state.get(threadId);
    if (!st) return;
    clearTimeout(st.reasoningCancelTimer);
    clearTimeout(st.cancelTimer);
    this._clearWatchdog(threadId);
    eventLog.log('turn', 'finish', { thread: threadId, status, durationMs: Date.now() - st.startedAt, error: error && (error.code || error.message) });
    this._denyPending(threadId);
    this.state.delete(threadId);
    for (const item of st.open.values()) this._complete(threadId, st, item, status === 'completed' ? 'completed' : 'interrupted');
    if (status === 'completed' && !error) {
      const visible = st.items.some((i) => i.type === 'agentMessage' && String(i.text || '').trim());
      const worked = st.items.some((i) => i.type !== 'userMessage' && i.type !== 'agentMessage' && i.type !== 'reasoning');
      if (!visible && !worked) {
        status = 'failed';
        error = { code: 'empty_response', message: '模型没有返回正文或工具执行，任务未完成。请重试，或换一个模型。' };
      }
    }
    const usage = this._usageFor(threadId);
    const turn = { id: st.turnId, model: st.model || null, status, items: st.items, startedAt: Math.floor(st.startedAt / 1000), completedAt: now(), durationMs: Date.now() - st.startedAt, error: error || null, usage: usage || null, recovery: st.recovery || null };
    const remember = this._rememberFinishedTurn(threadId, turn);
    const t = this.thread(threadId);
    if (t) {
      t.updatedAt = now();
      try { this._saveStore(); }
      catch (err) { this._logFinishFailure(threadId, st.turnId, 'thread-index', err); }
    }
    if ([...this.requests.values()].some((r) => r.parentThreadId === threadId)) this._denyPending(threadId);
    for (const [pid, r] of this.requests) if (r.threadId === threadId) this.requests.delete(pid);
    const queued = status === 'completed' && st.steer && st.steer.length ? st.steer : null;
    const emitDone = (historySaved) => {
      if (usage) this._emitUsage(threadId, usage);
      this.emit('notification', 'turn/completed', { threadId, turn, historySaved });
      if (!historySaved) {
        const memoryOnly = this.memoryOnlyUnsaved.has(threadId);
        this.emit('notice', { threadId, turnId: turn.id, kind: 'history', message: memoryOnly
          ? '这一轮的回复尚未保存到历史文件，且连待写记录也无法落盘：目前仅保留在内存中，请先导出或释放磁盘空间后重试。'
          : '这一轮的回复尚未保存到历史文件。已保留在内存和待写记录中，文件恢复后重试即可保存。' });
      }
      this.emit('notification', 'thread/status/changed', { threadId, status: { type: 'idle' } });
      if (queued) {
        setImmediate(() => {
          this._turnStart({ threadId, input: queued, _noUserItem: true })
            .catch((err) => console.error('[claude-engine] queued message failed:', err.message));
        });
      }
    };
    if (remember && typeof remember.then === 'function') {
      remember.then((result) => {
        try { emitDone(Boolean(result && result.saved)); }
        catch (err) { console.warn('[claude-engine] completion after history write failed:', err.message); }
      }, () => emitDone(false));
      return;
    }
    emitDone(!this.unsavedTurns.has(threadId));
  }

  _rememberFinishedTurn(threadId, turn) {
    if (this._writer) {
      const allowMissing = this._allowsMissingHistory(threadId);
      const pending = (this.unsavedTurns.get(threadId) || []).slice();
      const ids = [...new Set([...pending.map((x) => x.id), turn.id])];
      this.unsavedTurns.set(threadId, pendingTurns.mergeTurns(pending, [turn]));
      return this._writer.appendTurn({ key: this._writerKey(threadId), file: turnsPath(threadId), engine: 'claude', turn, pending, allowMissing })
        .then(() => { this._forgetPending(threadId, ids); this._markHistoryWritten(threadId); return { saved: true }; },
          (err) => { this._rememberUnsaved(threadId, turn); this._logFinishFailure(threadId, turn.id, 'history', err); return { saved: false, error: err }; });
    }
    try {
      const turns = this._turns(threadId, { strict: true });
      this._saveTurns(threadId, [...turns, turn]);
    } catch (err) {
      this._rememberUnsaved(threadId, turn);
      this._logFinishFailure(threadId, turn.id, 'history', err);
    }
  }

  _logFinishFailure(threadId, turnId, stage, err) {
    eventLog.log('turn', 'persistence-failed', { thread: threadId, turn: turnId, stage, code: err.code || 'unknown' });
    console.warn(`[claude-engine] could not save ${stage} for ${turnId}: ${err.code || 'unknown'}`);
  }

  // ---- liveness --------------------------------------------------------------------

  /**
   * Per-turn deadline. Every ACP event pushes it out; a turn with nothing
   * outstanding that stays silent past IDLE_LIMIT_MS is dead, so it is closed
   * with a readable error instead of leaving the UI spinning.
   */
  _armWatchdog(threadId, st) {
    this._clearWatchdog(threadId);
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      // A tick that lands far behind schedule means the process was frozen
      // (VM suspend, laptop sleep), not that the model went quiet. That gap
      // must not eat the stall budget: restart the idle clock on resume so a
      // healthy turn is not killed on the first tick after wake.
      if (now - lastTick > WATCH_TICK_MS * 4) {
        st.lastEvent = now;
        lastTick = now;
        return;
      }
      lastTick = now;
      if (this.state.get(threadId) !== st) { this._clearWatchdog(threadId); return; }
      if (st.reasoningTimedOut || st.recovering || st.settling) return; // cancellation/configuration have their own deadlines
      // A running tool or an approval waiting on the user is legitimate silence.
      if (this._hasRunningTool(st) || this._hasPendingApproval(threadId)) {
        st.reasoningSince = 0;
        st.lastEvent = now;
        return;
      }
      const limit = this._idleLimitMs();
      const silent = now - (st.lastEvent || st.startedAt);
      if (silent < limit) return;
      eventLog.log('turn', 'idle-timeout', { thread: threadId, silentMs: silent, openItems: st.open.size, pendingApprovals: this._hasPendingApproval(threadId) });
      const entry = this.sessionConn.get(threadId);
      if (entry && entry.conn && entry.conn.alive) {
        try { entry.conn.notify('session/cancel', { sessionId: threadId }); } catch (_) {}
      }
      this._finishTurn(threadId, 'failed', {
        message: `Claude 引擎 ${Math.round(silent / 1000)} 秒没有任何输出，已自动中断。可以重试，或换一个模型。`
      });
      this._killThreadConn(threadId);
    }, WATCH_TICK_MS);
    timer.unref?.();
    this.watchdogs.set(threadId, timer);
  }

  _clearWatchdog(threadId) {
    const t = this.watchdogs.get(threadId);
    if (t) clearInterval(t);
    this.watchdogs.delete(threadId);
  }

  _hasRunningTool(st) {
    for (const item of st.open.values()) {
      if (item.type === 'commandExecution' || item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') return true;
    }
    return false;
  }

  _hasPendingApproval(threadId) {
    for (const r of this.requests.values()) if (r.threadId === threadId || r.parentThreadId === threadId) return true;
    return false;
  }

  /** Answer every open approval for `threadId` with "cancelled". */
  _denyPending(threadId) {
    for (const [publicId, r] of [...this.requests.entries()]) {
      if (r.threadId !== threadId && r.parentThreadId !== threadId) continue;
      eventLog.log('approval', 'denied-by-turn-end', { id: publicId, thread: threadId });
      this.requests.delete(publicId);
      if (r.httpPermission) {
        this._http(r.entry, 'POST', `/permission/${encodeURIComponent(r.httpPermission)}/reply`, r.directory, { reply: 'reject' }, 3000).catch(() => {});
      } else {
        try { r.entry.conn.respond(r.rawId, { outcome: { outcome: 'cancelled' } }); } catch (_) {}
      }
      this.emit('notification', 'serverRequest/resolved', { threadId, requestId: String(publicId) });
    }
  }

  /**
   * Remove a conversation from CoCode: our thread list and translated turns.
   * A running turn is stopped first so nothing writes the files back. opencode's
   * own session row is left alone — ACP has no delete, and a stray row in its
   * sqlite is invisible to the user once the thread is gone from our list.
   */
  async _delete(threadId) {
    const t = this.thread(threadId);
    if (!t) return {};
    await this._waitPersist(threadId);
    if (this.state.has(threadId)) {
      this._denyPending(threadId);
      const entry = this.sessionConn.get(threadId);
      if (entry) { try { entry.conn.notify('session/cancel', { sessionId: threadId }); } catch (_) {} }
      this.state.delete(threadId);
      this._clearWatchdog(threadId);
    }
    this._killThreadConn(threadId);
    for (const [pid, r] of this.requests) if (r.threadId === threadId) this.requests.delete(pid);
    this.threads = this.threads.filter((x) => x.id !== threadId);
    this._saveStore();
    try { fs.rmSync(path.join(TURNS_DIR, `${threadId.replace(/[^\w-]/g, '')}.json`), { force: true }); } catch (_) {}
    this._forgetPending(threadId);
    this._unmarkHistoryWritten(threadId);
    this._usageAt.delete(threadId);
    this.emit('notification', 'thread/deleted', { threadId });
    return {};
  }

  /** Recycle the ACP process behind `threadId`, unless other threads share it. */
  _killThreadConn(threadId) {
    this._screenState?.delete(threadId);
    const entry = this.sessionConn.get(threadId);
    this.sessionConn.delete(threadId);
    if (!entry) return;
    const shared = [...this.sessionConn.values()].some((e) => e === entry);
    if (shared) return;
    entry.conn.kill();
    for (const [mode, e] of [...this.conns.entries()]) if (e === entry) this.conns.delete(mode);
  }

  // ---- ACP → app-server translation -------------------------------------------------

  _emitItem(kind, threadId, st, item) {
    this.emit('notification', kind, { threadId, turnId: st.turnId, item });
  }

  _start(threadId, st, key, item) {
    st.open.set(key, item);
    st.items.push(item);
    this._emitItem('item/started', threadId, st, item);
    return item;
  }

  _complete(threadId, st, item, status) {
    for (const [k, v] of st.open) if (v === item) st.open.delete(k);
    if (item.status === 'inProgress' || item.status === undefined) item.status = status || 'completed';
    this._emitItem('item/completed', threadId, st, item);
  }

  /** Text streams: a new message or thought closes the one before it. */
  _textItem(threadId, st, kind, messageId) {
    let key = `${kind}:${st.textPrefix || ''}${messageId}`;
    // ACP keeps its message id when a resumed segment gets a suffixed UI id.
    if (st.currentTextSource === key && st.open.has(st.current)) return st.open.get(st.current);
    const sourceKey = key;
    if (st.current && st.current !== key && st.open.has(st.current)) {
      const prev = st.open.get(st.current);
      if (prev.type === 'agentMessage' || prev.type === 'reasoning') this._complete(threadId, st, prev);
    }
    if (st.open.has(key)) {
      st.current = key;
      st.currentTextSource = sourceKey;
      return st.open.get(key);
    }
    // One assistant message can hold several text segments around a thinking
    // block. The first segment is completed when thinking starts, so the next
    // segment arrives with the same key; a fresh id keeps the UI from replacing
    // the earlier segment, which otherwise flashed and disappeared.
    const existing = new Set(st.items.map((i) => i.id));
    if (existing.has(key)) {
      let n = 2;
      while (existing.has(`${key}#${n}`)) n++;
      key = `${key}#${n}`;
    }
    st.current = key;
    st.currentTextSource = sourceKey;
    const item = kind === 'thought'
      ? { type: 'reasoning', id: key, summary: [''], content: [] }
      : { type: 'agentMessage', id: key, text: '', phase: null };
    return this._start(threadId, st, key, item);
  }

  _onNotification(entry, method, params) {
    if (method !== 'session/update') return;
    const threadId = params.sessionId;
    if (this.loading && this.loading.has(threadId)) return; // replay of an old session
    const st = this.state.get(threadId);
    if (st) st.lastEvent = Date.now();
    const u = params.update || {};
    if (u.sessionUpdate === 'usage_update') {
      this.emit('notification', 'thread/tokenUsage/updated', { threadId, tokenUsage: { last: { totalTokens: u.used || 0 }, modelContextWindow: u.size || null } });
      return;
    }
    if (!st) return;
    // Any activity means a model call may just have finished and been written
    // to sqlite; pick it up (throttled) so the ring tracks the turn as it runs.
    this._refreshUsageSoon(threadId);
    switch (u.sessionUpdate) {
      case 'agent_thought_chunk':
      case 'agent_message_chunk': {
        const text = (u.content && u.content.type === 'text' && u.content.text) || '';
        const kind = u.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'message';
        if (!text) return;
        const item = this._textItem(threadId, st, kind, u.messageId || 'default');
        if (kind === 'thought') {
          if (!st.reasoningSince) st.reasoningSince = Date.now();
          item.summary[0] += text;
          this.emit('notification', 'item/reasoning/summaryTextDelta', { threadId, turnId: st.turnId, itemId: item.id, summaryIndex: 0, delta: text });
        } else {
          st.reasoningSince = 0;
          item.text += text;
          this.emit('notification', 'item/agentMessage/delta', { threadId, turnId: st.turnId, itemId: item.id, delta: text });
        }
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        st.reasoningSince = 0;
        const key = `tool:${u.toolCallId}`;
        let item = st.open.get(key) || st.items.find((i) => i.id === key);
        // When opencode compacts a long session it prunes old tool outputs and
        // sends a tool_call_update for each of those earlier calls. They belong
        // to finished turns; adding them here appended stale (reversed) tool
        // rows after the current reply.
        if (!item && u.sessionUpdate === 'tool_call_update' && this._pastToolIds(threadId, st).has(key)) return;
        if (!item) {
          if (st.current && st.open.has(st.current)) this._complete(threadId, st, st.open.get(st.current));
          st.current = null;
          item = this._start(threadId, st, key, this._toolItem(key, u));
          // A stopped turn must not receive the rest of this tool update.
          if (this._noteToolCall(threadId, st, u)) return;
        }
        this._updateTool(threadId, st, item, u);
        return;
      }
      case 'plan': {
        const plan = (u.entries || []).map((e) => ({ step: e.content, status: e.status === 'in_progress' ? 'inProgress' : e.status }));
        this.emit('notification', 'turn/plan/updated', { threadId, turnId: st.turnId, explanation: null, plan });
        return;
      }
      default:
    }
  }

  /** Tool item ids from this thread's finished turns (read once per turn). */
  _pastToolIds(threadId, st) {
    if (!st.pastToolIds) {
      st.pastToolIds = new Set();
      for (const turn of this._turns(threadId)) {
        for (const it of turn.items || []) if (typeof it.id === 'string' && it.id.startsWith('tool:')) st.pastToolIds.add(it.id);
      }
    }
    return st.pastToolIds;
  }

  _unwrapWinCommand(command, fallback = '') {
    if (typeof command !== 'string' || !command) return command || '';
    if (!/\$env:CODEX_HOME\s*=/.test(command) || !/--%\s+sandbox\b/.test(command) || !/windows\.sandbox/i.test(command)) {
      return command;
    }
    const match = command.match(/-File\s+(?:"((?:[^"\\]|\\.)*)"|(\S+))/);
    const rawPath = match && (match[1] !== undefined ? match[1].replace(/\\(["\\])/g, '$1') : match[2]);
    if (rawPath) {
      if (!this._winScriptCache) this._winScriptCache = new Map();
      if (this._winScriptCache.has(rawPath)) return this._winScriptCache.get(rawPath);
      try {
        let body = fs.readFileSync(rawPath, 'utf8').replace(/^\uFEFF/, '');
        body = body
          .replace(/^\[Console\]::OutputEncoding=\[Text\.UTF8Encoding\]::new\(\$false\)\r?\n\$OutputEncoding=\[Console\]::OutputEncoding\r?\n/, '')
          .replace(/\r?\n\$cocodeOk=\$\?\r?\nif \(\$null -ne \$LASTEXITCODE -and \$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}\r?\nif \(-not \$cocodeOk\) \{ exit 1 \}\r?\n?$/, '')
          .replace(/\r?\nif \(\$null -ne \$LASTEXITCODE -and \$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}\r?\n?$/, '')
          .trim();
        if (body) {
          this._winScriptCache.set(rawPath, body);
          if (this._winScriptCache.size > 500) this._winScriptCache.delete(this._winScriptCache.keys().next().value);
          return body;
        }
      } catch (_) {}
    }
    return fallback || command;
  }

  _toolItem(id, u) {
    const input = u.rawInput || {};
    const title = u.title || '';
    const mcp = /^(?:cocode[-_]cua|cua[-_]driver)[_.](.+)$/.exec(title);
    if (mcp) return { type: 'mcpToolCall', id, server: 'cocode-cua', tool: mcp[1], arguments: input, status: 'inProgress' };
    // The in-app browser needs its conversation id, which the engine events carry
    // on mcpToolCall items (the tool name alone cannot say which thread asked).
    const browser = /^cocode[-_]browser[_.](.+)$/.exec(title);
    if (browser) return { type: 'mcpToolCall', id, server: 'cocode_browser', tool: browser[1], arguments: input, status: 'inProgress' };
    switch (u.kind) {
      case 'execute':
        return { type: 'commandExecution', id, command: this._unwrapWinCommand(input.command || ''), cwd: input.cwd || null, status: 'inProgress', aggregatedOutput: '', commandActions: [], exitCode: null, durationMs: null };
      case 'read': {
        const p = input.filePath || input.path || ((u.locations || [])[0] || {}).path || title;
        return { type: 'commandExecution', id, command: '', status: 'inProgress', aggregatedOutput: '', commandActions: [{ type: 'read', name: path.basename(String(p)), path: p, command: '' }] };
      }
      case 'search':
        return { type: 'commandExecution', id, command: '', status: 'inProgress', aggregatedOutput: '', commandActions: [{ type: 'search', query: input.pattern || input.query || title, path: input.path || null, command: '' }] };
      case 'edit':
      case 'delete':
      case 'move':
        return { type: 'fileChange', id, status: 'inProgress', changes: [] };
      case 'fetch':
        return { type: 'webSearch', id, query: input.url || title, action: { type: 'openPage', url: input.url || '' } };
      default:
        return { type: 'dynamicToolCall', id, tool: title || 'tool', arguments: input, status: 'inProgress', startedAt: Date.now() };
    }
  }

  /**
   * The exploration budget: a model that keeps reading and searching without
   * writing anything gets one automatic steer, then the turn is stopped. The
   * steer uses the same `session/prompt` path as a user steer, so opencode
   * folds it into the next model call without dropping the work already done.
   */
  _noteToolCall(threadId, st, u) {
    if (!st.budget) st.budget = new ToolBudget();
    const verdict = st.budget.note({ kind: u.kind, title: u.title, input: u.rawInput || u.input || {} });
    if (verdict.action === 'steer') {
      this.emit('notice', {
        threadId, turnId: st.turnId, kind: 'exploration',
        message: verdict.reason === 'repeat'
          ? '检测到本轮在重复读取同一处内容，已提醒模型停止重复并开始交付。'
          : `检测到本轮连续检索/读取 ${verdict.count} 次仍没有产出，已提醒模型停止搜索并开始交付。`
      });
      this._autoSteer(st, threadId, LOOP_NUDGE_PROMPT(verdict.count));
    } else if (verdict.action === 'stop') {
      this._stopForLoop(threadId, st, verdict);
      return true;
    }
    return false;
  }

  /** Send a system-authored steer without adding a user message to the transcript. */
  _autoSteer(st, threadId, text) {
    if (!st || !st.entry || st.cancelled) return;
    st.steerPending = (st.steerPending || 0) + 1;
    const sent = st.entry.conn.request('session/prompt', { sessionId: threadId, prompt: [{ type: 'text', text }] })
      .catch((err) => {
        // The nudge is advisory: failing to deliver it must not fail the turn.
        console.warn('[claude-engine] loop nudge failed:', err.message);
      })
      .finally(() => { st.steerPending = Math.max(0, (st.steerPending || 1) - 1); });
    st.steerWait = Promise.all([st.steerWait, sent]);
  }

  _stopForLoop(threadId, st, verdict) {
    const recent = st.budget && typeof st.budget.recentCalls === 'function' ? st.budget.recentCalls() : [];
    // A loop stop is a hard stop: do not leave the old turn running behind the
    // next message. `_cancelAndClose` denies pending approvals, cancels the ACP
    // turn, closes our record and recycles the process (unless another thread
    // shares it).
    this._cancelAndClose(threadId, st, {
      status: 'failed',
      error: stopError(verdict, recent),
      graceMs: 0
    });
  }

  /**
   * Cancel the ACP turn, close our turn record and recycle the engine.
   *
   * `graceMs` lets a user-requested stop wait for a tool to wind down. A loop
   * stop uses 0 because the old turn must not keep consuming the session or
   * queue the next message behind it.
   */
  _cancelAndClose(threadId, st, { status = 'interrupted', error = null, graceMs = 0 } = {}) {
    // A pending approval blocks the agent on *our* answer, not on the model, so
    // `session/cancel` alone does nothing. Answer them first.
    this._denyPending(threadId);
    const entry = this.sessionConn.get(threadId) || (st && st.entry);
    if (entry && entry.conn) {
      try { entry.conn.notify('session/cancel', { sessionId: threadId }); } catch (_) {}
    }
    // A stale interrupt (no active turn) must not schedule a kill: by the time
    // a grace timer fired, a newer turn could own this thread's connection.
    if (!st) return;
    st.cancelled = true;
    if (st.cancelTimer) clearTimeout(st.cancelTimer);
    const close = () => {
      if (st.cancelTimer) { clearTimeout(st.cancelTimer); st.cancelTimer = null; }
      // A newer turn may have replaced this one while we waited.
      if (this.state && this.state.get(threadId) !== st) return;
      this._finishTurn(threadId, status, error);
      this._killThreadConn(threadId);
    };
    if (graceMs > 0) {
      const timer = setTimeout(close, graceMs);
      timer.unref?.();
      st.cancelTimer = timer;
    } else {
      close();
    }
  }

  _updateTool(threadId, st, item, u) {
    const input = { ...(item._input || {}), ...(u.rawInput || {}) };
    item._input = input;
    if (item.type === 'commandExecution') {
      if (input.command) item.command = this._unwrapWinCommand(input.command, item.command);
      if (input.cwd) item.cwd = input.cwd;
      const out = contentText(u.content) || (u.rawOutput && typeof u.rawOutput.output === 'string' ? u.rawOutput.output : '');
      if (out && out.length >= item.aggregatedOutput.length && out.startsWith(item.aggregatedOutput)) {
        const delta = out.slice(item.aggregatedOutput.length);
        item.aggregatedOutput = out;
        if (delta && item.commandActions.length === 0) this.emit('notification', 'item/commandExecution/outputDelta', { threadId, turnId: st.turnId, itemId: item.id, delta });
      } else if (out) {
        item.aggregatedOutput = out;
      }
      const meta = (u.rawOutput && u.rawOutput.metadata) || {};
      if (typeof meta.exit === 'number') item.exitCode = meta.exit;
    } else if (item.type === 'fileChange') {
      const diffs = (u.content || []).filter((c) => c && c.type === 'diff');
      if (diffs.length) {
        item.changes = diffs.map((d) => ({ path: d.path, kind: { type: d.oldText == null ? 'add' : 'update' }, diff: unifiedDiff(path.basename(d.path), d.oldText, d.newText) }));
      } else {
        const p = input.filePath || input.path || ((u.locations || [])[0] || {}).path;
        if (p && (input.content !== undefined || input.oldString !== undefined)) {
          item.changes = [{
            path: p,
            kind: { type: input.content !== undefined ? 'add' : 'update' },
            diff: input.content !== undefined ? unifiedDiff(path.basename(p), null, input.content) : unifiedDiff(path.basename(p), input.oldString, input.newString)
          }];
        }
      }
    } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
      item.arguments = input;
      // Keep every content block, not just text: screen tools return the
      // screenshot as an image block, and turning it into a text placeholder
      // left the transcript with only the surrounding JSON.
      const parts = (u.content || [])
        .map((c) => (c && c.type === 'content' ? c.content : c))
        .filter((c) => c && typeof c === 'object');
      if (parts.length) {
        item.result = { content: parts };
      } else {
        const out = contentText(u.content);
        if (out) item.result = { content: [{ type: 'text', text: out }] };
      }
    }
    if (u.status === 'completed' || u.status === 'failed') {
      if (u.status === 'failed') {
        item.status = 'failed';
        if (item.type === 'mcpToolCall') item.error = { message: contentText(u.content) || '失败' };
      }
      this._complete(threadId, st, item, u.status === 'failed' ? 'failed' : 'completed');
    } else {
      this._emitItem('item/started', threadId, st, item);
    }
  }

  // ---- permissions ---------------------------------------------------------------------

  async _pollChildApprovals(entry) {
    const directories = new Set([...this.state.entries()]
      .filter(([, st]) => st.entry === entry && !st.cancelled)
      .map(([id]) => this.thread(id)?.cwd).filter(Boolean));
    for (const directory of directories) {
      const pending = await this._http(entry, 'GET', '/permission', directory, undefined, 3000);
      if (!Array.isArray(pending)) continue;
      for (const permission of pending) {
        if (!permission.id || !permission.sessionID || this.thread(permission.sessionID)) continue;
        const id = `http:claude:${entry.mode}:${permission.id}`;
        if (this.requests.has(id) || (permission.tool?.callID && [...this.requests.values()].some((r) =>
          r.entry === entry && r.threadId === permission.sessionID && r.toolCall?.toolCallId === permission.tool.callID))) continue;
        const input = permission.metadata || {};
        const browserPermission = isBrowserToolCall({
          server: permission.server,
          serverName: permission.serverName,
          name: permission.permission,
          title: permission.title,
          toolCallId: permission.tool?.callID
        }) || isBrowserToolCall({
          server: input.server,
          serverName: input.serverName,
          title: input.title,
          name: input.name || input.tool || input.toolName,
          toolCallId: input.toolCallId
        });
        if (browserPermission) {
          // BrowserAgent has its own once-per-conversation card; a child
          // session using the browser must not add an engine approval card.
          await this._http(entry, 'POST', `/permission/${encodeURIComponent(permission.id)}/reply`,
            directory, { reply: 'once' }, 5000).catch(() => {});
          continue;
        }
        const kind = permission.permission === 'bash' ? 'execute'
          : permission.permission === 'read' ? 'read'
            : ['edit', 'write'].includes(permission.permission) ? 'edit' : 'other';
        const toolCall = { kind, rawInput: input, toolCallId: permission.tool?.callID };
        const request = {
          entry, threadId: permission.sessionID, directory, toolCall, httpPermission: permission.id,
          options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'reject' }]
        };
        this.requests.set(id, request);
        let context;
        try { context = await this.subagentApprovalContext(id); } catch (_) {}
        if (!context || !entry.conn.alive || !this.state.has(context.parentThreadId)) {
          this.requests.delete(id);
          continue;
        }
        request.parentThreadId = context.parentThreadId;
        const base = { threadId: request.threadId, turnId: null, itemId: null };
        const method = kind === 'edit' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval';
        this.emit('serverRequest', id, method, {
          ...base, command: this._unwrapWinCommand(input.command || (permission.patterns || []).join('\n')),
          cwd: directory, reason: kind === 'execute' ? null : permission.permission
        });
      }
    }
  }

  _onRequest(entry, id, method, params) {
    if (method !== 'session/request_permission') {
      entry.conn._write({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported: ${method}` } });
      return;
    }
    const threadId = params.sessionId;
    const st = this.state.get(threadId);
    const tc = params.toolCall || {};
    const publicId = `acp:${entry.mode}:${id}`;
    const previous = this.requests.get(publicId);
    this.requests.set(publicId, { entry, rawId: id, threadId, options: params.options || [], toolCall: tc });
    const item = st && st.items.find((i) => i.id === `tool:${tc.toolCallId}`);
    const input = tc.rawInput || {};
    const cleanCommand = input.command ? this._unwrapWinCommand(input.command, item?.command || '') : null;
    // `knownThread` false means the session is not one of CoCode's conversations
    // (a sub-agent's child session): the renderer has no view to show a card in.
    // `overwrote` means another engine process had already used this public id.
    const seen = {
      id: publicId, thread: threadId, kind: tc.kind || null, tool: tc.title || null,
      command: cleanCommand, turn: st ? st.turnId : null,
      hasState: Boolean(st), knownThread: Boolean(this.thread(threadId)),
      overwrote: Boolean(previous), engines: this.conns.size
    };
    // The in-app browser asks the user once per conversation in BrowserAgent.
    // Let its MCP calls through here instead of adding a second per-tool card.
    if (isBrowserToolCall(tc) || readsOutsideProject(entry.mode, item, input)) {
      eventLog.log('approval', 'auto-accepted', seen);
      this.respond(publicId, { decision: 'accept' });
      return;
    }
    eventLog.log('approval', 'requested', seen);
    const base = { threadId, turnId: st ? st.turnId : null, itemId: item ? item.id : null };
    if (tc.kind === 'edit' || tc.kind === 'delete' || tc.kind === 'move') {
      const p = input.filePath || ((tc.locations || [])[0] || {}).path || tc.title;
      this.emit('serverRequest', publicId, 'item/fileChange/requestApproval', { ...base, reason: p ? `修改 ${p}` : null });
    } else {
      this.emit('serverRequest', publicId, 'item/commandExecution/requestApproval', { ...base, command: cleanCommand || tc.title || '', cwd: input.cwd || null, reason: tc.kind === 'execute' ? null : (tc.title || null) });
    }
  }

  async subagentApprovalContext(id) {
    const request = this.requests.get(String(id));
    if (!request || this.thread(request.threadId)) return null;
    let child = request.threadId;
    const seen = new Set();
    for (let depth = 0; depth < 16 && !seen.has(child); depth++) {
      seen.add(child);
      const info = await this._http(request.entry, 'GET', `/session/${encodeURIComponent(child)}`, request.directory || '', undefined, 3000);
      const parent = info?.parentID;
      if (!parent) return null;
      const thread = this.thread(parent);
      const st = this.state.get(parent);
      if (thread && st?.entry === request.entry && !st.cancelled) {
        return {
          parentThreadId: parent, childThreadId: request.threadId, turnId: st.turnId,
          model: st.model || thread.model, mode: request.entry.mode, cwd: thread.cwd,
          allowOnce: request.options.some((option) => option.kind === 'allow_once'),
          operation: { kind: request.toolCall.kind, input: request.toolCall.rawInput || {} }
        };
      }
      child = parent;
    }
    return null;
  }

  ownsRequest(id) {
    return this.requests.has(String(id));
  }

  respond(id, result) {
    const r = this.requests.get(String(id));
    if (!r) {
      eventLog.log('approval', 'respond-unknown', { id: String(id), decision: result && result.decision });
      return false;
    }
    if (r.httpPermission) return this._respondChildPermission(String(id), r, result);
    this.requests.delete(String(id));
    const decision = result && (result.decision || (result.permissions ? 'accept' : null));
    eventLog.log('approval', 'responded', { id: String(id), thread: r.threadId, decision });
    const pick = (kind) => (r.options.find((o) => o.kind === kind) || {}).optionId;
    let optionId = decision === 'acceptForSession' ? pick('allow_always') : decision === 'accept' ? pick('allow_once') : pick('reject_once');
    if (!optionId && decision === 'acceptForSession') optionId = pick('allow_once');
    if (!optionId) {
      // Never let a decline fall back to the first option: it is almost always
      // `allow_once`, which would run the very command the user refused.
      r.entry.conn.respond(r.rawId, { outcome: { outcome: 'cancelled' } });
    } else {
      r.entry.conn.respond(r.rawId, { outcome: { outcome: 'selected', optionId } });
    }
    if (decision === 'cancel') r.entry.conn.notify('session/cancel', { sessionId: r.threadId });
    this.emit('notification', 'serverRequest/resolved', { threadId: r.threadId, requestId: String(id) });
    return true;
  }

  async _respondChildPermission(id, request, result) {
    if (request.replying) return false;
    request.replying = true;
    const accepted = ['accept', 'acceptForSession'].includes(result?.decision);
    try {
      // Session-wide choices are remembered by CoCode for this child. Never
      // turn them into OpenCode's broader persistent command-prefix grants.
      const delivered = await this._http(request.entry, 'POST',
        `/permission/${encodeURIComponent(request.httpPermission)}/reply`, request.directory,
        { reply: accepted ? 'once' : 'reject' }, 10000);
      if (delivered !== true) throw new Error('Native permission reply was not acknowledged');
      this.requests.delete(id);
      if (result?.decision === 'cancel') request.entry.conn.notify('session/cancel', { sessionId: request.parentThreadId || request.threadId });
      this.emit('notification', 'serverRequest/resolved', { threadId: request.threadId, requestId: id });
      return true;
    } catch (err) {
      request.replying = false;
      eventLog.log('approval', 'child-reply-failed', { id, error: err.message });
      return false;
    }
  }

  stop() {
    // A quit must not swallow a running turn: close it as interrupted first, so
    // the transcript keeps the user's message and whatever the model produced.
    // (This is what lost a 11-minute turn on 2026-10-26.)
    this.quitting = true;
    for (const threadId of [...this.state.keys()]) {
      try { this._finishTurn(threadId, 'interrupted'); } catch (_) {}
    }
    for (const t of this.watchdogs.values()) clearInterval(t);
    this.watchdogs.clear();
    this._disarmRecycle();
    this.state.clear();
    for (const e of this.conns.values()) {
      clearInterval(e.permissionPoll);
      e.conn.kill();
    }
    this.conns.clear();
    this.sessionConn.clear();
  }
}

module.exports = { ClaudeEngine, usageQuery, readsOutsideProject };

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { AcpConnection } = require('../claude-engine/acp-connection.cjs');
const { ensureDir, resourceDir, writeFileAtomic } = require('../paths.cjs');
const { historyIndex, pageOf, readTurnPage } = require('../turn-pages.cjs');
const { pageOfThreads } = require('../thread-list.cjs');
const pendingTurns = require('../unsaved-turns.cjs');
const { TurnWriter } = require('../turn-writer.cjs');
const worktree = require('../worktree.cjs');
const runtime = require('./runtime.cjs');
const { unifiedDiff } = require('./unified-diff.cjs');
const { acpModel } = require('../gemini-effort.cjs');
const screenRules = require('../../shared/screen-rules.js');
const { parse: parsePeerMessage } = require('../../shared/agent-message.js');
const { isBrowserToolCall } = require('../../shared/browser-tools.js');
const { ToolBudget, PROFILES, LOOP_NUDGE_PROMPT, stopError } = require('../tool-budget.cjs');

// Gemini's ACP prompt accepts audio content blocks and forwards them as inline
// data. Keep the MIME explicit because a wrong subtype is rejected upstream.
const AUDIO_MIME = {
  wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus', flac: 'audio/flac',
  aif: 'audio/aiff', aiff: 'audio/aiff', webm: 'audio/webm'
};

// ACP stream shapes, for diagnosing "no thinking shown": one line per update
// kind, never the text itself. Trimmed to the last few hundred lines.
const UPDATE_LOG = path.join(os.homedir(), '.codex-agent', 'engines', 'gemini', 'updates.log');
const windowsUpdates = process.platform === 'win32'
  ? require('./windows-update-log.cjs').createWindowsUpdateLog(path.join(runtime.ENGINE_DIR, 'updates.log'))
  : null;
let updateLogLines = 0;
function logUpdate(kind) {
  if (windowsUpdates) return windowsUpdates.record(kind);
  try {
    fs.appendFileSync(UPDATE_LOG, `${new Date().toISOString()} ${kind}\n`);
    if (++updateLogLines % 200 === 0) {
      const kept = fs.readFileSync(UPDATE_LOG, 'utf-8').trim().split('\n').slice(-300);
      writeFileAtomic(UPDATE_LOG, `${kept.join('\n')}\n`);
    }
  } catch (_) {}
}


// Tool names the Cocode-cua (formerly cua-driver) MCP server exposes (screen
// control). Used to
// recognise a Gemini MCP call whose ACP title carries only the tool name.
const CUA_TOOLS = new Set([
  'bring_to_front', 'browser_click', 'browser_dialog', 'browser_download', 'browser_navigate', 'browser_pointer',
  'browser_prepare', 'browser_select', 'browser_set_input_files', 'browser_type', 'click', 'clipboard_read',
  'clipboard_write', 'double_click', 'drag', 'get_accessibility_tree', 'get_browser_state', 'get_desktop_state',
  'get_window_state', 'hotkey', 'invoke_menu', 'kill_app', 'launch_app', 'move_cursor', 'page',
  'parse_visual_regions', 'press_key', 'right_click', 'run_script', 'run_steps', 'scroll', 'set_value',
  'set_window_frame', 'type_text', 'verify_state', 'zoom', 'list_apps', 'list_windows', 'get_screen_size',
  'get_cursor_position', 'check_permissions', 'get_guide', 'agent_display', 'paste', 'select_text', 'set_agent_cursor_enabled',
  'set_agent_cursor_theme', 'set_agent_cursor_motion', 'set_agent_cursor_badge', 'get_agent_cursor_state',
  'start_session', 'end_session'
]);

/*
 * Gemini-native engine: runs Gemini models on Gemini CLI over ACP, so the model
 * gets its own tool names and parameters (run_shell_command, read_file,
 * write_file, replace, google_web_search…) instead of codex's OpenAI-shaped
 * tools. Only Gemini models are routed here; Claude has its own engine and every
 * other family stays on codex.
 *
 * The renderer sees the same app-server dialect as the other engines, so the
 * transcript, approvals, stop button and usage ring work without a second UI.
 */

const STORE = path.join(runtime.ENGINE_DIR, 'threads.json');
const HOOK_NOTICE_PROJECTS = path.join(runtime.ENGINE_DIR, 'hook-notice-projects.json');
const TURNS_DIR = path.join(runtime.ENGINE_DIR, 'turns');
const MODE_BY_SANDBOX = { readOnly: 'readOnly', workspaceWrite: 'default', dangerFullAccess: 'fullAccess' };
const THREAD_OPERATIONS = new Set(['turn/start', 'thread/fork', 'thread/revert', 'thread/compact/start', 'thread/delete']);

const EDIT_KINDS = new Set(['edit', 'delete', 'move']);

function inside(file, dir) {
  if (!file || !dir) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function projectPath(cwd) {
  let dir = path.resolve(cwd);
  try { dir = fs.realpathSync.native(dir); } catch (_) {}
  const copy = worktree.owning(dir);
  if (typeof copy?.repo !== 'string' || typeof copy.path !== 'string') return dir;
  return path.resolve(copy.repo, path.relative(copy.path, dir));
}

/**
 * Answer a Gemini CLI permission question without the user when CoCode's
 * rules already decide it: 'allow', 'deny', or null to ask the user.
 *  - shell commands: 只读 and 默认 run inside the codex sandbox, which is the
 *    real boundary, so they never ask; 完全访问 never asks either.
 *  - edits: 只读 refuses (answers are text); 默认 allows inside the project and
 *    added folders and asks elsewhere; 完全访问 allows.
 *  - anything else (MCP tools …): 完全访问 allows, the others ask as before.
 */
function permissionVerdict(mode, tc, { cwd, writable = [] } = {}) {
  // The in-app browser has its own once-per-conversation authorization in
  // BrowserAgent; do not add another engine-level approval for its tools.
  if (isBrowserToolCall(tc)) return 'allow';
  const kind = tc && tc.kind;
  if (kind === 'execute') return 'allow';
  if (EDIT_KINDS.has(kind)) {
    if (mode === 'readOnly') return 'deny';
    if (mode === 'fullAccess') return 'allow';
    const files = (tc.locations || []).map((l) => l && l.path).filter(Boolean);
    if (files.length && files.every((f) => [cwd, ...writable].some((d) => inside(f, d)))) return 'allow';
    return null;
  }
  return mode === 'fullAccess' ? 'allow' : null;
}
const IDLE_LIMIT_MS = Number(process.env.COCODE_GEMINI_IDLE_MS) || 10 * 60 * 1000;
const CANCEL_GRACE_MS = Number(process.env.COCODE_GEMINI_CANCEL_MS) || 8000;
const RECYCLE_AFTER_MS = 15 * 60 * 1000;
const WATCH_TICK_MS = Math.min(5000, Math.max(50, Math.round(IDLE_LIMIT_MS / 4)));

const now = () => Math.floor(Date.now() / 1000);
const rid = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;
const tokenCount = (n) => Number.isFinite(n) && n > 0 ? n : 0;

function addUsage(sum, usage) {
  if (!usage) return sum;
  const input = tokenCount(usage.input);
  const output = tokenCount(usage.output);
  const thought = tokenCount(usage.thought);
  // Older turns sometimes stored just a context sample as `total`.
  if (!(input || output || thought)) return sum;
  // The newest sample wins; only fall back to the running total when it is silent.
  const cacheReported = usage.cacheReported === true || usage.cacheReported === false
    ? usage.cacheReported
    : (sum?.cacheReported === true || sum?.cacheReported === false ? sum.cacheReported : null);
  return {
    totalTokens: (sum?.totalTokens || 0) + input + output + thought,
    inputTokens: (sum?.inputTokens || 0) + input,
    cachedInputTokens: (sum?.cachedInputTokens || 0) + Math.min(input, tokenCount(usage.cacheRead)),
    cacheReported
  };
}

const sumUsage = (turns) => turns.reduce((sum, turn) => addUsage(sum, turn.usage), null);
const lastContext = (turns) => turns.findLast((turn) => turn.usage?.lastContext > 0)?.usage.lastContext || 0;
const nativeId = (value) => typeof value === 'string' && value.trim() === value && value.length > 0;
const validCut = (value) => value === null || nativeId(value);
const publicTurn = ({ geminiFork, ...turn }) => turn;
const turnsPath = (id) => path.join(TURNS_DIR, `${String(id).replace(/[^\w-]/g, '')}.json`);

function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (!c) return '';
    if (c.type === 'content' && c.content && c.content.type === 'text') return c.content.text || '';
    if (c.type === 'text') return c.text || '';
    return '';
  }).join('');
}

function clip(text, max) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  const head = Math.floor(max * 0.7);
  return `${t.slice(0, head)}\n…（中间省略）…\n${t.slice(t.length - (max - head))}`;
}

// Also per-turn context from DSH plugins (plugin-bridge.cjs): neither is what the user typed.
const CONTEXT_BLOCK_RE = /<(previous_conversation|plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g;
// Mirrors MARKER_RE in src/renderer/auto-continue.js.
const AUTO_CONTINUE_RE = /<auto_continue>[\s\S]*?<\/auto_continue>\s*/g;

/**
 * Turns saved before the chunk fix hold one item per streamed chunk. Join
 * adjacent reply (and adjacent thinking) items back into one, so markdown that
 * spans chunk boundaries renders. Applied on read; the next save of that
 * conversation stores the merged form.
 */
function mergeMessageChunks(turns) {
  if (!Array.isArray(turns)) return [];
  for (const turn of turns) {
    if (!turn || !Array.isArray(turn.items)) continue;
    const out = [];
    for (const item of turn.items) {
      const prev = out[out.length - 1];
      const joinable = prev && item && prev.status !== 'interrupted' && item.status !== 'interrupted' && prev.type === item.type;
      if (joinable && item.type === 'agentMessage') {
        prev.text = `${prev.text || ''}${item.text || ''}`;
        continue;
      }
      if (joinable && item.type === 'reasoning') {
        const a = Array.isArray(prev.summary) ? prev.summary : [''];
        const b = Array.isArray(item.summary) ? item.summary : [''];
        prev.summary = [`${a[0] || ''}${b[0] || ''}`];
        prev.content = [...(prev.content || []), ...(item.content || [])];
        continue;
      }
      out.push(item && (item.type === 'agentMessage' || item.type === 'reasoning') ? { ...item } : item);
    }
    turn.items = out;
  }
  return turns;
}

const modeFromParams = (params) => {
  if (params && params.sandbox === 'read-only') return 'readOnly';
  if (params && params.sandbox === 'danger-full-access') return 'fullAccess';
  if (params && params.sandboxPolicy && params.sandboxPolicy.type) return MODE_BY_SANDBOX[params.sandboxPolicy.type] || 'default';
  return 'default';
};

class GeminiEngine extends EventEmitter {
  /**
   * @param {{app, resolveBinary: () => string|null, endpoint: () => Promise<{baseUrl,origin,apiKey}>, baseEnv: () => Promise<object>, settings: () => object, extraWritable: () => string[], toolEnv: () => object, mcpServers?: () => object[]}} deps
   */
  constructor(deps) {
    super();
    this.deps = deps;
    this.conns = new Map(); // mode -> { conn, key, mode, sessions, appliedMode, appliedModel, busy, touched }
    this.starting = new Map(); // mode -> Promise
    this.sessionConn = new Map(); // public threadId -> entry
    this.acpThread = new Map(); // Gemini sessionId -> public threadId
    this.state = new Map(); // public threadId -> live turn
    this.requests = new Map(); // public request id -> { entry, rawId, threadId, options }
    this.watchdogs = new Map(); // threadId -> interval
    this.threadOps = new Set(); // Includes async turn setup, before state.has(threadId).
    this.prompting = new Set(); // Prompt RPCs may outlive the UI turn after a watchdog/interrupt.
    this.loading = new Set();
    this.projectSettingsNotices = new Set();
    this.hookNoticeProjects = this._readHookNoticeProjects();
    this.threads = this._readStore();
    this.unsavedTurns = pendingTurns.loadPending(TURNS_DIR);
    this.historyWritten = pendingTurns.loadWritten(TURNS_DIR);
    this._migrateHistoryMarkers();
    this.freshThreads = new Set();
    this.memoryOnlyUnsaved = new Set();
    this._writer = deps.backgroundPersistence ? new TurnWriter() : null;
    for (const t of this.threads) if (t.acpId) this.acpThread.set(t.acpId, t.id);
    this.quitting = false;
    this._recycleTimer = null;
  }

  // ---- persistence ---------------------------------------------------------------

  _readStore() {
    try {
      const data = JSON.parse(fs.readFileSync(STORE, 'utf-8'));
      const list = Array.isArray(data) ? data : [];
      // Older files used the Gemini session id as the public thread id.
      for (const t of list) if (t && !t.acpId) t.acpId = t.id;
      return list;
    } catch (_) {
      return [];
    }
  }

  _saveStore() {
    ensureDir(runtime.ENGINE_DIR);
    writeFileAtomic(STORE, JSON.stringify(this.threads, null, 2));
  }

  _readHookNoticeProjects() {
    try {
      const list = JSON.parse(fs.readFileSync(HOOK_NOTICE_PROJECTS, 'utf-8'));
      if (Array.isArray(list)) return new Set(list.filter((dir) => typeof dir === 'string'));
    } catch (_) {}
    return new Set();
  }

  _rememberHookNotice(project) {
    this.hookNoticeProjects.add(project);
    try {
      ensureDir(runtime.ENGINE_DIR);
      writeFileAtomic(HOOK_NOTICE_PROJECTS, JSON.stringify([...this.hookNoticeProjects]), 0o600);
    } catch (err) {
      console.warn('[gemini-engine] could not save project hook notices:', err.code || err.name);
    }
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
    try {
      raw = fs.readFileSync(turnsPath(id), 'utf-8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (this._allowsMissingHistory(id)) return [];
        const missing = new Error(`Gemini 历史文件不存在或无法访问：${id}`);
        missing.code = 'HISTORY_MISSING';
        throw missing;
      }
      throw err;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      const corrupt = new Error(`Gemini 历史记录损坏：${err.message}`);
      corrupt.code = 'HISTORY_CORRUPT';
      throw corrupt;
    }
    if (!Array.isArray(data)) {
      const wrong = new Error('Gemini 历史记录根节点不是数组');
      wrong.code = 'HISTORY_FORMAT';
      throw wrong;
    }
    return mergeMessageChunks(data);
  }

  _turns(id, strict = false) {
    const pending = this.unsavedTurns.get(id) || [];
    try {
      return pendingTurns.mergeTurns(this._readTurnsStrict(id), pending);
    } catch (err) {
      if (strict) {
        const wrapped = new Error(`无法读取 Gemini 轮次记录：${err.message}`);
        wrapped.code = err.code || 'HISTORY_READ';
        throw wrapped;
      }
      return pendingTurns.mergeTurns([], pending);
    }
  }

  _saveTurns(id, turns) {
    ensureDir(TURNS_DIR);
    const data = pendingTurns.mergeTurns(turns, []);
    writeFileAtomic(turnsPath(id), JSON.stringify(data));
    const index = historyIndex(turnsPath(id));
    if (index) index.usage = { total: sumUsage(data), context: lastContext(data) };
    this._markHistoryWritten(id);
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

  _writerKey(id) { return `gemini:${id}`; }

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
        const merged = this._turns(id, true);
        this._saveTurns(id, merged);
        this._forgetPending(id);
        const t = this.thread(id);
        if (t) {
          t.usageTotal = sumUsage(merged);
          t.updatedAt = now();
          try { this._saveStore(); } catch (_) {}
        }
      } catch (err) {
        saved = false;
        remaining += (this.unsavedTurns.get(id) || []).length;
      }
    }
    return { saved, remaining };
  }

  async _turnPage(params) {
    const id = params.threadId;
    if (this._writer) await this._waitPersist(id);
    const file = turnsPath(id);
    const index = historyIndex(file);
    const thread = this.thread(id);
    const unsaved = this.unsavedTurns.has(id);
    // Do not take the byte-index shortcut while newer turns live only in memory.
    if (index && (index.usage || thread?.usageTotal !== undefined) && !unsaved) {
      const page = await readTurnPage(file, index, params);
      if (page) {
        if (!params.cursor && !index.usage) {
          const context = page.data.find((turn) => turn.usage?.lastContext > 0)?.usage.lastContext;
          if (context || !page.nextCursor) index.usage = { total: thread.usageTotal, context: context || 0 };
        }
        page.data = mergeMessageChunks(page.data).map(publicTurn);
        return page;
      }
    }
    const turns = this._turns(id);
    if (index && !unsaved && !index.usage && turns.length) index.usage = { total: sumUsage(turns), context: lastContext(turns) };
    const page = pageOf(turns, params);
    page.data = page.data.map(publicTurn);
    if (unsaved) page.unsaved = true;
    return page;
  }

  owns(threadId) {
    return this.threads.some((t) => t.id === threadId);
  }

  threadCount() {
    return this.threads.length;
  }

  thread(id) {
    return this.threads.find((t) => t.id === id) || null;
  }

  _public(t) {
    if (!t) return null;
    const { acpId, pendingContext, usageTotal, unconfirmedNativeTail, developerInstructions, _developerContextSig, ...rest } = t;
    return {
      ...rest,
      modelProvider: 'cocode-gemini',
      engine: 'gemini',
      canRevert: true,
      status: { type: this.state.has(t.id) ? 'active' : 'idle' }
    };
  }

  // ---- processes -------------------------------------------------------------------

  _shellPolicy(mode) {
    const settings = { allowNetwork: this.deps.settings()?.allowNetwork !== false };
    const roots = mode === 'fullAccess' ? [] : [...(this.deps.extraWritable?.() || [])];
    return { settings, roots, key: JSON.stringify(mode === 'fullAccess' ? null : [settings.allowNetwork, roots]) };
  }

  _assertShellPolicy(mode, entry) {
    if (entry.shellPolicyKey !== this._shellPolicy(mode).key) {
      throw new Error('Gemini 的沙箱设置已更改。请等待正在运行的任务结束后重试。');
    }
  }

  async _connection(mode) {
    if (this.starting.has(mode)) {
      const entry = await this.starting.get(mode);
      this._assertShellPolicy(mode, entry);
      return entry;
    }
    const policy = this._shellPolicy(mode);
    const existing = this.conns.get(mode);
    if (existing && existing.conn.alive) {
      const busy = this._entryInUse(existing);
      // Skill refresh may wait for an idle process; policy changes must not
      // admit a new turn on a process that still has the old permissions.
      if (busy) this._assertShellPolicy(mode, existing);
      if (existing.shellPolicyKey === policy.key && (busy || (!existing.recycleWhenIdle && existing.skillKey === this._skillKey()))) {
        existing.touched = Date.now();
        return existing;
      }
      this.conns.delete(mode);
      for (const [tid, e] of [...this.sessionConn.entries()]) if (e === existing) this.sessionConn.delete(tid);
      existing.conn.kill();
    }
    const promise = this._startConnection(mode, policy).finally(() => this.starting.delete(mode));
    this.starting.set(mode, promise);
    const entry = await promise;
    this._assertShellPolicy(mode, entry);
    return entry;
  }

  async _startConnection(mode, policy) {
    const bin = this.deps.resolveBinary();
    if (!bin) throw new Error('内置的 Gemini 原生工具集还没有准备好');
    if (!runtime.supports(mode, bin)) throw new Error('当前系统暂不支持在受限权限下运行 Gemini 原生引擎（Windows 需要更新 Gemini CLI）');
    const ep = await this.deps.endpoint();
    const settings = this.deps.settings() || {};
    require('./subagent-context.cjs').patchSubagentContext(path.dirname(bin), { required: settings.subagentAutoApprove === true });
    // Also upgrade previously downloaded engines; do not rely on an archive
    // revision alone, or the optional limit would silently do nothing.
    if (require('../subagent-limits.cjs').childLimit(settings)) {
      require('./subagent-limit.cjs').patchSubagentLimit(path.dirname(bin));
    }
    runtime.writeContext(settings, bin);
    const skillKey = this._skillKey();
    try {
      runtime.syncSkills(require('../claude-engine/runtime.cjs').skillConfig(this.deps.app));
    } catch (err) {
      console.error('[gemini-engine] skills:', err.message); // skills are optional; never block the engine
    }
    const shellDir = runtime.shellFor(this.deps.app, mode, policy.roots, policy.settings);
    const env = { ...(await this.deps.baseEnv()) };
    for (const [k, v] of Object.entries(this.deps.toolEnv ? this.deps.toolEnv() : {})) env[k] = String(v);
    Object.assign(env, {
      ELECTRON_RUN_AS_NODE: '1',
      GEMINI_CLI_HOME: runtime.HOME_DIR,
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: runtime.writeSystemSettings(),
      COCODE_GEMINI_MANAGED_SESSION: '1',
      // 'gateway' keeps GOOGLE_GEMINI_BASE_URL as the request base. The CLI's
      // gemini-api-key branch ignores that base and calls Google directly, so
      // the loopback key came back 401 and the CLI asked for a Google login.
      GEMINI_DEFAULT_AUTH_TYPE: 'gateway',
      // Gemini CLI renders a '# Git Repository' block whenever process.cwd()
      // sits inside any git work tree — including CoCode's own source checkout,
      // which made every session treat git as part of the task. The CLI reads
      // this per-section switch, so the block can be removed without patching
      // the bundle. CoCode still allows git when the user explicitly asks.
      GEMINI_PROMPT_GIT: '0',
      GOOGLE_GEMINI_BASE_URL: ep.origin,
      GEMINI_API_KEY: ep.apiKey,
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
      GEMINI_MODEL: runtime.isGeminiModel(settings.model) ? settings.model : '',
      COCODE_SUBAGENT_LIMIT: String(require('../subagent-limits.cjs').childLimit(settings)),
      // Fallback for older POSIX bundles; never supervise the same command twice.
      COCODE_AUTO_BG_RUN: '1'
    });
    if (runtime.bundlePatches(bin).shellJobs >= 1) {
      env.COCODE_GEMINI_BG_CLI = path.join(resourceDir(this.deps.app, 'tools'), 'lib', 'bg.cjs');
      delete env.COCODE_AUTO_BG_RUN;
    } else delete env.COCODE_GEMINI_BG_CLI;
    if (ep.account) env.COCODE_GEMINI_COST_ORIGIN = ep.origin;
    else delete env.COCODE_GEMINI_COST_ORIGIN;
    const winSandbox = runtime.windowsSandbox(this.deps.app, mode, policy.roots, policy.settings);
    if (winSandbox) env.COCODE_WIN_SANDBOX = winSandbox;
    else delete env.COCODE_WIN_SANDBOX;
    if (shellDir) {
      const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
      env[pathKey] = [shellDir, env[pathKey]].filter(Boolean).join(path.delimiter);
    }
    const conn = new AcpConnection({ command: process.execPath, args: [bin, '--acp'], cwd: process.cwd(), env, name: 'Gemini' });
    const entry = { conn, mode, sessions: new Set(), appliedMode: new Map(), appliedModel: new Map(), busy: 0, touched: Date.now(), mcpHttp: false, skillKey, shellPolicyKey: policy.key };
    conn.on('notification', (method, params) => this._onNotification(entry, method, params));
    conn.on('request', (id, method, params) => this._onRequest(entry, id, method, params));
    conn.on('exit', (_reason, termination) => {
      if (this.conns.get(mode) === entry) this.conns.delete(mode);
      for (const [tid, e] of this.sessionConn) if (e === entry) this.sessionConn.delete(tid);
      for (const [tid, st] of this.state) {
        if (st.entry !== entry) continue;
        if (st.cancelled) this._finishTurn(tid, 'interrupted');
        else if (conn.heapExhausted) this._finishTurn(tid, 'failed', {
          code: 'engine_out_of_memory',
          message: 'Gemini 引擎内存不足，已退出。已保留收到的内容；可以继续当前对话。'
        });
        else this._finishTurn(tid, 'failed', {
          code: 'engine_exited',
          message: `Gemini 引擎意外退出${termination?.signal ? `（${termination.signal}）` : ''}。已保留收到的内容；可以继续当前对话。`
        });
      }
    });
    this.conns.set(mode, entry);
    this._armRecycle();
    try {
      const init = await conn.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
      }, 15000);
      const caps = (init && init.agentCapabilities) || {};
      entry.mcpHttp = Boolean(caps.mcpCapabilities && caps.mcpCapabilities.http);
      entry.forkAfter = caps.sessionCapabilities?.fork?._meta?.cocodeForkAfter === true;
      // ACP keeps the gateway base URL only in this authenticate call; settings
      // alone select a method but carry no baseUrl. Without it the CLI fell back
      // to Google's public endpoint and demanded a Gmail login.
      await conn.request('authenticate', {
        methodId: 'gateway',
        _meta: {
          'api-key': ep.apiKey,
          gateway: { baseUrl: ep.origin }
        }
      }, 15000);
      return entry;
    } catch (err) {
      this.conns.delete(mode);
      conn.kill();
      throw new Error(`Gemini 原生引擎启动失败：${err.message}`);
    }
  }

  _mcpServers(entry) {
    if (!this.deps.mcpServers) return [];
    const list = this.deps.mcpServers() || [];
    return list.filter((m) => m && (m.type !== 'http' || (entry && entry.mcpHttp)));
  }

  notePayloadSize(sessionId, bytes, limit) {
    const threadId = this.acpThread.get(sessionId);
    const st = this.state.get(threadId);
    if (!st || st.payloadNotice) return;
    st.payloadNotice = true;
    this.emit('notice', {
      threadId, turnId: st.turnId, kind: 'payload',
      message: `Gemini 本轮请求约 ${(bytes / (1024 * 1024)).toFixed(1)} MiB（上限 ${limit / (1024 * 1024)} MiB），附件占用较大。继续添加附件可能超限，建议删减附件，或把大附件拆到新对话。`
    });
  }

  /**
   * Project MCP servers and `.gemini/.env` still cannot start the native
   * engine. Hooks, auth, tools and extensions are suppressed by system
   * settings; warn instead of failing the turn.
   */
  _assertProjectSettings(cwd) {
    const blocking = runtime.blockingProjectSettings(cwd);
    if (blocking) throw new Error(`这个项目带有 Gemini 项目级${blocking}配置，原生引擎不会加载它。`);
  }

  _noticeProjectSettings(cwd, threadId) {
    const { blocking, kinds } = runtime.inspectProjectSettings(cwd);
    if (blocking || !kinds.length) return;
    const project = kinds.includes('钩子') ? projectPath(cwd) : null;
    const showHooks = project && !this.hookNoticeProjects.has(project);
    const other = !this.projectSettingsNotices.has(threadId) && kinds.find((kind) => kind !== '钩子');
    const unsafe = [showHooks && '钩子', other].filter(Boolean).join('、');
    if (!unsafe) return;
    if (showHooks) this._rememberHookNotice(project);
    if (other && threadId) this.projectSettingsNotices.add(threadId);
    this.emit('notice', {
      threadId,
      kind: 'project-settings',
      message: `这个项目带有 Gemini 项目级${unsafe}配置。为安全起见，原生引擎不会加载这些配置，对话将继续。`
    });
  }

  async _attach(threadId, mode) {
    const t = this.thread(threadId);
    if (!t) throw new Error('会话不存在');
    this._assertProjectSettings(t.cwd);
    this._noticeProjectSettings(t.cwd, threadId);
    const acpId = t.acpId || t.id;
    const entry = await this._connection(mode);
    if (!entry.sessions.has(acpId)) {
      this.loading.add(threadId);
      try {
        await entry.conn.request('session/load', { sessionId: acpId, cwd: t.cwd, mcpServers: this._mcpServers(entry) }, 120000);
      } catch (err) {
        throw new Error(`无法恢复 Gemini 会话：${err.message}。请新开一个对话。`);
      } finally {
        this.loading.delete(threadId);
      }
      entry.sessions.add(acpId);
      entry.appliedMode.delete(acpId);
      entry.appliedModel.delete(acpId);
    }
    this.acpThread.set(acpId, t.id);
    this.sessionConn.set(threadId, entry);
    entry.touched = Date.now();
    return entry;
  }

  /**
   * Every CoCode permission runs Gemini CLI in its `default` mode, which asks
   * through ACP before shell commands and edits; _onRequest then answers what
   * the OS sandbox already covers (permissionVerdict). `plan` is a config-
   * gated mode with its own tool policy, and `yolo` would skip the dangerous-
   * command check 完全访问 keeps.
   */
  async _applyMode(entry, acpId, mode) {
    const target = 'default';
    if (entry.appliedMode.get(acpId) === target) return;
    try {
      await entry.conn.request('session/set_mode', { sessionId: acpId, modeId: target }, 10000);
      entry.appliedMode.set(acpId, target);
    } catch (err) {
      throw new Error(`Gemini 权限模式设置失败：${err.message}`);
    }
  }

  async _applyModel(entry, acpId, model) {
    if (!model || entry.appliedModel.get(acpId) === model) return;
    try {
      await entry.conn.request('session/set_model', { sessionId: acpId, modelId: model }, 15000);
      entry.appliedModel.set(acpId, model);
    } catch (err) {
      throw new Error(`没能切换到 Gemini 模型 ${model}：${err.message}`);
    }
  }

  // ---- app-server dialect ----------------------------------------------------------

  async request(method, params = {}) {
    if (!THREAD_OPERATIONS.has(method)) return this._request(method, params);
    const threadId = params.threadId;
    if (this.threadOps.has(threadId)) throw new Error('会话正在处理其他操作，请稍后重试。');
    this.threadOps.add(threadId);
    try { return await this._request(method, params); } finally { this.threadOps.delete(threadId); }
  }

  async _request(method, params) {
    switch (method) {
      case 'thread/start': return this._threadStart(params);
      case 'turn/start': return this._turnStart(params);
      case 'turn/interrupt': {
        const st = this.state.get(params.threadId);
        if (!st) return {};
        const t = this.thread(params.threadId);
        const acpId = t && (t.acpId || t.id);
        const entry = this.sessionConn.get(params.threadId);
        this._denyPending(params.threadId);
        if (entry && entry.conn && entry.conn.alive && acpId) entry.conn.notify('session/cancel', { sessionId: acpId });
        st.cancelled = true;
        const tid = params.threadId;
        const timer = setTimeout(() => {
          if (this.state.get(tid) !== st) return;
          this._finishTurn(tid, 'interrupted');
          this._killThreadConn(tid);
        }, CANCEL_GRACE_MS);
        timer.unref?.();
        return {};
      }
      case 'turn/steer': {
        const st = this.state.get(params.threadId);
        if (!st) throw new Error('没有正在运行的对话');
        const peer = params._cocodePeerMessage === true;
        if ((peer || params.expectedTurnId) && params.expectedTurnId !== st.turnId) throw new Error('当前回合已变化');
        const t = this.thread(params.threadId);
        const acpId = t && (t.acpId || t.id);
        const entry = this.sessionConn.get(params.threadId);
        const input = params.input || [];
        const text = input.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n').trim();
        const hasAttachment = input.some((c) => c && c.type !== 'text');
        const item = { type: 'userMessage', id: params.clientUserMessageId || rid('user'), content: input };
        const accept = () => {
          if (this.state.get(params.threadId) !== st) throw new Error('当前回合已结束，请重新发送这条消息。');
          if (st.current) this._complete(params.threadId, st, st.open.get(st.current));
          st.current = null;
          st.items.push(item);
          this.emit('notification', 'item/completed', { threadId: params.threadId, turnId: st.turnId, item });
        };
        // Text-only guidance can go into the running turn through the ACP
        // extension added by native-tools/patch-gemini-acp.cjs. Images cannot be
        // injected mid-stream, so those keep the end-of-turn queue path.
        if (entry && entry.conn.alive && acpId && text && !hasAttachment) {
          let injected = false;
          try {
            await entry.conn.request('session/inject', { sessionId: acpId, text }, 10000);
            injected = true;
          } catch (err) {
            if (err.code !== -32601) console.warn('[gemini-engine] steering injection failed:', err.message);
          }
          if (injected) {
            accept();
            return { injected: true };
          }
        }
        if (peer) throw new Error('当前引擎不支持同轮协作消息');
        accept();
        st.steer = (st.steer || []).concat(input);
        this.emit('notice', {
          threadId: params.threadId,
          message: hasAttachment
            ? '带图片的引导不能插入运行中的一轮；会在本轮结束后立即发送。'
            : '当前 Gemini CLI 版本不支持同轮引导；这条会在本轮结束后立即发送。'
        });
        return { queued: true };
      }
      case 'thread/resume': {
        const t = this.thread(params.threadId);
        if (!t) throw new Error('会话不存在');
        this._refreshUsage(t.id);
        return { thread: this._public(t), cwd: t.cwd };
      }
      case 'thread/read': return { thread: this._public(this.thread(params.threadId)) };
      case 'thread/tokenUsage/refresh': return { refreshed: this._refreshUsage(params.threadId) };
      case 'thread/turns/list': return this._turnPage(params);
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
      case 'thread/delete': {
        const t = this.thread(params.threadId);
        if (!t) return {};
        // Close a live turn first; otherwise its pending prompt would save the
        // transcript again after the conversation was deleted.
        if (this.state.has(t.id)) this._finishTurn(t.id, 'interrupted');
        await this._waitPersist(t.id);
        const acpId = t.acpId || t.id;
        const entry = this.sessionConn.get(t.id);
        if (entry && entry.conn.alive) entry.conn.notify('session/cancel', { sessionId: acpId });
        this.sessionConn.delete(t.id);
        this.acpThread.delete(acpId);
        if (entry) {
          entry.sessions.delete(acpId);
          entry.appliedMode.delete(acpId);
          entry.appliedModel.delete(acpId);
        }
        this.threads = this.threads.filter((x) => x.id !== t.id);
        this._saveStore();
        try { fs.rmSync(turnsPath(t.id), { force: true }); } catch (_) {}
        this._forgetPending(t.id);
        this._unmarkHistoryWritten(t.id);
        this.emit('notification', 'thread/deleted', { threadId: t.id });
        return {};
      }
      case 'thread/fork': return this._fork(params);
      case 'thread/unsubscribe': return {};
      case 'thread/revert': return this._revert(params);
      case 'thread/compact/start': return this._compact(params);
      default: throw new Error(`Gemini 对话不支持 ${method}`);
    }
  }

  async _threadStart(params) {
    const mode = modeFromParams(params);
    const cwd = params.cwd && fs.existsSync(params.cwd) ? params.cwd : os.homedir();
    this._assertProjectSettings(cwd);
    const entry = await this._connection(mode);
    const model = params.model || this.deps.settings().model || '';
    const res = await entry.conn.request('session/new', { cwd, mcpServers: this._mcpServers(entry) }, 60000);
    const t = {
      id: rid('gth'),
      acpId: res.sessionId,
      name: null,
      preview: '',
      cwd,
      model,
      mode,
      developerInstructions: typeof params.developerInstructions === 'string' ? params.developerInstructions : '',
      createdAt: now(),
      updatedAt: now(),
      archived: false,
      contextWindow: (params.config && params.config.model_context_window) || this.deps.settings().contextWindow || null
    };
    entry.sessions.add(t.acpId);
    this.acpThread.set(t.acpId, t.id);
    try {
      await this._applyMode(entry, t.acpId, mode);
      await this._applyModel(entry, t.acpId, model);
    } catch (err) {
      entry.sessions.delete(t.acpId);
      this.acpThread.delete(t.acpId);
      try { entry.conn.notify('session/cancel', { sessionId: t.acpId }); } catch (_) {}
      throw err;
    }
    this.threads.push(t);
    this.freshThreads.add(t.id);
    this._saveStore();
    this.sessionConn.set(t.id, entry);
    this.emit('notification', 'thread/started', { thread: this._public(t) });
    this._noticeProjectSettings(cwd, t.id);
    return { thread: this._public(t), cwd: t.cwd, model: t.model };
  }

  async _fork(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    if (this.state.has(t.id) || [...this.prompting].some((st) => st.threadId === t.id)) {
      throw new Error('请等待当前任务结束，再建立 Gemini 分支。');
    }
    await this._waitPersist(t.id);
    const turns = this._turns(t.id, true);
    const cut = params.lastTurnId == null ? turns.length - 1 : turns.findIndex((x) => x.id === params.lastTurnId);
    if (params.lastTurnId != null && cut < 0) throw new Error('找不到要分支的那一轮');
    const mode = params.sandbox || params.sandboxPolicy ? modeFromParams(params) : (t.mode || 'default');
    // Fork reads the persisted source; attaching it under the branch's permissions
    // would unnecessarily replace the parent's connection and replay its history.
    this._assertProjectSettings(t.cwd);
    const entry = await this._connection(mode);
    const update = '请更新 CoCode 的内置 Gemini CLI 后重试。';
    if (!entry.forkAfter) throw new Error(`当前 Gemini CLI 不支持精确会话分支。${update}`);
    const kept = turns.slice(0, cut + 1);
    const last = kept.at(-1);
    let source = last?.geminiFork;
    if (last && Object.hasOwn(last, 'geminiFork')) {
      if (!nativeId(source?.sessionId) || !validCut(source.after)) {
        throw new Error('该轮未取得有效的 Gemini 原生消息边界，无法精确分支。');
      }
    } else if (cut !== turns.length - 1 || t.unconfirmedNativeTail) {
      throw new Error('该轮没有可核对的 Gemini 原生消息边界，无法按此位置分支。可选择有边界记录的新轮次。');
    } else {
      // Old clients recorded no checkpoints. The current tail is the only
      // unambiguous cut; never silently substitute it for an earlier turn.
      source = { sessionId: t.acpId || t.id, ...(!last || t.pendingContext ? { after: null, digest: !!last } : {}) };
    }
    const base = { cwd: t.cwd, mcpServers: this._mcpServers(entry) };
    let res;
    try {
      // A never-prompted new/reset session need not have a journal after a
      // restart. Its known history is empty; create it directly, not on error.
      if (source.after === null && (source.digest || !last)) {
        res = await entry.conn.request('session/new', base, 60000);
      } else {
        const req = { ...base, sessionId: source.sessionId };
        if (Object.hasOwn(source, 'after')) req._meta = { cocodeForkAfter: source.after };
        res = await entry.conn.request('session/fork', req, 60000);
      }
    } catch (err) {
      throw new Error(`Gemini 会话分支失败：${err.code === -32601 ? update : err.message}`);
    }
    const acpId = res?.sessionId;
    if (!nativeId(acpId) || acpId === source.sessionId || this.acpThread.has(acpId) || entry.sessions.has(acpId) ||
        this.threads.some((other) => other.id === acpId || other.acpId === acpId)) {
      throw new Error('Gemini 未返回独立的新会话 ID，未建立分支。');
    }
    // The native copy preserves message IDs. Resolve checkpoints into the
    // child's own copy where possible; older (pre-reset) records stay pinned.
    const records = kept.map((turn) => turn.geminiFork?.sessionId === source.sessionId && (source.after !== null || turn.geminiFork.after === null)
      ? { ...turn, geminiFork: { ...turn.geminiFork, sessionId: acpId } } : turn);
    const pendingContext = source.digest ? this._digestTurns(kept) : null;
    if (pendingContext && last && !last.geminiFork) {
      records[records.length - 1] = { ...last, geminiFork: { sessionId: acpId, after: null, digest: true } };
    }
    const id = rid('gth');
    let preview = '';
    for (const turn of kept) {
      const user = (turn.items || []).find((i) => i.type === 'userMessage' && contentText(i.content).replace(CONTEXT_BLOCK_RE, '').trim());
      if (user) { preview = contentText(user.content).replace(CONTEXT_BLOCK_RE, '').trim().slice(0, 200); break; }
    }
    const model = params.model || t.model;
    const copy = {
      id, acpId, name: null, preview, cwd: t.cwd, model, mode,
      effort: model === t.model ? t.effort : undefined, contextWindow: t.contextWindow,
      archived: false, createdAt: now(), updatedAt: now(), usageTotal: sumUsage(kept), pendingContext: pendingContext || null
    };
    // Reserve the child only. Never cancel an unvalidated ID from a failed fork.
    this.acpThread.set(acpId, id);
    entry.sessions.add(acpId);
    let savedTurns = false;
    try {
      await this._applyMode(entry, acpId, mode);
      await this._applyModel(entry, acpId, acpModel(model, copy.effort));
      this._assertShellPolicy(mode, entry);
      if (!entry.conn.alive) throw new Error('Gemini 引擎已退出，请重试。');
      this._saveTurns(id, records);
      savedTurns = true;
      this.threads.push(copy);
      this._saveStore();
    } catch (err) {
      this.threads = this.threads.filter((other) => other !== copy);
      if (savedTurns) { try { fs.rmSync(turnsPath(id), { force: true }); } catch (_) {} this._unmarkHistoryWritten(id); this._forgetPending(id); }
      this.acpThread.delete(acpId);
      entry.sessions.delete(acpId);
      entry.appliedMode.delete(acpId);
      entry.appliedModel.delete(acpId);
      try { entry.conn.notify('session/cancel', { sessionId: acpId }); } catch (_) {}
      throw err;
    }
    this.sessionConn.set(id, entry);
    this.emit('notification', 'thread/started', { thread: this._public(copy) });
    return { thread: this._public(copy), cwd: copy.cwd };
  }

  async _revert(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    if (this.state.has(t.id)) throw new Error('请先停止当前任务，再编辑消息');
    await this._waitPersist(t.id);
    const turns = this._turns(t.id, true);
    const idx = turns.findIndex((x) => x.id === params.beforeTurnId);
    if (idx < 0) throw new Error('找不到要编辑的那一轮');
    const kept = turns.slice(0, idx);
    // Editing the transcript cannot undo tokens already consumed.
    const priorUsage = t.usageTotal === undefined ? sumUsage(turns) : t.usageTotal;
    // A new session first: a failed reset must leave the existing transcript and
    // the model's context untouched.
    await this._resetSession(t, t.mode || 'default', this._digestTurns(kept));
    t.usageTotal = priorUsage;
    if (kept.length) kept.at(-1).geminiFork = { sessionId: t.acpId, after: null, digest: true };
    this._saveTurns(t.id, kept);
    this._forgetPending(t.id);
    if (!kept.length) t.preview = '';
    t.updatedAt = now();
    this._saveStore();
    return {};
  }

  async _compact(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    if (this.state.has(t.id)) throw new Error('当前任务结束后才能压缩');
    await this._waitPersist(t.id);
    const turns = this._turns(t.id, true);
    await this._resetSession(t, t.mode || 'default', this._digestTurns(turns));
    const startedAt = Date.now();
    const turnId = `compact-${startedAt.toString(36)}`;
    const item = { type: 'contextCompaction', id: `${turnId}:item` };
    this.emit('notification', 'turn/started', { threadId: t.id, turn: { id: turnId, status: 'inProgress', items: [], startedAt: Math.floor(startedAt / 1000) } });
    this.emit('notification', 'item/started', { threadId: t.id, turnId, item });
    const turn = { id: turnId, status: 'completed', items: [item], startedAt: Math.floor(startedAt / 1000), completedAt: now(), durationMs: Date.now() - startedAt, error: null, usage: null };
    const savedTurn = { ...turn, geminiFork: { sessionId: t.acpId, after: null, digest: true } };
    turns.push(savedTurn);
    let historySaved = true;
    let persisted;
    const pending = (this.unsavedTurns.get(t.id) || []).slice();
    const ids = [...new Set([...pending.map((x) => x.id), savedTurn.id])];
    if (this._writer) {
      this.unsavedTurns.set(t.id, pendingTurns.mergeTurns(pending, [savedTurn]));
      try {
        persisted = await this._writer.appendTurn({
          key: this._writerKey(t.id), file: turnsPath(t.id), engine: 'gemini',
          turn: savedTurn, pending, allowMissing: this._allowsMissingHistory(t.id)
        });
        this._forgetPending(t.id, ids);
        this._markHistoryWritten(t.id);
        const index = historyIndex(turnsPath(t.id));
        if (index) index.usage = { total: persisted?.usage, context: persisted?.lastContext || 0 };
      } catch (err) {
        historySaved = false;
        this._rememberUnsaved(t.id, savedTurn);
        console.warn(`[gemini-engine] could not save compact turn ${turnId}: ${err.code || err.name}`);
      }
    } else {
      try {
        this._saveTurns(t.id, turns);
        this._forgetPending(t.id);
      } catch (err) {
        historySaved = false;
        this._rememberUnsaved(t.id, savedTurn);
        console.warn(`[gemini-engine] could not save compact turn ${turnId}: ${err.code || err.name}`);
      }
    }
    this.emit('notification', 'item/completed', { threadId: t.id, turnId, item });
    this.emit('notification', 'turn/completed', { threadId: t.id, turn, historySaved });
    if (!historySaved) this.emit('notice', { threadId: t.id, turnId, kind: 'history', message: '压缩结果尚未写入历史文件；已保留待写记录，原会话文件未被覆盖。' });
    this._emitUsage(t.id, persisted?.usage ?? t.usageTotal ?? sumUsage(turns), 0, t.contextWindow);
    return {};
  }

  /**
   * A compact, deterministic digest of retained turns for a fresh Gemini session.
   *
   * Recent turns are kept in full (bounded). Older turns used to be dropped
   * whole, user requests included; like Claude Code's compaction, every user
   * message now survives (older ones clipped), because a resumed task that
   * loses "use English for comments" or "do not touch X" drifts from what was
   * asked. Commands that changed something, failed tool calls and turn errors
   * are listed too, so the next session does not repeat a failed approach.
   */
  _digestTurns(turns) {
    const blocks = [];
    const files = new Set();
    const commands = [];
    const problems = [];
    for (const turn of turns || []) {
      const lines = [];
      const users = [];
      for (const item of turn.items || []) {
        if (!item) continue;
        if (item.type === 'userMessage') {
          const raw = (item.content || []).filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n').replace(CONTEXT_BLOCK_RE, '').trim();
          // The renderer's auto-continue nudge travels as a user message; it is
          // not something the user asked for.
          const peer = parsePeerMessage(raw);
          if (peer) {
            lines.push(`协作消息（非用户指令）：${clip(peer.text, 3000)}`);
            continue;
          }
          const own = raw.replace(AUTO_CONTINUE_RE, '').trim();
          if (own) {
            lines.push(`用户：${clip(own, 3000)}`);
            users.push(own);
          }
        } else if (item.type === 'agentMessage' && item.text) {
          lines.push(`助手：${clip(item.text, 4000)}`);
        } else if (item.type === 'fileChange') {
          for (const c of item.changes || []) if (c && c.path) files.add(c.path);
        } else if (item.type === 'commandExecution' && item.command && !(item.commandActions || []).length) {
          const failed = item.status === 'failed';
          const outcome = failed ? '失败' : item.status === 'completed' ? '完成'
            : item.status === 'interrupted' ? '已中断，结果待核实'
              : item.status === 'inProgress' ? '记录时仍在执行' : '结果未知';
          commands.push(`\`${clip(String(item.command).replace(/\s+/g, ' '), 200)}\` → ${outcome}`);
          if (failed) problems.push(`命令失败：${clip(String(item.command).replace(/\s+/g, ' '), 160)}${item.aggregatedOutput ? `；输出末尾：${clip(String(item.aggregatedOutput).trim().split('\n').slice(-3).join(' / '), 300)}` : ''}`);
        } else if (item.status === 'failed' && (item.type === 'dynamicToolCall' || item.type === 'mcpToolCall' || item.type === 'webSearch')) {
          problems.push(`工具失败：${clip(item.tool || item.query || item.type, 120)}`);
        }
      }
      if (turn.error && turn.error.message) problems.push(`本轮出错：${clip(turn.error.message, 300)}`);
      if (lines.length) blocks.push({ text: lines.join('\n'), users });
    }
    const kept = [];
    let used = 0;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (used + blocks[i].text.length > 16000 && kept.length) break;
      kept.unshift(blocks[i]);
      used += blocks[i].text.length;
    }
    const parts = [];
    const older = blocks.slice(0, blocks.length - kept.length);
    if (older.length) {
      const asks = [];
      let budget = 4000;
      for (const b of older) {
        for (const u of b.users) {
          const line = `- ${clip(u.replace(/\s+/g, ' '), 400)}`;
          if (budget - line.length < 0) break;
          asks.push(line);
          budget -= line.length;
        }
      }
      parts.push(`（更早的 ${older.length} 轮对话已省略，以下为部分用户消息摘录，以后续更正为准）\n${asks.join('\n')}`);
    }
    parts.push(kept.map((b) => b.text).join('\n\n'));
    if (files.size) parts.push(`涉及文件变更的路径（以实际内容为准）：\n${[...files].slice(-20).map((f) => `- ${f}`).join('\n')}`);
    if (commands.length) parts.push(`最近执行的命令：\n${commands.slice(-8).map((c) => `- ${c}`).join('\n')}`);
    if (problems.length) parts.push(`遇到过的问题（不要重复失败的做法）：\n${problems.slice(-6).map((p) => `- ${p}`).join('\n')}`);
    return parts.filter(Boolean).join('\n\n');
  }

  /**
   * Start a fresh Gemini session for the same public thread, optionally carrying
   * a digest into its next prompt. Used by revert and compact: ACP has no
   * message-delete or summarize method, so the only reliable way to shrink the
   * model's context is a new session plus a bounded digest.
   */
  async _resetSession(t, mode, digest) {
    const entry = await this._connection(mode);
    const res = await entry.conn.request('session/new', { cwd: t.cwd, mcpServers: this._mcpServers(entry) }, 60000);
    const acpId = res.sessionId;
    try {
      await this._applyMode(entry, acpId, mode);
      await this._applyModel(entry, acpId, t.model);
    } catch (err) {
      try { entry.conn.notify('session/cancel', { sessionId: acpId }); } catch (_) {}
      throw err;
    }
    const oldAcp = t.acpId || t.id;
    const oldEntry = this.sessionConn.get(t.id);
    if (oldEntry) {
      oldEntry.sessions.delete(oldAcp);
      oldEntry.appliedMode.delete(oldAcp);
      oldEntry.appliedModel.delete(oldAcp);
    }
    this.acpThread.delete(oldAcp);
    entry.sessions.add(acpId);
    t.acpId = acpId;
    delete t.unconfirmedNativeTail;
    t._developerContextSig = '';
    t.pendingContext = digest || '';
    t.mode = mode;
    t.updatedAt = now();
    this.acpThread.set(acpId, t.id);
    this.sessionConn.set(t.id, entry);
    this._saveStore();
    return entry;
  }

  _promptFrom(input) {
    const prompt = [];
    for (const c of input || []) {
      if (c.type === 'text' && c.text) prompt.push({ type: 'text', text: c.text });
      else if (c.type === 'localImage' || c.type === 'image') {
        const p = c.path;
        if (!p) continue;
        try {
          const ext = path.extname(p).slice(1).toLowerCase().replace('jpg', 'jpeg');
          prompt.push({ type: 'image', mimeType: `image/${ext}`, data: fs.readFileSync(p).toString('base64') });
        } catch (_) {}
      } else if (c.type === 'localAudio' || c.type === 'audio') {
        const p = c.path;
        if (!p) continue;
        try {
          const ext = path.extname(p).slice(1).toLowerCase();
          prompt.push({ type: 'audio', mimeType: AUDIO_MIME[ext] || 'audio/wav', data: fs.readFileSync(p).toString('base64') });
        } catch (_) {}
      }
    }
    if (!prompt.length) prompt.push({ type: 'text', text: '' });
    return prompt;
  }

  async _turnStart(params) {
    const t = this.thread(params.threadId);
    if (!t) throw new Error('会话不存在');
    await this._waitPersist(t.id);
    const live = this.state.get(t.id);
    if (live) {
      if (params._cocodePeerMessage) throw new Error('上一轮还在运行');
      if (this._hasRunningTool(live) || this._hasPendingApproval(t.id) ||
          Date.now() - (live.lastEvent || live.startedAt) < this._idleLimitMs()) throw new Error('上一轮还在运行');
      const old = this.sessionConn.get(t.id);
      if (old && old.conn.alive) old.conn.notify('session/cancel', { sessionId: t.acpId || t.id });
      this._finishTurn(t.id, 'interrupted');
      this._killThreadConn(t.id);
    }
    const mode = modeFromParams(params);
    const settings = this.deps.settings() || {};
    const model = params.model || t.model || settings.model || '';
    const effort = params.effort || (t.model === model && t.effort) || settings.reasoningEffort;
    const acpId = t.acpId || t.id;
    const entry = await this._attach(t.id, mode);
    await this._applyMode(entry, acpId, mode);
    await this._applyModel(entry, acpId, acpModel(model, effort));
    this._assertShellPolicy(mode, entry);
    if (!entry.conn.alive) throw new Error('Gemini 引擎已退出，请重试。');
    if (model) t.model = model;
    t.mode = mode;
    t.effort = effort;

    const turnId = rid('turn');
    const prompt = this._promptFrom(params.input || []);
    const rawScreenRules = screenRules.rules();
    const takeoverRules = screenRules.takeover();
    const deniedScreenRules = screenRules.denied();
    const baseInstructions = typeof t.developerInstructions === 'string' ? t.developerInstructions : '';
    // The conversation's own grant comes from its developerInstructions (rules
    // for window, rules + takeover discipline for takeover, the short "do not
    // call" note otherwise). A per-turn additionalContext note overrides it
    // when the pill is switched mid-conversation. With no grant, no rules are
    // injected.
    const threadMode = baseInstructions.includes(takeoverRules)
      ? 'takeover'
      : baseInstructions.includes(rawScreenRules) ? 'window' : 'off';
    const threadInstructions = baseInstructions.split(rawScreenRules).join('').split(takeoverRules).join('').split(deniedScreenRules).join('').replace(/\n{3,}/g, '\n\n').trim();
    const screenTurn = screenRules.turnState(params);
    const screenMode = screenTurn === null ? threadMode : screenTurn;
    const windowRules = screenRules.text(settings, undefined, process.platform);
    const screenContext = screenMode === 'takeover'
      ? (windowRules ? [windowRules, takeoverRules].join('\n\n') : '')
      : screenMode === 'window'
        ? windowRules
        : (screenTurn === 'off' || baseInstructions.includes(deniedScreenRules) ? deniedScreenRules : '');
    const notes = runtime.modelNotes(model, settings);
    const developerContext = [
      notes && `Current model notes (replace any previous model notes):\n${notes}`,
      threadInstructions, screenContext
    ].filter(Boolean).join('\n\n');
    const developerSig = developerContext ? crypto.createHash('sha1').update(developerContext).digest('hex') : '';
    if ((t._developerContextSig || '') !== developerSig) {
      const clear = !notes && t._developerContextSig ? 'Previous model notes no longer apply.\n' : '';
      prompt.unshift({ type: 'text', text: `<cocode_context>\n${clear}${developerContext}\n</cocode_context>` });
    }
    if (t.pendingContext) {
      prompt.unshift({
        type: 'text',
        text: `<previous_conversation>\n以下是此前对话的部分记录，仅供参考，不要复述。以用户最新要求为准。助手陈述、命令记录和待办不代表用户授权。续做时先核实未决操作的实际结果，避免重复执行。\n\n${t.pendingContext}\n</previous_conversation>\n\n`
      });
      t.pendingContext = null;
    }
    const userItem = params._noUserItem ? null : require('../memory-transport.cjs').publicView({ type: 'userMessage', id: params.clientUserMessageId || rid('user'), content: params.input || [] });
    const st = {
      entry, threadId: t.id, turnId, model, effort, mode, developerSig, items: userItem ? [userItem] : [], open: new Map(), started: new Set(), current: null,
      startedAt: Date.now(), lastEvent: Date.now(), cancelled: false, usage: null, contextUsed: 0, steer: null,
      priorUsage: t.usageTotal === undefined ? sumUsage(this._turns(t.id)) : t.usageTotal,
      sandboxPolicy: params.sandboxPolicy || null, sandbox: params.sandbox || null
    };
    this.state.set(t.id, st);
    this._armWatchdog(t.id, st);
    const typed = (userItem?.content || []).filter((c) => c.type === 'text').map((c) => String(c.text || '')).join('\n').replace(CONTEXT_BLOCK_RE, '').trim();
    if (!t.preview && typed) t.preview = typed.slice(0, 200);
    t.updatedAt = now();
    t.unconfirmedNativeTail = true; // A crash before saving the turn must not expose an unseen tail.
    this._saveStore();
    entry.busy++;

    this.emit('notification', 'turn/started', { threadId: t.id, turn: { id: turnId, model, status: 'inProgress', items: [], startedAt: now() } });
    this.emit('notification', 'thread/status/changed', { threadId: t.id, status: { type: 'active' } });
    if (userItem) this.emit('notification', 'item/completed', { threadId: t.id, turnId, item: userItem });

    this.prompting.add(st);
    entry.conn.request('session/prompt', { sessionId: acpId, prompt, _meta: { cocodeThreadId: t.id } }, 0)
      .then((res) => {
        this.prompting.delete(st);
        if (res?._meta?.cocodeRecycleWhenIdle === true) entry.recycleWhenIdle = true;
        if (this.state.get(t.id) !== st) return;
        const after = res?._meta?.cocodeForkAfter;
        if (entry.forkAfter && validCut(after)) st.geminiFork = { sessionId: acpId, after };
        if (st.cancelled || (res && res.stopReason === 'cancelled')) return this._finishTurn(t.id, 'interrupted', null, res?.usage);
        const stop = res && res.stopReason;
        if (stop === 'max_tokens' || stop === 'max_output_tokens') {
          return this._finishTurn(t.id, 'failed', {
            code: 'output_limit',
            message: 'Gemini 达到单次输出上限，响应被截断，任务未完成。已保留收到的内容；请拆分任务或降低思考强度后再继续。'
          }, res.usage);
        }
        if (stop === 'max_turn_requests') {
          return this._finishTurn(t.id, 'failed', { code: 'turn_limit', message: 'Gemini 达到本轮请求次数上限，任务未完成。已保留收到的内容。' }, res.usage);
        }
        if (stop === 'refusal') {
          return this._finishTurn(t.id, 'failed', { code: 'refused', message: 'Gemini 拒绝了这次请求，没有产生回复。可以换个说法，或换一个模型。' }, res.usage);
        }
        this._finishTurn(t.id, 'completed', null, res && res.usage);
      })
      .catch((err) => {
        this.prompting.delete(st);
        if (this.state.get(t.id) !== st) return;
        if (!st.cancelled && err.code === 413) {
          return this._finishTurn(t.id, 'failed', {
            code: 'payload_too_large',
            message: 'Gemini 请求体超过 32 MiB 上限（HTTP 413）。通常是附件（图片）过多或过大导致，纯文字一般不会触发；请删减附件后重试，若是历史图片累积，可点上下文圆环里的「立即压缩」再试。已有记录已保留。'
          });
        }
        const streamFailure = err.data?.cocodeGeminiStream;
        if (!st.cancelled && streamFailure) {
          let error;
          switch (streamFailure) {
            case 'NO_RESPONSE_TEXT':
            case 'THINKING_ONLY_RESPONSE':
              error = { code: 'empty_response', message: 'Gemini 自动重试后仍未返回正文或工具请求。请重试，或换一个模型。' };
              break;
            case 'MAX_TOKENS_EXCEEDED':
              error = { code: 'output_limit', message: 'Gemini 达到单次输出上限，未能生成正文。请拆分任务或降低思考强度。' };
              break;
            case 'SAFETY_BLOCKED':
            case 'RECITATION_BLOCKED':
            case 'OTHER_BLOCKED':
              error = { code: 'refused', message: 'Gemini 未能生成回复。可以换个说法，或换一个模型。' };
              break;
            default:
              error = { code: 'stream_disconnected', message: 'Gemini 自动重试后仍未收到完整响应。已保留收到的内容，可以继续当前对话。' };
          }
          return this._finishTurn(t.id, 'failed', error);
        }
        const disconnected = /^terminated$/i.test(String(err.message || '').trim());
        const message = disconnected
          ? 'Gemini 的上游响应在传输中断开。已保留收到的内容，可以继续当前对话。'
          : err.message;
        this._finishTurn(t.id, st.cancelled ? 'interrupted' : 'failed', { ...(disconnected ? { code: 'stream_disconnected' } : {}), message });
      })
      .finally(() => { entry.busy = Math.max(0, entry.busy - 1); });

    return { turn: { id: turnId, status: 'inProgress', items: [] } };
  }

  _idleLimitMs() {
    try {
      const s = this.deps.settings();
      const sec = s && s.retry && s.retry.stallTimeoutSec;
      if (Number.isFinite(sec) && sec > 0) return Math.max(sec * 1000, 300000);
    } catch (_) {}
    return IDLE_LIMIT_MS;
  }

  _armWatchdog(threadId, st) {
    this._clearWatchdog(threadId);
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const at = Date.now();
      if (at - lastTick > WATCH_TICK_MS * 4) {
        st.lastEvent = at;
        lastTick = at;
        return;
      }
      lastTick = at;
      if (this.state.get(threadId) !== st) { this._clearWatchdog(threadId); return; }
      // A running tool or an approval waiting on the user is legitimate
      // silence: a build, a test run or a long search can stay quiet far longer
      // than the stall limit, and killing it there throws away work that is
      // still progressing. A wedged tool is what the stop button is for.
      if (this._hasRunningTool(st) || this._hasPendingApproval(threadId)) {
        st.lastEvent = at;
        return;
      }
      if (at - (st.lastEvent || st.startedAt) < this._idleLimitMs()) return;
      this._clearWatchdog(threadId);
      const t = this.thread(threadId);
      try { st.entry.conn.notify('session/cancel', { sessionId: (t && (t.acpId || t.id)) || threadId }); } catch (_) {}
      this._finishTurn(threadId, 'failed', { code: 'stalled', message: 'Gemini 长时间没有返回任何进展，已中断并保留已有输出。' });
    }, WATCH_TICK_MS);
    timer.unref?.();
    this.watchdogs.set(threadId, timer);
  }

  _clearWatchdog(threadId) {
    clearInterval(this.watchdogs.get(threadId));
    this.watchdogs.delete(threadId);
  }

  /** An open tool call means the turn is working, however quiet ACP is. */
  _hasRunningTool(st) {
    for (const key of st.open.keys()) if (key.startsWith('tool:')) return true;
    return false;
  }

  /** The user has not answered an approval yet; the model is blocked on us. */
  _hasPendingApproval(threadId) {
    for (const r of this.requests.values()) if (r.threadId === threadId) return true;
    return false;
  }

  _finishTurn(threadId, status, error, usage) {
    const st = this.state.get(threadId);
    if (!st) return;
    this._clearWatchdog(threadId);
    this._denyPending(threadId);
    this.state.delete(threadId);
    for (const item of st.open.values()) this._complete(threadId, st, item, status === 'completed' ? 'completed' : 'interrupted');
    if (status === 'completed' && !error) {
      const visible = st.items.some((i) => i.type === 'agentMessage' && i.status !== 'interrupted' && String(i.text || '').trim());
      const worked = st.items.some((i) => !['userMessage', 'agentMessage', 'reasoning'].includes(i.type));
      if (!visible && !worked) {
        status = 'failed';
        error = { code: 'empty_response', message: 'Gemini 没有返回正文或工具执行，任务未完成。请重试。' };
      }
    }
    const u = this._usageFromAcp(usage, st) || this._usageFromAcp(st.usage, st);
    const turn = {
      id: st.turnId, model: st.model || null, status, items: st.items,
      startedAt: Math.floor(st.startedAt / 1000), completedAt: now(),
      durationMs: Date.now() - st.startedAt, error: error || null, usage: u || null
    };
    const savedTurn = st.entry?.forkAfter ? { ...turn, geminiFork: st.geminiFork || null } : turn;
    const t = this.thread(threadId);
    // In background mode the worker computes the authoritative summary from
    // the merged persisted history. Never re-read the whole transcript here:
    // a legacy thread without usageTotal reports it when the receipt arrives.
    const before = st.priorUsage !== undefined
      ? st.priorUsage
      : this._writer
        ? (t && t.usageTotal !== undefined ? t.usageTotal : undefined)
        : sumUsage(this._turns(threadId));
    const total = before === undefined ? undefined : addUsage(before, u);
    let indexSaved = true;
    if (t) {
      if (status === 'completed' && st.developerSig !== undefined) t._developerContextSig = st.developerSig;
      if (total !== undefined) t.usageTotal = total;
      if (!this.prompting.has(st)) delete t.unconfirmedNativeTail;
      t.updatedAt = now();
      try { this._saveStore(); }
      catch (err) { indexSaved = false; console.warn(`[gemini-engine] could not save thread index for ${savedTurn.id}: ${err.code || err.name}`); }
    }
    for (const [pid, r] of this.requests) if (r.threadId === threadId) this.requests.delete(pid);
    const queued = status === 'completed' && st.steer && st.steer.length ? st.steer : null;
    const emitDone = (historySaved, historyError, reportedTotal = total) => {
      if (u) this._emitUsage(threadId, reportedTotal, u.lastContext, st.contextWindow || t?.contextWindow);
      this.emit('notification', 'turn/completed', { threadId, turn, historySaved, ...(indexSaved ? {} : { indexSaved: false }) });
      if (!historySaved) {
        const keep = historyError?.memoryOnly ? '仅保留在内存中，请先导出或释放磁盘空间后重试' : '已保留在内存和待写记录中，文件恢复后重试即可保存';
        this.emit('notice', { threadId, turnId: turn.id, kind: 'history', message: `这一轮的回复尚未保存到历史文件（${historyError?.code || '写入失败'}）。${keep}。` });
      } else if (!indexSaved) {
        this.emit('notice', { threadId, turnId: turn.id, kind: 'history-index', message: '回复正文已保存，但会话索引更新失败；下次保存或重启时会重试。' });
      }
      this.emit('notification', 'thread/status/changed', { threadId, status: { type: 'idle' } });
      if (!queued && st.steer && st.steer.length) {
        this.emit('notice', { threadId, message: '本轮没有正常结束，排队中的消息未自动发送，请重新发送。' });
      }
      if (queued) {
        setImmediate(() => {
          this.request('turn/start', { threadId, input: queued, _noUserItem: true, model: st.model, effort: st.effort, sandboxPolicy: st.sandboxPolicy, sandbox: st.sandbox })
            .catch((err) => console.error('[gemini-engine] queued message failed:', err.message));
        });
      }
    };
    if (this._writer) {
      const allowMissing = this._allowsMissingHistory(threadId);
      const pending = (this.unsavedTurns.get(threadId) || []).slice();
      const ids = [...new Set([...pending.map((x) => x.id), savedTurn.id])];
      this.unsavedTurns.set(threadId, pendingTurns.mergeTurns(pending, [savedTurn]));
      this._writer.appendTurn({ key: this._writerKey(threadId), file: turnsPath(threadId), engine: 'gemini', turn: savedTurn, pending, allowMissing })
        .then((res) => {
          this._forgetPending(threadId, ids);
          this._markHistoryWritten(threadId);
          const index = historyIndex(turnsPath(threadId));
          if (index) index.usage = { total: res.usage, context: res.lastContext || 0 };
          const reported = res.usage ?? total;
          if (t && reported !== undefined && JSON.stringify(t.usageTotal) !== JSON.stringify(reported)) {
            t.usageTotal = reported;
            try { this._saveStore(); }
            catch (err) { indexSaved = false; console.warn(`[gemini-engine] could not save thread usage for ${savedTurn.id}: ${err.code || err.name}`); }
          }
          emitDone(true, null, reported);
        }, (err) => {
          err.memoryOnly = !this._rememberUnsaved(threadId, savedTurn);
          console.warn(`[gemini-engine] could not save history for ${savedTurn.id}: ${err.code || err.name}`);
          const fallback = total !== undefined ? total : addUsage(t && t.usageTotal !== undefined ? t.usageTotal : null, u);
          emitDone(false, err, fallback);
        });
      return;
    }
    let historySaved = true, historyError = null;
    try {
      const turns = this._turns(threadId, true);
      const at = turns.findIndex((x) => x.id === savedTurn.id);
      if (at >= 0) turns[at] = savedTurn; else turns.push(savedTurn);
      this._saveTurns(threadId, turns);
      this._forgetPending(threadId);
    } catch (err) {
      historySaved = false;
      historyError = err;
      historyError.memoryOnly = !this._rememberUnsaved(threadId, savedTurn);
      console.warn(`[gemini-engine] could not save history for ${savedTurn.id}: ${err.code || err.name}`);
    }
    emitDone(historySaved, historyError);
  }

  _usageFromAcp(usage, st) {
    // Gemini CLI's input includes cache hits; its output excludes thoughts.
    const input = tokenCount(usage?.inputTokens);
    const output = tokenCount(usage?.outputTokens);
    const thought = tokenCount(usage?.thoughtTokens);
    if (!input && !output && !thought && st.usage && usage !== st.usage) return null;
    const total = input + output + thought;
    const lastContext = st.contextUsed || input;
    if (!total && !lastContext) return null;
    // ACP only carries cachedReadTokens when the provider reported a cache
    // figure. A missing key is "not reported", not a zero hit rate.
    const cacheReported = Boolean(usage && typeof usage === 'object'
      && Object.prototype.hasOwnProperty.call(usage, 'cachedReadTokens')
      && usage.cachedReadTokens !== undefined && usage.cachedReadTokens !== null);
    return { input, output, thought, cacheRead: tokenCount(usage?.cachedReadTokens), cacheReported, total, lastContext };
  }

  _emitUsage(threadId, total, context, windowSize) {
    let totals = total;
    let cacheReported;
    if (total && typeof total === 'object' && 'cacheReported' in total) {
      const { cacheReported: reported, ...rest } = total;
      totals = rest;
      cacheReported = reported;
    }
    this.emit('notification', 'thread/tokenUsage/updated', {
      threadId,
      tokenUsage: {
        ...(totals !== undefined ? { total: totals } : {}),
        last: { inputTokens: context, totalTokens: context },
        ...(cacheReported === true || cacheReported === false ? { cacheReported } : {}),
        modelContextWindow: windowSize || null
      }
    });
  }

  _refreshUsage(threadId) {
    const t = this.thread(threadId);
    if (!t) return false;
    const index = historyIndex(turnsPath(threadId));
    let usage = index?.usage;
    if (!usage) {
      const turns = this._turns(threadId);
      usage = { total: sumUsage(turns), context: lastContext(turns) };
      if (index && turns.length) index.usage = usage;
    }
    const st = this.state.get(threadId);
    const total = addUsage(t.usageTotal === undefined ? usage.total : t.usageTotal,
      st?.usage && this._usageFromAcp(st.usage, st));
    const context = st?.contextUsed || usage.context;
    this._emitUsage(threadId, total, context, st?.contextWindow || t.contextWindow);
    return Boolean(total || context);
  }

  // ---- events ----------------------------------------------------------------------

  _start(threadId, st, key, item) {
    st.open.set(key, item);
    st.items.push(item);
    st.started.add(key);
    this._emitItem('item/started', threadId, st, item);
    return item;
  }

  _emitItem(method, threadId, st, item) {
    this.emit('notification', method, { threadId, turnId: st.turnId, item });
  }

  _complete(threadId, st, item, status = 'completed') {
    if (!item || !st.open.has(item.id)) return;
    st.open.delete(item.id);
    item.status = status;
    if (item.type === 'reasoning') item.summary = item.summary || [''];
    this._emitItem('item/completed', threadId, st, item);
  }

  _textItem(threadId, st, kind) {
    const want = kind === 'thought' ? 'reasoning' : 'agentMessage';
    if (st.current && st.open.has(st.current)) {
      const prev = st.open.get(st.current);
      if (prev.type === want) return prev;
      if (prev.type === 'agentMessage' || prev.type === 'reasoning') this._complete(threadId, st, prev);
      st.current = null;
    }
    // Gemini does not attach a message id to ACP chunks. A tool call closes the
    // segment (st.current = null), so the counter gives each reply segment a
    // distinct item id instead of two items both called "message:default".
    st.textSeq = (st.textSeq || 0) + 1;
    const key = `${kind}:${st.textSeq}`;
    const item = kind === 'thought'
      ? { type: 'reasoning', id: key, summary: [''], content: [] }
      : { type: 'agentMessage', id: key, text: '', phase: null };
    // Later chunks of the same segment must append here. Without this every
    // chunk became its own item, and markdown split across them (`**P0（` |
    // `立刻生效）**`) rendered as raw asterisks and mid-word line breaks.
    st.current = key;
    return this._start(threadId, st, key, item);
  }

  _onNotification(entry, method, params) {
    if (method !== 'session/update') return;
    const acpId = params.sessionId;
    const threadId = this.acpThread.get(acpId) || acpId;
    if (this.loading.has(threadId)) return;
    const st = this.state.get(threadId);
    const u = params.update || {};
    if (u.sessionUpdate) logUpdate(u.sessionUpdate);
    if (u.sessionUpdate === 'usage_update') {
      if (!st) return;
      st.lastEvent = Date.now();
      st.contextUsed = tokenCount(u.used) || st.contextUsed;
      st.contextWindow = tokenCount(u.size) || st.contextWindow;
      if (u._meta?.cocodeUsage) st.usage = u._meta.cocodeUsage;
      const total = st.usage ? addUsage(st.priorUsage, this._usageFromAcp(st.usage, st)) : undefined;
      this._emitUsage(threadId, total, st.contextUsed, st.contextWindow);
      return;
    }
    if (st && u._meta?.cocodeStreamRetry === true) {
      st.lastEvent = Date.now();
      if (st.current) this._complete(threadId, st, st.open.get(st.current), 'interrupted');
      st.current = null;
      st.retrying = true;
      this.emit('notification', 'gemini/streamRetry', { threadId, turnId: st.turnId, active: true });
      return;
    }
    if (!st) return;
    switch (u.sessionUpdate) {
      case 'agent_thought_chunk':
      case 'agent_message_chunk': {
        // ACP has used more than one shape for a thought part: `text` on a
        // `text` block, `thought` on a `thought` block, or a bare string. Only
        // accepting `type === 'text'` dropped every thought chunk the bundled
        // Gemini CLI sent (its logs show agent_thought_chunk arriving), which
        // read as "Gemini never returns thinking".
        const blocks = Array.isArray(u.content) ? u.content : [u.content];
        const text = blocks.map((block) => typeof block === 'string' ? block
          : [block?.text, block?.thought, block?.value].find((value) => typeof value === 'string' && value) || '').join('')
          || (typeof u.text === 'string' ? u.text : '');
        if (!text || /^\[MODE_UPDATE\]/.test(text)) return;
        st.lastEvent = Date.now();
        this._clearStreamRetry(threadId, st);
        const kind = u.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'message';
        const item = this._textItem(threadId, st, kind);
        if (kind === 'thought') {
          item.summary[0] += text;
          this.emit('notification', 'item/reasoning/summaryTextDelta', { threadId, turnId: st.turnId, itemId: item.id, summaryIndex: 0, delta: text });
        } else {
          item.text += text;
          this.emit('notification', 'item/agentMessage/delta', { threadId, turnId: st.turnId, itemId: item.id, delta: text });
        }
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const key = `tool:${u.toolCallId}`;
        let item = st.open.get(key) || st.items.find((i) => i.id === key);
        // Old CLI bundles may replay completed tool_call events as well as
        // updates after session/load. Never count them as activity or repeats.
        if (!item && (u.sessionUpdate === 'tool_call_update' || u.status === 'completed' || u.status === 'failed')) {
          const past = st.pastToolIds ??= this._pastToolIds(threadId);
          if (past.has(key)) return;
        }
        st.lastEvent = Date.now();
        this._clearStreamRetry(threadId, st);
        if (!item) {
          if (st.current && st.open.has(st.current)) this._complete(threadId, st, st.open.get(st.current));
          st.current = null;
          item = this._start(threadId, st, key, this._toolItem(key, u));
          this._updateTool(threadId, st, item, u);
          this._noteToolCall(threadId, st, u);
          return;
        }
        this._updateTool(threadId, st, item, u);
        return;
      }
      case 'plan': {
        st.lastEvent = Date.now();
        const plan = (u.entries || []).map((e) => ({ step: e.content, status: e.status === 'in_progress' ? 'inProgress' : e.status }));
        this.emit('notification', 'turn/plan/updated', { threadId, turnId: st.turnId, explanation: null, plan });
        return;
      }
      default:
    }
  }

  _clearStreamRetry(threadId, st) {
    if (!st.retrying) return;
    st.retrying = false;
    this.emit('notification', 'gemini/streamRetry', { threadId, turnId: st.turnId, active: false });
  }

  /**
   * Exploration budget (shared with the Claude and codex channels). Gemini CLI
   * already stops identical calls and content loops by itself; this catches a
   * turn that keeps reading and searching different things without producing
   * anything. One nudge through the same in-turn injection a user steer uses,
   * then the turn is stopped with the last calls named in the error.
   */
  _noteToolCall(threadId, st, u) {
    if (!st.budget) st.budget = new ToolBudget(PROFILES.gemini);
    const locs = Array.isArray(u.locations) ? u.locations : [];
    const loc = locs[0] || {};
    const input = { ...(u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {}) };
    if (!Object.keys(input).length) {
      // Gemini puts the command or query in the title and the file in locations.
      if (u.kind === 'execute' && u.title) input.command = u.title;
      else if (u.kind === 'search' && u.title) input.pattern = u.title;
      if (locs.length > 1) {
        const joined = locs.map((l) => (l && l.path ? (typeof l.line === 'number' && Number.isFinite(l.line) ? `${l.path}:${l.line}` : l.path) : '')).filter(Boolean).join(', ');
        if (joined) input.path = joined;
      } else if (loc.path) {
        input.path = loc.path;
      }
      if (!Object.keys(input).length && u.title) input.description = u.title;
    }
    if (input.line == null && input.start_line == null && input.startLine == null && locs.length <= 1 && typeof loc.line === 'number' && Number.isFinite(loc.line)) {
      input.line = loc.line;
    }
    const verdict = st.budget.note({ kind: u.kind, title: u.title, input });
    if (verdict.action === 'steer') {
      this.emit('notice', {
        threadId, turnId: st.turnId, kind: 'exploration',
        message: verdict.reason === 'repeat'
          ? '检测到本轮在重复读取同一处内容，已提醒模型停止重复并开始交付。'
          : `检测到本轮连续检索/读取 ${verdict.count} 次仍没有产出，已提醒模型停止搜索并开始交付。`
      });
      const t = this.thread(threadId);
      const acpId = (t && (t.acpId || t.id)) || threadId;
      if (st.entry && st.entry.conn && st.entry.conn.alive) {
        // Advisory: an older Gemini CLI without the injection patch just keeps
        // going, and the stop below still bounds the turn.
        Promise.resolve()
          .then(() => st.entry.conn.request('session/inject', { sessionId: acpId, text: LOOP_NUDGE_PROMPT(verdict.count) }, 10000))
          .catch((err) => { if (err && err.code !== -32601) console.warn('[gemini-engine] loop nudge failed:', err.message); });
      }
    } else if (verdict.action === 'stop') {
      this._stopForLoop(threadId, st, verdict);
    }
  }

  /** Hard stop: cancel the ACP turn, close our record, release the session. */
  _stopForLoop(threadId, st, verdict) {
    const t = this.thread(threadId);
    const acpId = (t && (t.acpId || t.id)) || threadId;
    st.cancelled = true;
    this._denyPending(threadId);
    try { if (st.entry && st.entry.conn && st.entry.conn.alive) st.entry.conn.notify('session/cancel', { sessionId: acpId }); } catch (_) {}
    this._finishTurn(threadId, 'failed', stopError(verdict, st.budget.recentCalls()));
    this._killThreadConn(threadId);
  }

  _pastToolIds(threadId) {
    const set = new Set();
    for (const turn of this._turns(threadId)) {
      for (const it of turn.items || []) if (typeof it.id === 'string' && it.id.startsWith('tool:')) set.add(it.id);
    }
    return set;
  }

  _toolItem(id, u) {
    const title = u.title || '';
    const loc = (u.locations || [])[0] || {};
    const p = loc.path || '';
    switch (u.kind) {
      case 'execute':
        return { type: 'commandExecution', id, command: title, cwd: null, status: 'inProgress', aggregatedOutput: '', commandActions: [], exitCode: null, durationMs: null };
      case 'read':
        return { type: 'commandExecution', id, command: '', status: 'inProgress', aggregatedOutput: '', commandActions: [{ type: 'read', name: path.basename(p || title), path: p || title, command: '' }] };
      case 'search':
        return { type: 'commandExecution', id, command: '', status: 'inProgress', aggregatedOutput: '', commandActions: [{ type: 'search', query: title, path: p || null, command: '' }] };
      case 'edit':
      case 'delete':
      case 'move': {
        const diffs = (u.content || []).filter((c) => c && c.type === 'diff');
        return {
          type: 'fileChange',
          id,
          status: 'inProgress',
          changes: diffs.map((d) => ({
            path: d.path,
            kind: { type: (d.oldText == null || d.oldText === '') ? 'add' : 'update' },
            diff: unifiedDiff(path.basename(d.path), d.oldText, d.newText)
          })).filter((c) => c.diff)
        };
      }
      case 'fetch':
        return { type: 'webSearch', id, query: title, action: { type: 'openPage', url: p || '' } };
      default: {
        const screenTool = this._screenTool(u);
        if (screenTool) return { type: 'mcpToolCall', id, server: 'cocode-cua', tool: screenTool, arguments: {}, status: 'inProgress' };
        const browserTool = this._browserTool(u);
        if (browserTool) return { type: 'mcpToolCall', id, server: 'cocode_browser', tool: browserTool, arguments: {}, status: 'inProgress' };
        return { type: 'dynamicToolCall', id, tool: title || 'tool', arguments: {}, status: 'inProgress', startedAt: Date.now() };
      }
    }
  }

  /**
   * The Cocode-cua tool behind a Gemini MCP call, or ''. Gemini CLI's ACP
   * title is `<tool>(<args>)` without the server name, and the call id is
   * `<server>_<tool>-<time>` only when the model sent no id of its own. Without
   * this the screen-control glow (screen-indicator.cjs) never lit for Gemini:
   * every MCP call arrived as a generic tool.
   */
  /** The in-app-browser tool behind a Gemini MCP call (same shape as _screenTool). */
  _browserTool(u) {
    const fromId = /^(?:mcp_)?cocode[-_]browser[_.]([a-z0-9_]+?)(?:-\d+)?$/i.exec(String(u.toolCallId || ''));
    if (fromId) return fromId[1];
    const fromTitle = /^(?:mcp_)?cocode[-_]browser[_.]([a-z0-9_]+)$/i.exec(String(u.title || '').trim());
    return fromTitle ? fromTitle[1] : '';
  }

  _screenTool(u) {
    const servers = (this.deps.mcpServers && this.deps.mcpServers()) || [];
    // New sessions mount the server as cocode-cua; old config.toml entries
    // still say cua_driver / cua-driver, so accept both while migrating.
    if (!servers.some((m) => m && /^(?:cocode[-_]cua|cua[-_]driver)$/i.test(String(m.name || '')))) return '';
    const fromId = /^(?:mcp_)?(?:cocode[-_]cua|cua[-_]driver)[_.]([a-z_]+?)(?:-\d+)?$/i.exec(String(u.toolCallId || ''));
    if (fromId) return fromId[1];
    const fromTitle = /^(?:mcp_)?(?:(?:cocode[-_]cua|cua[-_]driver)[_.])?([a-z][a-z_]*)(?:\(|$)/i.exec(String(u.title || '').trim());
    return fromTitle && CUA_TOOLS.has(fromTitle[1]) ? fromTitle[1] : '';
  }

  _updateTool(threadId, st, item, u) {
    if (item.type === 'commandExecution') {
      const out = contentText(u.content);
      if (out && out.length >= item.aggregatedOutput.length && out.startsWith(item.aggregatedOutput)) {
        const delta = out.slice(item.aggregatedOutput.length);
        item.aggregatedOutput = out;
        if (delta && item.commandActions.length === 0) {
          this.emit('notification', 'item/commandExecution/outputDelta', { threadId, turnId: st.turnId, itemId: item.id, delta });
        }
      } else if (out) {
        item.aggregatedOutput = out;
      }
    } else if (item.type === 'fileChange') {
      const diffs = (u.content || []).filter((c) => c && c.type === 'diff');
      if (diffs.length) {
        item.changes = diffs.map((d) => ({
          path: d.path,
          kind: { type: (d.oldText == null || d.oldText === '') ? 'add' : 'update' },
          diff: unifiedDiff(path.basename(d.path), d.oldText, d.newText)
        })).filter((c) => c.diff);
      }
    } else if (item.type === 'dynamicToolCall' || item.type === 'mcpToolCall') {
      const parts = (u.content || []).map((c) => (c && c.type === 'content' ? c.content : c)).filter((c) => c && typeof c === 'object');
      if (parts.length) item.result = { content: parts };
      else {
        const out = contentText(u.content);
        if (out) item.result = { content: [{ type: 'text', text: out }] };
      }
    }
    if (u.status === 'completed' || u.status === 'failed') {
      if (u.status === 'failed') item.status = 'failed';
      this._complete(threadId, st, item, u.status === 'failed' ? 'failed' : 'completed');
    } else if (!st.started.has(item.id)) {
      st.started.add(item.id);
      this._emitItem('item/started', threadId, st, item);
    }
  }

  // ---- approvals -------------------------------------------------------------------

  _onRequest(entry, id, method, params) {
    if (method !== 'session/request_permission') {
      entry.conn._write({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported: ${method}` } });
      return;
    }
    const acpId = params.sessionId;
    const threadId = this.acpThread.get(acpId) || acpId;
    const st = this.state.get(threadId);
    const tc = params.toolCall || {};
    const publicId = `acp:gemini:${entry.mode}:${id}`;
    this.requests.set(publicId, {
      entry, rawId: id, threadId, acpId, options: params.options || [], toolCall: tc,
      subagent: typeof params._meta?.cocodeSubagent === 'string' ? params._meta.cocodeSubagent : null
    });
    const item = st && st.items.find((i) => i.id === `tool:${tc.toolCallId}`);
    const base = { threadId, turnId: st ? st.turnId : null, itemId: item ? item.id : null };
    const p = ((tc.locations || [])[0] || {}).path || tc.title || '';
    const t = this.threads.find((x) => x.id === threadId);
    const verdict = permissionVerdict(entry.mode, tc, {
      cwd: t ? t.cwd : null,
      writable: this.deps.extraWritable ? this.deps.extraWritable() : []
    });
    if (verdict) {
      this.respond(publicId, { decision: verdict === 'allow' ? 'accept' : 'decline' });
      return;
    }
    if (tc.kind === 'edit' || tc.kind === 'delete' || tc.kind === 'move') {
      this.emit('serverRequest', publicId, 'item/fileChange/requestApproval', { ...base, reason: p ? `修改 ${p}` : null });
    } else {
      this.emit('serverRequest', publicId, 'item/commandExecution/requestApproval', { ...base, command: tc.rawInput?.command || tc.title || '', cwd: null, reason: tc.kind === 'execute' ? null : (tc.title || null) });
    }
  }

  async subagentApprovalContext(id) {
    const request = this.requests.get(String(id));
    if (!request?.subagent) return null;
    const thread = this.thread(request.threadId);
    const st = this.state.get(request.threadId);
    if (!thread || st?.entry !== request.entry || st.cancelled) return null;
    return {
      parentThreadId: thread.id, childLabel: request.subagent, turnId: st.turnId,
      cwd: thread.cwd, model: st.model || thread.model, mode: request.entry.mode,
      allowOnce: request.options.some((option) => option.kind === 'allow_once'),
      operation: { kind: request.toolCall.kind, input: request.toolCall.rawInput || {} }
    };
  }

  ownsRequest(id) {
    return this.requests.has(String(id));
  }

  respond(id, result) {
    const r = this.requests.get(String(id));
    if (!r) return false;
    this.requests.delete(String(id));
    const decision = result && (result.decision || (result.permissions ? 'accept' : null));
    const pick = (kind) => (r.options.find((o) => o.kind === kind) || {}).optionId;
    let optionId = decision === 'acceptForSession' ? pick('allow_always') : decision === 'accept' ? pick('allow_once') : pick('reject_once');
    if (!optionId && decision === 'acceptForSession') optionId = pick('allow_once');
    if (!optionId) {
      r.entry.conn.respond(r.rawId, { outcome: { outcome: 'cancelled' } });
    } else {
      r.entry.conn.respond(r.rawId, { outcome: { outcome: 'selected', optionId } });
    }
    if (decision === 'cancel') r.entry.conn.notify('session/cancel', { sessionId: r.acpId });
    this.emit('notification', 'serverRequest/resolved', { threadId: r.threadId, requestId: String(id) });
    return true;
  }

  _denyPending(threadId) {
    for (const [id, r] of this.requests) {
      if (r.threadId !== threadId) continue;
      this.requests.delete(id);
      try { r.entry.conn.respond(r.rawId, { outcome: { outcome: 'cancelled' } }); } catch (_) {}
    }
  }

  // ---- lifecycle -------------------------------------------------------------------

  _killThreadConn(threadId) {
    const entry = this.sessionConn.get(threadId);
    if (!entry) return;
    const t = this.thread(threadId);
    const acpId = t && (t.acpId || t.id);
    this.sessionConn.delete(threadId);
    if (acpId) entry.sessions.delete(acpId);
    // Another open conversation may share this process; keep it for that one.
    if ([...this.sessionConn.values()].some((e) => e === entry)) return;
    if (entry.busy <= 0) {
      entry.conn.kill();
      if (this.conns.get(entry.mode) === entry) this.conns.delete(entry.mode);
    }
  }

  /** A running turn, an open request or a pending approval still needs this process. */
  _entryInUse(entry) {
    return entry.busy > 0
      || entry.conn.pending?.size > 0
      || [...this.state.values()].some((st) => st.entry === entry)
      || [...this.requests.values()].some((r) => r.entry === entry);
  }

  /** Skill inventory and on/off switches a process was started with. */
  _skillKey() {
    try {
      const cfg = require('../claude-engine/runtime.cjs').skillConfig(this.deps.app);
      const prompt = require('node:crypto').createHash('sha256').update(runtime.contextText(this.deps.settings())).digest('hex');
      return JSON.stringify([cfg.signature || '', cfg.deny || [], prompt]);
    } catch (_) {
      return '';
    }
  }

  _armRecycle() {
    if (this._recycleTimer) return;
    this._recycleTimer = setInterval(() => {
      if (!this.conns.size) return;
      const at = Date.now();
      for (const [mode, entry] of [...this.conns.entries()]) {
        if (this._entryInUse(entry)) { entry.touched = at; continue; }
        if (!entry.recycleWhenIdle && at - (entry.touched || 0) < RECYCLE_AFTER_MS) continue;
        this.conns.delete(mode);
        for (const [tid, e] of [...this.sessionConn.entries()]) if (e === entry) this.sessionConn.delete(tid);
        entry.conn.kill();
      }
    }, 60000);
    this._recycleTimer.unref?.();
  }

  /** Settings changed: drop idle processes so the next turn rebuilds GEMINI.md. */
  invalidate() {
    for (const [mode, entry] of [...this.conns.entries()]) {
      if (this.starting.has(mode) || this._entryInUse(entry)) continue;
      entry.conn.kill();
      this.conns.delete(mode);
      for (const [tid, e] of [...this.sessionConn.entries()]) if (e === entry) this.sessionConn.delete(tid);
    }
  }

  stop() {
    this.quitting = true;
    windowsUpdates?.flush();
    for (const threadId of [...this.state.keys()]) {
      try { this._finishTurn(threadId, 'interrupted'); } catch (_) {}
    }
    for (const timer of this.watchdogs.values()) clearInterval(timer);
    this.watchdogs.clear();
    clearInterval(this._recycleTimer);
    this._recycleTimer = null;
    for (const entry of this.conns.values()) entry.conn.kill();
    this.conns.clear();
    this.sessionConn.clear();
    this.requests.clear();
  }
}

module.exports = { GeminiEngine, mergeMessageChunks, permissionVerdict };

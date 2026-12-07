'use strict';

/*
 * Conversations a DSH plugin starts and drives itself (capability C3:
 * sessionController, workspaceRegistry) — the "cloud fish" plugins live in a
 * conversation of their own and wake up on a schedule.
 *
 * Boundaries:
 *   - A plugin's workspaces and conversations are inside its own data folder
 *     (<CONFIG_DIR>/plugin-data/<dir>); it cannot open a writable session in
 *     the user's projects.
 *   - It can name, prompt and list only the conversations it created.
 *   - Its turns go through the same router as the window (engine choice,
 *     plugin instructions, per-turn context), ask for approval on request, and
 *     are limited per hour (LIMITS.hourlyTurns).
 *   - A prompt to a busy conversation waits for its turn to end (DSH 'queue').
 * The conversations show in the sidebar under the plugin's workspace, so the
 * user can read, take over or delete them.
 */

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, writeFileAtomic } = require('./paths.cjs');
const capabilities = require('./plugin-capabilities.cjs');

const STATE_FILE = path.join(CONFIG_DIR, 'plugin-sessions.json');
const HOUR = 60 * 60 * 1000;
const MAX_PROMPT_CHARS = 20000;
const QUEUE_WAIT_MS = 15 * 60 * 1000;
const NOTE = '这个会话由用户开启的 DeepSeek Harness 插件自动发起和驱动。需要改动工作区以外的文件或执行有风险的操作时，先请求批准。';

const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };

function inside(root, p) {
  const rel = path.relative(real(root), real(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** DSH prompt content (text, or content blocks) → text. */
function promptText(o) {
  if (typeof o.text === 'string') return o.text;
  const blocks = Array.isArray(o.content) ? o.content : o.message && Array.isArray(o.message.content) ? o.message.content : [];
  return blocks.map((b) => (typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
}

class PluginSessions {
  /**
   * @param {object} deps
   * @param {(method: string, params: object) => Promise<any>} deps.rpc  the window's router
   * @param {() => object} deps.settings
   * @param {{ list: () => object[], add: (dir: string) => object, rename: (id: string, name: string) => void, get: (id: string) => object|null }} deps.projects
   * @param {(dir: string) => string} deps.dataDir  a plugin's data folder
   * @param {(dir: string) => string} [deps.nameOf] a plugin's display name
   * @param {() => void} [deps.projectsChanged]
   * @param {string} [deps.stateFile]
   */
  constructor(deps) {
    this.deps = deps;
    this.file = deps.stateFile || STATE_FILE;
    this.threads = this.load(); // threadId -> { dir, cwd, title, at }
    this.active = new Set(); // threads with a turn running
    this.idle = new Map(); // threadId -> [resolve]
    this.turns = new Map(); // dir -> [timestamps of turns it started]
    this.off = capabilities.register('session', (ctx, method, args) => this.handle(ctx.dir, method, args));
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      return new Map(Object.entries(j.threads || {}));
    } catch (_) {
      return new Map();
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileAtomic(this.file, JSON.stringify({ threads: Object.fromEntries(this.threads) }, null, 2));
    } catch (err) {
      console.error('[plugin-sessions] not saved:', err.message);
    }
  }

  owns(dir, threadId) {
    const t = this.threads.get(String(threadId || ''));
    return Boolean(t && t.dir === dir);
  }

  /** Conversations a plugin started, for the settings page. */
  countOf(dir) {
    let n = 0;
    for (const t of this.threads.values()) if (t.dir === dir) n++;
    return n;
  }

  hourlyLimit(dir) {
    const c = (this.deps.settings().pluginHost || {})[dir] || {};
    return Number.isInteger(c.hourlyTurns) ? c.hourlyTurns : capabilities.LIMITS.hourlyTurns;
  }

  /** Turns started in the last hour, and the limit. */
  turnsOf(dir) {
    const now = Date.now();
    const list = (this.turns.get(dir) || []).filter((t) => now - t < HOUR);
    this.turns.set(dir, list);
    return { lastHour: list.length, limit: this.hourlyLimit(dir) };
  }

  /** Engine notifications: which conversations are busy. */
  notification(method, params) {
    const id = params && params.threadId;
    if (!id) return;
    if (method === 'turn/started') this.active.add(id);
    else if (method === 'turn/completed') {
      this.active.delete(id);
      const waiting = this.idle.get(id);
      if (waiting) {
        this.idle.delete(id);
        for (const fn of waiting) fn();
      }
    } else if (method === 'thread/deleted' || method === 'thread/archived') {
      if (this.threads.delete(id)) this.save();
    }
  }

  async handle(dir, method, args) {
    const o = (args && args[0]) || {};
    switch (method) {
      case 'create': return this.create(dir, o);
      case 'prompt': return this.prompt(dir, o);
      case 'rename': return this.rename(dir, o);
      case 'list': return this.list(dir);
      case 'stat': return this.stat(dir, args && args[0]);
      case 'workspaces': return this.workspaces(dir);
      case 'createWorkspace': return this.createWorkspace(dir, args[0], args[1]);
      default: throw new Error(`unknown session method ${method}`);
    }
  }

  // ---- workspaces -----------------------------------------------------------------

  /** The CoCode projects inside this plugin's own folder, DSH-shaped. */
  workspaces(dir) {
    const root = this.deps.dataDir(dir);
    return this.deps.projects.list()
      .filter((p) => p && p.path && inside(root, p.path))
      .map((p) => ({
        id: p.id,
        path: p.path,
        title: p.name,
        sessionIds: [...this.threads].filter(([, t]) => t.dir === dir && t.cwd === p.path).map(([id]) => id)
      }));
  }

  createWorkspace(dir, folder, title) {
    const root = this.deps.dataDir(dir);
    const target = path.resolve(root, String(folder || ''));
    if (!inside(root, target)) throw Object.assign(new Error('插件只能在它自己的文件夹里建工作区'), { code: 'EACCES' });
    fs.mkdirSync(target, { recursive: true });
    const p = this.deps.projects.add(target);
    const name = String(title || '').trim().slice(0, 60);
    if (name && p.name !== name) this.deps.projects.rename(p.id, name);
    if (this.deps.projectsChanged) this.deps.projectsChanged();
    return this.workspaces(dir).find((w) => w.id === p.id);
  }

  // ---- conversations --------------------------------------------------------------

  async create(dir, o) {
    if (o.sessionId && this.owns(dir, o.sessionId)) return { sessionId: String(o.sessionId) };
    const root = this.deps.dataDir(dir);
    let cwd = root;
    if (o.workspaceId) {
      const p = this.deps.projects.get(String(o.workspaceId));
      if (!p) throw new Error('没有这个工作区');
      cwd = p.path;
    } else if (o.cwd) {
      cwd = path.resolve(root, String(o.cwd));
    }
    if (!inside(root, cwd)) throw Object.assign(new Error('插件只能在它自己的文件夹里开会话'), { code: 'EACCES' });
    fs.mkdirSync(cwd, { recursive: true });
    const settings = this.deps.settings();
    const res = await this.deps.rpc('thread/start', {
      cwd,
      model: settings.model || null,
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      developerInstructions: NOTE
    });
    const threadId = res && res.thread && res.thread.id;
    if (!threadId) throw new Error('会话没有建起来');
    const title = String(o.title || (this.deps.nameOf ? this.deps.nameOf(dir) : dir)).slice(0, 60);
    this.threads.set(threadId, { dir, cwd, title, at: Date.now() });
    this.save();
    await this.deps.rpc('thread/name/set', { threadId, name: title }).catch(() => {});
    return { sessionId: threadId };
  }

  async rename(dir, o) {
    const id = String(o.sessionId || '');
    if (!this.owns(dir, id)) throw Object.assign(new Error('插件只能改它自己开的会话'), { code: 'EACCES' });
    const name = String(o.title || '').trim().slice(0, 60);
    if (!name) return { ok: false };
    await this.deps.rpc('thread/name/set', { threadId: id, name });
    this.threads.get(id).title = name;
    this.save();
    return { ok: true };
  }

  list(dir) {
    const items = [...this.threads].filter(([, t]) => t.dir === dir).map(([id, t]) => ({ sessionId: id, id, title: t.title, cwd: t.cwd }));
    return { items };
  }

  /** sessionPersistence.stat for a conversation the plugin started (others read as absent). */
  stat(dir, id) {
    const sid = String(id || '');
    if (!this.owns(dir, sid)) return null;
    const t = this.threads.get(sid);
    return { header: { id: sid, cwd: t.cwd, title: t.title, createdAt: t.at }, revision: String(t.at) };
  }

  /** Wait until a conversation has no turn running. */
  whenIdle(id) {
    if (!this.active.has(id)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('会话一直在忙，这条消息没有发出去')), QUEUE_WAIT_MS);
      if (timer.unref) timer.unref();
      const list = this.idle.get(id) || [];
      list.push(() => { clearTimeout(timer); resolve(); });
      this.idle.set(id, list);
    });
  }

  async prompt(dir, o) {
    const id = String(o.sessionId || '');
    if (!this.owns(dir, id)) throw Object.assign(new Error('插件只能给它自己开的会话发消息'), { code: 'EACCES' });
    const text = promptText(o).trim();
    if (!text) throw new Error('消息是空的');
    if (text.length > MAX_PROMPT_CHARS) throw new Error(`消息太长（${text.length} 字）`);
    const cap = this.turnsOf(dir);
    const limit = Number.isInteger(o.limit) && o.limit > 0 ? o.limit : cap.limit;
    const lastHour = cap.lastHour;
    if (lastHour >= limit) {
      throw Object.assign(new Error(`这个插件一小时内已经发起了 ${lastHour} 轮对话（上限 ${limit}），稍后再试`), { code: 'ERATE' });
    }
    // Counted before waiting, so a burst of queued prompts cannot exceed the limit.
    this.turns.get(dir).push(Date.now());
    await this.whenIdle(id);
    const settings = this.deps.settings();
    const params = {
      threadId: id,
      input: [{ type: 'text', text, text_elements: [] }],
      model: o.model || settings.model || null,
      summary: 'auto',
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: settings.allowNetwork === true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
    };
    let res;
    try {
      res = await this.deps.rpc('turn/start', params);
    } catch (err) {
      // After a restart the conversation is not loaded in the engine yet.
      if (!/not (?:found|loaded)|unknown thread|no thread|不存在/i.test(String(err && err.message))) throw err;
      await this.deps.rpc('thread/resume', { threadId: id });
      res = await this.deps.rpc('turn/start', params);
    }
    this.active.add(id);
    return { ok: true, turnId: (res && res.turn && res.turn.id) || null };
  }

  close() {
    this.off();
  }
}

module.exports = { PluginSessions, promptText, STATE_FILE };

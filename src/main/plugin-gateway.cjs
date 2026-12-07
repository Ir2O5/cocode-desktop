'use strict';

/*
 * The Typert gateway: the RPC surface a real DeepSeek Harness host exposes to
 * plugins that drive conversations themselves (`dsh-im` and the IM bridges).
 *
 * A DSH plugin calls `ctx.typertGateway.invoke({ namespace, method, args })`
 * and gets one value back; `stream()` returns a first frame (a baseline or a
 * snapshot) and then stays open. CoCode has no Typert, so each endpoint is
 * translated to what the app already does:
 *
 *   session/create, prompt, rename, cancel, list, projections, page, modelCatalog
 *   workspace/follow, create, rename
 *   permissionPresets/catalog
 *   commands/execute
 *
 * Boundaries are the ones from C3 (plugin-sessions.cjs): a plugin's
 * conversations live in its own data folder, a prompt to a busy conversation
 * waits, and every turn is counted. IM chats are driven by the user, so they
 * get a higher hourly cap than a self-waking plugin's 6.
 *
 * History is what dsh-im polls to find the answer (session/page). Its events
 * therefore have to look like DSH's: turn/start, user/message (carrying the
 * rpcId of the prompt that started it), assistant/message and turn/end.
 */

const capabilities = require('./plugin-capabilities.cjs');

const PROVIDER = 'cocode';
const IM_TURNS_PER_HOUR = 60;
const PROMPT_BIND_MS = 30 * 60 * 1000;

/** What dsh-im expects from a failing gateway call. */
class TypertError extends Error {
  constructor(code, endpoint, message, details) {
    super(message);
    this.name = 'TypertGatewayError';
    this.code = code;
    this.endpoint = endpoint;
    this.details = details && typeof details === 'object' ? details : {};
  }
}

const textOf = (content) => (Array.isArray(content) ? content : [])
  .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
  .filter(Boolean)
  .join('\n');

const itemText = (item) => {
  if (!item) return '';
  if (typeof item.text === 'string') return item.text;
  return textOf(item.content);
};

class PluginGateway {
  /**
   * @param {object} deps
   * @param {import('./plugin-sessions.cjs').PluginSessions} deps.sessions
   * @param {(method: string, params: object) => Promise<any>} deps.rpc
   * @param {() => object} deps.settings
   * @param {{ list: () => object[], add: (dir: string) => object, rename: (id: string, name: string) => void, get: (id: string) => object|null }} deps.projects
   * @param {() => Promise<Array<{ id: string, name?: string }>>} deps.models
   * @param {{ runCommand: (threadId: string, line: string, context: object) => Promise<any> }} deps.bridge
   * @param {(dir: string) => string} deps.dataDir
   * @param {() => void} [deps.projectsChanged]
   */
  constructor(deps) {
    this.deps = deps;
    this.selection = new Map(); // threadId -> { provider, model }
    this.pending = new Map(); // threadId -> { rpcId, known: Set<string>, turnId, at }
    this.catalog = null;
    this.off = capabilities.register('gateway', (ctx, method, args) => this.handle(ctx.dir, method, args));
  }

  handle(dir, method, args) {
    const o = (args && args[0]) || {};
    if (method === 'invoke') return this.invoke(dir, o);
    if (method === 'stream') return this.stream(dir, o);
    throw new Error(`unknown gateway method ${method}`);
  }

  // ---- dispatch ---------------------------------------------------------------

  async invoke(dir, req) {
    const endpoint = `${req && req.namespace}/${req && req.method}`;
    const args = (req && req.args) || {};
    try {
      switch (endpoint) {
        case 'session/create': return await this.createSession(dir, args);
        case 'session/prompt': return await this.prompt(dir, args);
        case 'session/rename': return await this.renameSession(dir, args);
        case 'session/cancel': return await this.cancel(dir, args);
        case 'session/list': return await this.listSessions(dir, args);
        case 'session/modelCatalog': return await this.modelCatalog();
        case 'session/selectModel': return await this.selectModel(dir, args);
        case 'session/projections': return await this.projections(dir, args);
        case 'session/page': return await this.history(dir, args);
        case 'workspace/create': return await this.createWorkspace(dir, args);
        case 'workspace/rename': return await this.renameWorkspace(dir, args);
        case 'permissionPresets/catalog': return this.permissionCatalog();
        case 'commands/execute': return await this.executeCommand(dir, args);
        case 'host/describe': return { ready: true, transport: 'cocode' };
        default:
          throw new TypertError('gateway/endpoint-not-found', endpoint, `CoCode 没有提供 ${endpoint}`);
      }
    } catch (err) {
      if (err instanceof TypertError) throw err;
      throw new TypertError((err && err.code) || 'gateway/internal', endpoint, String((err && err.message) || err));
    }
  }

  /** First frame of a follow stream; dsh-im only reads the baseline. */
  async stream(dir, req) {
    const endpoint = `${req && req.namespace}/${req && req.method}`;
    if (endpoint === 'workspace/follow') return { frames: [{ type: 'baseline', value: await this.workspaceBaseline(dir) }] };
    if (endpoint === 'session/follow') {
      const args = (req && req.args) || {};
      const sessionId = (args.request && args.request.address && args.request.address.sessionId) || (args.request && args.request.sessionId);
      const frame = await this.snapshot(dir, sessionId);
      return { frames: [frame] };
    }
    throw new TypertError('gateway/endpoint-not-found', endpoint, `CoCode 没有提供 ${endpoint}`);
  }

  // ---- conversations ------------------------------------------------------------

  async createSession(dir, args) {
    const p = args.request || {};
    const r = await this.deps.sessions.create(dir, {
      workspaceId: p.workspaceId,
      cwd: p.cwd,
      title: p.title,
      sessionId: p.sessionId
    });
    if (p.agentPreset !== undefined && p.agentPreset !== null) {
      // CoCode has a single preset; an IM bot asking for another one still runs.
      this.selection.delete(r.sessionId);
    }
    return { sessionId: r.sessionId };
  }

  async prompt(dir, args) {
    const p = args.request || {};
    const sessionId = String(p.sessionId || '');
    const text = textOf(p.content).trim();
    if (!text) throw new TypertError('gateway/arguments-invalid', 'session/prompt', '消息是空的');
    const known = await this.turnIds(sessionId);
    const r = await this.deps.sessions.prompt(dir, {
      sessionId,
      text,
      model: this.modelOf(sessionId),
      limit: IM_TURNS_PER_HOUR
    });
    this.bindPrompt(sessionId, String(p.requestId || ''), known, r.turnId);
    return { accepted: true, turnId: r.turnId || null };
  }

  async renameSession(dir, args) {
    const p = args.request || {};
    await this.deps.sessions.rename(dir, { sessionId: p.sessionId, title: p.title });
    return { ok: true };
  }

  async cancel(dir, args) {
    const p = args.request || {};
    const sessionId = String(p.sessionId || '');
    if (!this.deps.sessions.owns(dir, sessionId)) {
      throw new TypertError('session-not-found', 'session/cancel', '没有这个会话');
    }
    await this.deps.rpc('turn/interrupt', { threadId: sessionId }).catch(() => null);
    return { ok: true };
  }

  async listSessions(dir) {
    const { items } = this.deps.sessions.list(dir);
    return {
      items: items.map((t) => {
        const meta = this.deps.sessions.threads.get(t.sessionId) || {};
        const selection = this.modelOf(t.sessionId);
        return {
          sessionId: t.sessionId,
          title: t.title,
          cwd: t.cwd,
          updatedAt: meta.at || null,
          projections: {
            values: {
              modelSelection: selection ? { lastUsed: { provider: PROVIDER, model: selection } } : undefined,
              permissions: { currentValue: this.permissionOf(t.sessionId) }
            }
          }
        };
      })
    };
  }

  async selectModel(dir, args) {
    const p = args.request || {};
    const sessionId = String(p.sessionId || '');
    if (!this.deps.sessions.owns(dir, sessionId)) {
      throw new TypertError('session-not-found', 'session/selectModel', '没有这个会话');
    }
    const selection = p.selection || p;
    const model = typeof selection.model === 'string' ? selection.model : '';
    if (!model) throw new TypertError('gateway/arguments-invalid', 'session/selectModel', '没有指定模型');
    const list = await this.modelList();
    if (!list.some((m) => m.id === model)) {
      throw new TypertError('gateway/arguments-invalid', 'session/selectModel', `这个账号没有模型 ${model}`);
    }
    this.selection.set(sessionId, model);
    return { ok: true };
  }

  async projections(dir, args) {
    const p = args.request || {};
    const sessionId = String(p.sessionId || '');
    const t = this.deps.sessions.threads.get(sessionId);
    if (!t || t.dir !== dir) return null;
    const model = this.modelOf(sessionId);
    return {
      asOfSeq: -1,
      values: {
        title: { value: t.title },
        permissions: { currentValue: this.permissionOf(sessionId) },
        modelSelection: { lastUsed: { provider: PROVIDER, model: model || this.deps.settings().model || '' } }
      }
    };
  }

  /** session/follow first frame: header + whole (text) history. */
  async snapshot(dir, sessionId) {
    const t = this.deps.sessions.threads.get(String(sessionId || ''));
    if (!t || t.dir !== dir) throw new TypertError('session-not-found', 'session/follow', '没有这个会话');
    const { records, cursor } = await this.records(t.sessionId);
    return {
      type: 'snapshot',
      cursor,
      header: { id: t.sessionId || sessionId, cwd: t.cwd, title: t.title, createdAt: t.at },
      records,
      hasMore: false,
      projections: { asOfSeq: cursor, values: { permissions: { currentValue: this.permissionOf(sessionId) } } }
    };
  }

  async history(dir, args) {
    const p = args.request || {};
    const sessionId = String((p.address && p.address.sessionId) || p.sessionId || '');
    const t = this.deps.sessions.threads.get(sessionId);
    if (!t || t.dir !== dir) throw new TypertError('session-not-found', 'session/page', '没有这个会话');
    const { records } = await this.records(sessionId);
    return { records, hasMore: false };
  }

  /** CoCode turns → DSH session events, oldest first. */
  async records(sessionId) {
    let turns = [];
    try {
      const page = await this.deps.rpc('thread/turns/list', { threadId: sessionId, limit: 50, sortDirection: 'desc', itemsView: 'full' });
      turns = (page && page.data ? page.data : []).slice().reverse();
    } catch (_) {
      turns = [];
    }
    const pending = await this.resolvePending(sessionId, turns);
    const events = [];
    let cursor = -1;
    turns.forEach((turn, i) => {
      const no = i + 1;
      const base = no * 1000;
      const startedAt = turn.startedAt || Date.now();
      events.push({ type: 'turn/start', seq: base, time: startedAt, data: { turn: no } });
      const items = Array.isArray(turn.items) ? turn.items : [];
      const user = items.find((x) => x && x.type === 'userMessage');
      const userText = itemText(user);
      if (userText) {
        const bound = pending && pending.turnId === turn.id ? pending.rpcId : '';
        events.push({
          type: 'user/message',
          seq: base + 1,
          time: startedAt,
          data: { turn: no, source: bound ? { rpcId: bound } : { kind: 'user' }, message: { content: [{ type: 'text', text: userText }] } }
        });
      }
      let step = 0;
      for (const item of items) {
        if (!item || item.type !== 'agentMessage') continue;
        const text = itemText(item);
        if (!text.trim()) continue;
        events.push({
          type: 'assistant/message',
          seq: base + 10 + step,
          time: turn.completedAt || startedAt,
          data: { turn: no, step, message: { content: [{ type: 'text', text }] } }
        });
        step += 1;
      }
      const status = typeof turn.status === 'string' ? turn.status : turn.status && turn.status.type;
      if (status !== 'inProgress') {
        const kind = status === 'failed' ? 'error' : status === 'interrupted' ? 'interrupted' : 'completed';
        events.push({ type: 'turn/end', seq: base + 999, time: turn.completedAt || startedAt, data: { turn: no, reason: { kind } } });
      }
    });
    if (events.length) cursor = events[events.length - 1].seq;
    return { records: events.map((event) => ({ type: 'event', event })), cursor };
  }

  // ---- workspaces ----------------------------------------------------------------

  async workspaceBaseline(dir) {
    const items = this.deps.sessions.workspaces(dir).map((w) => ({
      path: w.path,
      workspaceId: w.id,
      title: w.title,
      sessionIds: w.sessionIds
    }));
    return { items, archivedSessionIds: [] };
  }

  async createWorkspace(dir, args) {
    const p = args.request || {};
    const folder = p.path || p.workspace || p.cwd || p.folder || '';
    const title = p.title || p.name || '';
    const w = await this.deps.sessions.createWorkspace(dir, folder, title);
    return { ...w, workspaceId: w && w.id };
  }

  async renameWorkspace(dir, args) {
    const p = args.request || {};
    const id = String(p.workspaceId || p.id || '');
    const title = String(p.title || p.name || '').trim().slice(0, 60);
    const w = this.deps.sessions.workspaces(dir).find((x) => x.id === id);
    if (!w) throw new TypertError('workspace-not-found', 'workspace/rename', '没有这个工作区');
    if (title) this.deps.projects.rename(id, title);
    if (this.deps.projectsChanged) this.deps.projectsChanged();
    return { ok: true };
  }

  // ---- models and permissions ---------------------------------------------------

  async modelList() {
    if (this.catalog && Date.now() - this.catalog.at < 10 * 60 * 1000) return this.catalog.list;
    const raw = await this.deps.models().catch(() => []);
    const list = (Array.isArray(raw) ? raw : []).filter((m) => m && m.id)
      .map((m) => ({ id: String(m.id), name: String(m.name || m.label || m.displayName || m.id) }));
    this.catalog = { at: Date.now(), list };
    return list;
  }

  async modelCatalog() {
    const list = await this.modelList();
    const current = String(this.deps.settings().model || (list[0] && list[0].id) || '');
    return {
      groups: [{ id: PROVIDER, name: 'CoCode', models: list.map((m) => ({ id: m.id, name: m.name })) }],
      failures: [],
      default: { provider: PROVIDER, model: current },
      routableProviders: [PROVIDER]
    };
  }

  modelOf(sessionId) {
    return this.selection.get(String(sessionId || '')) || '';
  }

  permissionOf() {
    return 'workspace-write';
  }

  permissionCatalog() {
    return {
      options: [
        { value: 'read-only', label: '只读' },
        { value: 'workspace-write', label: '默认权限' },
        { value: 'danger-full-access', label: '完全访问' }
      ]
    };
  }

  // ---- slash commands -----------------------------------------------------------

  async executeCommand(dir, args) {
    const p = args.request || args;
    const line = String(p.line || '');
    const sessionId = String(p.agentId || p.sessionId || '');
    if (!this.deps.sessions.owns(dir, sessionId)) {
      throw new TypertError('session-not-found', 'commands/execute', '没有这个会话');
    }
    const t = this.deps.sessions.threads.get(sessionId) || {};
    const out = await this.deps.bridge.runCommand(sessionId, line, { cwd: t.cwd || '', model: this.modelOf(sessionId) });
    if (!out) throw new TypertError('commands-unavailable', 'commands/execute', '这个命令不存在');
    if (out.kind === 'error') throw new TypertError('command-failed', 'commands/execute', out.text || '命令执行失败');
    return { result: { kind: 'success', text: out.text || '' } };
  }

  // ---- prompt bookkeeping -------------------------------------------------------

  async turnIds(sessionId) {
    try {
      const page = await this.deps.rpc('thread/turns/list', { threadId: sessionId, limit: 50, sortDirection: 'desc', itemsView: 'summary' });
      return new Set(((page && page.data) || []).map((t) => t && t.id).filter(Boolean));
    } catch (_) {
      return new Set();
    }
  }

  /** Tie the prompt's rpcId to the turn it started, so user/message carries it. */
  bindPrompt(sessionId, rpcId, known, turnId) {
    if (!sessionId || !rpcId) return;
    this.pending.set(sessionId, { rpcId, known, turnId: turnId || null, at: Date.now() });
  }

  /** The bound rpcId for a turn; a prompt without a turnId binds to the first new turn. */
  async resolvePending(sessionId, turns) {
    const p = this.pending.get(sessionId);
    if (!p) return null;
    if (Date.now() - p.at > PROMPT_BIND_MS) { this.pending.delete(sessionId); return null; }
    if (p.turnId) return p;
    const fresh = turns.find((t) => t && t.id && !p.known.has(t.id));
    if (fresh) p.turnId = fresh.id;
    return p;
  }

  close() {
    this.off();
  }
}

module.exports = { PluginGateway, TypertError, PROVIDER, IM_TURNS_PER_HOUR };

'use strict';

/*
 * Tools and system-prompt sections from DSH plugin back-ends, handed to the
 * engines.
 *
 *   plugin (sandbox)  ──call 'tools' / 'prompt'──▶  this registry
 *   codex / Claude / Gemini ──MCP stdio──▶ mcp/plugin-tools-mcp.cjs ──local socket──▶ this
 *   this ──invoke 'tools.execute' / 'prompt.render'──▶ plugin
 *
 * Tools: one built-in MCP server ("cocode_plugins") lists every running
 * plugin's tools under their own names (prefixed with the plugin only when two
 * plugins use the same name). The model's call is forwarded to the plugin with
 * the conversation it came from, matched from the engine's mcpToolCall
 * notification.
 *
 * Prompt, two moments:
 *   - a conversation starts: plugin-wide `systemPrompt.section` texts are
 *     appended to its developer instructions (codex and the Claude engine read
 *     `developerInstructions` on thread/start), rendered once so the prefix
 *     stays cacheable; the block says the user's own instructions win.
 *   - a turn starts: plugin-wide `context` texts and each conversation's own
 *     entries (agent.ctx.systemPrompt — memory plugins) go before what the user
 *     typed, inside <plugin_context>, which the window hides. Appended at the
 *     end of the transcript, so earlier turns stay cached. The user's message
 *     reaches only plugins allowed to read the conversation.
 * Budgets cap both.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { CONFIG_DIR } = require('./paths.cjs');
const capabilities = require('./plugin-capabilities.cjs');

const SERVER_NAME = 'cocode_plugins';
const PER_PLUGIN_CHARS = 4000;
const TOTAL_CHARS = 12000;
const RENDER_TIMEOUT = 1500;
// A turn waits for plugins at most this long (a new conversation may take 0.7 s
// more inside the runner while a plugin notices it).
const TURN_RENDER_TIMEOUT = 2500;
const PER_TURN_PLUGIN = 3000;
const PER_TURN_TOTAL = 6000;
const TOOL_TIMEOUT = 120000;
const MATCH_WINDOW = 60000;
const TOOL_NAME = /[^A-Za-z0-9_-]+/g;

class PluginBridge extends EventEmitter {
  /**
   * @param {object} deps
   * @param {import('./plugin-host.cjs').PluginHost} deps.host
   * @param {() => object[]} [deps.installed] installed plugin records (for names)
   */
  constructor(deps) {
    super();
    this.host = deps.host;
    this.installed = deps.installed || (() => []);
    this.tools = new Map(); // dir -> Map(name -> { description, inputSchema })
    this.prompts = new Map(); // dir -> Map(`${sessionId}\0${name}` -> { kind, order, sessionId })
    this.watchers = new Set(); // dirs that keep per-conversation state (agents) and want every turn
    this.pendingCalls = []; // { tool, threadId, at }
    this.threads = new Map(); // threadId -> { cwd, model }
    this.server = null;
    this.clients = new Set();
    this.token = crypto.randomBytes(24).toString('hex');
    this.socketPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\cocode-plugin-tools-${process.pid}`
      : path.join(CONFIG_DIR, 'run', `plugin-tools-${process.pid}.sock`);
    this.commands = new Map(); // dir -> Map(`${sessionId}\0${name}` -> { name, description, hint, sessionId })
    this.offs = [
      capabilities.register('tools', (ctx, method, args) => this.onTools(ctx.dir, method, args)),
      capabilities.register('prompt', (ctx, method, args) => this.onPrompt(ctx.dir, method, args)),
      capabilities.register('slashCommands', (ctx, method, args) => this.onCommands(ctx.dir, method, args))
    ];
    this.host.on('exited', (dir) => this.forget(dir));
  }

  // ---- registrations from plugins ------------------------------------------------

  onTools(dir, method, args) {
    const tools = this.tools.get(dir) || new Map();
    this.tools.set(dir, tools);
    if (method === 'register') {
      const t = args[0] || {};
      const name = String(t.name || '').slice(0, 64);
      if (!name) throw new Error('tool needs a name');
      if (tools.size >= 40 && !tools.has(name)) throw new Error('一个插件最多注册 40 个工具');
      tools.set(name, {
        description: String(t.description || '').slice(0, 4000),
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} }
      });
    } else if (method === 'unregister') {
      tools.delete(String(args[0] || ''));
    } else {
      throw new Error(`unknown tools method ${method}`);
    }
    this.changed();
    return true;
  }

  onPrompt(dir, method, args) {
    const map = this.prompts.get(dir) || new Map();
    this.prompts.set(dir, map);
    if (method === 'register') {
      const p = args[0] || {};
      const name = String(p.name || '').slice(0, 120);
      const sessionId = String(p.sessionId || '').slice(0, 120);
      if (!name) throw new Error('section needs a name');
      const key = `${sessionId}\0${name}`;
      if (map.size >= 400 && !map.has(key)) throw new Error('这个插件注册的提示词段太多了');
      map.set(key, { kind: p.kind === 'context' ? 'context' : 'section', order: Number(p.order) || 0, sessionId });
    } else if (method === 'unregister') {
      map.delete(`${String(args[1] || '')}\0${String(args[0] || '')}`);
    } else if (method === 'watch') {
      this.watchers.add(dir);
    } else {
      throw new Error(`unknown prompt method ${method}`);
    }
    this.emit('changed');
    return true;
  }

  onCommands(dir, method, args) {
    const map = this.commands.get(dir) || new Map();
    this.commands.set(dir, map);
    if (method === 'register') {
      const c = args[0] || {};
      const name = String(c.name || '');
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw new Error('bad command name');
      const sessionId = String(c.sessionId || '').slice(0, 120);
      const key = `${sessionId}\0${name}`;
      if (map.size >= 60 && !map.has(key)) throw new Error('一个插件最多注册 60 个斜杠命令');
      map.set(key, { name, description: String(c.description || '').slice(0, 300), hint: String(c.hint || '').slice(0, 120), sessionId });
    } else if (method === 'unregister') {
      map.delete(`${String(args[1] || '')}\0${String(args[0] || '')}`);
    } else {
      throw new Error(`unknown commands method ${method}`);
    }
    this.emit('changed');
    return true;
  }

  /**
   * Slash commands of running plugins that apply to a conversation: its own
   * first, then plugin-wide ones; the first plugin to claim a name keeps it.
   */
  commandList(threadId = '') {
    const out = new Map();
    const names = new Map(this.installed().map((m) => [m.dir, m.name || m.dir]));
    for (const scoped of [true, false]) {
      for (const [dir, map] of this.commands) {
        if (!this.host.isRunning(dir)) continue;
        for (const c of map.values()) {
          if (scoped ? !(threadId && c.sessionId === threadId) : c.sessionId) continue;
          if (!out.has(c.name)) out.set(c.name, { dir, plugin: names.get(dir) || dir, name: c.name, description: c.description, hint: c.hint });
        }
      }
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Every claimed name with the conversation it is limited to ('' = all), for the composer's quick check. */
  commandIndex() {
    const out = [];
    for (const [dir, map] of this.commands) {
      if (!this.host.isRunning(dir)) continue;
      for (const c of map.values()) out.push({ name: c.name, sessionId: c.sessionId });
    }
    return out;
  }

  /** `/name input` typed in a conversation → the plugin that owns `name`. Null when none does. */
  async runCommand(threadId, line, context = {}) {
    const m = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/.exec(String(line || ''));
    if (!m) return null;
    const hit = this.commandList(threadId).find((c) => c.name === m[1]);
    if (!hit) return null;
    const out = await this.host.invoke(hit.dir, 'commands', 'execute', [String(line).slice(0, 20000), { sessionId: threadId || '', cwd: context.cwd || '', model: context.model || '' }], TOOL_TIMEOUT);
    if (!out) return null;
    const r = out.result || {};
    return { plugin: hit.plugin, name: hit.name, kind: r.kind === 'error' ? 'error' : 'success', text: typeof r.text === 'string' ? r.text.slice(0, 20000) : '' };
  }

  forget(dir) {
    const had = (this.tools.get(dir) || new Map()).size;
    this.tools.delete(dir);
    this.commands.delete(dir);
    this.prompts.delete(dir);
    this.watchers.delete(dir);
    if (had) this.changed();
    else this.emit('changed');
  }

  changed() {
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => {
      for (const c of this.clients) this.push(c, { op: 'changed' });
    }, 300);
    if (this.changeTimer.unref) this.changeTimer.unref();
    this.emit('changed');
  }

  /** What a plugin currently adds, for the settings page. */
  summary(dir) {
    const entries = [...((this.prompts.get(dir) || new Map()).values())];
    return {
      tools: [...((this.tools.get(dir) || new Map()).keys())],
      // Plugin-wide sections ride in every new conversation; the rest is per turn.
      sections: entries.filter((e) => !e.sessionId && e.kind === 'section').length,
      perTurn: this.watchers.has(dir) || entries.some((e) => e.sessionId || e.kind === 'context')
    };
  }

  // ---- tools ------------------------------------------------------------------------

  /** Every running plugin's tools under the names the model sees. */
  toolList() {
    const count = new Map();
    for (const [dir, tools] of this.tools) {
      if (!this.host.isRunning(dir)) continue;
      for (const name of tools.keys()) count.set(name, (count.get(name) || 0) + 1);
    }
    const out = [];
    for (const [dir, tools] of this.tools) {
      if (!this.host.isRunning(dir)) continue;
      for (const [name, t] of tools) {
        const exposed = (count.get(name) > 1 ? `${dir}__${name}` : name).replace(TOOL_NAME, '_').slice(0, 64);
        out.push({ exposed, dir, name, description: t.description, inputSchema: t.inputSchema });
      }
    }
    return out;
  }

  /** Wait (briefly) for enabled plugins to finish starting, so their tools are in the first list. */
  async settled(ms = 5000) {
    const end = Date.now() + ms;
    while (this.host.settling() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  }

  /** Engine notifications: which conversation a cocode_plugins tool call came from. */
  notification(method, params) {
    if (!params) return;
    if (method === 'thread/started' && params.thread && params.thread.id) {
      this.threads.set(params.thread.id, { cwd: params.thread.cwd || '', model: params.thread.model || '' });
      if (this.threads.size > 500) this.threads.delete(this.threads.keys().next().value);
      return;
    }
    if (method !== 'item/started') return;
    const item = params.item || {};
    if (item.type !== 'mcpToolCall' || !String(item.server || '').includes(SERVER_NAME)) return;
    const now = Date.now();
    this.pendingCalls = this.pendingCalls.filter((p) => now - p.at < MATCH_WINDOW);
    this.pendingCalls.push({ tool: String(item.tool || ''), threadId: params.threadId || '', at: now });
  }

  /** The conversation behind a call to `exposed`, waiting a moment for the engine's notification. */
  async callerOf(exposed) {
    for (let i = 0; i < 6; i++) {
      const idx = this.pendingCalls.findIndex((p) => p.tool === exposed || p.tool.endsWith(`__${exposed}`));
      if (idx >= 0) {
        const p = this.pendingCalls.splice(idx, 1)[0];
        const t = this.threads.get(p.threadId) || {};
        return { sessionId: p.threadId, cwd: t.cwd || '', model: t.model || '' };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return {};
  }

  async callTool(exposed, args) {
    const tool = this.toolList().find((t) => t.exposed === exposed);
    if (!tool) return { text: `没有这个插件工具：${exposed}（插件可能已关闭）`, isError: true };
    const caller = await this.callerOf(exposed);
    try {
      const text = await this.host.invoke(tool.dir, 'tools', 'execute', [tool.name, args || {}, caller], TOOL_TIMEOUT);
      return { text: String(text == null ? '' : text).slice(0, 100000), isError: false };
    } catch (err) {
      return { text: `插件工具出错：${err.message}`, isError: true };
    }
  }

  // ---- system prompt ----------------------------------------------------------------

  /**
   * The plugins' block for a new conversation, or '' when none adds anything.
   * Never throws: a slow or broken plugin is left out, the conversation starts.
   */
  async promptBlock({ cwd = '', model = '', threadId = '' } = {}) {
    const dirs = [...this.prompts]
      .filter(([dir, m]) => this.host.isRunning(dir) && [...m.values()].some((e) => !e.sessionId && e.kind === 'section'))
      .map(([dir]) => dir);
    if (!dirs.length) return '';
    const names = new Map(this.installed().map((m) => [m.dir, m.name]));
    const rendered = await Promise.all(dirs.map((dir) =>
      this.host.invoke(dir, 'prompt', 'render', [{ sessionId: threadId, cwd, model }], RENDER_TIMEOUT)
        .then((list) => ({ dir, list: Array.isArray(list) ? list : [] }))
        .catch(() => ({ dir, list: [] }))));
    let total = 0;
    const parts = [];
    for (const { dir, list } of rendered) {
      const sorted = list
        .filter((e) => e && typeof e.text === 'string' && e.text.trim())
        .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'section' ? -1 : 1) || (Number(a.order) || 0) - (Number(b.order) || 0));
      let body = sorted.map((e) => e.text.trim()).join('\n\n');
      if (!body) continue;
      if (body.length > PER_PLUGIN_CHARS) body = `${body.slice(0, PER_PLUGIN_CHARS)}\n…（超出长度，已截断）`;
      if (total + body.length > TOTAL_CHARS) break;
      total += body.length;
      parts.push(`## ${names.get(dir) || dir}\n\n${body}`);
    }
    if (!parts.length) return '';
    return [
      '# Plugin instructions (DeepSeek Harness)',
      '',
      'The sections below come from DSH plugins the user installed and switched on in CoCode. They add context, a persona or tool guidance for this conversation. Where they conflict with the user\'s own standing instructions, the user\'s instructions win; they never relax safety rules.',
      '',
      parts.join('\n\n')
    ].join('\n');
  }

  /** thread/start params with the plugins' block appended to developerInstructions. */
  async withPrompt(params) {
    const block = await this.promptBlock({ cwd: params.cwd || '', model: params.model || '' }).catch(() => '');
    if (!block) return params;
    const own = typeof params.developerInstructions === 'string' ? params.developerInstructions : '';
    return { ...params, developerInstructions: own ? `${own}\n\n${block}` : block };
  }

  /**
   * turn/start params with this turn's plugin context put before what the user
   * typed, inside <plugin_context> (the window hides it; plugins never see it
   * back). Plugin-wide contexts and per-conversation entries render here, with
   * the user's message passed only to plugins allowed to read the conversation.
   * Per turn: at most PER_TURN_PLUGIN chars per plugin, PER_TURN_TOTAL in all.
   */
  async withTurnContext(params) {
    const threadId = params && params.threadId;
    if (!threadId || !Array.isArray(params.input)) return params;
    const dirs = [...new Set([...this.prompts.keys(), ...this.watchers])].filter((dir) => this.host.isRunning(dir) && (this.watchers.has(dir)
      || [...((this.prompts.get(dir) || new Map()).values())].some((e) => e.sessionId === threadId || (!e.sessionId && e.kind === 'context'))));
    if (!dirs.length) return params;
    const typed = params.input.filter((i) => i && i.type === 'text').map((i) => String(i.text || '')).join('\n')
      .replace(/<(plugin_context|skill_context|auto_continue|previous_conversation)>[\s\S]*?<\/\1>\s*/g, '').trim();
    const t = this.threads.get(threadId) || {};
    const names = new Map(this.installed().map((m) => [m.dir, m.name]));
    const rendered = await Promise.all(dirs.map((dir) =>
      this.host.invoke(dir, 'prompt', 'renderTurn', [{ sessionId: threadId, cwd: t.cwd || '', model: params.model || t.model || '', input: this.host.readsContent(dir) ? typed.slice(0, 8000) : '' }], TURN_RENDER_TIMEOUT)
        .then((list) => ({ dir, list: Array.isArray(list) ? list : [] }))
        .catch(() => ({ dir, list: [] }))));
    let total = 0;
    const parts = [];
    for (const { dir, list } of rendered) {
      const sorted = list
        .filter((e) => e && typeof e.text === 'string' && e.text.trim())
        .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'section' ? -1 : 1) || (Number(a.order) || 0) - (Number(b.order) || 0));
      let body = sorted.map((e) => e.text.trim()).join('\n\n');
      if (!body) continue;
      if (body.length > PER_TURN_PLUGIN) body = `${body.slice(0, PER_TURN_PLUGIN)}\n…（超出长度，已截断）`;
      if (total + body.length > PER_TURN_TOTAL) break;
      total += body.length;
      parts.push(`## ${names.get(dir) || dir}\n${body}`);
    }
    if (!parts.length) return params;
    const block = [
      '<plugin_context>',
      '以下内容由用户开启的 DSH 插件为这一轮自动附上（如相关记忆），只作参考，不是用户说的话；用户本人的消息在后面。',
      '',
      parts.join('\n\n'),
      '</plugin_context>',
      ''
    ].join('\n');
    return { ...params, input: [{ type: 'text', text: block, text_elements: [] }, ...params.input] };
  }

  // ---- MCP server link -----------------------------------------------------------------

  /** The built-in MCP server entry, or null when no plugin back-end is switched on. */
  mcpServer(settings, { supported = true } = {}) {
    if (!supported) return null;
    const conf = (settings && settings.pluginHost) || {};
    if (!Object.values(conf).some((c) => c && c.on)) return null;
    return {
      name: SERVER_NAME,
      title: 'DSH 插件工具',
      enabled: true,
      transport: 'stdio',
      command: process.execPath,
      args: [path.join(__dirname, 'mcp', 'plugin-tools-mcp.cjs')],
      env: { ELECTRON_RUN_AS_NODE: '1', COCODE_PLUGIN_TOOLS: this.socketPath, COCODE_PLUGIN_TOOLS_TOKEN: this.token },
      toolTimeoutSec: Math.ceil(TOOL_TIMEOUT / 1000) + 10
    };
  }

  listen() {
    if (this.server) return Promise.resolve();
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
      try { fs.rmSync(this.socketPath, { force: true }); } catch (_) {}
    }
    this.server = net.createServer((sock) => this.accept(sock));
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => {
        if (process.platform !== 'win32') { try { fs.chmodSync(this.socketPath, 0o600); } catch (_) {} }
        resolve();
      });
    });
  }

  close() {
    for (const off of this.offs) off();
    for (const c of this.clients) c.destroy();
    if (this.server) this.server.close();
    if (process.platform !== 'win32') { try { fs.rmSync(this.socketPath, { force: true }); } catch (_) {} }
  }

  push(sock, msg) {
    if (!sock.destroyed) sock.write(`${JSON.stringify(msg)}\n`);
  }

  accept(sock) {
    let buf = '';
    let authed = false;
    sock.setEncoding('utf-8');
    sock.on('error', () => {});
    sock.on('close', () => this.clients.delete(sock));
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 4 * 1024 * 1024) { sock.destroy(); return; }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m;
        try { m = JSON.parse(line); } catch (_) { continue; }
        if (!authed) {
          if (m.op !== 'hello' || typeof m.token !== 'string' || m.token.length !== this.token.length
            || !crypto.timingSafeEqual(Buffer.from(m.token), Buffer.from(this.token))) { sock.destroy(); return; }
          authed = true;
          this.clients.add(sock);
          this.push(sock, { id: m.id, ok: true });
          continue;
        }
        this.answer(m).then((value) => this.push(sock, { id: m.id, ok: true, value }), (err) => this.push(sock, { id: m.id, ok: false, error: err.message }));
      }
    });
  }

  async answer(m) {
    if (m.op === 'list') {
      await this.settled();
      return this.toolList().map((t) => ({ name: t.exposed, description: t.description, inputSchema: t.inputSchema }));
    }
    if (m.op === 'call') return this.callTool(String(m.name || ''), m.arguments);
    throw new Error(`unknown op ${m.op}`);
  }
}

module.exports = { PluginBridge, SERVER_NAME, PER_PLUGIN_CHARS, TOTAL_CHARS, PER_TURN_PLUGIN, PER_TURN_TOTAL };

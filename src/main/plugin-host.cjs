'use strict';

/*
 * Back-end code of installed DeepSeek Harness plugins (their package "main").
 *
 * Off for every plugin until the user switches it on in Settings › 插件 and
 * confirms what it may do. Each enabled plugin gets its own process:
 *
 *   codex sandbox  (seatbelt on macOS)
 *     └ CoCode's Electron as Node  →  src/plugin-host/runner.mjs  →  the plugin's apply(ctx, config)
 *
 * The sandbox profile lets it read only the runner, the plugin's folder and the
 * runtime, write only its data folder (<CONFIG_DIR>/plugin-data/<dir>, also its
 * HOME and TMPDIR) and /tmp, and gives it no network. What it learns about the
 * conversation is the DSH event stream with the content removed: no message
 * text, no command lines or tool arguments, no paths beyond the project folder's
 * name.
 *
 * Programs inside the plugin's own folder (a desktop pet's window helper) cannot
 * open a window from inside the sandbox. If the user also allowed that, the
 * runner asks this module to start them, outside the sandbox, after checking
 * the path really is inside the plugin's folder.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { CONFIG_DIR, findCodexBinary } = require('./paths.cjs');
const { installed, PLUGINS_DIR } = require('./plugin-installer.cjs');
const { createTranslator } = require('../shared/dsh-events.js');
const capabilities = require('./plugin-capabilities.cjs');
const nodeRuntime = require('./node-runtime.cjs');

const DATA_ROOT = path.join(CONFIG_DIR, 'plugin-data');
const MAX_LOG = 200;
const MAX_MESSAGE = 8000;
const SUPPORTED = process.platform === 'darwin';

/** The folder holding runner.mjs: unpacked from app.asar in a packaged build. */
function runnerDir(app) {
  const dir = path.join(__dirname, '..', 'plugin-host');
  return app && app.isPackaged ? dir.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`) : dir;
}

/** The app bundle (macOS) or executable folder the runtime lives in. */
function runtimeRoot(runtime = process.execPath) {
  const exe = fs.realpathSync(runtime);
  const m = /^(.*?\.app)\//.exec(exe);
  return m ? m[1] : path.dirname(exe);
}

const real = (p) => fs.realpathSync(p);

/**
 * The event as the back-end sees it: what happens, never what was said or run.
 * Header: id, sub-agent depth, and the project folder's name (plugins label
 * their bubbles with it).
 */
function redact(rec, { content = false } = {}) {
  const h = rec.header || {};
  const session = {
    id: rec.sessionId,
    header: { id: rec.sessionId, origin: h.delegationDepth > 0 ? 'subagent' : 'cocode', delegationDepth: h.delegationDepth || 0, cwd: h.cwd ? path.basename(h.cwd) : '' }
  };
  const e = rec.event;
  const d = e.data || {};
  const said = (role, text) => {
    if (!content || typeof text !== 'string' || !text) return {};
    const t = text.slice(0, MAX_MESSAGE);
    return { text: t, message: { role, content: [{ type: 'text', text: t }] } };
  };
  const keep = {
    'turn/start': () => ({ turn: d.turn }),
    'turn/end': () => ({ turn: d.turn, reason: d.reason }),
    'step/start': () => ({ turn: d.turn, step: d.step }),
    'tool/call': () => ({ turn: d.turn, callId: d.callId, name: d.name }),
    'tool/result': () => ({ turn: d.turn, callId: d.callId, name: d.name, ...(d.error ? { error: { name: d.error.name, code: d.error.code } } : {}) }),
    'assistant/chunk': () => ({ turn: d.turn }),
    // Message text only for a plugin the user allowed to read the conversation
    // (memory plugins); never command lines, tool arguments or file contents.
    'assistant/message': () => ({ turn: d.turn, ...said('assistant', d.text) }),
    'user/message': () => ({ turn: d.turn, ...said('user', d.text) }),
    'approval/asked': () => ({ turn: d.turn, callId: d.callId, requestId: d.requestId, kind: d.kind }),
    'approval/decided': () => ({ requestId: d.requestId }),
    'todo/write': () => ({ turn: d.turn, todos: (d.todos || []).map((t) => ({ status: t.status })) })
  }[e.type];
  if (!keep) return null;
  return { session, event: { type: e.type, seq: e.seq, time: e.time, data: keep() } };
}

class PluginHost extends EventEmitter {
  /**
   * @param {object} deps
   * @param {object} deps.app electron app
   * @param {() => object} deps.settings current settings
   * @param {string} [deps.runtime] executable run as Node (default: this app's own Electron)
   */
  constructor(deps) {
    super();
    this.deps = deps;
    this.procs = new Map(); // dir -> state
    this.translator = createTranslator();
    this.reqId = 1;
  }

  static get supported() {
    return SUPPORTED;
  }

  /** Plugins whose back-end the user switched on for the version now installed. */
  wanted() {
    if (!SUPPORTED) return [];
    const conf = this.deps.settings().pluginHost || {};
    const list = (this.deps.installed || installed)();
    return list.filter((m) => m.hostEntry && conf[m.dir] && conf[m.dir].on && conf[m.dir].approved === m.installedAt);
  }

  /** Start / stop processes to match settings. Safe to call any time. */
  sync() {
    const want = new Map(this.wanted().map((m) => [m.dir, m]));
    for (const [dir, p] of this.procs) {
      if (!want.has(dir)) { this.stop(dir); continue; }
      if (want.get(dir).installedAt !== p.meta.installedAt) {
        // Same plugin, new code: let the old process exit, then start the
        // installed version (the exit handler restarts when `restart` is set).
        p.restart = true;
        this.stop(dir);
      }
    }
    for (const [dir, m] of want) if (!this.procs.has(dir)) this.start(m);
    this.emit('changed');
  }

  /**
   * The Node that runs the runner: the app's private Node 22 when present
   * (node:sqlite, global WebSocket), else Electron's own Node 20. Null while a
   * plugin that needs Node 22 waits for the private runtime to download.
   */
  runtimeFor(meta, state) {
    if (this.deps.runtime) return this.deps.runtime;
    const priv = nodeRuntime.privateNode();
    if (priv) return priv;
    if (!(meta.compat && meta.compat.node22)) return process.execPath;
    if (!this.fetchingNode) {
      this.fetchingNode = nodeRuntime.ensurePrivate()
        .catch((err) => { this.nodeError = err.message; })
        .finally(() => {
          this.fetchingNode = null;
          // Restart whatever was waiting for it.
          for (const [dir, s] of this.procs) if (s.status === 'waiting') this.procs.delete(dir);
          this.sync();
        });
    }
    if (this.nodeError) {
      state.status = 'error';
      state.error = `这个插件需要 Node 22，下载失败：${this.nodeError}`;
    } else {
      state.status = 'waiting';
      state.error = '正在准备 Node 22 运行时…';
    }
    return null;
  }

  start(meta) {
    const dir = meta.dir;
    const conf = (this.deps.settings().pluginHost || {})[dir] || {};
    const pluginDir = real(path.join(PLUGINS_DIR, dir));
    const dataDir = path.join(DATA_ROOT, dir);
    fs.mkdirSync(dataDir, { recursive: true });
    // `codex sandbox` refuses to start without its home folder.
    fs.mkdirSync(path.join(CONFIG_DIR, 'codex_home'), { recursive: true });
    const data = real(dataDir);
    const runner = real(runnerDir(this.deps.app));
    const codex = findCodexBinary(this.deps.app);
    const state = { meta, status: 'starting', error: '', log: [], routes: new Map(), children: new Map(), requests: new Map(), child: null, buf: '', allowPrograms: conf.programs === true, missing: [], wanted: new Set(), invokes: new Map(), hosts: new Map() };
    this.procs.set(dir, state);
    if (!codex) {
      state.status = 'error';
      state.error = '找不到 codex 沙箱程序';
      return;
    }
    const chosen = this.runtimeFor(meta, state);
    if (!chosen) return;
    // The sandbox matches real paths only (pnpm and /var are symlinks).
    const runtime = real(chosen);
    const q = (s) => JSON.stringify(s);
    const fsRules = `{":minimal"="read",${q(data)}="write",${q(pluginDir)}="read",${q(runner)}="read",${q(runtimeRoot(runtime))}="read"}`;
    const network = conf.network === true;
    const args = [
      'sandbox',
      '-c', 'default_permissions="cocode_plugin"',
      '-c', `permissions.cocode_plugin.filesystem=${fsRules}`,
      // All hosts or none: codex's per-domain list is not enforced without its
      // proxy (checked 2026-11-05), so the grant is whole and the runner logs hosts.
      ...(network ? ['-c', 'permissions.cocode_plugin.network.enabled=true'] : []),
      '--', runtime, path.join(runner, 'runner.mjs')
    ];
    const env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: data,
      TMPDIR: data,
      LANG: process.env.LANG || 'zh_CN.UTF-8',
      ELECTRON_RUN_AS_NODE: '1',
      // Official Node builds read /System/Library/OpenSSL/openssl.cnf at start-up,
      // which the sandbox does not allow; without this the private Node exits at once.
      OPENSSL_CONF: '/dev/null',
      CODEX_HOME: path.join(CONFIG_DIR, 'codex_home'),
      COCODE_PLUGIN_DIR: pluginDir,
      COCODE_PLUGIN_ENTRY: meta.hostEntry,
      COCODE_PLUGIN_DATA: data,
      // DSH plugins look for their own state under these.
      DSH_HOME: path.join(data, '.dsh'),
      XDG_CONFIG_HOME: path.join(data, '.config'),
      XDG_DATA_HOME: path.join(data, '.local', 'share')
    };
    let child;
    try {
      child = spawn(codex, args, { cwd: data, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      state.status = 'error';
      state.error = err.message;
      return;
    }
    state.child = child;
    child.stdout.on('data', (chunk) => this.onData(dir, state, chunk));
    child.stderr.on('data', (chunk) => this.addLog(state, 'stderr', chunk.toString('utf-8')));
    child.on('error', (err) => {
      state.status = 'error';
      state.error = err.message;
      this.emit('changed');
    });
    child.on('exit', (code, signal) => {
      for (const c of state.children.values()) c.kill();
      for (const r of state.requests.values()) r.fail(new Error('plugin stopped'));
      for (const p of state.invokes.values()) p.reject(new Error('插件后台已停止'));
      state.invokes.clear();
      this.emit('exited', dir);
      if (this.procs.get(dir) === state) {
        if (state.status === 'blocked') {
          // Stays listed (not restarted) until the plugin or CoCode changes.
        } else if (state.status === 'stopping' && state.restart) {
          // A grant changed (network): start again with the new sandbox.
          this.procs.delete(dir);
          setImmediate(() => this.sync());
          return;
        } else if (state.status !== 'stopping') {
          state.status = 'error';
          state.error = state.error || `后台进程退出（${signal || code}）`;
        } else {
          this.procs.delete(dir);
        }
        this.emit('changed');
      }
    });
    const write = (msg) => {
      if (child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n');
    };
    state.write = write;
    // `models`: what llm.listProviders() and agentDefaultModel answer synchronously.
    const models = { provider: 'cocode', model: String(this.deps.settings().model || ''), providers: [{ id: 'cocode', name: 'CoCode' }] };
    const extra = this.deps.initFor ? this.deps.initFor(dir) : {};
    write({ t: 'init', name: meta.name, config: meta.hostConfig || {}, services: capabilities.readyServices(), known: capabilities.knownServices(), models, network: conf.network === true, ...extra });
  }

  stop(dir) {
    const state = this.procs.get(dir);
    if (!state) return;
    state.status = 'stopping';
    if (state.write) state.write({ t: 'stop' });
    const child = state.child;
    if (!child || child.exitCode !== null) {
      this.procs.delete(dir);
      return;
    }
    const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 3000);
    kill.unref();
    child.once('exit', () => clearTimeout(kill));
  }

  /** Stop and start again (a grant that changes the sandbox, such as network). */
  restart(dir) {
    const s = this.procs.get(dir);
    if (!s || !s.child || s.child.exitCode !== null) {
      this.procs.delete(dir);
      this.sync();
      return;
    }
    s.restart = true;
    this.stop(dir);
  }

  stopAll() {
    for (const dir of [...this.procs.keys()]) this.stop(dir);
  }

  addLog(state, level, msg) {
    for (const line of String(msg).split('\n')) {
      if (!line.trim()) continue;
      state.log.push(`[${level}] ${line.slice(0, 500)}`);
    }
    if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
  }

  onData(dir, state, chunk) {
    state.buf += chunk.toString('utf-8');
    let nl;
    while ((nl = state.buf.indexOf('\n')) >= 0) {
      const line = state.buf.slice(0, nl);
      state.buf = state.buf.slice(nl + 1);
      let m;
      try { m = JSON.parse(line); } catch (_) { continue; }
      this.onMessage(dir, state, m);
    }
    if (state.buf.length > 8 * 1024 * 1024) state.buf = '';
  }

  onMessage(dir, state, m) {
    switch (m.t) {
      case 'ready':
        state.status = 'running';
        this.emit('changed');
        break;
      case 'fatal':
        state.status = 'error';
        state.error = String(m.msg || '').slice(0, 500);
        this.addLog(state, 'error', state.error);
        this.emit('changed');
        break;
      case 'log':
        this.addLog(state, m.level || 'info', m.msg || '');
        break;
      case 'route':
        if (typeof m.path === 'string' && m.path.startsWith('/') && m.path.length < 300) state.routes.set(m.path, m.kind === 'prefix' ? 'prefix' : 'exact');
        break;
      case 'unroute':
        state.routes.delete(m.path);
        break;
      case 'res':
      case 'chunk':
      case 'res-error':
      case 'end': {
        const r = state.requests.get(m.id);
        if (r) r.on(m);
        break;
      }
      case 'invoked': {
        const p = state.invokes.get(m.id);
        if (!p) break;
        state.invokes.delete(m.id);
        if (m.ok) p.resolve(m.value);
        else p.reject(new Error((m.error && m.error.message) || '插件出错'));
        break;
      }
      case 'missing':
        state.status = 'blocked';
        state.missing = (Array.isArray(m.required) ? m.required : []).map(String).slice(0, 30);
        state.error = `缺少 CoCode 还没提供的能力：${capabilities.describe(state.missing).join('、')}`;
        this.addLog(state, 'warn', `not applied, missing: ${state.missing.join(', ')}`);
        this.emit('changed');
        break;
      case 'net':
        if (typeof m.host === 'string' && state.hosts.size < 200) {
          state.hosts.set(m.host.slice(0, 200), (state.hosts.get(m.host) || 0) + 1);
          this.addLog(state, 'info', `network: ${m.host}`);
          this.emit('changed');
        }
        break;
      case 'want':
        if (typeof m.service === 'string' && state.wanted.size < 50 && !state.wanted.has(m.service)) {
          state.wanted.add(m.service.slice(0, 80));
          this.emit('changed');
        }
        break;
      case 'call': {
        const id = m.id;
        capabilities.call({ dir, meta: state.meta }, m).then((res) => {
          if (this.procs.get(dir) === state && state.write) state.write({ ...res, id });
        });
        break;
      }
      case 'spawn':
        this.spawnProgram(state, m);
        break;
      case 'stdin': {
        const c = state.children.get(m.id);
        if (!c || !c.stdin.writable) break;
        if (m.end) c.stdin.end();
        else if (typeof m.data === 'string') c.stdin.write(Buffer.from(m.data, 'base64'));
        break;
      }
      case 'kill': {
        const c = state.children.get(m.id);
        if (c) { try { c.kill(/^SIG[A-Z0-9]+$/.test(m.signal) ? m.signal : 'SIGTERM'); } catch (_) {} }
        break;
      }
      default:
        break;
    }
  }

  /** Start a program from the plugin's own folder, outside the sandbox, if the user allowed it. */
  spawnProgram(state, m) {
    const reply = (msg) => state.write && state.write({ ...msg, id: m.id });
    if (!state.allowPrograms) {
      this.addLog(state, 'warn', `refused to start ${path.basename(String(m.command))}: not allowed`);
      reply({ t: 'spawnError', msg: '用户没有允许这个插件启动它自带的程序', code: 'EACCES' });
      return;
    }
    let file;
    try {
      file = real(String(m.command));
      const root = real(path.join(PLUGINS_DIR, state.meta.dir));
      const rel = path.relative(root, file);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('outside');
      if (rel.split(path.sep).includes('node_modules')) throw new Error('dependency');
      fs.accessSync(file, fs.constants.X_OK);
    } catch (_) {
      reply({ t: 'spawnError', msg: '只能启动插件文件夹里自带的程序', code: 'EACCES' });
      return;
    }
    const data = path.join(DATA_ROOT, state.meta.dir);
    const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: data, TMPDIR: data, LANG: process.env.LANG || 'zh_CN.UTF-8', ...m.env };
    delete env.DYLD_INSERT_LIBRARIES;
    delete env.NODE_OPTIONS;
    delete env.ELECTRON_RUN_AS_NODE;
    let c;
    try {
      c = spawn(file, Array.isArray(m.args) ? m.args.map(String) : [], { cwd: path.dirname(file), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reply({ t: 'spawnError', msg: err.message, code: err.code });
      return;
    }
    state.children.set(m.id, c);
    this.addLog(state, 'info', `started ${path.basename(file)} pid=${c.pid}`);
    c.once('spawn', () => reply({ t: 'spawned', pid: c.pid }));
    c.stdout.on('data', (d) => reply({ t: 'stdout', data: d.toString('base64') }));
    c.stderr.on('data', (d) => reply({ t: 'stderr', data: d.toString('base64') }));
    c.stdin.on('error', () => {});
    c.once('error', (err) => {
      state.children.delete(m.id);
      reply({ t: 'spawnError', msg: err.message, code: err.code });
    });
    c.once('exit', (code, signal) => {
      state.children.delete(m.id);
      reply({ t: 'exit', code, signal });
    });
  }

  // ---- calls into a plugin ---------------------------------------------------

  /** Ask a running plugin's side of a capability (tool execution, prompt rendering). */
  invoke(dir, cap, method, args = [], timeoutMs = 15000) {
    const state = this.procs.get(dir);
    if (!state || state.status !== 'running' || !state.write) return Promise.reject(new Error('插件后台没有在运行'));
    const id = this.reqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.invokes.delete(id);
        reject(new Error('插件没有及时响应'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      state.invokes.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      state.write({ t: 'invoke', id, cap, method, args });
    });
  }

  /** Whether some enabled back-end is still on its way up (tool lists wait for it). */
  settling() {
    for (const s of this.procs.values()) if (s.status === 'starting' || s.status === 'waiting') return true;
    return false;
  }

  /** Whether the user allowed this plugin to read message text (asked separately in Settings). */
  readsContent(dir) {
    const c = (this.deps.settings().pluginHost || {})[dir];
    return Boolean(c && c.on && c.content === true);
  }

  isRunning(dir) {
    const s = this.procs.get(dir);
    return Boolean(s && s.status === 'running');
  }

  // ---- conversation events ---------------------------------------------------

  broadcast(records) {
    if (!this.procs.size) return;
    for (const rec of records) {
      if (rec.disposed) {
        for (const s of this.procs.values()) if (s.status === 'running' && s.write) s.write({ t: 'disposed', id: rec.sessionId });
        continue;
      }
      const plain = redact(rec);
      if (!plain) continue;
      let full = null;
      for (const s of this.procs.values()) {
        if (s.status !== 'running' || !s.write) continue;
        // Message text: with the grant, or in a conversation the plugin started itself.
        const own = this.deps.ownsThread && this.deps.ownsThread(s.meta.dir, rec.sessionId);
        const out = this.readsContent(s.meta.dir) || own ? (full = full || redact(rec, { content: true })) : plain;
        s.write({ t: 'event', ...out });
      }
    }
  }

  /** Every engine notification (both engines). */
  notification(method, params) {
    try { this.broadcast(this.translator.notification(method, params)); } catch (_) {}
  }

  /** Approval / question requests sent to the user. */
  request(id, method, params) {
    try { this.broadcast(this.translator.request(method, params, id)); } catch (_) {}
  }

  // ---- routes for the plugin stage ----------------------------------------

  /** The running plugin that registered `pathname`, if any. */
  routeFor(pathname) {
    for (const s of this.procs.values()) {
      if (s.status !== 'running') continue;
      if (s.routes.get(pathname) === 'exact') return s;
      for (const [p, kind] of s.routes) {
        if (kind === 'prefix' && (pathname === p || pathname.startsWith(p.endsWith('/') ? p : `${p}/`))) return s;
      }
    }
    return null;
  }

  /** Forward a stage request to the plugin; resolves a fetch Response (streams for SSE). */
  async handle(state, req, url) {
    const id = this.reqId++;
    // Settings pages post small JSON bodies (DSH config endpoints); nothing large.
    let body = '';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const buf = Buffer.from(await req.arrayBuffer());
      if (buf.length > 256 * 1024) return new Response('too large', { status: 413 });
      body = buf.toString('base64');
    }
    return new Promise((resolve) => {
      let controller = null;
      let settled = false;
      const done = (res) => {
        if (!settled) { settled = true; resolve(res); }
      };
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        state.requests.delete(id);
        req.signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        cleanup();
        if (state.write) state.write({ t: 'close', id });
        try { controller.error(new Error('plugin request aborted')); } catch (_) {}
        done(new Response('plugin request aborted', { status: 499 }));
      };
      const stream = new ReadableStream({
        start(c) { controller = c; },
        cancel() {
          cleanup();
          if (state.write) state.write({ t: 'close', id });
        }
      });
      timer = setTimeout(() => {
        cleanup();
        if (state.write) state.write({ t: 'close', id });
        done(new Response('plugin did not answer', { status: 504 }));
      }, 15000);
      state.requests.set(id, {
        on(m) {
          if (m.t === 'res') {
            clearTimeout(timer);
            const headers = { ...(m.headers || {}), 'access-control-allow-origin': '*' };
            delete headers['content-length'];
            const status = Number(m.status) || 200;
            const noBody = req.method === 'HEAD' || [204, 205, 304].includes(status);
            try {
              done(new Response(noBody ? null : stream, { status, headers }));
            } catch (err) {
              this.fail(err);
              if (state.write) state.write({ t: 'close', id });
            }
          } else if (m.t === 'res-error') {
            this.fail(new Error('plugin response stream failed'));
          } else if (m.t === 'chunk' && controller) {
            try { controller.enqueue(Buffer.from(m.data, 'base64')); } catch (_) {}
          } else if (m.t === 'end') {
            clearTimeout(timer);
            cleanup();
            try { controller && controller.close(); } catch (_) {}
          }
        },
        fail(err) {
          clearTimeout(timer);
          cleanup();
          try { controller && controller.error(err); } catch (_) {}
          done(new Response('plugin stopped', { status: 502 }));
        }
      });
      req.signal?.addEventListener('abort', abort, { once: true });
      if (req.signal?.aborted) { abort(); return; }
      state.write({ t: 'req', id, method: req.method, url: url.pathname + url.search, headers: { accept: req.headers.get('accept') || '', 'content-type': req.headers.get('content-type') || '' }, body });
    });
  }

  /** For the settings page. */
  status() {
    const out = {};
    for (const [dir, s] of this.procs) {
      out[dir] = {
        status: s.status,
        error: s.error,
        routes: [...s.routes.keys()],
        programs: s.children.size,
        missing: capabilities.describe(s.missing),
        hosts: [...s.hosts.keys()].slice(0, 20),
        // Services it reached for while running, which CoCode does not provide yet.
        wanted: capabilities.describe([...s.wanted]),
        log: s.log.slice(-30)
      };
    }
    return out;
  }
}

module.exports = { PluginHost, redact, runnerDir, runtimeRoot, DATA_ROOT, SUPPORTED };

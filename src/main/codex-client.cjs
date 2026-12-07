'use strict';

const { spawn } = require('child_process');
const readline = require('readline');
const { EventEmitter } = require('events');

class RpcError extends Error {
  constructor(method, error) {
    super(error && error.message ? error.message : `${method} failed`);
    this.code = error && error.code;
    this.data = error && error.data;
    this.method = method;
  }
}

/**
 * JSON-RPC client for `codex app-server --listen stdio://`.
 *
 * Events:
 *  - 'notification' (method, params)
 *  - 'serverRequest' (id, method, params)   must be answered with respond()/respondError()
 *  - 'stderr' (text)
 *  - 'exit' ({code, signal})
 */
class CodexAppServer extends EventEmitter {
  constructor({ binary, env, cwd, clientInfo }) {
    super();
    this.binary = binary;
    this.env = env;
    this.cwd = cwd;
    this.clientInfo = clientInfo;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    // Server-initiated requests (approvals, questions) still waiting for an
    // answer. Responding to one that is gone must not look like a delivery.
    this.serverRequests = new Map();
    this.initializeResult = null;
    this.exited = false;
  }

  async start() {
    this.proc = spawn(this.binary, ['app-server', '--listen', 'stdio://'], {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    const spawnError = new Promise((_, reject) => this.proc.once('error', reject));

    this.proc.stdin.on('error', (err) => this.emit('stderr', `stdin: ${err.message}\n`));
    readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity }).on('line', (line) => this._onLine(line));
    this.proc.stderr.on('data', (chunk) => this.emit('stderr', chunk.toString()));
    this.proc.on('exit', (code, signal) => {
      this.exited = true;
      for (const { reject, method } of this.pending.values()) {
        reject(new RpcError(method, { message: 'codex app-server exited' }));
      }
      this.pending.clear();
      this.serverRequests.clear();
      this.emit('exit', { code, signal });
    });

    this.initializeResult = await Promise.race([
      spawnError,
      this.request('initialize', {
        clientInfo: this.clientInfo,
        capabilities: { experimentalApi: true, requestAttestation: false }
      }, 20000)
    ]);
    this.notify('initialized');
    return this.initializeResult;
  }

  stop() {
    if (!this.proc || this.exited) return;
    try {
      this.proc.stdin.end();
    } catch (_) {}
    const proc = this.proc;
    const timer = setTimeout(() => {
      if (!this.exited) proc.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
    }, 3000);
    proc.once('exit', () => clearTimeout(timer));
    proc.kill();
  }

  get alive() {
    return Boolean(this.proc) && !this.exited;
  }

  _write(obj) {
    if (!this.alive || !this.proc.stdin.writable) throw new Error('codex app-server is not running');
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request(method, params = {}, timeoutMs = 0) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new RpcError(method, { message: `${method} timed out after ${timeoutMs}ms` }));
        }, timeoutMs);
      }
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      try {
        this._write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this._write(msg);
  }

  respond(id, result) {
    // false when the request is no longer open: the turn ended, the app-server
    // restarted, or another surface already answered it. The renderer uses
    // this to avoid painting a card as answered while the engine waits.
    if (!this.serverRequests.has(String(id))) return false;
    this.serverRequests.delete(String(id));
    this._write({ jsonrpc: '2.0', id, result });
    return true;
  }

  respondError(id, code, message) {
    if (!this.serverRequests.has(String(id))) return false;
    this.serverRequests.delete(String(id));
    this._write({ jsonrpc: '2.0', id, error: { code, message } });
    return true;
  }

  _onLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      this.emit('stderr', `${line}\n`);
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method) {
      this.serverRequests.set(String(msg.id), msg.id);
      this.emit('serverRequest', msg.id, msg.method, msg.params || {});
    } else if (hasId) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new RpcError(entry.method, msg.error));
      else entry.resolve(msg.result);
    } else if (msg.method) {
      // The engine may resolve a request itself (timeout, interrupt, another
      // surface answered). Drop it so a late submit reports "not delivered".
      if (msg.method === 'serverRequest/resolved') {
        const rid = msg.params && msg.params.requestId;
        if (rid !== undefined && rid !== null) this.serverRequests.delete(String(rid));
      }
      this.emit('notification', msg.method, msg.params || {});
    }
  }
}

module.exports = { CodexAppServer, RpcError };

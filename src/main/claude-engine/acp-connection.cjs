'use strict';

const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const ACP_SERVICES = new Set(['session', 'directory', 'project', 'config', 'provider', 'permission', 'event', 'tool', 'mcp']);
const ACP_ERROR_NAMES = new Set([
  'APIError', 'UnknownError', 'ProviderAuthError', 'MessageAbortedError',
  'MessageOutputLengthError', 'ContextOverflowError', 'ContentFilterError',
  'StructuredOutputError', 'TypeError', 'SyntaxError', 'ReferenceError', 'RangeError',
]);

function safeAcpDiagnostic(value) {
  const code = value?.code;
  if (!Number.isInteger(code) || code > -32000 || code < -32768) return null;
  return {
    code,
    ...(ACP_SERVICES.has(value.service) ? { service: value.service } : {}),
    ...(ACP_ERROR_NAMES.has(value.errorName) ? { errorName: value.errorName } : {}),
  };
}

/**
 * JSON-RPC over stdio to an ACP agent (`opencode acp`).
 * Events: 'notification' (method, params), 'request' (id, method, params), 'exit' (code)
 */
class AcpConnection extends EventEmitter {
  constructor({ command, args, cwd, env, name = 'Claude' }) {
    super();
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrTail = '';
    this.heapExhausted = false;
    this.alive = true;
    this.child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    // Decode as one UTF-8 stream. Appending raw Buffers to a string decodes each
    // chunk alone, so a CJK character or emoji split across two chunks became
    // two U+FFFD (the "?" diamond that showed up in Claude's thinking).
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this._onLine(line);
      }
    });
    this.child.stderr.on('data', (d) => {
      const stderr = this.stderrTail + d;
      this.heapExhausted ||= /FATAL ERROR:[^\r\n]*JavaScript heap out of memory/i.test(stderr);
      this.stderrTail = stderr.slice(-4000);
    });
    this.child.on('error', (err) => this._close(err.message));
    // close follows exit and drains stderr, including a runtime's fatal header.
    // A tool subprocess that inherited a pipe must not keep the turn alive.
    const finish = (code, signal) => this._close(signal || `exit ${code}`, { code, signal });
    let exitFallback;
    this.child.on('exit', (code, signal) => {
      exitFallback = setTimeout(finish, 200, code, signal);
      exitFallback.unref?.();
    });
    this.child.on('close', (code, signal) => {
      clearTimeout(exitFallback);
      finish(code, signal);
    });
  }

  _close(reason, termination) {
    if (!this.alive) return;
    this.alive = false;
    for (const { reject } of this.pending.values()) reject(new Error(`${this.name} 引擎已退出（${reason}）`));
    this.pending.clear();
    this.emit('exit', reason, termination);
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (msg.method && msg.id !== undefined) this.emit('request', msg.id, msg.method, msg.params || {});
    else if (msg.method) this.emit('notification', msg.method, msg.params || {});
    else if (this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(Object.assign(new Error(msg.error.message || 'ACP error'), { code: msg.error.code, data: msg.error.data }));
      else resolve(msg.result);
    }
  }

  _write(msg) {
    if (this.alive) this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(method, params, timeoutMs = 0) {
    if (!this.alive) return Promise.reject(new Error(`${this.name} 引擎未运行`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs) timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`${method} 超时`), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params });
  }

  respond(id, result) {
    this._write({ jsonrpc: '2.0', id, result });
  }

  kill() {
    try {
      this.child.kill();
    } catch (_) {}
  }
}

module.exports = { AcpConnection, safeAcpDiagnostic };

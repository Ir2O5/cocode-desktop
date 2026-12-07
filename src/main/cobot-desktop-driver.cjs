'use strict';

const { spawn: spawnProcess } = require('node:child_process');

const IDLE_MS = 2 * 60 * 1000;
const CALL_MS = 60 * 1000;
const MAX_LINE = 32 * 1024 * 1024;

/**
 * Minimal MCP stdio client for the Cua Driver, owned by the main process.
 * CoBots never talk to the driver: every call passes the CoBot desktop policy
 * first. Calls are serialized because GUI actions must not interleave.
 */
class DesktopDriver {
  constructor({ command, args = [], env, spawn = spawnProcess, idleMs = IDLE_MS }) {
    this.launch = { command, args, env };
    this.spawn = spawn;
    this.idleMs = idleMs;
    this.child = null;
    this.ready = null;
    this.pending = new Map();
    this.nextId = 1;
    this.queue = Promise.resolve();
    this.idle = null;
  }

  _start() {
    if (this.ready) return this.ready;
    const child = this.spawn(this.launch.command, this.launch.args, {
      stdio: ['pipe', 'pipe', 'ignore'], env: this.launch.env, windowsHide: true
    });
    this.child = child;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) { this._fail(child, new Error('Desktop driver output is too large')); return; }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message;
        try { message = JSON.parse(line); } catch (_) { continue; }
        const waiter = message && this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(String(message.error.message || 'Desktop driver error').slice(0, 300)));
        else waiter.resolve(message.result);
      }
    });
    child.once('error', (err) => this._fail(child, err));
    child.once('exit', () => this._fail(child, new Error('Desktop driver stopped')));
    child.stdin.on('error', () => {});
    this.ready = this._request('initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cocode-cobot', version: '1.0.0' }
    }).then(() => { this._send({ jsonrpc: '2.0', method: 'notifications/initialized' }); });
    this.ready.catch(() => {});
    return this.ready;
  }

  _fail(child, err) {
    if (this.child !== child) return;
    this.child = null;
    this.ready = null;
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(err); }
    this.pending.clear();
    try { child.kill(); } catch (_) {}
  }

  _send(message) { this.child.stdin.write(`${JSON.stringify(message)}\n`); }

  _request(method, params, timeout = CALL_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Desktop driver timed out'));
      }, timeout);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this._send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** One tool call: resolves the MCP tool result ({ content, structuredContent, isError }). */
  call(name, args, { signal, timeout } = {}) {
    const run = this.queue.then(async () => {
      signal?.throwIfAborted();
      clearTimeout(this.idle);
      await this._start();
      signal?.throwIfAborted();
      return this._request('tools/call', { name, arguments: args }, timeout);
    });
    this.queue = run.catch(() => {}).then(() => {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => this.close(), this.idleMs);
      this.idle.unref?.();
    });
    return run;
  }

  close() {
    clearTimeout(this.idle);
    if (this.child) this._fail(this.child, new Error('Desktop driver closed'));
  }
}

module.exports = { DesktopDriver };

'use strict';

/*
 * The relay's connection to the screen driver.
 *
 * The resident driver comes and goes: it is stopped after 15 idle minutes, it
 * is replaced when its settings change, and it can crash. Its stdio proxy exits
 * with it. The relay used to exit too, which left the conversation without its
 * screen tools until the engine happened to reconnect, and a call that was
 * running at that moment was never answered. This keeps the conversation's side
 * open instead:
 *
 *   - a driver that went away is started again for the next call, through the
 *     resident service when its socket is there, otherwise directly;
 *   - a read that was running is sent again; a write is reported as "unknown
 *     outcome", never repeated, because half of it may have happened;
 *   - a call the driver does not answer in time is given up, so one stuck call
 *     cannot block everything behind it.
 *
 * It also owns the order of what is sent. Some calls are held back a moment
 * (Escape, the deliberate speed); later ones wait behind them rather than
 * overtaking.
 */

const fs = require('fs');
const { spawn } = require('child_process');

const HANDSHAKE_MS = 8000;
const RETRY_AFTER_MS = 1000;
const DEFAULT_HANDSHAKE = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'cocode-screen-relay', version: '1' }
};
// What the driver's own proxy answers when the service dropped the connection.
const TRANSPORT_ERROR = /daemon transport error|daemon closed connection|daemon control session closed/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The `--socket` value of a driver command line, or ''. */
function socketOf(args) {
  const i = args.indexOf('--socket');
  return i >= 0 ? String(args[i + 1] || '') : '';
}

class DriverLink {
  /**
   * @param {{
   *   command: string, args: string[],
   *   directArgs?: string[] | null,  // how to run without the resident service; null: never reconnect
   *   onLine: (line: string, msg: object|null) => void,
   *   onLost: (id: string|number, call: { name: string, reason: 'restarted'|'hung'|'unavailable' }) => void,
   *   onRestart?: () => void,
   *   onExit: (code: number|null) => void,
   *   isRead?: (name: string) => boolean,
   *   limitMs?: (msg: object) => number,
   *   log?: (text: string) => void
   * }} options
   */
  constructor({ command, args, directArgs = null, onLine, onLost, onRestart = () => {}, onExit, isRead = () => false, limitMs = () => 0, log = () => {} }) {
    this.command = command;
    this.args = args;
    this.directArgs = directArgs;
    this.onLine = onLine;
    this.onLost = onLost;
    this.onRestart = onRestart;
    this.onExit = onExit;
    this.isRead = isRead;
    this.limitMs = limitMs;
    this.log = log;
    this.child = null;
    this.usedArgs = args;
    this.answered = false; // this conversation has had an answer from a driver
    this.handshake = null; // the client's own initialize parameters
    this.inflight = new Map(); // request id -> { msg, name, replayed, guard, timer, reason }
    this.queue = [];
    this.pumping = false;
    this.restarting = null;
    this.failedAt = 0;
    this.avoidService = false; // the service stopped answering: stay off it
    this.ending = false;
    this.seq = 0;
    this.waiters = new Map(); // our own handshake ids
    this._open(args);
  }

  // ---- sending --------------------------------------------------------------

  /**
   * Queue one message. `guard` runs right before it is written and may cancel
   * it by returning true: a call that was held back must see a stop the user
   * pressed meanwhile.
   */
  send(message, { delayMs = 0, guard = null } = {}) {
    const msg = typeof message === 'string' ? parse(message) : message;
    const line = typeof message === 'string' ? message : JSON.stringify(message);
    this.queue.push({ msg, line, delayMs, guard });
    this._pump();
  }

  /** The client closed its side: finish what is queued, then let the driver go. */
  end() {
    this.ending = true;
    this._pump();
  }

  async _pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift();
        if (item.delayMs) await sleep(item.delayMs);
        if (!this.child && !(await this._up())) {
          if (item.msg && item.msg.id !== undefined && item.msg.method) this.onLost(item.msg.id, { name: nameOf(item.msg), reason: 'unavailable' });
          continue;
        }
        this._write(item);
      }
    } finally {
      this.pumping = false;
    }
    if (!this.ending) return;
    if (this.child) this.child.stdin.end();
    else this.onExit(0);
  }

  _write({ msg, line, replayed = false, guard = null }) {
    // Reconnecting can itself take seconds. Recheck after the handshake,
    // including when a pending read is retried on a new connection.
    if (guard && guard(msg)) return;
    if (msg && msg.method === 'initialize') this.handshake = msg.params || DEFAULT_HANDSHAKE;
    if (msg && msg.id !== undefined && msg.method) {
      const entry = { msg, name: nameOf(msg), replayed, guard, timer: null, reason: 'restarted' };
      const limit = this.directArgs ? this.limitMs(msg) : 0;
      if (limit > 0) {
        entry.timer = setTimeout(() => this._hung(entry), limit);
        entry.timer.unref?.();
      }
      this.inflight.set(msg.id, entry);
    }
    try { this.child.stdin.write(`${line}\n`); } catch (_) {}
  }

  _hung(entry) {
    this.log(`no answer to ${entry.name || entry.msg.method}; starting a new driver`);
    entry.reason = 'hung';
    entry.replayed = true; // it would only hang again
    if (socketOf(this.usedArgs)) this.avoidService = true;
    this.child?.kill('SIGKILL');
  }

  // ---- the driver process ---------------------------------------------------

  _open(args) {
    const child = spawn(this.command, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    this.child = child;
    this.usedArgs = args;
    let buffer = '';
    child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') this.log(err.message); });
    // One UTF-8 stream, not per-chunk decoding: a character split across chunks
    // would otherwise turn into U+FFFD (window titles, OCR text).
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (line.trim()) this._receive(line);
      }
    });
    let gone = false;
    const close = (code) => {
      if (gone) return;
      gone = true;
      if (buffer.trim()) this._receive(buffer);
      this._closed(child, code);
    };
    child.on('error', (err) => { this.log(err.message); close(1); });
    child.on('close', close);
    return child;
  }

  _receive(line) {
    const msg = parse(line);
    if (msg && msg.id !== undefined && !msg.method) {
      const waiter = this.waiters.get(msg.id);
      if (waiter) { waiter(msg); return; }
      const entry = this.inflight.get(msg.id);
      if (entry && this.directArgs && msg.error && TRANSPORT_ERROR.test(String(msg.error.message || ''))) {
        // The service is gone and the proxy is about to follow. Leave the call
        // in flight: _closed() decides whether it can be sent again.
        const child = this.child;
        setTimeout(() => child?.kill(), 1500).unref?.();
        return;
      }
      if (entry) {
        clearTimeout(entry.timer);
        this.inflight.delete(msg.id);
      }
      this.answered = true;
    }
    this.onLine(line, msg);
  }

  _closed(child, code) {
    if (this.child !== child) return;
    this.child = null;
    for (const waiter of [...this.waiters.values()]) waiter(null);
    if (this.restarting) return; // a failed attempt; restart() goes on
    if (!this.directArgs || (this.ending && !this.queue.length)) return this.onExit(code);
    const pending = [...this.inflight.values()];
    this.inflight.clear();
    for (const entry of pending) clearTimeout(entry.timer);
    if (!this.answered) {
      // It never came up. A config written while the service was running still
      // names its socket; without the service, run the driver directly.
      if (!socketOf(this.usedArgs)) return this.onExit(code);
      this.log('the resident driver is not there; running it directly');
      this._open(this.directArgs);
      for (const entry of pending) this._write({ ...entry, line: JSON.stringify(entry.msg) });
      return;
    }
    this.log(`driver exited with ${code}`);
    const again = [];
    for (const entry of pending) {
      const repeatable = entry.msg.method !== 'tools/call' || this.isRead(entry.name);
      if (repeatable && !entry.replayed) again.push({ msg: entry.msg, line: JSON.stringify(entry.msg), delayMs: 0, guard: entry.guard, replayed: true });
      else this.onLost(entry.msg.id, { name: entry.name, reason: entry.reason });
    }
    this.queue.unshift(...again);
    // Otherwise wait for the next call: an idle conversation should not start a
    // driver the app has just stopped to save memory.
    if (this.queue.length) this._pump();
  }

  _up() {
    this.restarting ||= this._restart().finally(() => { this.restarting = null; });
    return this.restarting;
  }

  async _restart() {
    if (!this.directArgs || Date.now() - this.failedAt < RETRY_AFTER_MS) return false;
    const socket = socketOf(this.args);
    // A Windows named pipe cannot be looked up; trying it is the only test.
    const service = socket && !this.avoidService && (process.platform === 'win32' || fs.existsSync(socket));
    for (const args of service ? [this.args, this.directArgs] : [this.directArgs]) {
      const child = this._open(args);
      const id = `cocode-link-${process.pid}-${++this.seq}`;
      const hello = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), HANDSHAKE_MS);
        this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: this.handshake || DEFAULT_HANDSHAKE })}\n`); } catch (_) {}
      });
      this.waiters.delete(id);
      if (hello && hello.result && this.child === child) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        this.log(`driver connected again (${socketOf(args) ? 'service' : 'direct'})`);
        this.onRestart();
        return true;
      }
      if (this.child === child) this.child = null;
      child.kill('SIGKILL');
    }
    this.failedAt = Date.now();
    return false;
  }
}

function parse(line) {
  try {
    const msg = JSON.parse(line);
    return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
  } catch (_) {
    return null;
  }
}

function nameOf(msg) {
  return msg && msg.method === 'tools/call' && msg.params ? String(msg.params.name || '') : '';
}

module.exports = { DriverLink, socketOf };

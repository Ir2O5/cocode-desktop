'use strict';

/*
 * Lifecycle for the long-lived Cocode-cua service.
 *
 * The driver can serve every MCP connection from one background process over a
 * local socket (`cua-driver serve --socket …`), instead of each conversation
 * starting its own embedded runtime. That is the Skydive-style shape: one
 * resident service, hosts attach and detach. It also makes memory a CoCo
 * concern, so this module owns the guard rails:
 *
 *   - idle stop: no tool call for `idleMs` (15 min) ends the process;
 *   - RSS cap: a process above `maxRss` (320 MB) is restarted on the next sweep;
 *   - one start at a time, bounded wait for the socket, stop on failure;
 *   - callers can always fall back to the embedded path when `ready` is false.
 *
 * The service holds the other end of a pipe from CoCode and ends when it
 * closes, so it cannot outlive the app even after a crash; `stop()` is still
 * called on quit to remove the socket and pid file immediately. Services left
 * behind by builds without that pipe are ended on the next start.
 */

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const DEFAULT_MAX_RSS = 320 * 1024 * 1024;
const START_TIMEOUT_MS = 6000;
const POLL_MS = 80;

function processRss(pid, platform = process.platform, run = execFileSync) {
  if (!pid) return 0;
  try {
    if (platform === 'win32') {
      const out = run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 1200, encoding: 'utf8', windowsHide: true });
      // CSV fields 4 and 5 are the session number and localized memory in KB.
      const row = /^"[^"]*","(\d+)","[^"]*","[^"]*","([^"]+)"\s*$/m.exec(out);
      return row && Number(row[1]) === pid ? Number(row[2].replace(/\D/g, '')) * 1024 : 0;
    }
    const out = run('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 1200, encoding: 'utf8' });
    return Number(String(out).trim()) * 1024; // ps prints KB
  } catch (_) {
    return 0;
  }
}

/** Services on our socket whose CoCode is gone (adopted by init). */
function orphanPids(socket, platform = process.platform) {
  if (platform === 'win32' || !socket) return [];
  try {
    return execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { timeout: 1500, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((m) => m && Number(m[2]) === 1 && m[3].includes(` serve --embedded --socket ${socket} `))
      .map((m) => Number(m[1]));
  } catch (_) {
    return [];
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CuaDaemon {
  constructor({
    bin, socket, pidFile, usedFile,
    platform = process.platform,
    spawn: spawnFn = spawn,
    fs: fsApi = fs,
    now = Date.now,
    rss = (pid) => processRss(pid, platform),
    orphans = () => orphanPids(socket, platform),
    kill = (pid) => process.kill(pid, 'SIGKILL'),
    idleMs = DEFAULT_IDLE_MS,
    maxRss = DEFAULT_MAX_RSS,
    startTimeoutMs = START_TIMEOUT_MS,
    log = () => {}
  } = {}) {
    this.bin = bin;
    this.socket = socket;
    this.pidFile = pidFile;
    this.usedFile = usedFile;
    this.platform = platform;
    this.spawn = spawnFn;
    this.fs = fsApi;
    this.now = now;
    this.rss = rss;
    this.orphans = orphans;
    this.kill = kill;
    this.idleMs = idleMs;
    this.maxRss = maxRss;
    this.startTimeoutMs = startTimeoutMs;
    this.log = log;
    this.env = {};
    this.child = null;
    this.pid = 0;
    this.startedAt = 0;
    this.ready = false;
    this.starting = null;
  }

  /** The socket MCP clients should attach to, or '' while the service is down. */
  socketPath() {
    return this.ready ? this.socket : '';
  }

  /** Start the service once. Resolves true only after its socket answers. */
  ensure() {
    if (this.ready) return Promise.resolve(true);
    if (this.starting) return this.starting;
    if (!this.bin) return Promise.resolve(false);
    this.starting = this._start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _start() {
    try {
      this.fs.mkdirSync(path.dirname(this.socket), { recursive: true });
    } catch (_) {}
    for (const pid of this.orphans()) {
      this.log(`ending service ${pid} left by an earlier run`);
      try { this.kill(pid); } catch (_) {}
    }
    // A stale socket from a crash would make the new bind fail.
    try { this.fs.rmSync(this.socket, { force: true }); } catch (_) {}
    let child;
    try {
      child = this.spawn(this.bin, ['serve', '--embedded', '--socket', this.socket, '--pid-file', this.pidFile], {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
        env: {
          ...process.env,
          ...this.env,
          CUA_DRIVER_EMBEDDED: '1',
          // Nothing is ever written to that stdin: its end means CoCode is gone.
          CUA_DRIVER_PARENT_LIVENESS_STDIN: '1',
          CUA_DRIVER_HOST_BUNDLE_ID: 'com.cocode.desktop',
          DO_NOT_TRACK: '1',
          CUA_TELEMETRY: '0'
        }
      });
    } catch (err) {
      this.log(`spawn failed: ${err.message}`);
      return false;
    }
    this.child = child;
    this.pid = child.pid || 0;
    this.startedAt = this.now();
    child.stdin?.on('error', () => {});
    child.on('error', (err) => this.log(`process error: ${err.message}`));
    child.on('exit', (code) => {
      this.log(`exited with ${code}`);
      // A service that was stopped reports its end after its successor may have
      // started: that one's state is not ours to clear.
      if (this.child !== child) return;
      this.child = null;
      this.pid = 0;
      this.ready = false;
      // Without its socket file the relays run the driver directly at once
      // instead of trying a service that is not there.
      try { this.fs.rmSync(this.socket, { force: true }); } catch (_) {}
    });
    this.touch();
    // Wall clock for the readiness wait: `now` is the injectable idle clock.
    const deadline = Date.now() + this.startTimeoutMs;
    while (Date.now() < deadline && this.child === child) {
      if (this._socketReady()) {
        this.ready = true;
        // The negligible pid file also marks a live generation for callers.
        try { this.fs.writeFileSync(this.pidFile, String(this.pid || '')); } catch (_) {}
        return true;
      }
      await delay(POLL_MS);
    }
    if (this.child === child) this.stop();
    this.log('socket did not appear in time');
    return false;
  }

  _socketReady() {
    // Windows named pipes cannot be stat'ed; the pid file written by serve is
    // the readiness signal there.
    try {
      if (this.platform !== 'win32') return this.fs.existsSync(this.socket);
      // A crashed service can leave its pid file behind. The driver writes
      // its own PID only after binding the pipe.
      return Boolean(this.pid) && this.fs.readFileSync(this.pidFile, 'utf8').trim() === String(this.pid);
    } catch (_) { return false; }
  }

  stop() {
    const child = this.child;
    const pid = this.pid;
    this.child = null;
    this.ready = false;
    this.pid = 0;
    if (child) {
      try { child.kill(); } catch (_) {}
    }
    if (this.platform === 'win32' && pid) {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 1500, windowsHide: true }); } catch (_) {}
    }
    try { this.fs.rmSync(this.socket, { force: true }); } catch (_) {}
    try { this.fs.rmSync(this.pidFile, { force: true }); } catch (_) {}
  }

  /** Record a tool call so the idle clock does not stop a busy service. */
  touch() {
    if (!this.usedFile) return;
    try { this.fs.writeFileSync(this.usedFile, String(this.now())); } catch (_) {}
  }

  lastUsed() {
    if (!this.usedFile) return this.startedAt;
    try { return this.fs.statSync(this.usedFile).mtimeMs; } catch (_) { return this.startedAt; }
  }

  /**
   * Stop an idle or oversized service. Returns 'idle' / 'memory' / ''.
   * The next `ensure()` starts a fresh generation.
   */
  sweep({ isBusy } = {}) {
    if (!this.ready) return '';
    // A running turn keeps the service: touch the clock and decide after it ends.
    if (typeof isBusy === 'function' && isBusy()) {
      this.touch();
      return '';
    }
    const idleFor = this.now() - this.lastUsed();
    if (idleFor > this.idleMs) {
      this.log(`idle for ${Math.round(idleFor / 1000)}s; stopping`);
      this.stop();
      return 'idle';
    }
    const bytes = this.rss(this.pid);
    if (bytes > this.maxRss) {
      this.log(`RSS ${Math.round(bytes / 1024 / 1024)} MB over cap; restarting`);
      this.stop();
      return 'memory';
    }
    return '';
  }

  status() {
    return {
      ready: this.ready,
      pid: this.pid,
      socket: this.socket,
      startedAt: this.startedAt,
      rss: this.ready ? this.rss(this.pid) : 0,
      idleMs: this.ready ? this.now() - this.lastUsed() : 0
    };
  }
}

module.exports = { CuaDaemon, processRss, orphanPids, DEFAULT_IDLE_MS, DEFAULT_MAX_RSS, START_TIMEOUT_MS };

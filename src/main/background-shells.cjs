'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { ensureDir, writeFileAtomic } = require('./paths.cjs');
const { BACKGROUND_DIR } = require('./claude-engine/runtime.cjs');

/*
 * Claude Code's background shells (`run_in_background`) stay visible in the
 * conversation after the turn that started them. CoCode's bash_background tool
 * already keeps the process and its log, but the renderer had no way to see it.
 *
 * The plugin writes jobs.json next to the logs; this service is a read-mostly
 * view of that file, plus a liveness check so a process that died with its
 * engine does not stay "running" forever. It never owns the process: the plugin
 * (or a later engine process) does, which is what lets a job survive a turn and
 * even an app restart.
 */

const STATE = path.join(BACKGROUND_DIR, 'jobs.json');
const OUTPUT_TAIL = 16 * 1024;
// A job is meant to outlive its turn, not the user's attention: a server or
// recorder the model forgot to stop kept running for days (one sat idle 40 h,
// 2026-11-09). A job that has run this long and written nothing for as long is
// stopped.
const IDLE_LIMIT_MS = 12 * 3600 * 1000;
const REAP_EVERY_MS = 60 * 1000;

function stateStamp() {
  try {
    const s = fs.statSync(STATE, { throwIfNoEntry: false });
    return s ? `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}` : '';
  } catch (_) { return null; }
}

const readState = () => {
  try {
    const data = JSON.parse(fs.readFileSync(STATE, 'utf-8'));
    return Array.isArray(data.jobs) ? data.jobs : [];
  } catch (err) {
    return err.code === 'ENOENT' ? [] : null;
  }
};

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function statusOf(job) {
  if (job.exitCode !== null && job.exitCode !== undefined) return job.status === 'killed' ? 'killed' : 'exited';
  if (!safePid(job.pid) || !pidAlive(job.pid)) return 'stopped';
  return 'running';
}

function safePid(pid) {
  // kill(0) signals our own process group; negative PIDs can target other groups.
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff && pid !== process.pid && pid !== process.ppid;
}

class BackgroundShells extends EventEmitter {
  constructor() {
    super();
    this.watcher = null;
    this.poll = null;
    this.timer = null;
    this.stamp = null;
    this.livePids = [];
    this.activity = null;
    this.lastKey = '';
  }

  _key(jobs) {
    return jobs.map((j) => `${j.id}:${j.pid}:${j.status}:${j.exitCode ?? ''}:${j.ended ?? ''}`).join('|');
  }

  _read(threadId, rows = readState() || []) {
    // `bg run` records a command while it is still in the foreground; it is a
    // background job only once it has been handed over (or if its caller died).
    const jobs = rows.filter((job) => job.foreground !== true &&
      (!threadId || (job.sessionID || job.threadId) === threadId)).map((job) => ({
      id: String(job.id || ''),
      pid: Number(job.pid) || null,
      command: String(job.command || ''),
      description: String(job.description || ''),
      cwd: job.cwd || null,
      threadId: job.sessionID || job.threadId || null,
      log: job.log || null,
      started: Number(job.started) || null,
      ended: Number(job.ended) || null,
      exitCode: job.exitCode === undefined ? null : job.exitCode,
      status: job.status || null
    // A record without a command or start time is a leftover exit update, not a job.
    })).filter((j) => j.id && j.started && (j.command || j.description));
    for (const job of jobs) job.status = statusOf(job);
    return jobs;
  }

  /**
   * Jobs of one conversation; without a thread id, every job.
   * A job that does not know its conversation belongs to
   * none: listing it everywhere put every finished script above every chat.
   */
  list(threadId) {
    return this._read(threadId).sort((a, b) => (b.started || 0) - (a.started || 0));
  }

  hasRunning() {
    const stamp = stateStamp();
    if (stamp !== null && this.activity?.stamp === stamp) return this.activity.pids.some(pidAlive);
    // A query can precede the watcher. Do not advance its stamp or consume
    // a change notification. Unknown activity must block unattended restarts.
    const rows = readState();
    if (!rows) { this.activity = null; return true; }
    const jobs = this._read(null, rows.filter((job) => job.exitCode == null));
    const pids = jobs.filter((job) => job.status === 'running').map((job) => job.pid);
    this.activity = { stamp, pids };
    return pids.length > 0;
  }

  /** Stop running jobs that have been silent for IDLE_LIMIT_MS. Returns the ids it stopped. */
  async reapIdle(now = Date.now()) {
    const stopped = [];
    for (const job of this._read()) {
      if (job.status !== 'running' || !job.started || now - job.started < IDLE_LIMIT_MS) continue;
      let last = job.started;
      try { if (job.log) last = Math.max(last, fs.statSync(job.log).mtimeMs); } catch (_) {}
      if (now - last < IDLE_LIMIT_MS) continue;
      try {
        if (job.log) fs.appendFileSync(job.log, `\n[CoCode] stopped: no output for ${Math.round((now - last) / 3600000)} h\n`);
      } catch (_) {}
      if ((await this.kill(job.id)).stopped) stopped.push(job.id);
    }
    return stopped;
  }

  output(id) {
    const job = this._read().find((j) => j.id === id);
    if (!job || !job.log) return '';
    try {
      const size = fs.statSync(job.log).size;
      const from = Math.max(0, size - OUTPUT_TAIL);
      const buf = Buffer.alloc(size - from);
      const fd = fs.openSync(job.log, 'r');
      try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
      return buf.toString('utf-8');
    } catch (_) {
      return '';
    }
  }

  async kill(id) {
    const job = this._read().find((j) => j.id === id);
    if (!job) throw new Error('找不到这个后台进程');
    if (job.status !== 'running') return { stopped: false };
    if (!safePid(job.pid)) throw new Error('后台进程编号无效，已取消停止');
    if (process.platform === 'win32') {
      await new Promise((resolve, reject) => {
        execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, (err) => err ? reject(err) : resolve());
      });
    } else {
      try { process.kill(-job.pid, 'SIGTERM'); } catch (err) {
        if (err.code !== 'ESRCH') throw err;
        try { process.kill(job.pid, 'SIGTERM'); } catch (single) {
          if (single.code !== 'ESRCH') throw single;
          return { stopped: false };
        }
      }
    }
    this._emitIfChanged();
    return { stopped: true };
  }

  _emitIfChanged(stamp = stateStamp()) {
    const rows = readState();
    // A locked or partially replaced registry is not an empty registry. Retry
    // on the next safety poll even if its timestamps haven't changed.
    if (!rows) { this.stamp = null; this.activity = null; return; }
    const jobs = this._read(null, rows);
    this.stamp = stamp;
    this.livePids = jobs.filter((job) => job.status === 'running').map((job) => job.pid);
    this.activity = { stamp, pids: this.livePids };
    const key = this._key(jobs);
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.emit('changed');
  }

  start() {
    this.stop();
    ensureDir(BACKGROUND_DIR);
    const bump = (_event, file) => {
      // The same directory contains constantly appended output logs.
      if (file && String(file).toLowerCase() !== 'jobs.json') return;
      if (this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        this._emitIfChanged();
      }, 250);
      if (this.timer.unref) this.timer.unref();
    };
    try {
      this.watcher = fs.watch(BACKGROUND_DIR, { persistent: false }, bump);
      this.watcher.on('error', () => {});
    } catch (_) {}
    // A PID can die without the plugin writing an exit record (engine crash);
    // this also covers a missed fs.watch event on network/synced folders.
    let nextReap = Date.now() + REAP_EVERY_MS;
    const reap = () => {
      if (!this.livePids.length) return;
      this.reapIdle().then((stopped) => {
        if (stopped.length && this.poll) bump();
      }).catch(() => {});
    };
    this.poll = setInterval(() => {
      const stamp = stateStamp();
      if (stamp === null || stamp !== this.stamp || this.livePids.some((pid) => !pidAlive(pid))) {
        this._emitIfChanged(stamp);
      }
      if (Date.now() >= nextReap) {
        nextReap = Date.now() + REAP_EVERY_MS;
        reap();
      }
    }, 5000);
    if (this.poll.unref) this.poll.unref();
    this._emitIfChanged();
    reap();
  }

  stop() {
    try { this.watcher && this.watcher.close(); } catch (_) {}
    this.watcher = null;
    clearInterval(this.poll);
    clearTimeout(this.timer);
    this.poll = null;
    this.timer = null;
  }
}

module.exports = { BackgroundShells, STATE, IDLE_LIMIT_MS };

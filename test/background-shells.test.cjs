'use strict';

/* Background shell registry: read, liveness, output and stop. */

process.env.CODEX_AGENT_HOME = require('fs').mkdtempSync('/tmp/cocode-bg-home-');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { BACKGROUND_DIR } = require('../src/main/claude-engine/runtime.cjs');
const { BackgroundShells, IDLE_LIMIT_MS } = require('../src/main/background-shells.cjs');

fs.mkdirSync(BACKGROUND_DIR, { recursive: true });
const state = path.join(BACKGROUND_DIR, 'jobs.json');
const log = path.join(BACKGROUND_DIR, 'bg-test.log');
fs.writeFileSync(log, 'first line\nsecond line\n');
const child = spawn('/bin/sleep', ['5'], { detached: true, stdio: 'ignore' });
fs.writeFileSync(state, JSON.stringify({
  version: 1,
  jobs: [
    { id: 'bg1', pid: child.pid, command: 'sleep 5', description: 'wait', sessionID: 'thread-1', log, started: Date.now() - 3000, ended: null, exitCode: null, status: 'running' },
    { id: 'bg2', pid: 999999, command: 'gone', description: 'dead', sessionID: 'thread-1', log: '/nope', started: Date.now() - 9000, ended: null, exitCode: null, status: 'running' },
    { id: 'bg3', pid: 1, command: 'other', description: 'other thread', sessionID: 'thread-2', log, started: Date.now() - 1000, ended: Date.now(), exitCode: 0, status: 'exited' },
    { id: 'bg-nothread', pid: 1, command: 'no conversation', sessionID: null, log, started: Date.now() - 2000, ended: Date.now(), exitCode: 0, status: 'exited' },
    { id: 'bg-stub', ended: Date.now(), exitCode: 0, status: 'exited' }
  ]
}, null, 2));

const shells = new BackgroundShells();

(async () => {
  const list = shells.list('thread-1');
  assert.deepStrictEqual(list.map((j) => j.id), ['bg1', 'bg2'], 'jobs without a conversation stay out of every conversation');
  assert.deepStrictEqual(shells.list().map((j) => j.id).sort(), ['bg-nothread', 'bg1', 'bg2', 'bg3'], 'a bare exit record is not a job');
  assert.strictEqual(list.find((j) => j.id === 'bg1').status, 'running');
  assert.strictEqual(list.find((j) => j.id === 'bg2').status, 'stopped', 'a dead PID is not still running');
  assert.ok(shells.output('bg1').includes('second line'));
  assert.strictEqual(shells.output('bg2'), '');

  const stopped = await shells.kill('bg1');
  assert.strictEqual(stopped.stopped, true);
  await new Promise((resolve) => {
    child.on('exit', resolve);
    setTimeout(resolve, 1500);
  });
  shells.stop();
  console.log('  ok   background shells are listed per thread, checked for liveness, read and killed');

  // A long-running job that has gone silent is stopped; a chatty one is not.
  const quietLog = path.join(BACKGROUND_DIR, 'bg-quiet.log');
  const busyLog = path.join(BACKGROUND_DIR, 'bg-busy.log');
  fs.writeFileSync(quietLog, 'READY\n');
  fs.writeFileSync(busyLog, 'tick\n');
  const old = (Date.now() - IDLE_LIMIT_MS - 3600 * 1000) / 1000;
  fs.utimesSync(quietLog, old, old);
  const quiet = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  const busy = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  const startedLongAgo = Date.now() - IDLE_LIMIT_MS - 3600 * 1000;
  fs.writeFileSync(state, JSON.stringify({ version: 1, jobs: [
    { id: 'bg-quiet', pid: quiet.pid, command: 'server', sessionID: 't', log: quietLog, started: startedLongAgo, ended: null, exitCode: null, status: 'running' },
    { id: 'bg-busy', pid: busy.pid, command: 'build', sessionID: 't', log: busyLog, started: startedLongAgo, ended: null, exitCode: null, status: 'running' }
  ] }, null, 2));
  assert.deepStrictEqual(await shells.reapIdle(), ['bg-quiet']);
  await new Promise((resolve) => { quiet.on('exit', resolve); setTimeout(resolve, 1500); });
  assert.strictEqual(shells.list('t').find((j) => j.id === 'bg-quiet').status, 'stopped');
  assert.strictEqual(shells.list('t').find((j) => j.id === 'bg-busy').status, 'running');
  try { process.kill(-busy.pid, 'SIGTERM'); } catch (_) {}
  console.log('  ok   a job silent for the idle limit is stopped, an active one keeps running');

  const originalKill = process.kill;
  const signals = [];
  try {
    process.kill = (pid, signal) => { if (signal !== 0) signals.push({ pid, signal }); return true; };
    for (const pid of [null, undefined, 0, -1, 1, 1.5, process.pid, process.ppid, 0x80000000]) {
      fs.writeFileSync(state, JSON.stringify({ jobs: [{ id: 'invalid', pid, command: 'test', started: Date.now(), exitCode: null }] }));
      assert.strictEqual(shells.list()[0].status, 'stopped', `invalid pid ${pid} must not be running`);
      assert.strictEqual((await shells.kill('invalid')).stopped, false);
    }
    assert.deepStrictEqual(signals, [], 'never signal pid 0, self, parent or an invalid process group');
  } finally { process.kill = originalKill; }
  console.log('  ok   malformed process records cannot signal the app process group');

  const keys = [];
  shells.on('changed', () => keys.push(shells.lastKey));
  let alive = true;
  try {
    process.kill = () => { if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); return true; };
    fs.writeFileSync(state, JSON.stringify({ jobs: [{ id: 'external', pid: 987654, command: 'test', started: Date.now(), exitCode: null }] }));
    shells._emitIfChanged();
    alive = false;
    shells._emitIfChanged();
    assert.strictEqual(keys.length, 2, 'an externally exited process refreshes the panel without an exit record');
  } finally { process.kill = originalKill; }
  console.log('  ok   liveness changes refresh the panel');

  const watch = fs.watch, read = fs.readFileSync, interval = global.setInterval;
  let onChange, poll, reads = 0;
  const completed = { id: 'one', command: 'test', started: Date.now(), exitCode: 0 };
  try {
    fs.writeFileSync(state, JSON.stringify({ jobs: [completed] }));
    fs.watch = (_, _options, fn) => { onChange = fn; return { close() {}, on() {} }; };
    fs.readFileSync = (file, ...args) => {
      if (file === state) reads++;
      return read(file, ...args);
    };
    global.setInterval = (fn, ms) => {
      if (ms === 5000) poll = fn;
      return {};
    };
    shells.start();
    assert.equal(reads, 1);
    for (let i = 0; i < 120; i++) {
      assert.strictEqual(shells.hasRunning(), false);
      onChange('change', 'bg-test.log');
      poll();
    }
    assert.equal(reads, 1, 'idle checks do not parse job history');
    assert.equal(shells.timer, null, 'log output does not schedule a registry refresh');
    const external = { id: 'external', pid: 987654, command: 'test', started: Date.now(), exitCode: null };
    fs.writeFileSync(state, JSON.stringify({ jobs: [completed, external] }));
    alive = true;
    process.kill = (pid, signal) => {
      assert.strictEqual(signal, 0);
      assert.strictEqual(pid, external.pid);
      if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    };
    assert.strictEqual(shells.hasRunning(), true);
    assert.strictEqual(shells.hasRunning(), true);
    assert.equal(reads, 2, 'a new registry is read once before the watcher catches up');
    poll();
    assert.ok(shells.lastKey.includes(':running:'), 'a missed watch is picked up by the safety poll');
    const activeReads = reads;
    poll();
    assert.equal(reads, activeReads, 'a live PID alone needs no JSON parse');
    alive = false;
    assert.strictEqual(shells.hasRunning(), false);
    assert.equal(reads, activeReads, 'a dead PID is detected without rereading history');
    poll();
    assert.ok(shells.lastKey.includes(':stopped:'), 'a dead PID refreshes even with no file changes');
    fs.writeFileSync(state, '{');
    assert.strictEqual(shells.hasRunning(), true, 'unknown state blocks unattended restarts');
    poll();
    assert.ok(shells.lastKey.includes(':stopped:'), 'a partial file does not clear the panel');
    fs.writeFileSync(state, JSON.stringify({ jobs: [completed] }));
    poll();
    assert.ok(!shells.lastKey.includes('external'));
    onChange('rename', 'jobs.json');
    assert.ok(shells.timer);
  } finally {
    shells.stop();
    fs.watch = watch;
    fs.readFileSync = read;
    global.setInterval = interval;
    process.kill = originalKill;
  }
  console.log('  ok   unchanged registries stay cold; missed changes and silent exits are recovered');

  const plugin = fs.readFileSync(path.join(__dirname, '..', 'src/main/claude-engine/compat/background.mjs'), 'utf-8');
  assert.ok(/jobs\.json/.test(plugin), 'the plugin persists its jobs');
  assert.ok(/sessionID: ctx\.sessionID/.test(plugin), 'a job knows which conversation started it');
  assert.ok(/function jobFor/.test(plugin), 'a later engine process can adopt a job');
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/features/background-tasks.js'), 'utf-8');
  assert.ok(/api\.bg\.list/.test(ui) && /api\.bg\.kill/.test(ui));
  assert.ok(/进程运行中/.test(ui));
  assert.ok(/src="features\/background-tasks\.js"/.test(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/index.html'), 'utf-8')));
  console.log('  ok   plugin persistence, adoption, and the running-process UI are wired');
  console.log('\n6 passed, 0 failed');
})().catch((err) => {
  console.log(`  FAIL ${err.message}`);
  console.log('\n0 passed, 1 failed');
  process.exit(1);
});

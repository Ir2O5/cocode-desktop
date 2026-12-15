'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWindowsUpdateLog } = require('../src/main/gemini-engine/windows-update-log.cjs');
const { hasWindowsWork } = require('../src/main/claude-engine/windows-idle.cjs');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-win-perf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Isolate the Windows-only paths from the host OS and the user's profile.
function loadEngine(name, dir, mocks = {}, clock = Date) {
  const file = require.resolve(`../src/main/${name}-engine/index.cjs`);
  const local = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, __dirname: path.dirname(file), Date: clock, Buffer, console, setImmediate, setTimeout, clearTimeout, clearInterval,
    process: { platform: 'win32', env: {}, pid: process.pid },
    require: id => id === './runtime.cjs' ? { ENGINE_DIR: dir } : mocks[id] || local(id)
  }, { filename: file });
  return module.exports;
}

test('Windows Gemini delivers 3,600 chunks without synchronous diagnostic writes', async (t) => {
  const dir = temp(t);
  let syncWrites = 0;
  const { GeminiEngine } = loadEngine('gemini', dir, {
    fs: { ...fs, appendFileSync: () => { syncWrites++; } },
    os: { homedir: () => dir }
  });
  const engine = new GeminiEngine({});
  const state = { turnId: 't', open: new Map(), items: [], started: new Set(), current: null };
  engine.state.set('s', state);
  for (let i = 0; i < 3600; i++) engine._onNotification(null, 'session/update', {
    sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '字' } }
  });
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].text, '字'.repeat(3600));
  assert.equal(syncWrites, 0);
  const log = path.join(dir, 'updates.log');
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no update log after stop')), 5000);
    const watcher = fs.watch(dir, () => {
      if (fs.existsSync(log)) { clearTimeout(timer); watcher.close(); resolve(); }
    });
    t.after(() => { clearTimeout(timer); watcher.close(); });
  });
  engine.state.clear();
  engine.stop();
  await ready;
  const saved = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(saved.length, 300);
  assert.ok(saved.every(line => /^\S+ agent_message_chunk$/.test(line)));
});

test('Windows shares an ENOENT backoff across usage and completion reads, not database lock failures', async (t) => {
  let now = 1_000_000, calls = 0, failure = 'ENOENT';
  const dir = temp(t);
  const db = path.join(dir, 'home', 'data', 'opencode');
  fs.mkdirSync(db, { recursive: true });
  fs.writeFileSync(path.join(db, 'opencode.db'), '');
  const fail = () => Object.assign(new Error(failure), { code: failure });
  const { ClaudeEngine } = loadEngine('claude', dir, {
    child_process: {
      execFileSync() { calls++; throw fail(); },
      execFile(_file, _args, options, done) { calls++; assert.equal(options.windowsHide, true); done(fail()); }
    }
  }, class extends Date { static now() { return now; } });
  const engine = new ClaudeEngine({});
  for (let i = 0; i < 16; i++) assert.equal(engine._usageFor('s'), null);
  for (let i = 0; i < 4; i++) assert.equal(await engine._usageForAsync('s'), null);
  assert.equal(await engine._lastCompletionForAsync('s', now), null);
  assert.equal(calls, 1);
  now += 300001;
  failure = 'SQLITE_BUSY';
  await engine._usageForAsync('s');
  engine._usageFor('s');
  assert.equal(calls, 3, 'retry after five minutes; no caching of errors from a present command');
});

test('Gemini buffers a burst, keeps the latest 300 event kinds and drains arrivals during a write', async (t) => {
  const file = path.join(temp(t), 'updates.log');
  const log = createWindowsUpdateLog(file);
  for (let i = 0; i < 3600; i++) log.record(`chunk_${i}`);
  assert.equal(fs.existsSync(file), false, 'no synchronous log writes on the notification path');
  const writing = log.flush();
  log.record('tool_call');
  log.record('invalid\ntext');
  await writing;
  const kinds = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => line.split(' ')[1]);
  assert.equal(kinds.length, 300);
  assert.equal(kinds[0], 'chunk_3301');
  assert.deepEqual(kinds.slice(-2), ['chunk_3599', 'tool_call']);
  const reopened = createWindowsUpdateLog(file);
  reopened.record('usage_update');
  await reopened.flush();
  assert.match(fs.readFileSync(file, 'utf8'), / tool_call\n\S+ usage_update\n$/);
});

test('an unavailable diagnostic directory never blocks a Gemini update', async (t) => {
  const log = createWindowsUpdateLog(path.join(temp(t), 'missing', 'updates.log'));
  log.record('agent_message_chunk');
  await log.flush();
});

test('Windows idle probe requires a live child and an unambiguous positive answer', async (t) => {
  const original = process.env.SystemRoot;
  if (!original) process.env.SystemRoot = 'C:\\Windows';
  t.after(() => { if (!original) delete process.env.SystemRoot; });
  const child = { pid: 1234, spawnfile: 'C:\\Tools\\opencode.exe', exitCode: null, killed: false };
  const result = (text, err) => ({ run(exe, args, options, done) {
    assert.equal(options.windowsHide, true);
    assert.ok(options.timeout > 0 && options.timeout < 10000);
    assert.equal(path.win32.basename(exe), 'cscript.exe');
    assert.deepEqual(args.slice(0, 2), ['//B', '//NoLogo']);
    assert.equal(path.basename(args[2]), 'windows-idle.js');
    assert.deepEqual(args.slice(3, 7), [String(child.pid), String(process.pid), child.spawnfile, process.execPath]);
    done(err, text);
  } });
  assert.equal(await hasWindowsWork(child, result('idle')), false);
  for (const output of ['', 'warning\nidle', 'busy']) assert.equal(await hasWindowsWork(child, result(output)), true);
  assert.equal(await hasWindowsWork(child, result('idle', new Error('denied'))), true);
  assert.equal(await hasWindowsWork(child, { run() { throw new Error('spawn failed'); } }), true);
  for (const extra of [{ pid: 0 }, { killed: true }, { exitCode: 0 }, { spawnfile: 'unknown' }]) {
    assert.equal(await hasWindowsWork({ ...child, ...extra }, result('idle')), true);
  }
});

test('Windows: a real idle child is eligible, an engine with a live shell is not', { skip: process.platform !== 'win32' }, async () => {
  for (const busy of [false, true]) {
    const script = busy ? `
      const sub = require('node:child_process').spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true });
      sub.once('spawn', () => console.log('ready'));
      process.stdin.on('end', () => sub.stdin.end());
      process.stdin.resume();` : `process.stdin.resume(); console.log('ready');`;
    const child = spawn(process.execPath, ['-e', script], { windowsHide: true });
    const ended = once(child, 'exit');
    try {
      await Promise.race([once(child.stdout, 'data'), ended.then(() => { throw new Error('test process exited early'); })]);
      assert.equal(await hasWindowsWork(child), busy);
    } finally {
      child.stdin.end();
      await ended;
    }
  }
});

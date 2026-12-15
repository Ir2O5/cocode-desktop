'use strict';

/*
 * The Claude engine process (opencode) is ~220MB resident and stays up between
 * turns for as long as the app is open. It is stopped after a long idle spell and
 * started again by the next message. The rules below are what make that safe:
 * never while a turn, an approval, or work the user left running under it is alive.
 *
 * Run: node test/claude-recycle.test.cjs
 */

process.env.COCODE_CLAUDE_RECYCLE_MS = '200';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OLD = () => Date.now() - 5000; // well past the 200ms limit

function build() {
  const engine = new ClaudeEngine({ settings: () => ({ retry: {} }) });
  engine.threads = [];
  engine._hasUserProcesses = async () => false;
  const kills = [];
  const entry = (mode, extra = {}) => {
    const e = { conn: { alive: true, kill: () => kills.push(mode), child: { pid: 1 } }, mode, key: mode, sessions: new Set(['t1']), busy: 0, touched: OLD(), ...extra };
    engine.conns.set(mode, e);
    return e;
  };
  return { engine, entry, kills };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('only active prompts share a child-approval timer; the next turn restarts it', async () => {
  const { engine, entry } = build();
  const e = entry('default');
  e.conn.request = async () => ({});
  const realSet = global.setInterval, realClear = global.clearInterval;
  const timers = new Set();
  let polls = 0;
  try {
    global.setInterval = (fn, ms) => {
      const timer = { fn, ms };
      timers.add(timer);
      return timer;
    };
    global.clearInterval = (timer) => timers.delete(timer);
    engine._pollChildApprovals = async () => { polls++; };
    await engine._initialize(e);
    assert.equal(timers.size, 0);
    engine._beginPrompt(e);
    engine._beginPrompt(e);
    assert.deepStrictEqual([...timers].map((timer) => timer.ms), [750]);
    const [first] = timers;
    first.fn();
    first.fn();
    assert.equal(polls, 1, 'an in-flight poll is not duplicated');
    await new Promise(setImmediate);
    engine._endPrompt(e);
    assert.ok(timers.has(first));
    first.fn();
    assert.equal(polls, 2);
    engine._endPrompt(e);
    assert.equal(timers.size, 0);
    engine._beginPrompt(e);
    assert.equal(timers.size, 1);
    assert.ok(!timers.has(first));
    engine._endPrompt(e);
    assert.equal(timers.size, 0);
  } finally {
    global.setInterval = realSet;
    global.clearInterval = realClear;
  }
});

test('an idle engine process is stopped, and its sessions are forgotten so the next message re-attaches', async () => {
  const { engine, entry, kills } = build();
  const e = entry('default');
  engine.sessionConn.set('t1', e);
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, ['default']);
  assert.strictEqual(engine.conns.size, 0);
  assert.strictEqual(engine.sessionConn.size, 0, 'a stale session entry would send the next turn to a dead process');
  assert.strictEqual(engine._recycleTimer, null, 'nothing left to watch: no timer keeps waking the app');
});

test('a process that is not yet idle long enough is left alone', async () => {
  const { engine, entry, kills } = build();
  entry('default', { touched: Date.now() });
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, []);
  assert.strictEqual(engine.conns.size, 1);
});

test('a running turn keeps it, and counts as use', async () => {
  const { engine, entry, kills } = build();
  const e = entry('default', { busy: 1 });
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, []);
  assert.ok(Date.now() - e.touched < 1000, 'use restarts the idle clock');
});

test('a turn in flight (state) keeps it even if the busy counter has dropped', async () => {
  const { engine, entry, kills } = build();
  const e = entry('default');
  engine.state.set('t1', { entry: e });
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, []);
});

test('an approval waiting for the user keeps it', async () => {
  const { engine, entry, kills } = build();
  const e = entry('default');
  engine.requests.set('r1', { entry: e, threadId: 't1' });
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, []);
});

test('work the user left running under the engine keeps it, and is not re-checked on every sweep', async () => {
  const { engine, entry, kills } = build();
  let looked = 0;
  engine._hasUserProcesses = async () => { looked++; return true; };
  const e = entry('default');
  await engine._sweepRecycle();
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, []);
  assert.strictEqual(looked, 1, '`ps` runs once per half period, not once per sweep');
  assert.ok(Date.now() - e.touched > 50, 'the next look is pushed back');
});

test('use that starts while the process list is being read cancels the recycle', async () => {
  const { engine, entry, kills } = build();
  const e = entry('default');
  engine._hasUserProcesses = async () => { e.busy = 1; return false; };
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, []);
  assert.strictEqual(engine.conns.size, 1);
});

test('activity during a slow process check keeps its full new idle interval', async () => {
  const { engine, entry, kills } = build();
  const e = entry('default');
  const activeAt = Date.now();
  engine._hasUserProcesses = async () => { e.touched = activeAt; return true; };
  await engine._sweepRecycle();
  assert.equal(e.touched, activeAt);
  assert.deepStrictEqual(kills, []);
});

if (process.platform === 'win32') {
  test('Windows: a pending ACP request or approval poll prevents idle recycling', async () => {
    const { engine, entry, kills } = build();
    const e = entry('default');
    e.conn.pending = new Map([[1, {}]]);
    entry('readOnly', { permissionPolling: true });
    await engine._sweepRecycle();
    assert.deepStrictEqual(kills, []);
  });
}

test('only the idle process goes; another mode that is busy stays', async () => {
  const { engine, entry, kills } = build();
  entry('default');
  entry('fullAccess', { busy: 2 });
  await engine._sweepRecycle();
  assert.deepStrictEqual(kills, ['default']);
  assert.deepStrictEqual([...engine.conns.keys()], ['fullAccess']);
});

test('the sweep timer is armed once, does not hold the app open, and stops with the engine', () => {
  const { engine } = build();
  engine._armRecycle();
  const first = engine._recycleTimer;
  engine._armRecycle();
  assert.ok(first && engine._recycleTimer === first, 'arming twice must not stack timers');
  assert.ok(first.hasRef && !first.hasRef(), 'an unref\'d timer never keeps the process alive');
  engine.stop();
  assert.strictEqual(engine._recycleTimer, null);
});

if (process.platform !== 'win32') {
  // The real thing: a process tree under a fake "engine", read with `ps`.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recycle-'));
  // A "driver" with no children of its own: `sleep` under another name.
  const fakeDriver = path.join(dir, 'cua-driver');
  fs.symlinkSync('/bin/sleep', fakeDriver);

  const tree = async (script) => {
    const root = spawn('/bin/sh', ['-c', script], { stdio: 'ignore' });
    await sleep(400);
    return root;
  };

  test('real process tree: only the engine\'s own helpers under it means nothing of the user\'s is running', async () => {
    const { engine } = build();
    const real = new ClaudeEngine({ settings: () => ({ retry: {} }) });
    const root = await tree(`${fakeDriver} 30 & wait`);
    try {
      assert.strictEqual(await real._hasUserProcesses({ conn: { child: root } }), false);
    } finally { try { process.kill(root.pid); } catch (_) {} try { spawn('pkill', ['-f', fakeDriver]); } catch (_) {} }
    void engine;
  });

  test('real process tree: a dev server left in the background is the user\'s, so the engine stays', async () => {
    const real = new ClaudeEngine({ settings: () => ({ retry: {} }) });
    const root = await tree('sleep 31 & wait');
    try {
      assert.strictEqual(await real._hasUserProcesses({ conn: { child: root } }), true);
    } finally { try { process.kill(root.pid); } catch (_) {} try { spawn('pkill', ['-f', 'sleep 31']); } catch (_) {} }
  });

  test('real process tree: a user task nested below a helper still counts', async () => {
    const real = new ClaudeEngine({ settings: () => ({ retry: {} }) });
    const root = await tree(`${fakeDriver} 30 & sh -c 'sleep 32 & wait' & wait`);
    try {
      assert.strictEqual(await real._hasUserProcesses({ conn: { child: root } }), true);
    } finally { try { process.kill(root.pid); } catch (_) {} try { spawn('pkill', ['-f', 'sleep 32']); spawn('pkill', ['-f', fakeDriver]); } catch (_) {} }
  });
}

test('when the process list cannot be read, the engine is kept', async () => {
  const real = new ClaudeEngine({ settings: () => ({ retry: {} }) });
  assert.strictEqual(await real._hasUserProcesses({ conn: {} }), true, 'no pid: cannot tell');
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`  ok   ${name}`); } catch (err) { failed++; console.log(`  FAIL ${name}\n${err.stack}`); }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

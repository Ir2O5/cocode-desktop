'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { installWindowRecovery } = require('../src/main/window-recovery.cjs');

function fixture() {
  const webContents = new EventEmitter();
  const timers = [];
  const loads = [];
  const reports = [];
  let now = 0;
  let destroyed = false;
  let quitting = false;
  const win = {
    webContents,
    isDestroyed: () => destroyed,
    loadFile(file) {
      assert.equal(file, 'index.html');
      return new Promise((resolve, reject) => loads.push({ resolve, reject }));
    }
  };
  webContents.isDestroyed = () => false;
  const recovery = installWindowRecovery(win, {
    file: 'index.html',
    isQuitting: () => quitting,
    report: (event, details) => reports.push({ event, ...details }),
    now: () => now,
    defer: (run, ms) => timers.push(() => { now += ms; run(); })
  });
  return {
    recovery, timers, loads, reports,
    crash: (reason = 'crashed') => webContents.emit('render-process-gone', {}, { reason, exitCode: 1 }),
    runRetry: () => { assert.equal(timers.length, 1); timers.shift()(); },
    advance: (ms) => { now += ms; },
    destroy: () => { destroyed = true; },
    quit: () => { quitting = true; }
  };
}

test('three rapid crashes stop auto recovery; opening again starts a new recovery without duplicates', async () => {
  const f = fixture();
  void f.recovery.load();
  f.loads[0].resolve();
  await Promise.resolve();
  for (let i = 0; i < 3; i++) {
    f.crash();
    f.recovery.reopen();
    f.runRetry();
    f.loads[i + 1].resolve();
    await Promise.resolve();
  }
  f.crash();
  assert.equal(f.timers.length, 0, 'no fourth automatic retry');
  f.recovery.reopen();
  f.recovery.reopen();
  f.runRetry();
  f.recovery.reopen();
  assert.equal(f.timers.length, 0, 'opening again while loading does not start a competing load');
  f.loads[4].resolve();
  await Promise.resolve();
  f.recovery.reopen();
  assert.equal(f.timers.length, 0, 'a healthy window is not reloaded');
  assert.deepEqual(f.reports.filter((e) => e.event === 'retry').map((e) => e.attempt), [1, 2, 3, 1]);
  assert.equal(f.reports.at(-1).event, 'recovered');
});

test('a surviving renderer earns a fresh automatic recovery budget', async () => {
  const f = fixture();
  void f.recovery.load();
  f.loads[0].resolve();
  await Promise.resolve();
  f.crash();
  f.runRetry();
  f.loads[1].resolve();
  await Promise.resolve();
  f.advance(10001);
  f.crash();
  f.runRetry();
  assert.equal(f.reports.at(-1).attempt, 1);
});

test('startup load rejects, and an interrupted load cannot queue a second retry', async () => {
  const f = fixture();
  void f.recovery.load();
  f.loads[0].reject(Object.assign(new Error('local file details'), { errno: -6 }));
  await Promise.resolve();
  assert.deepEqual(f.reports.at(-1), { event: 'load-failed', errno: -6 });
  f.runRetry();
  f.crash('clean-exit');
  f.runRetry();
  f.loads[2].resolve();
  await Promise.resolve();
  f.loads[1].reject(new Error('aborted, stale'));
  await Promise.resolve();
  assert.equal(f.timers.length, 0);
  assert.deepEqual(f.reports.map((e) => e.event), ['load-failed', 'retry', 'renderer-gone', 'retry', 'recovered']);
});

test('a queued recovery never touches a destroyed window or runs during app shutdown', () => {
  for (const stop of ['destroy', 'quit']) {
    const f = fixture();
    f.crash();
    f[stop]();
    f.runRetry();
    f.recovery.reopen();
    assert.equal(f.loads.length, 0);
    assert.equal(f.timers.length, 0);
  }
});

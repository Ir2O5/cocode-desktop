'use strict';

/*
 * The retry budget must bound one reconnect, not a whole turn.
 *
 * The regression this guards (2026-10-25 23:23, global:deepseek-v4.1-flash):
 * one stream dropped 210ms into a turn, codex retried once, the retry worked and
 * the turn ran fine for ten more minutes. The guard had armed its 600s deadline
 * at that single retry and never disarmed it, so at 23:33 it interrupted a
 * perfectly healthy turn with "重试超时（600 秒）" — and the user saw a timeout
 * that never happened.
 *
 * Timers are faked so the deadline can be fired without waiting 10 minutes.
 * Run: node test/retry-guard.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

// Keep settings.cjs away from the real profile: loadSettings() creates dirs.
process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-retry-guard-'));

const { RetryGuard } = require('../src/main/retry-guard.cjs');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

const THREAD = 't1';
const TURN = 'turn1';

/** An engine stand-in: notification bus plus the RPC surface the guard calls. */
function makeEngine() {
  const engine = new EventEmitter();
  engine.activeTurns = new Map([[THREAD, TURN]]);
  engine.interrupts = [];
  engine.request = async (method, params) => { engine.interrupts.push({ method, params }); };
  return engine;
}

/** Swap the global timers for a hand-cranked queue, with a matching virtual clock. */
function fakeTimers() {
  const realSet = global.setTimeout;
  const realClear = global.clearTimeout;
  const realNow = Date.now;
  const timers = [];
  let skew = 0; // ms the virtual clock has advanced past wall time
  Date.now = () => realNow() + skew;
  global.setTimeout = (cb, ms) => {
    const timer = { cb, ms, cleared: false };
    timers.push(timer);
    return timer;
  };
  global.clearTimeout = (timer) => { if (timer) timer.cleared = true; };
  return {
    /** Fire every live timer, including ones armed by the callbacks themselves. */
    runAll() {
      for (let i = 0; i < timers.length; i++) {
        const timer = timers[i];
        if (!timer.cleared) {
          timer.cleared = true;
          skew += timer.ms;
          timer.cb();
        }
      }
    },
    /** Fire only the first live timer — enough to advance past one deadline. */
    runNext() {
      for (let i = 0; i < timers.length; i++) {
        const timer = timers[i];
        if (!timer.cleared) {
          timer.cleared = true;
          skew += timer.ms;
          timer.cb();
          return true;
        }
      }
      return false;
    },
    /** Move the virtual clock without firing anything. */
    advance(ms) {
      skew += ms;
    },
    restore() {
      global.setTimeout = realSet;
      global.clearTimeout = realClear;
      Date.now = realNow;
    }
  };
}

function harness(settings) {
  const engine = makeEngine();
  const guard = new RetryGuard({ engine, getSettings: () => ({ retry: settings }) });
  const stops = [];
  guard.on('exhausted', (payload) => stops.push(payload));
  const recovered = [];
  guard.on('recovered', (payload) => recovered.push(payload));
  const emit = (method, params) => engine.emit('notification', method, params);
  const retry = (attempt = 1) => emit('error', {
    threadId: THREAD,
    turnId: TURN,
    willRetry: true,
    error: { message: `stream disconnected (${attempt})` }
  });
  return { engine, guard, stops, recovered, emit, retry };
}

const SETTINGS = { maxAttempts: 5, totalTimeoutSec: 600, stallTimeoutSec: 600 };

console.log('\nretry-guard: one dropped stream is not a dead turn');

test('a retry that recovers never interrupts the turn', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
    h.retry(1);                                             // 23:23:23
    h.emit('item/started', { threadId: THREAD, turnId: TURN, itemId: 'i1', item: { type: 'reasoning' } });
    h.emit('item/completed', { threadId: THREAD, turnId: TURN, itemId: 'i1', item: { type: 'reasoning' } });
    h.emit('thread/tokenUsage/updated', { threadId: THREAD, turnId: TURN, tokenUsage: {} });
    timers.runAll();                                        // would have been 23:33:23
    assert.deepStrictEqual(h.stops, [], 'a healthy turn must not be stopped');
    assert.deepStrictEqual(h.engine.interrupts, [], 'no interrupt must be sent');
    assert.strictEqual(h.recovered.length, 1, 'recovery must be announced so the UI drops its banner');
  } finally {
    timers.restore();
  }
});

test('a retry that never recovers is still stopped at the deadline', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
    h.retry(1);
    timers.runAll();
    assert.strictEqual(h.stops.length, 1);
    assert.strictEqual(h.stops[0].code, 'E_RETRY_EXHAUSTED');
    assert.strictEqual(h.stops[0].elapsedSec, 600);
    assert.match(h.stops[0].message, /600 秒/);
    assert.strictEqual(h.engine.interrupts.length >= 1, true, 'the turn must be interrupted');
    assert.strictEqual(h.engine.interrupts[0].method, 'turn/interrupt');
  } finally {
    timers.restore();
  }
});

test('five retries in a row still exhaust the attempt budget', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
    for (let i = 1; i <= 5; i++) h.retry(i);
    // Reaching the budget starts a short grace window; silence through it is
    // what stops the turn. Without a delta the window lapses immediately.
    timers.runNext();
    assert.strictEqual(h.stops.length, 1);
    assert.strictEqual(h.stops[0].attempts, 5);
    assert.match(h.stops[0].message, /重试 5 次/);
  } finally {
    timers.restore();
  }
});

test('the attempt count restarts after a recovery', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
    for (let i = 1; i <= 4; i++) h.retry(i);
    h.emit('item/started', { threadId: THREAD, turnId: TURN, itemId: 'i2', item: { type: 'message' } });
    for (let i = 1; i <= 4; i++) h.retry(i);                  // a second, unrelated blip
    assert.deepStrictEqual(h.stops, [], 'a new episode gets a fresh budget');
    h.retry(5);
    timers.runNext();
    assert.strictEqual(h.stops.length, 1, 'the fifth attempt of the second episode stops it');
  } finally {
    timers.restore();
  }
});

test('a non-retrying error is left to the engine', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
    h.emit('error', { threadId: THREAD, turnId: TURN, willRetry: false, error: { message: 'boom' } });
    timers.runAll();
    assert.deepStrictEqual(h.stops, []);
  } finally {
    timers.restore();
  }
});

/*
 * The 2026-10-26 00:08 regression: the provider dropped five streams inside 88
 * seconds while the model kept streaming text between them. The counter reached
 * 5, the guard called the turn dead, and it interrupted a reply that was still
 * arriving. Text deltas must count as proof of life.
 */
test('a turn that keeps streaming is not stopped by the attempt counter', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
    for (let i = 1; i <= 5; i++) {
      h.retry(i);
      h.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, itemId: 'm1', delta: `chunk ${i}` });
    }
    // The budget is spent, but the turn is still talking: the guard must keep
    // waiting instead of interrupting a reply that is arriving.
    h.guard._check(THREAD);
    timers.advance(20000);
    h.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, itemId: 'm1', delta: 'still going' });
    h.guard._check(THREAD);
    assert.deepStrictEqual(h.stops, [], 'a streaming turn must not be interrupted');
    assert.deepStrictEqual(h.engine.interrupts, []);
  } finally {
    timers.restore();
  }
});

test('a turn that streams and then goes quiet is still stopped', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
    for (let i = 1; i <= 5; i++) h.retry(i);
    h.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, itemId: 'm1', delta: 'last words' });
    timers.runAll();
    assert.strictEqual(h.stops.length, 1, 'silence after the budget is spent still stops the turn');
  } finally {
    timers.restore();
  }
});

test('the timeout follows the last progress, not the age of the first retry', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.retry();
    for (let i = 0; i < 7; i++) {
      timers.advance(100000);
      h.emit('item/reasoning/textDelta', { threadId: THREAD, turnId: TURN, delta: 'thinking' });
    }
    h.retry(2);
    h.guard._check(THREAD);
    assert.deepStrictEqual(h.stops, [], '700 seconds of recovered output is not 700 seconds of silence');
    timers.runNext();
    assert.strictEqual(h.stops.length, 1, 'a later real stall still times out');
    assert.strictEqual(h.stops[0].elapsedSec, 600, 'report the silence, not the whole turn age');
  } finally {
    timers.restore();
  }
});

test('empty deltas do not buy another retry deadline', () => {
  const timers = fakeTimers();
  try {
    const h = harness(SETTINGS);
    h.retry();
    timers.advance(500000);
    h.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, delta: '' });
    timers.advance(100000);
    h.guard._check(THREAD);
    assert.strictEqual(h.stops.length, 1, 'no actual output arrived');
    assert.strictEqual(h.stops[0].elapsedSec, 600);
  } finally {
    timers.restore();
  }
});

if (failures.length) {
  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.error(`\n${f.name}\n${f.err.stack}`);
  process.exit(1);
}
console.log(`\n${passed} passed`);

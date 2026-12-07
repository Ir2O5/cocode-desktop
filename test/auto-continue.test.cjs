'use strict';

/*
 * Repeat-loop recovery only. The old "announced a next step" carry-on was
 * removed on 2026-11-09 because it also fired on normal hand-offs ("暂时不发",
 * delivery notes) and made finished turns continue.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const A = require('../src/renderer/auto-continue.js');
const APP = require('./renderer-source.cjs').appSource();

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failures.push({ name, err }); console.log(`  FAIL ${name}\n       ${err.message}`); }
}

const looped = (extra = {}) => ({
  status: 'failed',
  repeatLoop: { kind: 'cycle', period: 27, chars: 100, count: 3 },
  items: [{ type: 'userMessage', content: [{ type: 'text', text: '做一个任务' }] }],
  ...extra
});

test('a repeat loop gets one recovery turn with a check-first note', () => {
  assert.strictEqual(A.shouldRecoverRepeat(looped(), {}), true);
  assert.ok(A.isMarker(A.REPEAT_PROMPT) && A.isRepeatRecovery(A.REPEAT_PROMPT));
  assert.match(A.REPEAT_PROMPT, /不要重复执行/);
});

test('a user stop, a completed turn, a missing flag and the native engines do not recover', () => {
  assert.strictEqual(A.shouldRecoverRepeat(looped({ _interruptRequested: true }), {}), false);
  assert.strictEqual(A.shouldRecoverRepeat(looped({ repeatLoop: undefined }), {}), false);
  assert.strictEqual(A.shouldRecoverRepeat(looped({ status: 'completed' }), {}), false);
  const again = looped({ items: [{ type: 'userMessage', content: [{ type: 'text', text: A.REPEAT_PROMPT }] }] });
  assert.strictEqual(A.shouldRecoverRepeat(again, {}), false);
  assert.strictEqual(A.shouldRecoverRepeat(looped(), { engine: 'claude' }), false);
  assert.strictEqual(A.shouldRecoverRepeat(looped(), { engine: 'gemini' }), false);
});

test('the announced-next-step carry-on is gone', () => {
  assert.strictEqual(A.shouldContinue, undefined);
  assert.strictEqual(A.PROMPT, undefined);
  assert.strictEqual(A.MAX_CHAIN, undefined);
  assert.ok(!/shouldContinue\(/.test(APP));
  assert.ok(!/pendingAutoContinues/.test(APP));
  assert.ok(!/autoContinued/.test(APP));
  assert.ok(/continueRepeat\(threadId, turn\)/.test(APP));
});

test('the engine still marks repeat loops and the app still handles the flag', () => {
  const engine = fs.readFileSync(path.join(__dirname, '..', 'src/main/engine.cjs'), 'utf-8');
  assert.ok(/params\.turn\.repeatLoop = /.test(engine));
  assert.ok(/if \(params\.turn\.repeatLoop\) turn\.repeatLoop = params\.turn\.repeatLoop/.test(APP));
  assert.ok(/window\.AutoContinue\.REPEAT_PROMPT/.test(APP));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { for (const f of failures) console.log(f.name, '\n', f.err.stack); process.exit(1); }

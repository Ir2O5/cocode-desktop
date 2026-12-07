'use strict';

/*
 * Wiring of the exploration budget into the Gemini engine (ACP tool_call).
 *
 * Regression for FB-1124-7629A0: Gemini CLI sends file reads without `rawInput`
 * and puts `{ path, line }` in `locations[0]`. Dropping `line` caused chunked
 * reads of one large file to trigger a repeat steer, and failing to clear
 * `nudged` on a later productive command stopped the turn abruptly at 16 reads.
 *
 * Run: node test/gemini-tool-loop.test.cjs
 */

const assert = require('assert');
const path = require('path');

const { GeminiEngine } = require(path.join(__dirname, '..', 'src/main/gemini-engine/index.cjs'));

let passed = 0;
const failures = [];
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function makeEngine() {
  const engine = Object.create(GeminiEngine.prototype);
  const notices = [];
  const requests = [];
  const finished = [];
  const killed = [];
  const notifies = [];
  engine.emit = (event, payload) => { if (event === 'notice') notices.push(payload); };
  engine.thread = (id) => ({ id, acpId: `acp-${id}` });
  engine._finishTurn = (threadId, status, error) => finished.push({ threadId, status, error });
  engine._denyPending = () => {};
  engine._killThreadConn = (threadId) => killed.push(threadId);
  const conn = {
    alive: true,
    request: (method, params) => { requests.push({ method, params }); return Promise.resolve(); },
    notify: (method, params) => { notifies.push({ method, params }); }
  };
  const st = { entry: { conn }, cancelled: false };
  return { engine, st, notices, requests, finished, killed, notifies };
}

const acpRead = (filePath, line) => ({
  kind: 'read',
  title: path.basename(filePath),
  locations: [{ path: filePath, ...(line != null ? { line } : {}) }]
});

test('chunked ACP reads of the same file at different lines do not trigger a repeat steer', async () => {
  const { engine, st, notices, requests, finished } = makeEngine();
  for (const line of [680, 1750, 540, 325, 1045]) {
    engine._noteToolCall('g1', st, acpRead('/repo/cocode/service.py', line));
  }
  await Promise.resolve();
  assert.strictEqual(notices.length, 0, 'different line ranges must not count as repeats');
  assert.strictEqual(requests.length, 0);
  assert.strictEqual(finished.length, 0);
});

test('repeat steer followed by a productive command does not kill the turn after 16 distinct reads', async () => {
  const { engine, st, notices, requests, finished } = makeEngine();
  // Three identical reads at the exact same location trigger one repeat steer.
  for (let i = 0; i < 3; i++) engine._noteToolCall('g2', st, acpRead('/repo/cocode/service.py', 100));
  await Promise.resolve();
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(requests.length, 1);
  assert.strictEqual(requests[0].method, 'session/inject');

  // Running tests (non-read-only execute) resets the streak and nudge flag.
  engine._noteToolCall('g2', st, { kind: 'execute', title: 'python3 -m unittest', locations: [] });

  // 20 more distinct reads must succeed without hitting a 16-read cliff.
  for (let i = 0; i < 20; i++) engine._noteToolCall('g2', st, acpRead(`/repo/file_${i}.py`, 1));
  assert.strictEqual(finished.length, 0, 'turn must stay alive after produce + 20 distinct reads');
  assert.strictEqual(notices.length, 1, 'no second nudge before reaching 32 streak');
});

test('true loop without producing still steers at 32 and stops at 48', async () => {
  const { engine, st, notices, requests, finished, killed, notifies } = makeEngine();
  for (let i = 0; i < 31; i++) engine._noteToolCall('g3', st, acpRead(`/repo/a_${i}.py`, 1));
  assert.strictEqual(notices.length, 0);
  engine._noteToolCall('g3', st, acpRead('/repo/a_31.py', 1));
  await Promise.resolve();
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(requests.length, 1);
  assert.strictEqual(requests[0].method, 'session/inject');

  for (let i = 0; i < 15; i++) engine._noteToolCall('g3', st, acpRead(`/repo/b_${i}.py`, 1));
  assert.strictEqual(finished.length, 0);
  engine._noteToolCall('g3', st, acpRead('/repo/b_15.py', 1));
  assert.strictEqual(finished.length, 1);
  assert.strictEqual(finished[0].status, 'failed');
  assert.strictEqual(finished[0].error.code, 'tool_loop');
  assert.deepStrictEqual(killed, ['g3']);
  assert.ok(notifies.some((n) => n.method === 'session/cancel'));
});

(async () => {
  process.stdout.write('\ngemini-tool-loop: chunked reads, reset on produce, and real loop stop\n');
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed++;
      process.stdout.write(`  ok   ${name}\n`);
    } catch (err) {
      failures.push({ name, err });
      process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
    }
  }
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

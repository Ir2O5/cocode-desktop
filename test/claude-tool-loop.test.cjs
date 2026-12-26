'use strict';

/*
 * Wiring of the exploration budget into the Claude engine.
 *
 * The engine must nudge the model once through a steer (not a user message),
 * then stop the turn when the model keeps exploring. A failed nudge delivery
 * must never fail the turn by itself.
 *
 * Run: node test/claude-tool-loop.test.cjs
 */

const assert = require('assert');
const path = require('path');

const { ClaudeEngine } = require(path.join(__dirname, '..', 'src/main/claude-engine/index.cjs'));

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

function makeEngine() {
  const engine = Object.create(ClaudeEngine.prototype);
  const notices = [];
  const requests = [];
  const finished = [];
  const killed = [];
  const notifies = [];
  engine.emit = (event, payload) => { if (event === 'notice') notices.push(payload); };
  engine._finishTurn = (threadId, status, error) => finished.push({ threadId, status, error });
  engine._denyPending = () => {};
  engine._killThreadConn = (threadId) => killed.push(threadId);
  engine.sessionConn = new Map();
  const conn = {
    request: (method, params) => { requests.push({ method, params }); return Promise.resolve(); },
    notify: (method, params) => { notifies.push({ method, params }); }
  };
  const st = { entry: { conn }, cancelled: false };
  return { engine, st, notices, requests, finished, killed, notifies };
}

const read = (file) => ({ kind: 'read', title: 'read', rawInput: { filePath: file } });

process.stdout.write('\nclaude-tool-loop: nudge then stop\n');

test('24 consecutive reads emit one notice and one steer', () => {
  const { engine, st, notices, requests, finished } = makeEngine();
  for (let i = 0; i < 23; i++) engine._noteToolCall('t1', st, read(`f${i}.md`));
  assert.strictEqual(notices.length, 0, 'no nudge before the budget');
  engine._noteToolCall('t1', st, read('f23.md'));
  assert.strictEqual(notices.length, 1, 'the 24th read must nudge the model');
  assert.strictEqual(requests.length, 1, 'the nudge is delivered as a session/prompt steer');
  assert.strictEqual(requests[0].params.prompt[0].type, 'text');
  assert.ok(/Stop searching now|停止继续搜索/.test(requests[0].params.prompt[0].text));
  assert.strictEqual(finished.length, 0, 'the nudge must not end the turn');
});

test('twelve more reads after the nudge stop the turn with a clear error', () => {
  const { engine, st, finished, killed, notifies } = makeEngine();
  for (let i = 0; i < 24; i++) engine._noteToolCall('t2', st, read(`f${i}.md`));
  for (let i = 0; i < 11; i++) engine._noteToolCall('t2', st, read(`g${i}.md`));
  assert.strictEqual(finished.length, 0);
  engine._noteToolCall('t2', st, read('g11.md'));
  assert.strictEqual(finished.length, 1);
  assert.strictEqual(finished[0].status, 'failed');
  assert.strictEqual(finished[0].error.code, 'tool_loop');
  assert.ok(/连续检索\/读取/.test(finished[0].error.message));
  assert.ok(/最近的调用/.test(finished[0].error.additionalDetails || ''), 'the stop names what the turn was stuck on');
  assert.ok(finished[0].error.additionalDetails.includes('read g11.md'));
  assert.deepStrictEqual(killed, ['t2'], 'a loop stop must recycle the engine connection');
  assert.ok(notifies.some((n) => n.method === 'session/cancel'), 'the ACP turn must be cancelled first');
});

test('a stale interrupt does not kill a connection that may serve a newer turn', () => {
  const { engine, killed } = makeEngine();
  engine._cancelAndClose('t9', undefined, { graceMs: 0 });
  assert.deepStrictEqual(killed, []);
});

test('a produced file resets the streak and no notice is emitted', () => {
  const { engine, st, notices, finished } = makeEngine();
  for (let i = 0; i < 20; i++) engine._noteToolCall('t3', st, read(`f${i}.md`));
  engine._noteToolCall('t3', st, { kind: 'edit', title: 'edit', rawInput: { filePath: 'out.md' } });
  for (let i = 0; i < 20; i++) engine._noteToolCall('t3', st, read(`g${i}.md`));
  assert.strictEqual(notices.length, 0);
  assert.strictEqual(finished.length, 0);
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

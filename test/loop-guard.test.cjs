'use strict';

/*
 * The loop guard exists to stop a model from repeating a call that cannot succeed.
 * It must not fire on a call that already succeeded — and when it does fire, its
 * directive must not end the turn.
 *
 * Regression: `PERMISSION_RE` matched the bare word `sandbox`, so two successful
 * `ls` runs (one of them listing `.sandbox_migration`) were counted as two
 * permission failures. The injected "Stop immediately" then convinced the model
 * that every tool was frozen for the rest of the conversation, and it answered
 * from memory instead of acting (observed 2026-10-26 23:14 on gemini-3.8-flash).
 *
 * Run: node test/loop-guard.test.cjs
 */

const assert = require('assert');
const path = require('path');

const { detectLoop, directive, guardBody } = require(path.join(__dirname, '..', 'src/main/account/loop-guard.cjs'));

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

const ok = (out) => `Chunk ID: abc\nWall time: 0.0 seconds\nProcess exited with code 0\nOutput:\n${out}`;
const denied = (out) => `Chunk ID: abc\nWall time: 0.0 seconds\nProcess exited with code 1\nOutput:\n${out}`;
const pair = (id, args, output) => ([
  { type: 'function_call', call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd: args }) },
  { type: 'function_call_output', call_id: id, output }
]);

process.stdout.write('\nloop-guard: no false positives\n');

test('two successful listings are not a permission loop', () => {
  const input = [
    ...pair('a', 'ls -la ~/.codex-agent', ok('total 160\ndrwx------ 19 example staff 608 .\n-rw------- 1 example staff 3 .sandbox_migration')),
    ...pair('b', 'ls -la ~/.codex-agent/codex_home', ok('total 250440\n-rw------- 1 example staff 100 MEMORY.md'))
  ];
  const hit = detectLoop(input);
  assert.strictEqual(hit.loop, false, 'successful commands must never arm the guard');
});

test('the word "sandbox" in ordinary output is not a failure', () => {
  const input = pair('a', 'ls', ok('sandbox_mode is danger-full-access'));
  assert.strictEqual(detectLoop(input).loop, false);
});

test('an injected directive is not re-injected on the next request', () => {
  const body = {
    model: 'gemini-3.8-flash-tiered',
    input: [
      ...pair('a', 'x', denied('ls: /root: Permission denied')),
      ...pair('b', 'y', denied('ls: /root: Permission denied')),
      { role: 'developer', content: [{ type: 'input_text', text: directive({ count: 2, permission: true, name: 'exec_command', output: 'Permission denied' }) }] }
    ]
  };
  const out = guardBody(Buffer.from(JSON.stringify(body)), 'application/json');
  assert.strictEqual(out.toString(), JSON.stringify(body), 'the transcript must pass through unchanged');
});

process.stdout.write('\nloop-guard: real failures still stop the repeat\n');

test('two genuine denials arm the guard', () => {
  const input = [
    ...pair('a', 'cat /root/x', denied('cat: /root/x: Permission denied')),
    ...pair('b', 'ls /root', denied('ls: /root: Permission denied'))
  ];
  const hit = detectLoop(input);
  assert.strictEqual(hit.loop, true);
  assert.strictEqual(hit.permission, true);
  assert.strictEqual(hit.count, 2);
});

test('a denial after a success counts only from the failure', () => {
  const input = [
    ...pair('a', 'ls', ok('a.txt')),
    ...pair('b', 'cat /root/x', denied('cat: /root/x: Permission denied'))
  ];
  assert.strictEqual(detectLoop(input).loop, false, 'one denial is not a loop');
});

test('a zero exit breaks the run even if the previous call was denied', () => {
  const input = [
    ...pair('a', 'cat /root/x', denied('cat: /root/x: Permission denied')),
    ...pair('b', 'ls', ok('a.txt'))
  ];
  assert.strictEqual(detectLoop(input).loop, false);
});

process.stdout.write('\nloop-guard: the directive keeps the turn alive\n');

test('the permission directive does not order a stop', () => {
  const text = directive({ count: 2, permission: true, name: 'exec_command', output: 'ls: /root: Permission denied' });
  assert.ok(!/Stop immediately/i.test(text), 'must not tell the model to end the turn');
  assert.ok(/Continue with any other part of the task/.test(text), 'must tell it the rest of the work is still open');
  assert.ok(/which permission or path needs to change/.test(text), 'must still hand the decision to the user');
});

test('the repeat directive still escalates to a stop', () => {
  const text = directive({ count: 5, permission: false, name: 'exec_command', output: 'same output' });
  assert.ok(/Stop now/.test(text), 'a confirmed repeat is still terminal');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

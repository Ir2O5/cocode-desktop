'use strict';

/*
 * FB-1114-55FF2B: a Responses request reached DeepSeek with an assistant
 * tool_calls batch whose answers were incomplete, and the whole turn died with
 * "insufficient tool messages following tool_calls message". The gateway now
 * fills a missing result before forwarding; these tests pin the three things
 * that make the repair safe: paired requests are untouched, the placeholder
 * lands inside the batch's result run, and a second pass changes nothing.
 */

const assert = require('assert');
const { repairToolCalls, PLACEHOLDER } = require('../src/main/account/tool-pairing.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const body = (input) => Buffer.from(JSON.stringify({ model: 'Deepseek-v4.1-flash', input }));

test('a fully paired transcript is returned byte-for-byte', () => {
  const input = [
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    { type: 'message', role: 'assistant', content: 'done' }
  ];
  const raw = body(input);
  const out = repairToolCalls(raw);
  assert.strictEqual(out.repaired.length, 0);
  assert.strictEqual(out.buffer, raw, 'paired requests must not be re-encoded');
});

test('a missing result is added after the answers that do exist', () => {
  const input = [
    { type: 'message', role: 'user', content: 'look' },
    { type: 'function_call', call_id: 'a', name: 'get_desktop_state', arguments: '{}' },
    { type: 'function_call', call_id: 'b', name: 'write_stdin', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: '[image]' },
    { type: 'message', role: 'assistant', content: 'next' }
  ];
  const out = repairToolCalls(body(input));
  assert.strictEqual(out.repaired.length, 1);
  assert.strictEqual(out.repaired[0].call_id, 'b');
  assert.strictEqual(out.repaired[0].name, 'write_stdin');
  const parsed = JSON.parse(out.buffer.toString('utf8'));
  assert.deepStrictEqual(parsed.input[3], { type: 'function_call_output', call_id: 'a', output: '[image]' });
  assert.deepStrictEqual(parsed.input[4], { type: 'function_call_output', call_id: 'b', output: PLACEHOLDER });
  assert.deepStrictEqual(parsed.input[5], { type: 'message', role: 'assistant', content: 'next' });
});

test('a batch with no answers at all gets its placeholder directly after the calls', () => {
  const input = [
    { type: 'function_call', call_id: 'x', name: 'view_image', arguments: '{}' },
    { type: 'message', role: 'user', content: 'continue' }
  ];
  const parsed = JSON.parse(repairToolCalls(body(input)).buffer.toString('utf8'));
  assert.deepStrictEqual(parsed.input[1], { type: 'function_call_output', call_id: 'x', output: PLACEHOLDER });
  assert.strictEqual(parsed.input[2].role, 'user');
});

test('custom tool calls keep their own result type', () => {
  const input = [{ type: 'custom_tool_call', call_id: 't1', name: 'shell', input: 'ls' }];
  const parsed = JSON.parse(repairToolCalls(body(input)).buffer.toString('utf8'));
  assert.strictEqual(parsed.input[1].type, 'custom_tool_call_output');
  assert.strictEqual(parsed.input[1].call_id, 't1');
});

test('a repaired body is stable on the next pass', () => {
  const input = [{ type: 'function_call', call_id: 'z', name: 'x', arguments: '{}' }];
  const once = repairToolCalls(body(input));
  const twice = repairToolCalls(once.buffer);
  assert.strictEqual(twice.repaired.length, 0);
  assert.strictEqual(twice.buffer, once.buffer);
});

test('bodies without a Responses input array are left alone', () => {
  const chat = Buffer.from(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
  assert.strictEqual(repairToolCalls(chat).buffer, chat);
  const bad = Buffer.from('not json');
  assert.strictEqual(repairToolCalls(bad).buffer, bad);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.message}`);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

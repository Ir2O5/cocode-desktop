'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const shape = require('../src/main/account/tool-shape.cjs');

const body = (input) => Buffer.from(JSON.stringify({ input }));
const parse = (buffer) => JSON.parse(buffer.toString('utf8')).input;

test('plaintext in an agent message becomes input_text for every model family', () => {
  const raw = body([{
    type: 'agent_message',
    author: '/root',
    recipient: '/root/model_probe',
    content: [
      { type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
      { type: 'encrypted_content', encrypted_content: '只回复一行：OK，并说明你的模型标识。' }
    ]
  }]);
  const result = shape.normalizeAgentMessages(raw);
  assert.equal(result.changed, true);
  const item = parse(result.buffer)[0];
  assert.deepEqual(item.content[1], { type: 'input_text', text: '只回复一行：OK，并说明你的模型标识。' });
  assert.equal(item.content[0].text, 'Message Type: NEW_TASK\nPayload:\n');
});

test('plaintext in a function-call output becomes input_text', () => {
  const raw = body([{
    type: 'function_call_output',
    call_id: 'call-1',
    output: [{ type: 'encrypted_content', encrypted_content: '子代理结果：已完成，文件已写入。' }]
  }]);
  const result = shape.normalizeAgentMessages(raw);
  assert.equal(result.changed, true);
  const item = parse(result.buffer)[0];
  assert.deepEqual(item.output[0], { type: 'input_text', text: '子代理结果：已完成，文件已写入。' });
});

test('real opaque ciphertext is left for the model that owns it', () => {
  const opaque = 'gAAAAA' + 'A'.repeat(160);
  const raw = body([{
    type: 'agent_message',
    content: [{ type: 'encrypted_content', encrypted_content: opaque }]
  }]);
  const result = shape.normalizeAgentMessages(raw);
  assert.equal(result.changed, false);
  assert.deepEqual(parse(result.buffer)[0].content[0], { type: 'encrypted_content', encrypted_content: opaque });
});

test('a request without encrypted content keeps the exact buffer', () => {
  const raw = body([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }]);
  const result = shape.normalizeAgentMessages(raw);
  assert.equal(result.changed, false);
  assert.equal(result.buffer, raw);
});

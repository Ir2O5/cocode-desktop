'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const shape = require('../src/main/account/tool-shape.cjs');

const body = (input) => Buffer.from(JSON.stringify({ input }));
const parse = (buffer) => JSON.parse(buffer.toString('utf8')).input;

test('native OpenAI requests keep the reserved collaboration schema exactly', () => {
  const fn = (name) => ({ type: 'function', name, parameters: { properties: {
    message: { type: 'string', encrypted: true }, other: { type: 'string', encrypted: true }
  } } });
  const raw = Buffer.from(JSON.stringify({ input: 'start', tools: [
    { type: 'namespace', name: 'collaboration', tools: ['spawn_agent', 'followup_task', 'send_message'].map(fn) }
  ] }));
  const result = shape.normalizeAgentMessages(raw);
  assert.equal(result.changed, false);
  assert.equal(result.buffer, raw);
});

test('third-party shaping makes only the three inter-agent message fields portable', () => {
  const fn = (name) => ({ type: 'function', name, parameters: { properties: {
    message: { type: 'string', encrypted: true }, other: { type: 'string', encrypted: true }
  } } });
  const names = ['spawn_agent', 'followup_task', 'send_message', 'unrelated'];
  const raw = Buffer.from(JSON.stringify({ input: 'start', tools: [
    { type: 'namespace', name: 'collaboration', tools: names.map(fn) },
    { type: 'namespace', name: 'other', tools: [fn('send_message')] },
    fn('collaboration__followup_task')
  ] }));
  const result = shape.shapeRequest(raw);
  const tools = JSON.parse(result.buffer).tools;
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  for (const name of ['spawn_agent', 'followup_task', 'send_message']) {
    assert.equal(byName[`collaboration__${name}`].parameters.properties.message.encrypted, undefined);
    assert.ok(byName[`collaboration__${name}`].parameters.properties.other.encrypted);
  }
  assert.equal(byName.collaboration__unrelated.parameters.properties.message.encrypted, true);
  assert.equal(byName.other__send_message.parameters.properties.message.encrypted, true);
  assert.equal(byName.collaboration__followup_task.parameters.properties.message.encrypted, undefined);
});

test('OpenAI-family requests get the reserved encrypted marker back', () => {
  const fn = (name) => ({ type: 'function', name, parameters: { properties: {
    message: { type: 'string' }, other: { type: 'string' }
  } } });
  const raw = Buffer.from(JSON.stringify({ input: 'start', tools: [
    { type: 'namespace', name: 'collaboration', tools: ['spawn_agent', 'followup_task', 'send_message', 'wait_agent'].map(fn) },
    fn('collaboration__followup_task')
  ] }));
  const result = shape.restoreNativeSchema(raw);
  const parsed = JSON.parse(result.buffer).tools;
  const namespaced = parsed[0].tools;
  const field = (name) => namespaced.find((tool) => tool.name === name).parameters.properties.message;
  for (const name of ['spawn_agent', 'followup_task', 'send_message']) {
    assert.equal(field(name).encrypted, true, `${name} must carry the reserved encrypted marker`);
  }
  assert.equal(field('wait_agent').encrypted, undefined);
  assert.equal(parsed[1].parameters.properties.message.encrypted, true);
  assert.equal(shape.restoreNativeSchema(result.buffer).changed, false);
});

test('OpenAI collaboration tools are aliased so task text stays plaintext', () => {
  const fn = (name) => ({ type: 'function', name, parameters: { properties: {
    message: { type: 'string', encrypted: true }
  } } });
  const raw = Buffer.from(JSON.stringify({
    input: [{ type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', arguments: '{}', encrypted_function_args: ['cipher'] }],
    tool_choice: { type: 'function', name: 'spawn_agent', namespace: 'collaboration' },
    tools: [{ type: 'namespace', name: 'collaboration', tools: ['spawn_agent', 'followup_task'].map(fn) }]
  }));
  const result = shape.aliasCollaborationRequest(raw);
  assert.equal(result.changed, true);
  assert.equal(result.aliased, true);
  const body = JSON.parse(result.buffer);
  assert.equal(body.tools[0].name, 'cocode_collaboration');
  assert.equal(body.tools[0].tools[0].parameters.properties.message.encrypted, undefined);
  assert.equal(body.input[0].namespace, 'cocode_collaboration');
  assert.equal('encrypted_function_args' in body.input[0], false);
  assert.equal(body.tool_choice.namespace, 'cocode_collaboration');

  const restored = { response: { output: [
    { type: 'function_call', name: 'spawn_agent', namespace: 'cocode_collaboration', arguments: '{"message":"任务"}' },
    { type: 'function_call', name: 'wait_agent', namespace: 'cocode_collaboration', arguments: '{}' }
  ] } };
  assert.equal(shape.restore(restored, null, null, true), true);
  assert.equal(restored.response.output[0].namespace, 'collaboration');
  assert.deepEqual(restored.response.output[0].encrypted_function_args, []);
  assert.equal(restored.response.output[1].namespace, 'collaboration');
  assert.equal('encrypted_function_args' in restored.response.output[1], false);
});
test('third-party delivery rejects an opaque current assignment without forwarding it as visible text', () => {
  const token = 'gAAAAA' + 'B'.repeat(160);
  const old = { type: 'agent_message', content: [{ type: 'encrypted_content', encrypted_content: token }] };
  assert.equal(shape.shapeRequest(body([old])).unreadableMail, true);
  const followup = { type: 'agent_message', content: [{ type: 'input_text', text: 'New brief\n新的任务' }] };
  const retried = shape.shapeRequest(body([old, followup]));
  assert.ok(!retried.unreadableMail);
  assert.ok(!retried.buffer.toString().includes(token));
  assert.deepEqual(parse(retried.buffer)[1], followup);
});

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

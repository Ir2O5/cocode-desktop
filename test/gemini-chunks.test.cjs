'use strict';

/*
 * Gemini streams a reply as many small ACP chunks. They must land in one
 * agentMessage, or markdown that crosses a chunk boundary (`**P0（` | `立刻生效）**`)
 * renders as raw asterisks and mid-word line breaks.
 *
 * Run: node test/gemini-chunks.test.cjs
 */

const assert = require('assert');
const { GeminiEngine, mergeMessageChunks } = require('../src/main/gemini-engine/index.cjs');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
}

function liveEngine() {
  const e = new GeminiEngine({});
  const st = { turnId: 'turn_1', open: new Map(), items: [], started: new Set(), current: null };
  e.state.set('th_1', st);
  e.acpThread.set('acp_1', 'th_1');
  const update = (update) => e._onNotification(null, 'session/update', {
    sessionId: 'acp_1', update
  });
  const chunk = (sessionUpdate, text) => update({ sessionUpdate, content: { type: 'text', text } });
  return { e, st, chunk, update };
}

process.stdout.write('\ngemini: streamed chunks\n');

test('consecutive message chunks build one reply', () => {
  const { st, chunk } = liveEngine();
  for (const t of ['- **P0（', '立刻生效）**：剥离 billing header；\n', '- **P1（本周关键）**：85% 额', '度主动分流避让']) chunk('agent_message_chunk', t);
  const replies = st.items.filter((i) => i.type === 'agentMessage');
  assert.strictEqual(replies.length, 1);
  assert.strictEqual(replies[0].text, '- **P0（立刻生效）**：剥离 billing header；\n- **P1（本周关键）**：85% 额度主动分流避让');
});

test('thinking chunks build one reasoning item, and a reply after it starts a new item', () => {
  const { st, chunk } = liveEngine();
  chunk('agent_thought_chunk', '先看');
  chunk('agent_thought_chunk', '文件');
  chunk('agent_message_chunk', '好的');
  chunk('agent_message_chunk', '喵');
  assert.deepStrictEqual(st.items.map((i) => i.type), ['reasoning', 'agentMessage']);
  assert.strictEqual(st.items[0].summary[0], '先看文件');
  assert.strictEqual(st.items[1].text, '好的喵');
});

test('all available thought text is streamed even when the first content block is not text', () => {
  const { e, update } = liveEngine();
  const deltas = [];
  e.on('notification', (name, params) => {
    if (name === 'item/reasoning/summaryTextDelta') deltas.push(params.delta);
  });
  update({ sessionUpdate: 'agent_thought_chunk', content: [
    { type: 'image', data: 'not text' }, '检查', { type: 'thought', text: '', thought: '文件' }
  ] });
  assert.deepStrictEqual(deltas, ['检查文件']);
});

test('a retry closes the failed output segment and clears the banner when the new attempt responds', () => {
  const { e, st, chunk, update } = liveEngine();
  const retry = [];
  e.on('notification', (name, params) => {
    if (name === 'gemini/streamRetry') retry.push(params.active);
  });
  chunk('agent_message_chunk', 'Partial');
  update({ sessionUpdate: 'agent_thought_chunk', _meta: { cocodeStreamRetry: true } });
  chunk('agent_thought_chunk', '恢复');
  chunk('agent_message_chunk', 'Complete');
  assert.deepStrictEqual(retry, [true, false]);
  assert.strictEqual(st.items[0].status, 'interrupted');
  assert.strictEqual(st.items[2].text, 'Complete');
});

process.stdout.write('\ngemini: turns saved before the fix\n');

test('adjacent fragments are merged on read, tool calls still separate segments', () => {
  const turns = [{ id: 't', items: [
    { type: 'userMessage', id: 'u' },
    { type: 'reasoning', id: 'thought:1', summary: ['a'], content: [] },
    { type: 'reasoning', id: 'thought:2', summary: ['b'], content: [] },
    { type: 'commandExecution', id: 'tool:1' },
    { type: 'agentMessage', id: 'message:3', text: '**P0（' },
    { type: 'agentMessage', id: 'message:4', text: '立刻生效）**' }
  ] }];
  const out = mergeMessageChunks(turns);
  assert.deepStrictEqual(out[0].items.map((i) => i.id), ['u', 'thought:1', 'tool:1', 'message:3']);
  assert.strictEqual(out[0].items[1].summary[0], 'ab');
  assert.strictEqual(out[0].items[3].text, '**P0（立刻生效）**');
});

test('garbage input does not throw', () => {
  assert.deepStrictEqual(mergeMessageChunks(null), []);
  assert.deepStrictEqual(mergeMessageChunks([null, { items: null }]), [null, { items: null }]);
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length) process.exit(1);

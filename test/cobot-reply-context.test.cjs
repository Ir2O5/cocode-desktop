'use strict';

/*
 * What reaches the chat: the Bot's answer, never the model's own compaction summary;
 * and the Bot's own user chat never needs an approval.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-reply-context-'));
process.env.CODEX_AGENT_HOME = directory;
const { withoutCompactionSummary } = require('../src/main/cobot-context.cjs');
const { CoBotGrants } = require('../src/main/cobot-grants.cjs');
const { CoBotEngine } = require('../src/main/cobot-engine.cjs');
const { TOOLS } = require('../src/main/cobot-activity.cjs');
const { Automations } = require('../src/main/automations.cjs');

test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const SUMMARY = [
  '## Objective', '- Keep the daily posts going', '## Important Details', '- Bot identity: Gemi',
  '## Work State', '### Completed', '- Checked the drafts', '### Active', '- (none)', '### Blocked', '- (none)',
  '## Next Move', '1. Ask about topics', '2. (none)', '## Relevant Files', '- `notes.md`: topics', '  continued on a second line'
].join('\n');

test('a compaction summary is removed and the answer after it is kept', () => {
  assert.equal(withoutCompactionSummary(`${SUMMARY}\n主人，今天的草稿好了。`), '主人，今天的草稿好了。');
  assert.equal(withoutCompactionSummary(`${SUMMARY}\n1. **草稿**：已完成\n2. 其余待定`), '1. **草稿**：已完成\n2. 其余待定',
    'a numbered answer after the file list is not part of the summary');
  assert.equal(withoutCompactionSummary(SUMMARY), '');
  assert.equal(withoutCompactionSummary(SUMMARY.replace(/\n## Relevant Files[\s\S]*$/, '\n还有一件事')), '还有一件事');
});

test('a summary glued onto an answer, with the next answer glued onto its last line, is removed', () => {
  const tail = SUMMARY.replace('  continued on a second line', '  topics for `今日选题.md`.主人，这边需要你拍板：');
  assert.equal(withoutCompactionSummary(`${tail}\n1. 先做哪篇？`), '主人，这边需要你拍板：\n1. 先做哪篇？');
  assert.equal(withoutCompactionSummary(`主人，进度如下。(=^･ω･^=)${tail}\n1. 先做哪篇？`), '主人，这边需要你拍板：\n1. 先做哪篇？',
    'the newest answer wins');
  assert.equal(withoutCompactionSummary(`主人，进度如下。(=^･ω･^=)${SUMMARY}`), '主人，进度如下。(=^･ω･^=)',
    'the earlier answer stays when nothing follows the summary');
  assert.equal(withoutCompactionSummary(`前言。${SUMMARY}\n后记。${SUMMARY}\n最后的话`), '最后的话');
});

test('ordinary replies, even ones with similar headings, are left alone', () => {
  for (const text of ['你好', '## Objective\n- only one heading', '## Objective\n## Important Details\n没有第三节', '前言\n' + SUMMARY, '', undefined]) {
    assert.equal(withoutCompactionSummary(text), typeof text === 'string' ? text : '');
  }
});

class Connection extends EventEmitter {
  alive = true;
  request(method) {
    if (method === 'session/new') return Promise.resolve({ sessionId: 'reply-fixture' });
    if (method === 'session/prompt') return new Promise((resolve) => { this.finish = resolve; });
    return Promise.resolve({});
  }
  respond() {}
  kill() { this.alive = false; this.emit('exit'); }
}

function fixture(extra = {}) {
  const state = {};
  const engine = new CoBotEngine({
    grants: new CoBotGrants(path.join(directory, `grants-${Math.random()}.json`)), binary: () => 'fixture',
    endpoint: () => ({ baseURL: 'http://localhost', apiKey: 'fixture' }), baseEnv: () => ({}), shell: () => undefined,
    connect: ({ env }) => { state.bridge = JSON.parse(env.OPENCODE_CONFIG_CONTENT).mcp?.cobot; state.conn = new Connection(); return state.conn; },
    ...extra
  });
  const chunk = (run, text, messageId) => state.conn.emit('notification', 'session/update', { sessionId: run.sessionId,
    update: { sessionUpdate: 'agent_message_chunk', ...(messageId ? { messageId } : {}), content: { type: 'text', text } } });
  const options = { botId: 'writer', cwd: fs.realpathSync(directory), model: 'fixture', text: 'go', interactive: true, policy: { mode: 'ask', rules: {} } };
  return { engine, state, chunk, options };
}

test('only the newest assistant message is the answer: a summary streamed mid-run never reaches the chat', async () => {
  const { engine, state, chunk, options } = fixture();
  try {
    const run = await engine.start(options);
    chunk(run, 'Looking at the files first. ', 'msg-1');
    state.conn.emit('notification', 'session/update', { sessionId: run.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', status: 'in_progress' } });
    chunk(run, SUMMARY.slice(0, 40), 'msg-summary');
    chunk(run, SUMMARY.slice(40), 'msg-summary');
    chunk(run, '主人，', 'msg-answer');
    chunk(run, '做好啦。', 'msg-answer');
    state.conn.finish({ stopReason: 'end_turn' });
    assert.equal((await run.done).text, '主人，做好啦。');
  } finally { engine.stop(); }
});

test('thinking and writing are reported as moments, once each, without their text', async () => {
  const { engine, state, chunk, options } = fixture();
  const seen = [];
  try {
    const run = await engine.start({ ...options, onProgress: (step) => seen.push(step) });
    const thought = (text) => state.conn.emit('notification', 'session/update', { sessionId: run.sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } } });
    thought('PRIVATE-THOUGHT 1'); thought('PRIVATE-THOUGHT 2');
    chunk(run, '主人，', 'msg-answer');
    chunk(run, '做好啦。', 'msg-answer');
    state.conn.finish({ stopReason: 'end_turn' });
    assert.equal((await run.done).text, '主人，做好啦。');
    assert.deepEqual(seen, [{ state: 'thinking' }, { state: 'replying' }]);
  } finally { engine.stop(); }
});

test('a summary without message ids is still recognised by its template', async () => {
  const { engine, state, chunk, options } = fixture();
  try {
    const run = await engine.start(options);
    chunk(run, `${SUMMARY}\n`);
    chunk(run, 'Done.');
    state.conn.finish({ stopReason: 'end_turn' });
    assert.equal((await run.done).text, 'Done.');
  } finally { engine.stop(); }
});

test('a run that only produced a summary reports no reply instead of showing it', async () => {
  const { engine, state, chunk, options } = fixture();
  try {
    const run = await engine.start(options);
    chunk(run, SUMMARY, 'msg-summary');
    state.conn.finish({ stopReason: 'end_turn' });
    await assert.rejects(run.done, /没有返回回复|did not return/i);
  } finally { engine.stop(); }
});

test('writing to the Bot\'s own user chat asks nobody, other communication still does', async () => {
  const names = ['cobot_user_message', 'cobot_group_post'];
  const { engine, state, options } = fixture();
  const call = (name, args) => fetch(state.bridge.url, { method: 'POST', headers: state.bridge.headers,
    body: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: args } }) }).then((r) => r.json());
  try {
    const sent = [];
    const run = await engine.start({ ...options, tools: TOOLS.filter(({ name }) => names.includes(name)),
      callTool: async (name) => { sent.push(name); return 'ok'; } });
    assert.ok(!(await call('cobot_user_message', { text: 'reminder' })).result.isError);
    assert.deepEqual(engine.pending(), [], 'no approval for the Bot\'s own user chat');
    const asked = once(engine, 'approval');
    const reply = call('cobot_group_post', { groupId: 'room', text: 'hi' });
    await asked;
    assert.equal(engine.pending()[0].capability, 'communication');
    engine.resolve('writer', engine.pending()[0].id, false);
    assert.ok((await reply).result.isError);
    assert.deepEqual(sent, ['cobot_user_message']);
    state.conn.finish({ stopReason: 'end_turn' });
    await run.done.catch(() => {});
  } finally { engine.stop(); }
});

test('only the newest unconfirmed draft of a task still waits for the user', () => {
  const task = { runs: [{ id: 'new', review: 'pending' }, { id: 'failed', review: null }, { id: 'old', review: 'pending' },
    { id: 'older', review: 'pending' }, { id: 'done', review: 'confirmed' }] };
  assert.equal(Automations.prototype._supersedeReviews.call({}, task), true);
  assert.deepEqual(task.runs.map(({ review }) => review), ['pending', null, 'superseded', 'superseded', 'confirmed']);
  assert.equal(Automations.prototype._supersedeReviews.call({}, task), false, 'idempotent');
});

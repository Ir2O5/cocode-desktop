'use strict';

/* Phone commands: a phone message keeps the thread's model and never widens permissions. */

const test = require('node:test');
const assert = require('node:assert');
const { createCommandRunner, compactItem, phoneTurnPolicy } = require('../src/main/mobile-commands.cjs');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function runner() {
  const calls = [];
  const run = createCommandRunner({
    roots: ['/tmp'],
    onWatch: (threadId) => calls.push({ watch: threadId }),
    routeRpc: async (method, params) => {
      calls.push({ method, params });
      return method === 'thread/start' ? { thread: { id: 'fresh' } } : { turn: { id: 'u1' } };
    }
  });
  return { run, calls };
}

test('continuing a desktop thread sends no model and a clamped sandbox', async () => {
  const { run, calls } = runner();
  await run('send_message', { threadId: 't1', text: 'hi' });
  const turn = calls.find((c) => c.method === 'turn/start').params;
  assert.strictEqual('model' in turn, false, 'a Claude or Gemini thread keeps its own model');
  assert.strictEqual(turn.approvalPolicy, 'on-request');
  assert.notStrictEqual(turn.sandboxPolicy.type, 'dangerFullAccess');
  assert.ok(calls.findIndex((c) => c.watch === 't1') < calls.findIndex((c) => c.method === 'turn/start'),
    'the thread is watched before the turn starts so early deltas reach the phone');
});

test('send_message resumes a stored-but-not-loaded thread and retries turn/start once', async () => {
  const calls = [];
  let first = true;
  const run = createCommandRunner({
    roots: ['/tmp'],
    routeRpc: async (method, params) => {
      calls.push([method, params]);
      if (method === 'thread/start') return { thread: { id: 'fresh' } };
      if (method === 'turn/start' && first) {
        first = false;
        throw Object.assign(new Error('thread not loaded: t1'), { code: -32600 });
      }
      if (method === 'thread/read') return { thread: { id: 't1', model: 'm' } };
      return { turn: { id: 'u1', status: 'inProgress' } };
    }
  });
  const res = await run('send_message', { threadId: 't1', text: 'hi' });
  assert.strictEqual(res.turnId, 'u1');
  assert.deepStrictEqual(calls.map((c) => c[0]), ['turn/start', 'thread/read', 'thread/resume', 'turn/start']);
});

test('a full-access desktop never becomes full access for the phone; read-only stays read-only', () => {
  assert.strictEqual(phoneTurnPolicy({ permissionMode: 'fullAccess' }).sandboxPolicy.type, 'workspaceWrite');
  assert.deepStrictEqual(phoneTurnPolicy({ permissionMode: 'readOnly', allowNetwork: false }).sandboxPolicy,
    { type: 'readOnly', networkAccess: false });
});

test('reasoning items carry their summary and content text', () => {
  const item = compactItem({ id: 'r', type: 'reasoning', summary: [{ type: 'summary_text', text: '先看目录' }], content: ['再读文件'] });
  assert.strictEqual(item.text, '先看目录\n\n再读文件');
});

test('a Bot conversation cannot be driven through the task path', async () => {
  const calls = [];
  const run = createCommandRunner({
    roots: ['/tmp'],
    bots: { ownsThread: (id) => id === 'bot-thread' },
    routeRpc: async (method, params) => { calls.push({ method, params }); return { turn: { id: 'u1' } }; }
  });
  await assert.rejects(run('send_message', { threadId: 'bot-thread', text: 'hi' }), /Bot/);
  assert.strictEqual(calls.length, 0, 'nothing reaches the engine');
  await run('send_message', { threadId: 'task-thread', text: 'hi' });
  assert.ok(calls.some((c) => c.method === 'turn/start'));
});

test('fresh thread reads do not resume an empty rollout and selected effort reaches its first turn', async () => {
  const calls = [];
  const run = createCommandRunner({
    roots: ['/tmp'],
    settingsFor: () => ({ model: 'old' }),
    listModels: async () => [{ id: 'test-model', efforts: ['low', 'high'] }],
    routeRpc: async (method, params) => {
      calls.push([method, params]);
      if (method === 'thread/start') return { thread: { id: 'new-thread', cwd: '/tmp' } };
      if (method === 'turn/start') return { turn: { id: 'turn', status: 'inProgress' } };
      throw new Error('failed to read session metadata: rollout at /some/path.jsonl is empty');
    },
  });
  await assert.rejects(run('send_message', { cwd: '/tmp', text: 'test', model: 'test-model', effort: 'unsupported' }), /思考等级/);
  const result = await run('send_message', { cwd: '/tmp', text: 'test', model: 'test-model', effort: 'high' });
  assert.equal(result.thread.model, 'test-model');
  assert.equal(result.status, 'inProgress');
  assert.equal(calls[1][1].effort, 'high');
  assert.deepEqual(await run('read_thread', { threadId: 'new-thread' }), { thread: result.thread, turns: [], pendingHistory: true });
  assert.ok(!calls.some(([method]) => method === 'thread/resume'));
  await assert.rejects(run('read_thread', { threadId: 'other' }), /^Error: 这段会话的历史暂未写入/);
});

test('CoBot history only publishes visible user and assistant messages', async () => {
  const messages = [
    { id: '0', role: 'system', text: 'internal prompt' },
    { id: '1', role: 'event', text: 'strategy' },
    { id: '2', role: 'user', text: '<auto_continue>internal</auto_continue>\n你好' },
    { id: '3', role: 'assistant', text: '你好呀', at: 1700000000 },
  ];
  const run = createCommandRunner({ bots: { history: async () => ({ messages }) } });
  assert.deepEqual((await run('bot_history', { id: 'b' })).messages.map(({ text }) => text), ['你好', '你好呀']);
});

test('Gemini native prompt consumes desktop overrides and respects disabled mounts', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-mobile-prompts-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'prompts', 'models'), { recursive: true });
  fs.writeFileSync(path.join(home, 'prompts', 'system.md'), 'FIXTURE_SYSTEM_PROMPT');
  fs.writeFileSync(path.join(home, 'prompts', 'models', 'gemini.md'), 'FIXTURE_GEMINI_PROMPT');
  const run = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { contextText } = require('./src/main/gemini-engine/runtime.cjs');
    const personal = { developerInstructions: 'FIXTURE_STANDING_INSTRUCTIONS' };
    const mounted = contextText(personal);
    assert.match(mounted, /FIXTURE_SYSTEM_PROMPT[\\s\\S]*FIXTURE_GEMINI_PROMPT[\\s\\S]*FIXTURE_STANDING_INSTRUCTIONS/);
    const unmounted = contextText({ ...personal, promptMounts: { system: false, models: { gemini: false } } });
    assert.doesNotMatch(unmounted, /FIXTURE_SYSTEM_PROMPT|FIXTURE_GEMINI_PROMPT/);
    assert.match(unmounted, /FIXTURE_STANDING_INSTRUCTIONS/);
  `], { cwd: path.resolve(__dirname, '..'), env: { ...process.env, CODEX_AGENT_HOME: home }, encoding: 'utf-8' });
  assert.equal(run.status, 0, run.stderr);
});

test('phone turns name the new desktop thread once, without blocking the send or overriding a manual name', async () => {
  const writes = [];
  const requested = [];
  const settings = { model: 'default', autoTitle: true };
  const threads = new Map();
  let finish;
  const run = createCommandRunner({
    roots: ['/tmp'], settingsFor: () => settings,
    listModels: async () => [{ id: 'choice', efforts: ['high'] }],
    suggestTitle: ({ text, model }) => {
      requested.push({ text, model });
      return new Promise((resolve) => { finish = resolve; });
    },
    routeRpc: async (method, params) => {
      if (method === 'thread/start') {
        const thread = { id: 'chat-' + threads.size, cwd: '/tmp', preview: 'prompt preview', name: null };
        threads.set(thread.id, thread);
        return { thread };
      }
      if (method === 'thread/read') return { thread: threads.get(params.threadId) };
      if (method === 'thread/name/set') { writes.push(params); return {}; }
      if (method === 'turn/start') return { turn: { id: 'started', status: 'inProgress' } };
      throw new Error(method);
    },
  });
  const result = await run('send_message', { cwd: '/tmp', text: 'first question', model: 'choice' });
  assert.equal(result.turnId, 'started');
  assert.deepEqual(requested, [{ text: 'first question', model: 'choice' }]);
  await run('send_message', { threadId: result.threadId, text: 'another question' });
  assert.equal(requested.length, 1);
  finish({ title: 'Generated title' });
  await new Promise(setImmediate);
  assert.deepEqual(writes, [{ threadId: result.threadId, name: 'Generated title' }]);

  const created = await run('new_thread', { cwd: '/tmp' });
  await run('send_message', { threadId: created.threadId, text: 'name me' });
  threads.get(created.threadId).name = 'Manual name';
  finish({ title: 'Too late' });
  await new Promise(setImmediate);
  assert.equal(requested.length, 2);
  assert.equal(writes.length, 1);
  settings.autoTitle = false;
  await run('send_message', { cwd: '/tmp', text: 'disabled' });
  settings.autoTitle = true;
  await run('send_message', { cwd: '/tmp', text: 'x' });
  assert.equal(requested.length, 2);
});

test('a failed turn or title service never creates a spurious desktop title', async () => {
  let named = 0;
  let failed = true;
  const run = createCommandRunner({
    roots: ['/tmp'], settingsFor: () => ({ model: 'desktop' }),
    suggestTitle: async () => { named++; throw new Error('temporarily unavailable'); },
    routeRpc: async (method) => {
      if (method === 'thread/start') return { thread: { id: 'n' } };
      if (method === 'turn/start' && failed) throw new Error('failed start');
      if (method === 'turn/start') return { turn: { id: 'accepted' } };
      throw new Error('unexpected ' + method);
    },
  });
  await assert.rejects(run('send_message', { cwd: '/tmp', text: 'hello' }), /failed start/);
  assert.equal(named, 0);
  failed = false;
  assert.equal((await run('send_message', { cwd: '/tmp', text: 'hello' })).turnId, 'accepted');
  assert.equal(named, 1);
});

test('a lost mobile acknowledgement can be queried across paths without sending the prompt again', async () => {
  const id = 'bb13346c-f5f0-45ac-bcf3-3351d8498910';
  const started = Promise.withResolvers();
  const answer = Promise.withResolvers();
  let calls = 0;
  const run = createCommandRunner({
    roots: ['/tmp'], settingsFor: () => ({ model: 'fixture' }),
    routeRpc: async (method) => {
      if (method === 'thread/start') return { thread: { id: 'thread', cwd: '/tmp', name: 'private name' } };
      if (method === 'turn/start') { calls++; started.resolve(); return answer.promise; }
      throw new Error(method);
    }
  });
  const payload = { clientMessageId: id, cwd: '/tmp', text: 'private text' };
  const send = run('send_message', payload, 'lan:phone');
  await started.promise;
  const duplicate = run('send_message', payload, 'relay:phone');
  assert.equal((await run('ping', { clientMessageId: id })).pending, true);
  answer.resolve({ turn: { id: 'turn', status: 'inProgress' } });
  await Promise.all([send, duplicate]);
  const receipt = await run('ping', { clientMessageId: id }, 'relay:phone');
  assert.equal(receipt.pending, false);
  assert.deepEqual(receipt.receipt, { threadId: 'thread', turnId: 'turn', status: 'inProgress', created: true, handedOff: false });
  assert.ok(!JSON.stringify(receipt).includes('private'));
  assert.equal((await run('send_message', payload)).turnId, 'turn');
  assert.equal(calls, 1);
  assert.equal((await run('ping', { clientMessageId: id.replace('bb', 'cc') })).receipt, null);
  assert.equal('receipt' in await run('ping', {}), false, 'old clients retain the ping shape');
});

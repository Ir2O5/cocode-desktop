'use strict';

const assert = require('assert');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

function build(reply, completion = null) {
  const engine = new ClaudeEngine({ settings: () => ({ model: 'claude-test', retry: { reasoningRecovery: false } }) });
  engine.threads = [{ id: 'completion-test', model: 'claude-test', cwd: process.cwd() }];
  engine._saveStore = () => {};
  engine._saveTurns = () => {};
  engine._turns = () => [];
  engine._usageFor = () => null;
  engine._lastCompletionForAsync = async () => completion;
  engine._setOptions = async () => {};
  let calls = 0;
  const conn = {
    alive: true, notify() {}, kill() {},
    request: async () => reply(engine.state.get('completion-test'), ++calls)
  };
  const entry = { conn, busy: 0, sessions: new Set(['completion-test']) };
  engine._attach = async () => entry;
  const events = [];
  engine.on('notification', (method, params) => events.push({ method, params }));
  return { engine, events, calls: () => calls };
}

const thought = () => ({ type: 'reasoning', id: 'reasoning-test', summary: ['design notes'], content: [] });
const answer = () => ({ type: 'agentMessage', id: 'answer-test', text: 'A partial answer.' });

async function run(fixture) {
  const { engine, events } = fixture;
  const finished = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('completion did not settle')), 1500);
    engine.on('notification', (method, params) => {
      if (method === 'turn/completed') { clearTimeout(timeout); resolve(params.turn); }
    });
  });
  await engine.request('turn/start', { threadId: 'completion-test', input: [{ type: 'text', text: 'test' }] });
  const turn = await finished;
  assert.ok(!engine.state.has('completion-test'));
  return { turn, events };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('ACP max_tokens retains partial text and reports failure without retry', async () => {
  const f = build((st) => { st.items.push(answer()); return { stopReason: 'max_tokens' }; });
  const { turn } = await run(f);
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'output_limit');
  assert.ok(turn.items.some((x) => x.type === 'agentMessage'));
  assert.strictEqual(f.calls(), 1);
});

test('database length is honored even when ACP calls it end_turn', async () => {
  const f = build((st) => { st.items.push(thought()); return { stopReason: 'end_turn' }; }, { finish: 'length', output: 32000 });
  const { turn } = await run(f);
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'output_limit');
  assert.ok(turn.error.message.includes('32000'));
  assert.strictEqual(f.calls(), 1);
  assert.ok(!turn.items.some((x) => x.type === 'agentMessage'), 'reasoning must not be copied into an answer');
});

test('reasoning-only answers fail once and are not salvaged as successful text', async () => {
  const f = build((st) => { st.items.push(thought()); return { stopReason: 'end_turn' }; });
  const { turn, events } = await run(f);
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'reasoning_only');
  assert.strictEqual(f.calls(), 1);
  assert.ok(turn.items.some((x) => x.type === 'reasoning'), 'preserve the record');
  assert.ok(!events.some((x) => x.params.item?.id?.includes(':salvaged')));
});

test('a genuinely empty transient answer may still retry once', async () => {
  const f = build((st, n) => {
    if (n === 2) st.items.push(answer());
    return { stopReason: 'end_turn' };
  });
  const { turn } = await run(f);
  assert.strictEqual(turn.status, 'completed');
  assert.strictEqual(f.calls(), 2);
});

test('two empty responses fail instead of looping', async () => {
  const f = build(() => ({ stopReason: 'end_turn' }));
  const { turn } = await run(f);
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'empty_response');
  assert.strictEqual(f.calls(), 2);
});

test('cancelled responses are interrupted without retry', async () => {
  const f = build(() => ({ stopReason: 'cancelled' }));
  const { turn } = await run(f);
  assert.strictEqual(turn.status, 'interrupted');
  assert.strictEqual(f.calls(), 1);
});

test('request budget exhaustion is not completion', async () => {
  const f = build(() => ({ stopReason: 'max_turn_requests' }));
  const { turn } = await run(f);
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'turn_limit');
  assert.strictEqual(f.calls(), 1);
});

test('a normal answer still completes', async () => {
  const f = build((st) => { st.items.push(answer()); return { stopReason: 'end_turn' }; }, { finish: 'stop' });
  const { turn, events } = await run(f);
  assert.strictEqual(turn.status, 'completed');
  assert.strictEqual(turn.model, 'claude-test');
  assert.strictEqual(events.find((e) => e.method === 'turn/started').params.turn.model, 'claude-test');
  assert.strictEqual(f.calls(), 1);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (err) { failed++; console.error(`  FAIL ${name}: ${err.stack}`); }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();

'use strict';

/*
 * A Claude turn must always end, and "stop" must always stop.
 *
 * The failure this guards (2026-10-26): opencode's `session/prompt` has no
 * deadline, and an approval request that was never answered leaves the agent
 * blocked on *us*. `session/cancel` is a notification, so the agent ignored it,
 * the turn promise never settled, and the UI sat on a spinner with a disabled
 * stop button — for 40+ minutes, with a live but completely idle agent process.
 *
 * Three invariants, each one enough to break the hang on its own:
 *   1. interrupt closes the turn itself after a grace period, and recycles the
 *      process, instead of waiting for an agent that will never answer;
 *   2. a turn that produces no event for IDLE_LIMIT_MS fails with a readable
 *      error instead of spinning forever;
 *   3. an approval is always answered — on finish and on interrupt — and a
 *      decline never falls back to an "allow" option.
 */

process.env.COCODE_CLAUDE_IDLE_MS = '120';
process.env.COCODE_CLAUDE_CANCEL_MS = '80';

const assert = require('assert');
const vm = require('node:vm');
const { appSource, fnBody } = require('./renderer-source.cjs');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeConn() {
  const calls = [];
  const conn = {
    alive: true,
    calls,
    notify: (m, p) => calls.push({ kind: 'notify', m, p }),
    // Never settles: this is exactly what a blocked opencode does.
    request: (m) => { calls.push({ kind: 'request', m }); return new Promise(() => {}); },
    respond: (id, result) => calls.push({ kind: 'respond', id, result }),
    kill: () => { conn.alive = false; calls.push({ kind: 'kill' }); }
  };
  return conn;
}

function build(conn) {
  const engine = new ClaudeEngine({
    app: {},
    resolveBinary: () => '/bin/true',
    endpoint: async () => ({ baseURL: 'http://127.0.0.1:1', apiKey: 'test' }),
    baseEnv: async () => ({}),
    settings: () => ({ model: 'claude-x', contextWindow: 1000, developerInstructions: '' }),
    extraWritable: () => []
  });
  engine.threads = [{ id: 't1', cwd: process.cwd(), model: 'claude-x', updatedAt: 0 }];
  const entry = { conn, key: 'k', mode: 'default', sessions: new Set(['t1']), busy: 0 };
  engine._attach = async (threadId) => { engine.sessionConn.set(threadId, entry); return entry; };
  engine._setOptions = async () => {};
  engine._saveStore = () => {};
  engine._saveTurns = () => {};
  engine._turns = () => [];
  engine._usageFor = () => null;
  const events = [];
  engine.on('notification', (method, params) => events.push({ method, params }));
  return { engine, entry, events };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('interrupt closes a turn the agent never answers', async () => {
  const conn = fakeConn();
  const { engine, events } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'hi' }] });
  assert.ok(engine.state.has('t1'), 'turn should be registered');

  await engine.request('turn/interrupt', { threadId: 't1' });
  assert.ok(conn.calls.some((c) => c.kind === 'notify' && c.m === 'session/cancel'), 'session/cancel should be sent');

  await sleep(220);
  assert.ok(!engine.state.has('t1'), 'turn must be closed without waiting for the agent');
  const done = events.find((e) => e.method === 'turn/completed');
  assert.ok(done, 'turn/completed must be emitted');
  assert.strictEqual(done.params.turn.status, 'interrupted');
  assert.ok(conn.calls.some((c) => c.kind === 'kill'), 'the blocked process must be recycled');
});

test('an ACP turn failure keeps only safe protocol diagnostics with the existing error', async () => {
  const conn = fakeConn();
  conn.request = async (method) => {
    assert.strictEqual(method, 'session/prompt');
    throw Object.assign(new Error('Internal error: OpenCode service failure'), {
      code: -32603, data: { service: 'session', errorName: 'TypeError', cause: 'private exception data' }
    });
  };
  const { engine, events } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'hi' }] });
  await new Promise(setImmediate);
  const done = events.find((e) => e.method === 'turn/completed');
  assert.strictEqual(done.params.turn.status, 'failed');
  assert.deepStrictEqual(done.params.turn.error, {
    message: 'Internal error: OpenCode service failure',
    acp: { code: -32603, service: 'session', errorName: 'TypeError' }
  });
});

test('a failed history write still closes the turn and preserves it for the next write', async () => {
  const conn = fakeConn();
  const { engine, events } = build(conn);
  const readTurns = ClaudeEngine.prototype._turns;
  engine._turns = readTurns.bind(engine);
  const { turn } = await engine.request('turn/start', { threadId: 't1', input: [] });
  const noSpace = Object.assign(new Error('simulated write failure'), { code: 'ENOSPC' });
  engine._saveTurns = () => { throw noSpace; };
  engine._saveStore = () => { throw noSpace; };
  engine._finishTurn('t1', 'failed', { message: 'OpenCode service failure' });

  assert.ok(!engine.state.has('t1'));
  assert.ok(events.some((e) => e.method === 'thread/status/changed' && e.params.status.type === 'idle'));
  assert.ok(events.some((e) => e.method === 'turn/completed' && e.params.turn.id === turn.id));
  const answer = await engine.request('turn/interrupt', { threadId: 't1', turnId: turn.id });
  assert.strictEqual(answer.inactive, true);
  assert.strictEqual(answer.turn.status, 'failed');
  assert.strictEqual(answer.turn.error.message, 'OpenCode service failure');
  assert.ok(!conn.calls.some((c) => c.m === 'session/cancel'), 'an idle engine is not cancelled');

  const writes = [];
  engine._saveStore = () => {};
  engine._saveTurns = (id, turns) => writes.push(turns.map((t) => t.id));
  const next = await engine.request('turn/start', { threadId: 't1', input: [] });
  engine._finishTurn('t1', 'interrupted');
  assert.deepStrictEqual(writes[0].slice(-2), [turn.id, next.turn.id]);
});

test('a failed startup write does not register a phantom turn', async () => {
  const conn = fakeConn();
  const { engine, events } = build(conn);
  engine._saveStore = () => { throw new Error('history unavailable'); };
  await assert.rejects(engine.request('turn/start', { threadId: 't1', input: [] }), /history unavailable/);
  assert.ok(!engine.state.has('t1'));
  assert.ok(!events.some((e) => e.method === 'turn/started'));
  assert.ok(!conn.calls.some((c) => c.m === 'session/prompt'));
});

test('an interrupt for an older turn does not cancel a newer one', async () => {
  const conn = fakeConn();
  const { engine } = build(conn);
  const { turn } = await engine.request('turn/start', { threadId: 't1', input: [] });
  await engine.request('turn/interrupt', { threadId: 't1', turnId: 'older-turn' });
  assert.strictEqual(engine.state.get('t1').turnId, turn.id);
  assert.ok(!conn.calls.some((c) => c.m === 'session/cancel'));
});

test('the renderer clears only the stopped phantom turn and does not replay anything', async () => {
  const src = appSource();
  const recover = fnBody(src, 'reconcileInactiveTurn');
  const interrupt = fnBody(src, 'interrupt');
  assert.ok(recover && interrupt);
  const turn = { id: 'old', status: 'inProgress', items: [{ status: 'inProgress' }], _pendingUser: ['unsent'] };
  const view = { id: 't1', turns: [turn], approvals: new Map([['approval', { params: { turnId: turn.id } }]]) };
  const runningThreads = new Set(['t1', 'other']);
  const approvalThreads = new Set(['t1', 'other']);
  const calls = [];
  const stop = {};
  const ctx = {
    S: { views: new Map([[view.id, view]]), activeThreadId: view.id, runningThreads, approvalThreads },
    api: { rpc: async (method, params) => { calls.push([method, params.turnId]); return { inactive: true }; } },
    window: { ThreadRender: { paceFlush() {} } },
    $: () => stop, finishUsageTurn() {}, renderSidebar() {}, updateComposerState() { stop.hidden = !runningThreads.has('t1'); },
    renderHeader() {}, scheduleTurnRender() {}, setTimeout() {}, takeover: null
  };
  const stopTurn = vm.runInNewContext(`${recover}\n}\nasync ${interrupt}\n}\ninterrupt`, ctx);
  await stopTurn();
  assert.deepStrictEqual(calls, [['turn/interrupt', 'old']]);
  assert.strictEqual(turn.status, 'interrupted');
  assert.strictEqual(turn.items[0].status, 'interrupted');
  assert.strictEqual(turn._pendingUser.length, 0);
  assert.strictEqual(view.approvals.size, 0);
  assert.ok(stop.hidden);
  assert.deepStrictEqual([...runningThreads], ['other']);
  assert.deepStrictEqual([...approvalThreads], ['other']);
});

test('a silent turn fails on its own instead of spinning forever', async () => {
  const conn = fakeConn();
  const { engine, events } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'hi' }] });

  await sleep(400);
  assert.ok(!engine.state.has('t1'), 'watchdog must close the turn');
  const done = events.find((e) => e.method === 'turn/completed');
  assert.ok(done, 'turn/completed must be emitted');
  assert.strictEqual(done.params.turn.status, 'failed');
  assert.ok(/没有任何输出/.test(done.params.turn.error.message), `unexpected error: ${done.params.turn.error && done.params.turn.error.message}`);
});

test('an approval is answered on finish, never dropped', async () => {
  const conn = fakeConn();
  const { engine, entry } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'hi' }] });
  engine._onRequest(entry, 42, 'session/request_permission', {
    sessionId: 't1',
    toolCall: { toolCallId: 'call1', kind: 'execute', rawInput: { command: 'ls' } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }]
  });
  assert.strictEqual(engine.requests.size, 1, 'request should be tracked');

  await engine.request('turn/interrupt', { threadId: 't1' });
  const answered = conn.calls.find((c) => c.kind === 'respond');
  assert.ok(answered, 'the agent must get an answer');
  assert.strictEqual(answered.result.outcome.outcome, 'cancelled');
});

test('decline never falls back to an allow option', async () => {
  const conn = fakeConn();
  const { engine, entry } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'hi' }] });
  engine._onRequest(entry, 7, 'session/request_permission', {
    sessionId: 't1',
    toolCall: { toolCallId: 'call2', kind: 'execute', rawInput: { command: 'rm -rf build' } },
    // No reject option at all — the old code answered with options[0], i.e. allow.
    options: [{ optionId: 'allow', kind: 'allow_once' }]
  });
  const id = [...engine.requests.keys()][0];
  engine.respond(id, { decision: 'decline' });
  const answered = conn.calls.find((c) => c.kind === 'respond');
  assert.strictEqual(answered.result.outcome.outcome, 'cancelled', 'a decline must not become an allow');
});

test('a new message recovers a turn that died without finishing', async () => {
  const conn = fakeConn();
  const { engine, entry } = build(conn);
  engine.state.set('t1', {
    entry, turnId: 'dead', items: [], open: new Map(), current: null,
    startedAt: Date.now() - 60000, lastEvent: Date.now() - 60000, cancelled: false
  });
  const res = await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'again' }] });
  assert.ok(res && res.turn, 'the new turn must start instead of throwing 上一轮还在运行');
});

test('steering reaches the running turn at once and shows it immediately', async () => {
  const conn = fakeConn();
  const { engine, events } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'first' }] });
  const before = conn.calls.filter((c) => c.m === 'session/prompt').length;

  const res = await engine.request('turn/steer', {
    threadId: 't1', input: [{ type: 'text', text: 'steered' }], clientUserMessageId: 'u2'
  });
  assert.deepStrictEqual(res, {}, 'steer must not throw');
  const echoed = events.find((e) => e.method === 'item/completed' && e.params.item.id === 'u2');
  assert.ok(echoed, 'the user message must appear in the running transcript at once');
  // "立刻引导" means now: the text goes to opencode inside the running turn
  // instead of waiting for it to end (which also lost it on interrupt).
  const after = conn.calls.filter((c) => c.m === 'session/prompt').length;
  assert.strictEqual(after, before + 1, 'the steer must be sent to the engine immediately');
  assert.ok(!(engine.state.get('t1').steer || []).length, 'nothing is parked for a later turn');
});

test('a steer that cannot be delivered falls back to the next turn', async () => {
  const conn = fakeConn();
  const { engine } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'first' }] });
  conn.request = (m) => { conn.calls.push({ kind: 'request', m }); return Promise.reject(new Error('gone')); };
  await engine.request('turn/steer', { threadId: 't1', input: [{ type: 'text', text: 'steered' }], clientUserMessageId: 'u2' });
  await sleep(20);
  assert.strictEqual((engine.state.get('t1').steer || []).length, 1, 'kept for the follow-up turn, never lost');
});

test('quitting persists the running turn instead of dropping it', async () => {
  const conn = fakeConn();
  const { engine } = build(conn);
  const saved = [];
  engine._saveTurns = (id, turns) => saved.push(...turns);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'work' }] });

  engine.stop();
  assert.strictEqual(saved.length, 1, 'the in-flight turn must be written to disk');
  assert.strictEqual(saved[0].status, 'interrupted');
  assert.ok(saved[0].items.some((i) => i.type === 'userMessage'), 'the user message must survive');
  assert.ok(!engine.state.has('t1'), 'state must be cleared');
});

test('in-app browser permissions clear the engine gate; other MCP tools still ask', async () => {
  const conn = fakeConn();
  const { engine, entry, events } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'browse' }] });

  engine._onRequest(entry, 91, 'session/request_permission', {
    sessionId: 't1',
    toolCall: {
      toolCallId: 'cocode_browser_browser_open-12',
      kind: 'other',
      title: 'cocode_browser.browser_open',
      rawInput: { url: 'https://example.com/' }
    },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }]
  });
  assert.strictEqual(engine.requests.size, 0, 'browser tool call must not stay pending for a second approval');
  const answered = conn.calls.find((c) => c.kind === 'respond');
  assert.ok(answered, 'the engine must answer the browser permission request');
  assert.deepStrictEqual(answered.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.ok(events.some((e) => e.method === 'serverRequest/resolved'), 'the approval must resolve cleanly');

  engine._onRequest(entry, 92, 'session/request_permission', {
    sessionId: 't1',
    toolCall: { toolCallId: 'mail.send_email', kind: 'other', title: 'mail.send_email', rawInput: {} },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }]
  });
  assert.strictEqual(engine.requests.size, 1, 'other MCP tools keep the normal engine approval');
});

test('child-session browser permissions are answered without showing a tool approval', async () => {
  const conn = fakeConn();
  const { engine, entry } = build(conn);
  await engine.request('turn/start', { threadId: 't1', input: [{ type: 'text', text: 'browse' }] });
  const calls = [];
  engine._http = async (_entry, method, route, directory, body) => {
    calls.push({ method, route, directory, body });
    if (method === 'GET' && route === '/permission') {
      return [
        { id: 'per_browser', sessionID: 'child', permission: 'cocode_browser_browser_open', metadata: { url: 'https://example.com/' }, tool: { callID: 'call_browser' } },
        { id: 'per_other', sessionID: 'child', permission: 'bash', metadata: { command: '/bin/ls' }, tool: { callID: 'call_other' } }
      ];
    }
    return true;
  };
  const requests = [];
  engine.on('serverRequest', (...args) => requests.push(args));
  await engine._pollChildApprovals(entry);
  const reply = calls.find((c) => c.method === 'POST' && c.route === '/permission/per_browser/reply');
  assert.ok(reply, 'the browser permission was answered');
  assert.deepStrictEqual(reply.body, { reply: 'once' });
  assert.equal(calls.some((c) => c.route === '/permission/per_other/reply'), false, 'other permissions keep their normal flow');
  assert.equal(requests.length, 0, 'no tool approval card was emitted');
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

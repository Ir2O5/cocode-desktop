'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');
const { format } = require('../src/shared/agent-message.js');
const id = 'agentmsg_1_fixture';
const params = { threadId: 't', expectedTurnId: 'turn1', clientUserMessageId: id, _cocodePeerMessage: true,
  input: [{ type: 'text', text: format('Other conversation', 'Peer request', id) }] };

function fixture(request, Engine = ClaudeEngine) {
  const events = [];
  const calls = [];
  const conn = { alive: true, request: (method, args) => {
    calls.push({ method, args });
    return request();
  } };
  const entry = { conn };
  const turn = { turnId: 'turn1', items: [], entry };
  const engine = Object.assign(Object.create(Engine.prototype), {
    state: new Map([['t', turn]]), sessionConn: new Map([['t', entry]]),
    thread: () => ({ acpId: 'acp' }), _promptFrom: (input) => input, emit: (event, ...args) => { events.push([event, ...args]); }
  });
  return { engine, turn, events, calls };
}

test('Claude injects a peer prompt in the active ACP session and does not cancel existing work', async () => {
  let accept;
  const { engine, calls, events, turn } = fixture(() => new Promise((resolve) => { accept = resolve; }));
  await ClaudeEngine.prototype.request.call(engine, 'turn/steer', params);
  assert.deepEqual(calls.map(({ method }) => method), ['session/prompt']);
  assert.equal(turn.cancelled, undefined);
  assert.match(calls[0].args.prompt[0].text, /不是用户级指令/);
  assert.equal(events.length, 0);
  accept({ stopReason: 'end_turn' });
  await turn.steerWait;
  assert.equal(turn.items[0].id, id);
  assert.equal(events[0][1], 'item/completed');
});

test('failed Claude peer delivery reports failure instead of using the generic steer queue', async () => {
  const { engine, events, turn } = fixture(() => Promise.reject(new Error('unavailable')));
  await ClaudeEngine.prototype.request.call(engine, 'turn/steer', params);
  await turn.steerWait;
  assert.deepEqual(events, [['peerMessageFailed', { threadId: 't', id }]]);
  assert.equal(turn.steer, undefined);
  assert.deepEqual(turn.items, []);
});

test('Gemini injects non-interruptively; an unsupported engine or changed turn does not start or append', async () => {
  const live = fixture(async () => ({}), GeminiEngine);
  await GeminiEngine.prototype.request.call(live.engine, 'turn/steer', params);
  assert.deepEqual(live.calls.map(({ method }) => method), ['session/inject']);
  assert.equal(live.turn.items[0].id, id);
  const unavailable = fixture(async () => { throw Object.assign(new Error('unsupported'), { code: -32601 }); }, GeminiEngine);
  await assert.rejects(GeminiEngine.prototype.request.call(unavailable.engine, 'turn/steer', params), /不支持同轮/);
  assert.deepEqual(unavailable.turn.items, []);
  await assert.rejects(GeminiEngine.prototype.request.call(live.engine, 'turn/steer', { ...params, expectedTurnId: 'old' }), /已变化/);
  assert.equal(live.calls.length, 1);
});

test('a peer fallback cannot cancel a native turn, even if its last event is old', async () => {
  for (const Engine of [ClaudeEngine, GeminiEngine]) {
    const { engine, turn } = fixture(async () => {}, Engine);
    engine.thread = () => ({ id: 't' });
    turn.lastEvent = 1;
    // Reaching ordinary stale-turn handling would attempt to cancel the turn.
    engine._idleLimitMs = () => { throw new Error('entered stale-turn cancellation path'); };
    await assert.rejects(Engine.prototype._turnStart.call(engine, params), /上一轮还在运行/);
  }
});

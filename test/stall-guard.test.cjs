'use strict';

/*
 * StallGuard 只能杀掉真正安静的 turn。
 * 线上反馈（FB-1112-866F60）：新 turn 刚起步 2 秒就被旧 timer 判成
 * “10 分钟没有任何进展”，把还在正常出 token 的请求打断了（现文案：未回复已自动终止）。
 */

const assert = require('assert');
const { StallGuard } = require('../src/main/stall-guard.cjs');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
}

function makeGuard() {
  const engine = {
    activeTurns: new Map(),
    handlers: {},
    requests: [],
    on(ev, fn) { this.handlers[ev] = fn; },
    request(method, params) { this.requests.push({ method, params }); return Promise.resolve(); },
    notify(method, params) { this.handlers.notification(method, params); },
  };
  const guard = new StallGuard({ engine, getSettings: () => ({ retry: { stallTimeoutSec: 600 } }) });
  return { engine, guard };
}

(async () => {
  await test('a timer armed for an older turn does not stop the new one', async () => {
    const { engine, guard } = makeGuard();
    engine.activeTurns.set('th', 't1');
    engine.notify('turn/started', { threadId: 'th', turn: { id: 't1' } });
    engine.activeTurns.set('th', 't2');
    guard._check('th');
    assert.strictEqual(engine.requests.length, 0);
    assert.ok(!guard.turns.has('th'), 'stale record should be dropped');
  });

  await test('an early timer re-arms instead of interrupting', async () => {
    const { engine, guard } = makeGuard();
    engine.activeTurns.set('th', 't1');
    engine.notify('turn/started', { threadId: 'th', turn: { id: 't1' } });
    guard._check('th');
    assert.strictEqual(engine.requests.length, 0);
    assert.ok(guard.turns.has('th'), 'record should stay armed');
  });

  await test('a genuinely silent turn is interrupted', async () => {
    const { engine, guard } = makeGuard();
    engine.activeTurns.set('th', 't1');
    engine.notify('turn/started', { threadId: 'th', turn: { id: 't1' } });
    guard.turns.get('th').lastAt = Date.now() - 700000;
    guard._check('th');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(engine.requests.length, 1);
    assert.strictEqual(engine.requests[0].method, 'turn/interrupt');
  });

  await test('a running tool keeps the turn alive past the limit', async () => {
    const { engine, guard } = makeGuard();
    engine.activeTurns.set('th', 't1');
    engine.notify('turn/started', { threadId: 'th', turn: { id: 't1' } });
    // app-server puts the id on the item; itemId is not part of item/started.
    engine.notify('item/started', { threadId: 'th', item: { id: 'item_1', type: 'commandExecution', status: 'inProgress' } });
    guard.turns.get('th').lastAt = Date.now() - 700000;
    guard._check('th');
    assert.strictEqual(engine.requests.length, 0);
    assert.ok(guard.turns.has('th'));
    assert.ok(guard.turns.get('th').open.has('item_1'));
  });

  await test('a long-running sub-agent wait is not mistaken for a silent turn', async () => {
    const { engine, guard } = makeGuard();
    engine.activeTurns.set('th', 't1');
    engine.notify('turn/started', { threadId: 'th', turn: { id: 't1' } });
    engine.notify('item/started', { threadId: 'th', item: { id: 'item_wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress' } });
    guard.turns.get('th').lastAt = Date.now() - 700000;
    guard._check('th');
    assert.strictEqual(engine.requests.length, 0);
    assert.ok(guard.turns.get('th').open.has('item_wait'));
  });

  await test('a completed sub-agent wait releases the watchdog again', async () => {
    const { engine, guard } = makeGuard();
    engine.activeTurns.set('th', 't1');
    engine.notify('turn/started', { threadId: 'th', turn: { id: 't1' } });
    engine.notify('item/started', { threadId: 'th', item: { id: 'item_wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress' } });
    engine.notify('item/completed', { threadId: 'th', item: { id: 'item_wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed' } });
    assert.strictEqual(guard.turns.get('th').open.size, 0);
    guard.turns.get('th').lastAt = Date.now() - 700000;
    guard._check('th');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(engine.requests.length, 1);
    assert.strictEqual(engine.requests[0].method, 'turn/interrupt');
  });

  if (failures.length) {
    console.error(`\n${failures.length} failed, ${passed} passed`);
    process.exit(1);
  }
  console.log(`\n${passed} passed`);
})();

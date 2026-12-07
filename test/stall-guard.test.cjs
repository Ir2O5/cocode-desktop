'use strict';

/*
 * StallGuard 只能杀掉真正安静的 turn。
 * 线上反馈（FB-1112-866F60）：新 turn 刚起步 2 秒就被旧 timer 判成
 * “10 分钟没有任何进展”，把还在正常出 token 的请求打断了。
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
    engine.notify('item/started', { threadId: 'th', itemId: 'item_1', item: { type: 'commandExecution' } });
    guard.turns.get('th').lastAt = Date.now() - 700000;
    guard._check('th');
    assert.strictEqual(engine.requests.length, 0);
    assert.ok(guard.turns.has('th'));
  });

  if (failures.length) {
    console.error(`\n${failures.length} failed, ${passed} passed`);
    process.exit(1);
  }
  console.log(`\n${passed} passed`);
})();

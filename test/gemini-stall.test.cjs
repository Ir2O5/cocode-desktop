'use strict';

/*
 * A long Gemini task must not be killed for being quiet.
 *
 * The failure this guards (reported by the user): a turn running a build, a
 * test suite or a long shell command emits no ACP update for the whole run,
 * so the idle watchdog counted tool time as silence and stopped the turn with
 * "Gemini 长时间没有返回任何进展". An approval waiting on the user had the
 * same shape. Both are work in progress, not a dead stream.
 *
 * What must still hold: a turn with nothing running and no approval pending is
 * genuinely dead when it stays silent past the idle limit.
 *
 * Run: node test/gemini-stall.test.cjs
 */

process.env.COCODE_GEMINI_IDLE_MS = '120';

const assert = require('assert');
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
}

function build() {
  const engine = new GeminiEngine({ settings: () => ({}) });
  engine.threads = [{ id: 'th_1', cwd: process.cwd(), model: 'gemini-3-pro', updatedAt: 0 }];
  engine._saveStore = () => {};
  engine._saveTurns = () => {};
  engine._turns = () => [];
  engine._attach = async () => ({ conn: { alive: true, notify() {}, respond() {} }, busy: 0 });
  const events = [];
  engine.on('notification', (method, params) => events.push({ method, params }));
  return { engine, events };
}

function makeState() {
  return {
    entry: { conn: { alive: true, notify() {}, respond() {} }, busy: 1 },
    turnId: 'turn_1', model: 'gemini-3-pro', items: [], open: new Map(), started: new Set(), current: null,
    startedAt: Date.now(), lastEvent: Date.now(), cancelled: false, usage: null, contextUsed: 0, steer: null
  };
}

function stalledTurn(events) {
  const hit = events.find((e) => e.method === 'turn/completed' && e.params.turn && e.params.turn.error);
  return hit ? hit.params.turn.error : null;
}

(async () => {
  process.stdout.write('\ngemini: idle watchdog\n');

  await test('a running command is not a stall, however quiet ACP is', async () => {
    const { engine, events } = build();
    const st = makeState();
    st.open.set('tool:cmd', { type: 'commandExecution', id: 'tool:cmd' });
    engine.state.set('th_1', st);
    engine._armWatchdog('th_1', st);
    await sleep(500);
    assert.strictEqual(engine.state.get('th_1'), st, 'turn must still be running');
    assert.strictEqual(stalledTurn(events), null);
    engine._clearWatchdog('th_1');
  });

  await test('a running MCP or dynamic tool is not a stall', async () => {
    const { engine, events } = build();
    const st = makeState();
    st.open.set('tool:screen', { type: 'mcpToolCall', id: 'tool:screen' });
    st.open.set('tool:other', { type: 'dynamicToolCall', id: 'tool:other' });
    engine.state.set('th_1', st);
    engine._armWatchdog('th_1', st);
    await sleep(500);
    assert.strictEqual(engine.state.get('th_1'), st);
    assert.strictEqual(stalledTurn(events), null);
    engine._clearWatchdog('th_1');
  });

  await test('silent file changes and web fetches are not stalls', async () => {
    for (const type of ['fileChange', 'webSearch']) {
      const { engine, events } = build();
      const st = makeState();
      st.open.set('tool:pending', { type, id: 'tool:pending' });
      engine.state.set('th_1', st);
      engine._armWatchdog('th_1', st);
      await sleep(400);
      assert.strictEqual(engine.state.get('th_1'), st);
      assert.strictEqual(stalledTurn(events), null);
      engine._clearWatchdog('th_1');
    }
  });

  await test('an approval waiting on the user is not a stall', async () => {
    const { engine, events } = build();
    const st = makeState();
    engine.state.set('th_1', st);
    engine.requests.set('acp:gemini:default:7', { threadId: 'th_1', rawId: 7, options: [] });
    engine._armWatchdog('th_1', st);
    await sleep(500);
    assert.strictEqual(engine.state.get('th_1'), st);
    assert.strictEqual(stalledTurn(events), null);
    engine._clearWatchdog('th_1');
  });

  await test('a silent turn with nothing running still ends as stalled', async () => {
    const { engine, events } = build();
    const st = makeState();
    engine.state.set('th_1', st);
    engine._armWatchdog('th_1', st);
    await sleep(600);
    assert.strictEqual(engine.state.has('th_1'), false, 'silent turn must be closed');
    const err = stalledTurn(events);
    assert.ok(err, 'turn/completed with an error must be emitted');
    assert.strictEqual(err.code, 'stalled');
    assert.ok(/长时间没有返回任何进展/.test(err.message));
  });

  process.stdout.write(`\n${passed}/${passed + failures.length} passed\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`\n${f.name}\n${f.err.stack}\n`);
    process.exit(1);
  }
  process.exit(0);
})();

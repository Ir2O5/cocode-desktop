'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');

function setup(turns = []) {
  const engine = new GeminiEngine({});
  const thread = { id: 'thread', acpId: 'session', contextWindow: 100000 };
  engine.threads = [thread];
  engine.acpThread.set(thread.acpId, thread.id);
  engine._turns = () => turns.slice();
  engine._saveTurns = (_, updated) => { turns = updated; };
  engine._saveStore = () => {};
  engine._resetSession = async () => {};
  const events = [];
  engine.on('notification', (method, { tokenUsage }) => {
    if (method === 'thread/tokenUsage/updated') events.push(tokenUsage);
  });
  const start = (id) => engine.state.set(thread.id, {
    turnId: id, items: [{ type: 'agentMessage', text: 'Hello' }], open: new Map(), startedAt: Date.now()
  });
  const update = (used, usage) => engine._onNotification(null, 'session/update', {
    sessionId: thread.acpId, update: { sessionUpdate: 'usage_update', size: 100000, used, _meta: { cocodeUsage: usage } }
  });
  const finish = (usage, status = 'completed') => engine._finishTurn(thread.id, status, null, usage);
  return { engine, thread, events, start, update, finish, turns: () => turns };
}

test('Gemini accumulates real tokens across turns and does not add cached input twice', async () => {
  const { start, update, finish, engine, events, thread } = setup([
    { id: 'old', usage: { input: 2000, output: 100, cacheRead: 1000, total: 2100, lastContext: 2100 } },
    { id: 'old-failed', usage: { input: 0, output: 0, cacheRead: 0, total: 2500, lastContext: 2500 } }
  ]);
  await engine.request('thread/resume', { threadId: thread.id });
  assert.deepEqual(events.at(-1).total, { totalTokens: 2100, inputTokens: 2000, cachedInputTokens: 1000 });
  assert.equal(events.at(-1).last.inputTokens, 2500);
  start('next');
  update(3200);
  assert.equal(events.at(-1).total, undefined, 'old CLI live samples are occupancy, not spend');
  finish({ inputTokens: 5700, outputTokens: 200, cachedReadTokens: 4000, thoughtTokens: 300, totalTokens: 5900 });
  assert.deepEqual(events.at(-1).total, { totalTokens: 8300, inputTokens: 7700, cachedInputTokens: 5000 });
  assert.equal(events.at(-1).last.inputTokens, 3200);
  await engine.request('thread/tokenUsage/refresh', { threadId: thread.id });
  assert.equal(events.at(-1).total.totalTokens, 8300);
});

test('streamed measurements survive transport failure without counting snapshots twice', () => {
  const { start, update, finish, events, turns } = setup();
  start('failed');
  update(300, { inputTokens: 300, outputTokens: 10, cachedReadTokens: 0, thoughtTokens: 20 });
  update(800, { inputTokens: 1050, outputTokens: 40, cachedReadTokens: 400, thoughtTokens: 60 });
  finish(undefined, 'failed');
  assert.deepEqual(events.at(-1).total, { totalTokens: 1150, inputTokens: 1050, cachedInputTokens: 400 });
  assert.equal(turns()[0].usage.total, 1150);
  start('completed');
  const usage = { inputTokens: 1000, outputTokens: 40, cachedReadTokens: 800 };
  update(1040, usage);
  finish(usage);
  assert.deepEqual(events.at(-1).total, { totalTokens: 2190, inputTokens: 2050, cachedInputTokens: 1200 });
});

test('compaction and editing earlier turns do not erase session spend', async () => {
  const { engine, thread, events } = setup([
    { id: 'one', usage: { input: 100, output: 10, cacheRead: 0, lastContext: 100 } }
  ]);
  await engine.request('thread/compact/start', { threadId: thread.id });
  assert.equal(events.at(-1).total.totalTokens, 110);
  await engine.request('thread/revert', { threadId: thread.id, beforeTurnId: 'one' });
  await engine.request('thread/tokenUsage/refresh', { threadId: thread.id });
  assert.equal(events.at(-1).total.totalTokens, 110);
});

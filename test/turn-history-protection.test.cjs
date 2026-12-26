'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-history-guard-'));
process.env.CODEX_AGENT_HOME = home;
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
const pending = require('../src/main/unsaved-turns.cjs');

process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const turnsFile = (engine, id) => path.join(home, 'engines', engine === 'claude' ? 'opencode' : engine, 'turns', `${id}.json`);
let seq = 0;
const nextId = (engine) => `${engine}-guard-${++seq}`;

function watch(engine, id) {
  const out = { done: [], idle: 0, notices: [] };
  engine.on('notification', (method, params) => {
    if (!params || params.threadId !== id) return;
    if (method === 'turn/completed') out.done.push(params);
    if (method === 'thread/status/changed' && params.status?.type === 'idle') out.idle++;
  });
  engine.on('notice', (p) => { if (p?.threadId === id) out.notices.push(p); });
  return out;
}

function finish(engine, id, turnId = 'new') {
  engine.state.set(id, {
    turnId, model: 'test-model', startedAt: Date.now(), open: new Map(), items: [
      { type: 'agentMessage', id: `${turnId}-reply`, text: `reply ${turnId}`, status: 'completed' }
    ]
  });
  engine._finishTurn(id, 'completed');
}

function gemini(id, original, opts = {}) {
  const engine = new GeminiEngine({});
  engine.threads.push({ id, cwd: home });
  if (opts.fresh) engine.freshThreads.add(id);
  if (original != null) {
    const file = turnsFile('gemini', id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, original);
  }
  return engine;
}

const ids = (raw) => JSON.parse(raw).map((t) => t.id);
const valid = (id) => JSON.stringify([{ id, items: [] }]);

test('Gemini normal completion appends once and reports historySaved', () => {
  const id = nextId('gemini');
  const engine = gemini(id, valid('old'));
  const events = watch(engine, id);
  finish(engine, id);
  assert.equal(events.done.length, 1);
  assert.equal(events.done[0].historySaved, true);
  assert.equal(events.idle, 1);
  assert.deepEqual(ids(fs.readFileSync(turnsFile('gemini', id), 'utf8')), ['old', 'new']);
  assert.equal(engine.retryUnsavedHistory(id).remaining, 0);
  assert.deepEqual(Array.from(engine._turns(id), (t) => t.id), ['old', 'new']);
});

for (const [label, bad] of [
  ['truncated JSON', valid('old').slice(0, -1)],
  ['non-array root', '{}']
]) {
  test(`Gemini ${label} keeps original bytes, ends the turn once, and retries without duplicates`, () => {
    const id = nextId('gemini');
    const engine = gemini(id, bad);
    const events = watch(engine, id);
    finish(engine, id);
    assert.equal(fs.readFileSync(turnsFile('gemini', id), 'utf8'), bad);
    assert.equal(events.done.length, 1);
    assert.equal(events.done[0].historySaved, false);
    assert.equal(events.idle, 1);
    assert.equal(events.notices[0].kind, 'history');
    return Promise.resolve().then(async () => {
      const page = await engine._turnPage({ threadId: id, limit: 30 });
      assert.deepEqual(page.data.map((t) => t.id), ['new']);
      fs.writeFileSync(turnsFile('gemini', id), valid('old'));
      assert.deepEqual(engine.retryUnsavedHistory(id), { saved: true, remaining: 0 });
      assert.deepEqual(engine.retryUnsavedHistory(id), { saved: true, remaining: 0 });
      assert.deepEqual(ids(fs.readFileSync(turnsFile('gemini', id), 'utf8')), ['old', 'new']);
      const restarted = new GeminiEngine({});
      assert.deepEqual(restarted._turns(id).map((t) => t.id), ['old', 'new']);
      assert.equal(restarted.unsavedTurns.has(id), false);
    });
  });
}

test('Gemini write failure still closes once, preserves the original, and retries exactly once', async () => {
  const id = nextId('gemini');
  const original = valid('old');
  const engine = gemini(id, original);
  const events = watch(engine, id);
  const save = engine._saveTurns;
  engine._saveTurns = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  finish(engine, id);
  assert.equal(fs.readFileSync(turnsFile('gemini', id), 'utf8'), original);
  assert.equal(events.done.length, 1);
  assert.equal(events.done[0].historySaved, false);
  assert.equal(events.idle, 1);
  assert.equal(engine.unsavedTurns.get(id).length, 1);
  engine._saveTurns = save;
  assert.deepEqual(engine.retryUnsavedHistory(id), { saved: true, remaining: 0 });
  assert.deepEqual(engine.retryUnsavedHistory(id), { saved: true, remaining: 0 });
  assert.deepEqual(ids(fs.readFileSync(turnsFile('gemini', id), 'utf8')), ['old', 'new']);
  assert.equal(engine.unsavedTurns.has(id), false);
});

test('Gemini index failure keeps the saved body and still reports completion once', () => {
  const id = nextId('gemini');
  const engine = gemini(id, valid('old'));
  const events = watch(engine, id);
  engine._saveStore = () => { throw Object.assign(new Error('index full'), { code: 'ENOSPC' }); };
  finish(engine, id);
  assert.deepEqual(ids(fs.readFileSync(turnsFile('gemini', id), 'utf8')), ['old', 'new']);
  assert.equal(events.done.length, 1);
  assert.equal(events.done[0].historySaved, true);
  assert.equal(events.done[0].indexSaved, false);
  assert.equal(events.idle, 1);
  assert.equal(events.notices[0].kind, 'history-index');
  assert.equal(engine.unsavedTurns.has(id), false);
});

test('Gemini missing file after a confirmed write is not recreated from an empty history', () => {
  const id = nextId('gemini');
  const engine = gemini(id, null, { fresh: true });
  const events = watch(engine, id);
  const file = turnsFile('gemini', id);
  finish(engine, id, 'first');
  assert.deepEqual(ids(fs.readFileSync(file, 'utf8')), ['first']);
  fs.rmSync(file, { force: true });
  finish(engine, id, 'second');
  assert.equal(fs.existsSync(file), false);
  assert.equal(events.done.length, 2);
  assert.equal(events.done[1].historySaved, false);
  assert.equal(events.idle, 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, valid('first'));
  assert.equal(engine.retryUnsavedHistory(id).saved, true);
  assert.deepEqual(ids(fs.readFileSync(file, 'utf8')), ['first', 'second']);
});

test('Gemini pending turns survive a restart and only become durable after recovery', async () => {
  const id = nextId('gemini');
  const engine = gemini(id, valid('old').slice(0, -1));
  finish(engine, id);
  assert.ok(fs.existsSync(pending.pendingFile(path.join(home, 'engines', 'gemini', 'turns'), id)));
  const restarted = new GeminiEngine({});
  assert.equal(restarted.unsavedTurns.get(id)?.[0].id, 'new');
  const page = await restarted._turnPage({ threadId: id, limit: 30 });
  assert.equal(page.unsaved, true);
  assert.deepEqual(page.data.map((t) => t.id), ['new']);
  fs.writeFileSync(turnsFile('gemini', id), valid('old'));
  assert.equal(restarted.retryUnsavedHistory(id).saved, true);
  assert.deepEqual(ids(fs.readFileSync(turnsFile('gemini', id), 'utf8')), ['old', 'new']);
  assert.equal(fs.existsSync(pending.pendingFile(path.join(home, 'engines', 'gemini', 'turns'), id)), false);
});

test('Claude keeps corrupt history untouched, reports failure, and retries without duplicates', () => {
  const id = nextId('claude');
  const file = turnsFile('claude', id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bad = valid('old').slice(0, -1);
  fs.writeFileSync(file, bad);
  const engine = new ClaudeEngine({});
  engine._usageFor = () => null;
  engine.threads.push({ id, cwd: home });
  const events = watch(engine, id);
  engine.state.set(id, { turnId: 'new', startedAt: Date.now(), open: new Map(), items: [{ type: 'agentMessage', id: 'r', text: 'reply' }] });
  engine._finishTurn(id, 'completed');
  assert.equal(fs.readFileSync(file, 'utf8'), bad);
  assert.equal(events.done.length, 1);
  assert.equal(events.done[0].historySaved, false);
  assert.equal(events.idle, 1);
  assert.equal(events.notices[0].kind, 'history');
  fs.writeFileSync(file, valid('old'));
  assert.equal(engine.retryUnsavedHistory(id).saved, true);
  assert.equal(engine.retryUnsavedHistory(id).remaining, 0);
  assert.deepEqual(ids(fs.readFileSync(file, 'utf8')), ['old', 'new']);
  const restarted = new ClaudeEngine({});
  assert.deepEqual(restarted._turns(id).map((t) => t.id), ['old', 'new']);
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
async function until(check, label) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('Gemini background writer confirms only after durable and serializes queued appends', async () => {
  const id = nextId('gemini');
  const engine = gemini(id, valid('old'));
  engine.closePersistence();
  engine._writer = new (require('../src/main/turn-writer.cjs').TurnWriter)();
  const events = watch(engine, id);
  finish(engine, id, 'a');
  finish(engine, id, 'b');
  assert.equal(events.done.length, 0, 'completion waits for the durable write receipt');
  await until(() => events.done.length === 2, 'two background completions');
  assert.deepEqual(events.done.map((e) => e.historySaved), [true, true]);
  assert.equal(events.idle, 2);
  assert.deepEqual(ids(fs.readFileSync(turnsFile('gemini', id), 'utf8')), ['old', 'a', 'b']);
  assert.equal(engine.unsavedTurns.has(id), false);
  await engine.closePersistence();
});

test('Gemini background writer preserves corrupt history and reports one failed completion', async () => {
  const id = nextId('gemini');
  const bad = valid('old').slice(0, -1);
  const engine = gemini(id, bad);
  engine.closePersistence();
  engine._writer = new (require('../src/main/turn-writer.cjs').TurnWriter)();
  const events = watch(engine, id);
  finish(engine, id, 'a');
  await until(() => events.done.length === 1, 'failed background completion');
  assert.equal(events.done[0].historySaved, false);
  assert.equal(events.idle, 1);
  assert.equal(fs.readFileSync(turnsFile('gemini', id), 'utf8'), bad);
  assert.equal(engine.unsavedTurns.get(id)?.[0]?.id, 'a');
  await engine.closePersistence();
});

test('Claude background writer defers completion until durable and serializes appends', async () => {
  const id = nextId('claude');
  const file = turnsFile('claude', id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, valid('old'));
  const engine = new ClaudeEngine({ backgroundPersistence: true });
  engine._usageFor = () => null;
  engine.threads.push({ id, cwd: home });
  const events = watch(engine, id);
  for (const turnId of ['a', 'b']) {
    engine.state.set(id, { turnId, startedAt: Date.now(), open: new Map(), items: [{ type: 'agentMessage', id: `${turnId}-r`, text: `reply ${turnId}` }] });
    engine._finishTurn(id, 'completed');
  }
  assert.equal(events.done.length, 0, 'completion must wait for the durable receipt');
  await until(() => events.done.length === 2, 'two Claude background completions');
  assert.deepEqual(events.done.map((e) => e.historySaved), [true, true]);
  assert.equal(events.idle, 2);
  assert.deepEqual(ids(fs.readFileSync(file, 'utf8')), ['old', 'a', 'b']);
  assert.equal(engine.unsavedTurns.has(id), false);
  await engine.closePersistence();
});

test('Gemini background writer uses the receipt usage without reading the full history on the main thread', async () => {
  const id = nextId('gemini');
  const file = turnsFile('gemini', id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([{
    id: 'old', items: [], usage: { input: 2000, output: 100, cacheRead: 1000, total: 2100, lastContext: 2100 }
  }]));
  const engine = new GeminiEngine({ backgroundPersistence: true });
  try {
    engine.threads.push({ id, cwd: home });
    engine._saveStore = () => {};
    const events = watch(engine, id);
    const usageEvents = [];
    engine.on('notification', (method, params) => {
      if (params?.threadId === id && method === 'thread/tokenUsage/updated') usageEvents.push(params.tokenUsage);
    });
    engine.state.set(id, {
      turnId: 'new', startedAt: Date.now(), open: new Map(), contextUsed: 3200,
      items: [{ type: 'agentMessage', text: 'reply', status: 'completed' }]
    });
    engine._turns = () => { throw new Error('the main thread must not read the whole transcript'); };
    engine._finishTurn(id, 'completed', null, { inputTokens: 5700, outputTokens: 200, cachedReadTokens: 4000, thoughtTokens: 300, totalTokens: 5900 });
    await until(() => events.done.length === 1, 'Gemini usage receipt');
    assert.equal(events.done[0].historySaved, true);
    const last = usageEvents.at(-1);
    assert.deepEqual(JSON.parse(JSON.stringify(last.total)), { totalTokens: 8300, inputTokens: 7700, cachedInputTokens: 5000 });
    assert.equal(last.cacheReported, true);
    assert.equal(last.last.inputTokens, 3200);
    assert.equal(engine.thread(id).usageTotal.totalTokens, 8300);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map((t) => t.id), ['old', 'new']);
  } finally {
    await engine.closePersistence();
  }
});

test('reopening a new conversation before its first reply allows the first history write', () => {
  for (const kind of ['gemini', 'claude']) {
    const id = nextId(kind);
    const engine = kind === 'gemini' ? new GeminiEngine({}) : new ClaudeEngine({});
    engine.threads.push({ id, cwd: home, preview: 'typed before the app closed', createdAt: 1, updatedAt: 1 });
    if (kind === 'claude') engine._usageFor = () => null;
    const events = watch(engine, id);
    finish(engine, id, 'first');
    assert.equal(events.done.length, 1, kind);
    assert.equal(events.done[0].historySaved, true, kind);
    assert.deepEqual(ids(fs.readFileSync(turnsFile(kind, id), 'utf8')), ['first'], kind);
  }
});

test('Gemini background compaction records its compact turn through the worker', async () => {
  const id = nextId('gemini');
  const file = turnsFile('gemini', id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, valid('old'));
  const engine = new GeminiEngine({ backgroundPersistence: true });
  try {
    engine.threads.push({ id, cwd: home, mode: 'default' });
    engine._resetSession = async () => {};
    const events = watch(engine, id);
    await engine._compact({ threadId: id });
    assert.equal(events.done.length, 1);
    assert.equal(events.done[0].historySaved, true);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(disk.map((t) => t.id)[0], 'old');
    assert.equal(disk.length, 2);
    assert.equal(disk[1].status, 'completed');
    assert.deepEqual(disk[1].geminiFork, { after: null, digest: true });
  } finally {
    await engine.closePersistence();
  }
});

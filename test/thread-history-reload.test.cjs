'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { appSource, fnBody } = require('./renderer-source.cjs');
const source = appSource();
const makeTurn = (id) => ({ id: String(id), status: 'completed', items: [] });
const range = (low, high) => Array.from({ length: high - low + 1 }, (_, i) => makeTurn(low + i));
const ids = (view) => Array.from(view.turns, (t) => t.id);
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(rpc, { origins = {}, outputs = {}, resume, resumeTimeoutMs = 20000 } = {}) {
  const view = { id: 'study', meta: {}, turns: [], approvals: new Map() };
  const S = { activeThreadId: view.id, views: new Map([[view.id, view]]), runningThreads: new Set() };
  const paints = [];
  const context = vm.createContext({
    S, DOMException, setTimeout, clearTimeout, tr: (s) => s,
    RESUME_TIMEOUT_MS: resumeTimeoutMs, HISTORY_TIMEOUT_MS: 10000,
    api: { rpc, outputs: { load: async (id) => outputs[id] || [] } },
    resumeThreadSession: resume || (async (id) => ({ thread: { id } })),
    handoffOriginOf: (id) => origins[id] || null,
    knownModelId: (m) => m, findThreadMeta: () => null, storedUsage: () => null, attachInherited: async () => {},
    pluginNotification() {}, scheduleTurnRender() {},
    renderHooks: {}, $: () => ({ scrollTop: 0, scrollHeight: 100 }),
    window: { ThreadRender: { renderAll: (v) => paints.push(v.id) } },
  });
  vm.runInContext(require('node:fs').readFileSync(require.resolve('../src/renderer/features/outputs.js'), 'utf8'), context);
  vm.runInContext('const { attachOutputs } = window.Features.outputs({ S });', context);
  for (const name of ['withTimeout', 'newView', 'normalizeTurn', 'mergeHistoryTurns', 'loadThread', 'loadOlderTurns',
    'loadHandoffOutputs', 'onNotification', 'ensureTurn', 'upsertItem']) {
    const body = fnBody(source, name);
    if (body) vm.runInContext(`${source.includes(`async function ${name}(`) ? 'async ' : ''}${body}\n}`, context);
  }
  return { context, view, paints, S };
}

test('resuming a 65-turn study thread keeps the latest lesson at the bottom', async () => {
  const recent = range(36, 65);
  const older = range(6, 35);
  const { context, view } = setup(async (_, { cursor }) => cursor
    ? { data: older.slice().reverse(), nextCursor: 'earliest' }
    : { data: recent.slice().reverse(), nextCursor: 'older' });
  view.turns = range(1, 65);
  await context.loadThread(view.id);
  assert.deepEqual(ids(view), ids({ turns: range(1, 65) }));
  await context.loadOlderTurns();
  assert.deepEqual(ids(view), ids({ turns: range(1, 65) }), 'overlapping pages do not duplicate messages');
});

test('a delayed older page cannot paint a different conversation', async () => {
  let reply;
  const { context, view, paints, S } = setup(() => new Promise((resolve) => { reply = resolve; }));
  view.turns = [makeTurn('today')];
  view.turnsCursor = 'older';
  const pending = context.loadOlderTurns();
  S.activeThreadId = 'other';
  reply({ data: [makeTurn('yesterday')], nextCursor: null });
  await pending;
  assert.deepEqual(paints, []);
});

test('a stuck engine resume shows the saved history instead of loading forever', async () => {
  let release;
  const never = new Promise((resolve) => { release = resolve; });
  const { context, view } = setup(async () => ({ data: [makeTurn('saved')], nextCursor: null }), {
    resume: () => never,
    resumeTimeoutMs: 30
  });
  const outcome = await Promise.race([
    context.loadThread(view.id).then(() => 'loaded'),
    new Promise((resolve) => setTimeout(() => resolve('stuck'), 1000))
  ]);
  assert.equal(outcome, 'loaded', 'loadThread gives up waiting for the engine');
  assert.equal(view.historyOnly, true);
  assert.equal(view.resumed, false);
  assert.deepEqual(ids(view), ['saved'], 'the saved turns are still shown');
  release({ thread: { id: view.id } });
});

test('reopening a model handoff shows ancestor files without reassigning file ownership', async () => {
  const old = { path: '/project/deck.pptx', turnId: 'first', mtimeMs: 1 };
  const revised = { ...old, turnId: 'new', mtimeMs: 3 };
  const notes = { path: '/project/notes.md', turnId: 'previous', mtimeMs: 2 };
  const { context, view } = setup(async () => ({ data: [makeTurn('new')], nextCursor: null }), {
    origins: { study: 'previous', previous: 'first' },
    outputs: { study: [revised], previous: [notes], first: [old] }
  });
  context.attachInherited = async (v) => v.turns.unshift(
    { ...makeTurn('first'), _inherited: true }, { ...makeTurn('previous'), _inherited: true }
  );
  await context.loadThread(view.id);
  assert.deepEqual(Array.from(view.displayOutputs), [revised, notes]);
  assert.deepEqual(Array.from(view.turns[0].outputs), [old]);
  assert.deepEqual(Array.from(view.turns[1].outputs), [notes]);
  assert.deepEqual(view.outputs, [revised]);
});

test('cold open and send share one load; live events survive resume and a stale reply snapshot', async () => {
  const resume = deferred(), snapshot = deferred(), reading = deferred();
  let resumes = 0, reads = 0;
  const { context, S } = setup(() => { reads++; reading.resolve(); return snapshot.promise; });
  context.resumeThreadSession = () => { resumes++; return resume.promise; };
  const opening = context.loadThread('cold');
  const sending = context.loadThread('cold');
  const item = (turnId, id, text) => context.onNotification('item/completed', {
    threadId: 'cold', turnId, item: { id, type: 'agentMessage', text }
  });
  item('60', 'reply', 'complete response');
  resume.resolve({ thread: { id: 'cold' } });
  await reading.promise;
  item('61', 'later', 'next lesson');
  snapshot.resolve({ data: [{ ...makeTurn(60), status: 'inProgress', items: [
    { type: 'userMessage', id: 'question' }, { type: 'agentMessage', id: 'reply', text: 'complete' }
  ] }, makeTurn(59)], nextCursor: 'older' });
  const [view, second] = await Promise.all([opening, sending]);
  assert.equal(view, second);
  assert.equal(view, S.views.get('cold'));
  assert.deepEqual([resumes, reads], [1, 1]);
  assert.deepEqual(ids(view), ['59', '60', '61']);
  assert.deepEqual(Array.from(view.turns[1].items, (i) => i.id), ['question', 'reply']);
  assert.equal(view.turns[1].items[1].text, 'complete response');
});

test('backfill after a disjoint refresh goes in the gap, not before the oldest cached lesson', async () => {
  const { context, view } = setup(async (_, { cursor }) => cursor
    ? { data: range(11, 40).reverse(), nextCursor: 'first' }
    : { data: range(41, 70).reverse(), nextCursor: 'gap' });
  view.turns = [{ ...makeTurn('origin'), _inherited: true }, ...range(1, 10)];
  await context.loadThread(view.id);
  await context.loadOlderTurns();
  assert.deepEqual(ids(view), ['origin', ...ids({ turns: range(1, 70) })]);
});

test('concurrent pagination shares a cursor and a fresh head invalidates stale page results', async () => {
  const older = deferred();
  let olderCalls = 0;
  const { context, view, paints } = setup(async (_, { cursor }) => {
    if (cursor) { olderCalls++; return older.promise; }
    return { data: [makeTurn(100)], nextCursor: 'new-cursor' };
  });
  view.turnsCursor = 'old-cursor';
  const a = context.loadOlderTurns(), b = context.loadOlderTurns();
  await context.loadThread(view.id);
  older.resolve({ data: [makeTurn('stale')], nextCursor: null });
  await Promise.all([a, b]);
  assert.equal(olderCalls, 1);
  assert.deepEqual(ids(view), ['100']);
  assert.equal(view.turnsCursor, 'new-cursor');
  assert.deepEqual(paints, []);
});

test('a superseded resume cannot overwrite or unregister the replacement view', async () => {
  const stale = deferred(), reading = deferred();
  const { context, view, S } = setup(() => { reading.resolve(); return stale.promise; });
  const old = context.loadThread(view.id);
  await reading.promise;
  const replacement = { ...view, turns: [makeTurn('replacement')], historyLoad: null };
  S.views.set(view.id, replacement);
  stale.resolve({ data: [makeTurn('wrong')], nextCursor: null });
  await assert.rejects(old, { name: 'AbortError' });
  assert.equal(S.views.get(view.id), replacement);
  assert.deepEqual(ids(replacement), ['replacement']);
});

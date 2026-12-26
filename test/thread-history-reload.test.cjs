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
    takeover: { owns: () => false, turnStarted() {}, turnEnded() {} },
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

function navigation(rpc, options) {
  const state = setup(rpc, options);
  const { context, S, view } = state;
  view.loaded = view.resumed = true;
  view.cwd = '/project';
  S.doneThreads = new Set();
  const noop = () => {};
  Object.assign(context, {
    closeCompactSidebar: noop, saveDraft: noop, hideSlashMenu: noop, restoreDraft: noop,
    announceActiveThread: noop, cancelUnload: noop, scheduleUnload: noop, syncModelToThread: noop,
    pinThreadPermission: noop, highlightSidebarRow: () => true, renderHeader: noop,
    updateComposerState: noop, renderQueue: noop, loadPeerInbox: noop, refreshPendingSwitch: noop,
    restoreTurnErrors: noop, renderContextRing: noop,
    refreshAllThreadLists: () => assert.fail('child navigation should not scan projects')
  });
  Object.assign(context.window, {
    Settings: { close: noop }, Automations: { close: noop }, Panel: { follow: noop },
    UI: { motionReduced: () => true }
  });
  for (const name of ['openThread', 'openThreadAnywhere']) vm.runInContext(`async ${fnBody(source, name)}\n}`, context);
  return state;
}

test('child history paints before resume and a cached round trip needs no sidebar refresh or second read', async () => {
  const started = deferred(), resume = deferred();
  const calls = [];
  const { context, S, paints } = navigation(async (method, params) => {
    calls.push([method, params.threadId]);
    return { data: [makeTurn('result')] };
  }, { resume: () => { started.resolve(); return resume.promise; } });
  const open = () => context.openThreadAnywhere('child', { parentThreadId: 'study' });
  const opening = open();
  assert.equal(S.activeThreadId, 'child');
  await started.promise;
  const child = S.views.get('child');
  assert.equal(child.meta.parentThreadId, 'study');
  assert.equal(child.cwd, '/project');
  assert.deepEqual(ids(child), ['result']);
  assert.deepEqual(paints, ['child']);
  resume.resolve({ thread: { id: 'child', parentThreadId: 'study', cwd: '/worktree', model: 'small' } });
  await opening;
  assert.equal(child.cwd, '/worktree');
  assert.equal(child.meta.model, 'small');
  assert.deepEqual(paints, ['child'], 'resume must not replace the rows under the reader');
  await context.openThreadAnywhere('study');
  await open();
  assert.deepEqual(paints, ['child', 'study', 'child']);
  assert.deepEqual(calls, [['thread/turns/list', 'child']]);
});

test('returning to the parent before child history arrives prevents a late preview', async () => {
  const page = deferred();
  const { context, paints, S } = navigation(() => page.promise);
  const opening = context.openThreadAnywhere('child', { parentThreadId: 'study' });
  await context.openThreadAnywhere('study');
  page.resolve({ data: [makeTurn('result')] });
  await opening;
  assert.equal(S.activeThreadId, 'study');
  assert.deepEqual(paints, ['study']);
});

test('a paging click in a child preview survives a pending resume', async () => {
  const started = deferred(), resume = deferred();
  const { context, S } = navigation(async (_, { cursor }) => cursor
    ? { data: [makeTurn('older')] }
    : { data: [makeTurn('latest')], nextCursor: 'previous' },
  { resume: () => { started.resolve(); return resume.promise; } });
  const opening = context.openThreadAnywhere('child', { parentThreadId: 'study' });
  await started.promise;
  const paging = context.loadOlderTurns();
  resume.resolve({ thread: { id: 'child', parentThreadId: 'study' } });
  await Promise.all([opening, paging]);
  assert.deepEqual(ids(S.views.get('child')), ['older', 'latest']);
});

test('unlisted notification targets still refresh project lists', async () => {
  const { context } = navigation(async () => ({ data: [makeTurn('result')] }));
  let refreshed = 0;
  context.refreshAllThreadLists = async () => { refreshed++; };
  await context.openThreadAnywhere('elsewhere');
  assert.equal(refreshed, 1);
});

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

function reconnectSetup(options) {
  const state = setup(() => { throw new Error('cached history must not be fetched again'); }, options);
  const { S, view, context } = state;
  Object.assign(S, { booted: true, readyWaiters: [], engineGeneration: 1 });
  Object.assign(view, { loaded: true, resumed: true, turns: [makeTurn('saved')] });
  Object.assign(context, {
    refreshAuth: async () => {}, refreshAllThreadLists: async () => {}, loadSkillSuggestions() {},
    updateComposerState() {}, openThread: () => assert.fail('a reconnect cannot navigate'),
    toast: (text) => assert.fail(text)
  });
  vm.runInContext(`async ${fnBody(source, 'onEngineReady')}\n}`, context);
  return state;
}

test('a reconnect and a send share a quiet resume without replacing the visible transcript', async () => {
  const started = deferred(), pending = deferred();
  let count = 0;
  const { S, context, view, paints } = reconnectSetup({
    resume: () => { count++; started.resolve(); return pending.promise; }
  });
  const rows = view.turns;
  const reconnect = context.onEngineReady();
  await started.promise;
  const send = context.loadThread(view.id);
  pending.resolve({ thread: { id: view.id } });
  await Promise.all([reconnect, send]);
  assert.equal(count, 1);
  assert.equal(S.activeThreadId, view.id);
  assert.equal(view.turns, rows);
  assert.equal(view.resumed, true);
  assert.deepEqual(paints, []);
});

test('a delayed reconnect leaves the new selection, native engines and pending first messages alone', async () => {
  for (const mode of ['switch', 'claude', 'gemini', 'pending']) {
    let count = 0;
    const { S, context, view, paints } = reconnectSetup({ resume: async () => { count++; } });
    S.runningThreads.add(view.id);
    if (mode === 'switch') context.refreshAuth = async () => { S.activeThreadId = 'other'; };
    else if (mode === 'pending') view.turns.push({ id: 'first', status: 'inProgress', _placeholder: true });
    else view.meta.engine = mode;
    await context.onEngineReady();
    assert.equal(count, 0);
    assert.deepEqual(paints, []);
    assert.equal(S.activeThreadId, mode === 'switch' ? 'other' : view.id);
    if (mode !== 'switch') assert.ok(S.runningThreads.has(view.id));
  }
});

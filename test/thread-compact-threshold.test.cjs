'use strict';

/*
 * 「本对话压缩阈值」: a per-conversation compaction point that is sent to codex
 * on load, enforced by CoCode between turns when it is below the engine's
 * point, and never hidden — the point in force is what the popover shows.
 *
 * Run: node test/thread-compact-threshold.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../src/renderer/features/context-ring.js'), 'utf-8');

function load(store = {}) {
  const rpcs = [];
  const toasts = [];
  const window = { UI: { formatTokens: (n) => `${Math.round(n / 1000)}K` } };
  const ctx = {
    window,
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    console
  };
  vm.runInNewContext(src, ctx);
  const S = { settings: { autoCompactPercent: 80, contextWindow: 1000000 }, views: new Map(), learnedWindows: {}, knownWindows: {}, activeThreadId: 't1' };
  const api = { rpc: async (m, p) => { rpcs.push([m, p]); return {}; } };
  const tr = (s, a) => String(s).replace(/\{(\d)\}/g, (_, i) => a[i]);
  const ring = window.Features.contextRing({ S, api, $: () => null, h: () => ({}), popover: () => null, toast: (m) => toasts.push(m), tr, isRunning: () => false });
  return { ring, S, rpcs, toasts, store };
}

const view = (id, used, engine) => ({ id, meta: { model: 'Deepseek-v4.1-flash', engine }, tokenUsage: { last: { inputTokens: used, totalTokens: used } }, turns: [] });

const tests = [];
const test = (n, f) => tests.push([n, f]);

test('without an override the conversation follows the global setting and nothing extra happens', () => {
  const { ring, S, rpcs } = load();
  S.views.set('t1', view('t1', 900000));
  assert.strictEqual(ring.threadConfig('Deepseek-v4.1-flash', 't1').model_auto_compact_token_limit, Math.round(950000 * 0.8));
  assert.strictEqual(ring.afterTurn('t1'), false);
  assert.strictEqual(rpcs.length, 0);
});

test('a lower threshold compacts the open conversation between turns, once, and announces it', () => {
  const { ring, S, rpcs, toasts } = load();
  ring.threadConfig('Deepseek-v4.1-flash', 't1'); // loaded at the global 80%
  ring.setThreadPercent('t1', 40);
  S.views.set('t1', view('t1', 300000));
  assert.strictEqual(ring.afterTurn('t1'), false, 'below 40% (380K): nothing');
  S.views.get('t1').tokenUsage = { last: { inputTokens: 390000, totalTokens: 390000 } };
  assert.strictEqual(ring.afterTurn('t1'), true);
  assert.strictEqual(rpcs[0][0], 'thread/compact/start');
  assert.strictEqual(rpcs[0][1].threadId, 't1');
  assert.match(toasts[0], /40%/);
  assert.strictEqual(ring.afterTurn('t1'), false, 'still over right after compacting: no loop');
  assert.strictEqual(rpcs.length, 1);
});

test('the override is sent to codex when the conversation is loaded', () => {
  const { ring } = load();
  ring.setThreadPercent('t2', 90);
  assert.strictEqual(ring.threadConfig('Deepseek-v4.1-flash', 't2').model_auto_compact_token_limit, Math.round(950000 * 0.9));
  assert.strictEqual(ring.threadConfig('Deepseek-v4.1-flash').model_auto_compact_token_limit, Math.round(950000 * 0.8), 'a new conversation uses the global value');
});

test('native engines: a lower threshold is enforced by CoCode too', () => {
  const { ring, S, rpcs } = load();
  ring.setThreadPercent('t3', 50);
  S.views.set('t3', view('t3', 500000, 'claude'));
  assert.strictEqual(ring.afterTurn('t3'), true);
  assert.strictEqual(rpcs[0][0], 'thread/compact/start');
});

test('the setting persists and can be cleared', () => {
  const { ring, store } = load();
  ring.setThreadPercent('t4', 60);
  assert.strictEqual(JSON.parse(store['cocode:ctx-threshold']).t4, 60);
  assert.strictEqual(ring.threadPercent('t4'), 60);
  ring.setThreadPercent('t4', null);
  assert.strictEqual(ring.threadPercent('t4'), null);
});

test('interrupted and failed turns preserve the last reading against partial usage, including after reload', () => {
  for (const status of ['interrupted', 'failed']) {
    const { ring, store } = load();
    ring.mergeUsage('t1', { last: { inputTokens: 500000 } });
    ring.startUsageTurn('t1');
    assert.strictEqual(ring.mergeUsage('t1', { last: { inputTokens: 2000 } }).last.inputTokens, 500000);
    assert.strictEqual(ring.finishUsageTurn('t1', status).last.inputTokens, 500000);
    const reopened = load(store).ring;
    assert.strictEqual(reopened.mergeUsage('t1', { last: { inputTokens: 2000 } }).last.inputTokens, 500000);
    assert.strictEqual(reopened.storedUsage('t1').interrupted, true);
  }
});

test('a successful next turn accepts a lower real measurement', () => {
  const { ring } = load();
  ring.mergeUsage('t1', { last: { inputTokens: 500000 } });
  ring.startUsageTurn('t1');
  ring.mergeUsage('t1', { last: { inputTokens: 2000 } });
  ring.finishUsageTurn('t1', 'failed');
  ring.startUsageTurn('t1');
  ring.mergeUsage('t1', { last: { inputTokens: 3000 } });
  assert.strictEqual(ring.finishUsageTurn('t1', 'completed').last.inputTokens, 3000);
  assert.strictEqual(ring.storedUsage('t1').interrupted, false);
});

test('actual compaction accepts lower usage before or after its completion event', () => {
  for (const before of [true, false]) {
    const { ring } = load();
    ring.mergeUsage('t1', { last: { inputTokens: 500000 } });
    ring.startUsageTurn('t1');
    if (before) ring.mergeUsage('t1', { last: { inputTokens: 2000 } });
    ring.finishUsageTurn('t1', 'completed', true);
    if (!before) ring.mergeUsage('t1', { last: { inputTokens: 2000 } });
    assert.strictEqual(ring.storedUsage('t1').last.inputTokens, 2000);
  }
});

test('ordinary changes and zero samples keep their existing behavior', () => {
  const { ring } = load();
  ring.mergeUsage('t1', { last: { inputTokens: 500000 } });
  ring.startUsageTurn('t1');
  assert.strictEqual(ring.mergeUsage('t1', { last: { inputTokens: 400000 } }).last.inputTokens, 400000);
  assert.strictEqual(ring.mergeUsage('t1', { last: { inputTokens: 0 } }).last.inputTokens, 400000);
  ring.finishUsageTurn('t1', 'completed');
  assert.strictEqual(ring.mergeUsage('t1', { last: { inputTokens: 2000 } }).last.inputTokens, 2000);
});

test('app.js: resume carries the thread id, queued work waits for the compaction', () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf-8');
  assert.ok(/config: threadConfig\(threadModel, threadId\)/.test(app));
  assert.ok(/const compacting = params\.turn\.status === 'completed' && afterTurn\(threadId\)/.test(app));
  assert.ok(/!compacting && \(S\.queues\.get\(threadId\)/.test(app));
});

test('DeepSeek long-context hint: only when the point in force is past the cliff', () => {
  const { ring } = load();
  // 1M window -> 950K usable; 80% = 760K, past the 350K cliff.
  const early = ring.longContextHint('Deepseek-v4.1-flash', 20000, 760000);
  assert.match(early, /偏高/);
  assert.match(early, /死循环和复读/);
  assert.match(early, /调到 30%/, '30% of 950K = 285K is the highest preset under 350K');
  assert.match(ring.longContextHint('Deepseek-v4.1-flash', 360000, 760000), /CoCode 不会自动压缩/, 'past the cliff: the existing warning');
  assert.strictEqual(ring.longContextHint('Deepseek-v4.1-flash', 20000, 285000), '', 'a low point needs no hint');
  assert.strictEqual(ring.longContextHint('GLM-5', 20000, 760000), '', 'other models get no hint');
});

let failed = 0;
for (const [n, f] of tests) {
  try { f(); console.log(`  ok   ${n}`); } catch (err) { failed++; console.log(`  FAIL ${n}\n       ${err.stack.split('\n').slice(0, 3).join('\n       ')}`); }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

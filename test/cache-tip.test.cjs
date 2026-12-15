'use strict';

/*
 * Cache-expiry hint before a turn.
 *
 * Verifies that:
 * 1. Each channel uses its configured warning window;
 * 2. A short idle gap stays quiet, a stale one shows the divider;
 * 3. Tiny conversations stay quiet even when stale;
 * 4. Compaction and inherited handoff turns are not treated as cache warmers;
 * 5. The hint survives a reload through localStorage.
 *
 * Run: node test/cache-tip.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'src/renderer/cache-tip.js'), 'utf-8');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
  }
}

function load(shared, globals = {}) {
  const store = shared || new Map();
  const context = {
    console,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    }
  };
  context.window = context;
  context.I18N = { t: (text, params) => String(text).replace(/\{(\d+)\}/g, (m, i) => String((params || [])[i] ?? m)) };
  context.UI = { h: (tag, attrs, ...children) => ({ tag, attrs, children, classList: { add() {} } }), icon: () => '' };
  Object.assign(context, globals);
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { CacheTip: context.CacheTip, store };
}

const now = Date.UTC(2026, 11, 8, 4, 0, 0);
const sec = (msAgo) => (now - msAgo) / 1000;

function viewWith(turns) {
  return { id: 'thr_1', turns };
}

const turn = (over = {}) => ({ id: 'turn_1', status: 'completed', startedAt: sec(0), completedAt: sec(0), usage: { input: 50000 }, ...over });

function idleFixture() {
  let time = now, id = 0;
  const timers = new Map();
  const { CacheTip } = load(null, {
    Date: { now: () => time },
    setTimeout: (fn, ms) => { assert.ok(ms > 0); timers.set(++id, { at: time + ms, fn }); return id; },
    clearTimeout: (key) => timers.delete(key)
  });
  const root = { lastElementChild: null, writes: 0, appendChild(node) {
    this.writes++;
    this.lastElementChild = node;
    node.remove = () => { if (this.lastElementChild === node) this.lastElementChild = null; };
  } };
  const target = { view: viewWith([turn()]), model: 'claude', settings: {} };
  const fixture = { target, root, timers, CacheTip, active: target,
    tick(ms) {
      time += ms;
      for (const [key, pending] of [...timers]) {
        if (pending.at <= time && timers.delete(key)) pending.fn();
      }
    }
  };
  fixture.refresh = CacheTip.watchIdle(root, () => fixture.active);
  return fixture;
}

test('idle expiry paints the existing clock-and-text divider before any send, just once', () => {
  const f = idleFixture();
  f.refresh();
  f.refresh();
  assert.equal(f.timers.size, 1);
  f.tick(329999);
  assert.equal(f.root.lastElementChild, null);
  f.tick(1);
  const node = f.root.lastElementChild;
  assert.equal(node.tag, 'div.model-switch-divider.cache-tip-divider');
  assert.match(JSON.stringify(node.children), /cache-tip-ic/);
  assert.match(JSON.stringify(node.children), /Claude 5 分钟缓存可能已过期/);
  assert.equal(node.attrs.role, undefined, 'not an alert or dialog');
  assert.equal(node.attrs['aria-live'], undefined);
  f.refresh();
  assert.strictEqual(f.root.lastElementChild, node);
  assert.equal(f.root.writes, 1);
  f.tick(60000);
  assert.match(JSON.stringify(f.root.lastElementChild.children), /7 分钟/);
});

test('switching model, hiding the view and returning recompute the live deadline', () => {
  const f = idleFixture();
  f.refresh();
  f.target.model = 'gpt';
  f.refresh();
  f.tick(330000);
  assert.equal(f.root.lastElementChild, null);
  f.active = null;
  f.refresh();
  assert.equal(f.timers.size, 0);
  f.tick(3600000);
  f.active = f.target;
  f.refresh();
  assert.match(JSON.stringify(f.root.lastElementChild.children), /GPT 缓存可能已过期/);
  f.active = { ...f.target, view: { id: 'other', turns: [turn({ usage: { input: 10 } })] } };
  f.refresh();
  assert.equal(f.root.lastElementChild, null);
  assert.equal(f.timers.size, 0);
});

test('sending clears only the live divider; the sent turn keeps one historical marker', () => {
  const f = idleFixture();
  f.refresh();
  f.tick(330000);
  assert.ok(f.root.lastElementChild);
  f.active = null;
  f.refresh();
  assert.equal(f.root.lastElementChild, null);
  assert.equal(f.timers.size, 0);
  const tip = f.CacheTip.forSend(f.target.view, f.target.model, {}, now + 330000);
  f.CacheTip.remember('thr_1', 'next', tip);
  assert.equal(f.CacheTip.forTurn(f.target.view, { id: 'next' }).gapMs, 330000);
  f.target.view.turns.push(turn({ id: 'next', status: 'inProgress' }));
  f.active = f.target;
  f.refresh();
  assert.equal(f.timers.size, 0);
  assert.equal(f.root.lastElementChild, null);
});

test('Claude uses the 5-minute cache by default and 1 hour when configured', () => {
  const { CacheTip } = load();
  assert.strictEqual(CacheTip.windowFor('official/claude-opus-4-8', {}).ttlMs, 5 * 60000);
  assert.strictEqual(CacheTip.windowFor('official/claude-opus-4-8', { claudeCacheTtl: '1h' }).ttlMs, 60 * 60000);
});

test('Gemini keeps its short implicit-cache window', () => {
  const { CacheTip } = load();
  assert.strictEqual(CacheTip.windowFor('official/gemini-4-neon-medium', {}).ttlMs, 15 * 60000);
});

test('GPT and DeepSeek follow their longer measured lifetimes', () => {
  const { CacheTip } = load();
  assert.strictEqual(CacheTip.windowFor('official/gpt-6.2-sol', {}).ttlMs, 60 * 60000);
  assert.strictEqual(CacheTip.windowFor('official/deepseek-v4.1-flash', {}).ttlMs, 120 * 60000);
});

test('a fresh conversation stays quiet, a stale one warns', () => {
  const { CacheTip } = load();
  const fresh = viewWith([turn({ completedAt: sec(60000) })]);
  assert.strictEqual(CacheTip.forSend(fresh, 'official/gemini-4-neon-medium', {}, now), null);
  const warm = viewWith([turn({ completedAt: sec(10 * 60000) })]);
  assert.strictEqual(CacheTip.forSend(warm, 'official/gemini-4-neon-medium', {}, now), null);
  const stale = viewWith([turn({ completedAt: sec(20 * 60000) })]);
  const tip = CacheTip.forSend(stale, 'official/gemini-4-neon-medium', {}, now);
  assert.ok(tip && tip.ttlMs === 15 * 60000);
  assert.match(CacheTip.formatGap(20 * 60000), /20/);
});

test('Claude 1h stays quiet inside the hour and warns after it', () => {
  const { CacheTip } = load();
  const model = 'official/claude-opus-4-8';
  const ten = viewWith([turn({ completedAt: sec(10 * 60000) })]);
  assert.strictEqual(CacheTip.forSend(ten, model, { claudeCacheTtl: '1h' }, now), null);
  const seventy = viewWith([turn({ completedAt: sec(70 * 60000) })]);
  assert.ok(CacheTip.forSend(seventy, model, { claudeCacheTtl: '1h' }, now));
});

test('short conversations do not show the hint', () => {
  const { CacheTip } = load();
  const small = viewWith([turn({ completedAt: sec(30 * 60000), usage: { input: 1200 } })]);
  assert.strictEqual(CacheTip.forSend(small, 'official/gemini-4-neon-medium', {}, now), null);
});

test('compaction and inherited turns are skipped', () => {
  const { CacheTip } = load();
  const view = viewWith([
    turn({ id: 'turn_real', completedAt: sec(40 * 60000) }),
    turn({ id: 'compact-abc', completedAt: sec(1000) }),
    turn({ id: 'turn_inherited', completedAt: sec(120 * 60000), _inherited: true })
  ]);
  const last = CacheTip.lastTurn(view);
  assert.strictEqual(last.turn.id, 'turn_real');
  assert.ok(CacheTip.forSend(view, 'official/gemini-4-neon-medium', {}, now));
});

test('the hint survives a reload', () => {
  const first = load();
  const tip = { gapMs: 22 * 60000, ttlMs: 15 * 60000, label: 'Gemini 缓存', at: now - 22 * 60000 };
  first.CacheTip.remember('thr_1', 'turn_9', tip);
  const second = load(first.store);
  const recalled = second.CacheTip.recall('thr_1', 'turn_9');
  assert.ok(recalled && recalled.gapMs === 22 * 60000);
  const turnObj = { id: 'turn_9' };
  const viaTurn = second.CacheTip.forTurn({ id: 'thr_1' }, turnObj);
  assert.ok(viaTurn && viaTurn.gapMs === recalled.gapMs);
  assert.strictEqual(second.CacheTip.forTurn({ id: 'thr_1' }, turnObj), viaTurn); // cached on the turn
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length) process.exit(1);

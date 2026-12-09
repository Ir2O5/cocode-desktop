'use strict';

/*
 * Idle cost. A window that is open and untouched should cost almost nothing.
 *
 * Measured on 1.7.8 (isolated profile, main window visible, nothing running):
 *   before   4.68% CPU  (renderer 2.86%, GPU 1.44%)
 *   after    0.30% CPU  (renderer 0.06%, GPU 0.03%)
 * The cause was a handful of things that kept running with nobody watching them:
 * an infinite animation on a button that was not on screen, a once-a-second
 * timer that never stopped, and a once-a-second poll of a folder that is already
 * watched. Each is pinned here, because none of them is visible in a code review
 * of the feature that introduced it.
 *
 * Run: node test/perf-idle.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const CSS = read('src/renderer/style.css');
const APP = require('./renderer-source.cjs').appSource();
const THREAD = read('src/renderer/thread.js');
const AUTOMATIONS = read('src/main/automations.cjs');
const CLAUDE = read('src/main/claude-engine/index.cjs');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push({ name, err }); console.log(`  FAIL ${name}\n${String(err.message).split('\n').slice(0, 6).join('\n')}`); }
}

console.log('\nanimations that never end');

// Every rule with an infinite animation, by selector. Each one below was checked
// to exist only while something is running (or is loading); an entry that is not
// on this list must be checked the same way before it is added, because an
// infinite animation on an element that is merely present keeps the compositor
// and the GPU process busy for as long as the window is open.
const ALLOWED_INFINITE = new Set([
  '.spinner',
  '.scroll-bottom.show.busy:not(:hover) .scroll-dots i',
  '.shimmer-text',
  // The stop button's ring: a compositor-only ::after, present only while a turn runs.
  '.send-btn.stop::after',
  '.mini-btn.spinning svg',
  '.agent-msg.streaming .md > :last-child::after',
  '.work-head.running .work-status',
  ':root[data-motion="reduced"] .spinner',
  '.dots-loader i',
  '.agent-chip.run .agent-dot',
  '.kbd-record.recording',
  // The picture-in-picture card exists only while the agent is operating the
  // screen: screen-pip.js removes it from the page when the work ends.
  '.screen-pip-dot',
  // Screen-control component download, before its size is known: the row is
  // shown only while installing, and the page is redrawn when it ends.
  '.screen-install:not([hidden]) .install-bar.indeterminate i',
  '.voice-input:is([data-voice-state="starting"], [data-voice-state="transcribing"]) .voice-spinner'
]);

test('only known, state-gated rules animate forever', () => {
  const css = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = new Set();
  for (const m of css.matchAll(/([^{}@]+)\{([^{}]*animation:[^{}]*infinite[^{}]*)\}/g)) found.add(m[1].trim().replace(/\s+/g, ' '));
  const unknown = [...found].filter((s) => !ALLOWED_INFINITE.has(s));
  assert.deepStrictEqual(unknown, [], `infinite animation on an element that may be idle: ${unknown.join(' | ')}`);
});

test('the scroll-to-bottom dots breathe only when the button is shown, busy and not hovered', () => {
  assert.ok(!/(?:^|\})\s*\.scroll-dots i\s*\{[^}]*animation:\s*dot-breathe/.test(CSS), 'the base rule must not animate');
  assert.ok(/\.scroll-bottom\.show\.busy:not\(:hover\) \.scroll-dots i \{ animation: dot-breathe/.test(CSS));
});

console.log('\ntimers that never stop');

test('the "N seconds" ticker sleeps with no label, with a hidden window, and is woken by a new label', () => {
  const block = APP.slice(APP.indexOf('let elapsedTimer = 0;'), APP.indexOf('/** Per-row menu'));
  assert.ok(/if \(document\.hidden\) return;/.test(block), 'a hidden window does not tick');
  assert.ok(/if \(!labels\.length\) return;/.test(block), 'nothing to tick: no timer is rearmed');
  assert.ok(/addEventListener\('cocode:elapsed', wakeElapsed\)/.test(block) && /addEventListener\('visibilitychange', wakeElapsed\)/.test(block));
  assert.ok(!/tick\(\);\s*\}\s*$/m.test(block), 'no unconditional first tick that re-arms itself forever');
  assert.ok(/dispatchEvent\(new Event\('cocode:elapsed'\)\)/.test(THREAD), 'the renderer announces a new label');
});

test('automations do no work on a tick when nothing is scheduled, and the timer is unref\'d', () => {
  const tick = AUTOMATIONS.slice(AUTOMATIONS.indexOf('  tick() {'), AUTOMATIONS.indexOf('/** Start a run now'));
  assert.ok(tick.indexOf('this.tasks.some((t) => t.enabled && t.nextRunAt)') >= 0 && tick.indexOf('this.tasks.some') < tick.indexOf('loadSettings()'), 'the cheap check comes before the settings read');
  assert.ok(/this\.timer\.unref/.test(AUTOMATIONS));
});

test('the render queue is event-driven when it can be watched, and polls fast only when it cannot', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-'));
  process.env.CODEX_AGENT_HOME = home;
  const realWatch = fs.watch;
  const realInterval = global.setInterval;
  const { RenderQueue } = require('../src/main/render-queue.cjs');
  const intervals = [];
  global.setInterval = (fn, ms) => { intervals.push(ms); return { unref() {}, ref() {} }; };
  try {
    fs.watch = () => ({ close() {} });
    const watched = new RenderQueue();
    watched.start();
    watched.stop();
    fs.watch = () => { throw new Error('ENOSPC'); };
    const blind = new RenderQueue();
    blind.start();
    blind.stop();
  } finally {
    global.setInterval = realInterval;
    fs.watch = realWatch;
  }
  assert.deepStrictEqual(intervals, [15000, 1000], 'watched: a slow safety sweep; unwatched: the 1s poll');
});

console.log('\nprocesses that outlive their use');

test('codex is told to unload conversations nobody is subscribed to', () => {
  const { renderCodexConfig } = require('../src/main/codex-config.cjs');
  const toml = renderCodexConfig({ authMode: 'apiKey', api: { baseUrl: 'http://x' }, model: 'm', retry: {} }, {});
  assert.ok(/^thread_unload_delay_secs = 60$/m.test(toml), 'a top-level key, 60s by default');
  assert.ok(toml.indexOf('thread_unload_delay_secs') < toml.indexOf('['), 'it must come before the first table or TOML reads it as a table key');
});

// The idle-thread logic as it is in app.js, run against fakes.
const unloadSrc = APP.slice(APP.indexOf('  const UNLOAD_AFTER_MS'), APP.indexOf('  async function openThread('));
function unloader() {
  const rpc = [];
  const timers = [];
  const S = { views: new Map(), activeThreadId: null, runningThreads: new Set(), approvalThreads: new Set(), queues: new Map() };
  const api = { rpc: (method, params) => { rpc.push([method, params]); return Promise.resolve({}); } };
  const fakeSet = (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length; };
  const fakeClear = (id) => { if (timers[id - 1]) timers[id - 1].live = false; };
  const mod = new Function('S', 'api', 'setTimeout', 'clearTimeout', `${unloadSrc}; return { scheduleUnload, cancelUnload, unloadIdleThread, unloadTimers };`)(S, api, fakeSet, fakeClear);
  const view = (extra = {}) => ({ resumed: true, loaded: true, turns: [{ id: 't', status: 'completed' }], approvals: new Map(), meta: {}, turnsCursor: 'c', hasMoreBefore: true, ...extra });
  return { S, rpc, timers, view, ...mod };
}

test('a conversation left for a while is unsubscribed and its transcript released', () => {
  const u = unloader();
  const v = u.view();
  u.S.views.set('a', v);
  u.unloadIdleThread('a');
  assert.deepStrictEqual(u.rpc, [['thread/unsubscribe', { threadId: 'a' }]]);
  assert.strictEqual(v.resumed, false);
  assert.strictEqual(v.loaded, false, 'the same flags an engine restart sets: the next open or send resumes it');
  assert.deepStrictEqual(v.turns, []);
});

test('the conversation on screen, and one that was never resumed, are left alone', () => {
  const u = unloader();
  u.S.views.set('a', u.view());
  u.S.views.set('b', u.view({ resumed: false }));
  u.S.activeThreadId = 'a';
  u.unloadIdleThread('a');
  u.unloadIdleThread('b');
  assert.deepStrictEqual(u.rpc, []);
  assert.strictEqual(u.S.views.get('a').turns.length, 1);
});

test('anything still happening in a conversation postpones the unload instead of cutting it off', () => {
  const cases = {
    running: (u) => u.S.runningThreads.add('a'),
    'waiting for approval': (u) => u.S.approvalThreads.add('a'),
    'approval card open': (u) => u.S.views.get('a').approvals.set('r', {}),
    'queued message': (u) => u.S.queues.set('a', [{ text: 'x' }]),
    'turn in progress': (u) => { u.S.views.get('a').turns[0].status = 'inProgress'; }
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const u = unloader();
    u.S.views.set('a', u.view());
    arrange(u);
    u.unloadIdleThread('a');
    assert.deepStrictEqual(u.rpc, [], `${name}: must not unsubscribe`);
    assert.strictEqual(u.S.views.get('a').resumed, true, `${name}: stays resumed`);
    assert.strictEqual(u.timers.filter((t) => t.live).length, 1, `${name}: looked at again later`);
  }
});

test('the Claude channel manages its own lifecycle and is never unsubscribed here', () => {
  const u = unloader();
  u.S.views.set('c', u.view({ meta: { engine: 'claude' } }));
  u.unloadIdleThread('c');
  assert.deepStrictEqual(u.rpc, []);
  assert.strictEqual(u.S.views.get('c').turns.length, 1);
});

test('scheduling twice keeps one timer; coming back cancels it', () => {
  const u = unloader();
  u.scheduleUnload('a');
  u.scheduleUnload('a');
  assert.strictEqual(u.timers.filter((t) => t.live).length, 1);
  assert.strictEqual(u.timers[0].ms, 2 * 60 * 1000);
  u.cancelUnload('a');
  assert.strictEqual(u.timers.filter((t) => t.live).length, 0);
});

test('leaving a conversation (opening another, or the new-conversation screen) starts its clock; opening it stops it', () => {
  const open = APP.slice(APP.indexOf('  async function openThread('), APP.indexOf('$(\'welcome\').hidden = true;'));
  assert.ok(/const leaving = S\.activeThreadId;[\s\S]*cancelUnload\(threadId\);[\s\S]*scheduleUnload\(leaving\)/.test(open));
  const start = APP.indexOf('  function showNewThread() {');
  const fresh = APP.slice(start, APP.indexOf('resetNewExtras();', start));
  assert.ok(/if \(S\.activeThreadId\) scheduleUnload\(S\.activeThreadId\);/.test(fresh));
});

test('the engine process is recycled after 15 idle minutes by default, and only with the guards in place', () => {
  assert.ok(/const RECYCLE_AFTER_MS = Number\(process\.env\.COCODE_CLAUDE_RECYCLE_MS\) \|\| 15 \* 60 \* 1000;/.test(CLAUDE));
  assert.ok(/this\._armRecycle\(\);/.test(CLAUDE) && /this\._disarmRecycle\(\);/.test(CLAUDE));
  assert.ok(/process\.platform === 'win32'\) return Promise\.resolve\(true\)/.test(CLAUDE), 'Windows: cannot tell what is running, so keep the process');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);

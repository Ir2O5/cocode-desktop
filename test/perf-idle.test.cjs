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
  // Side chat "answering" dots: the typing row is added only while a side
  // chat turn runs and removed when it completes.
  '.sidechat-dots i',
  // Screen-control component download, before its size is known: the row is
  // shown only while installing, and the page is redrawn when it ends.
  '.screen-install:not([hidden]) .install-bar.indeterminate i',
  '.voice-input:is([data-voice-state="starting"], [data-voice-state="transcribing"]) .voice-spinner',
  // The composer screen-access pill: its ink flows only while the button is
  // visible and the conversation's mode is window/takeover (JS adds both
  // classes); off removes the animation entirely. Two small masked elements.
  '#btn-screen-access.screen-flow.visible',
  // The sidebar's takeover button: .on only while a takeover session runs.
  '.takeover-btn.on',
  // Effort slider: the colour blobs of the top level / ∞ and the fast-mode
  // starfield. Attached but paused unless that state is on (so switching never
  // snaps them back), transform/opacity only, and only inside the model menu
  // popover, which is removed from the page when it closes.
  '.effort-blob',
  '.effort-blob > i',
  '.effort-star-layer',
  '.effort-star-layer.twinkle'
]);

test('only known, state-gated rules animate forever', () => {
  const css = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = new Set();
  for (const m of css.matchAll(/([^{}@]+)\{([^{}]*animation:[^{}]*infinite[^{}]*)\}/g)) found.add(m[1].trim().replace(/\s+/g, ' '));
  const unknown = [...found].filter((s) => !ALLOWED_INFINITE.has(s));
  assert.deepStrictEqual(unknown, [], `infinite animation on an element that may be idle: ${unknown.join(' | ')}`);
});

test('the effort slider keeps its endless animations paused unless their state is on', () => {
  const css = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const sel of ['.effort-blob', '.effort-blob > i', '.effort-star-layer', '.effort-star-layer.twinkle']) {
    const rule = new RegExp(`(?:^|\\})\\s*${esc(sel)}\\s*\\{[^}]*animation:[^}]*infinite[^}]*\\}`).exec(css);
    assert.ok(rule && /paused/.test(rule[0]), `${sel} starts paused`);
  }
  assert.ok(/\.effort-slider:is\(\[data-top\], \[data-persistent\]\) :is\(\.effort-blob, \.effort-blob > i\) \{ animation-play-state: running; \}/.test(css));
  assert.ok(/\.effort-slider\[data-fast\] \.effort-star-layer \{ animation-play-state: running; \}/.test(css));
});

test('the scroll-to-bottom dots breathe only when the button is shown, busy and not hovered', () => {
  assert.ok(!/(?:^|\})\s*\.scroll-dots i\s*\{[^}]*animation:\s*dot-breathe/.test(CSS), 'the base rule must not animate');
  assert.ok(/\.scroll-bottom\.show\.busy:not\(:hover\) \.scroll-dots i \{ animation: dot-breathe/.test(CSS));
});

console.log('\ntimers that never stop');

function frameHarness() {
  const body = require('./renderer-source.cjs').fnBody(read('src/renderer/ui.js'), 'createFrameClock');
  const create = new Function(`return ${body}\n}`)();
  const scheduled = new Map();
  let id = 0;
  const frames = create((fn) => { scheduled.set(++id, fn); return id; }, (key) => scheduled.delete(key));
  const pulse = (now) => {
    const callbacks = [...scheduled.values()];
    scheduled.clear();
    for (const fn of callbacks) fn(now);
  };
  return { frames, scheduled, pulse };
}

test('the frame clock never requests work while idle and follows the display up to the selected cap', () => {
  for (const hz of [30, 60, 75, 90, 120, 144, 165, 240]) {
    for (const limit of [false, true]) {
      const { frames, scheduled, pulse } = frameHarness();
      assert.equal(frames.fps, 120);
      frames.setLimited(limit);
      assert.equal(scheduled.size, 0);
      let count = 0;
      const tick = () => { count++; frames.requestAnimationFrame(tick); };
      frames.requestAnimationFrame(tick);
      for (let i = 0; i < hz * 3; i++) pulse(i * 1000 / hz);
      assert.equal(count, Math.min(hz, limit ? 60 : 120) * 3, `${hz} Hz, limit ${limit}`);
    }
  }
});

test('one frame serves all animations, supports cancellation and resumes without a burst', () => {
  const { frames, scheduled, pulse } = frameHarness();
  const times = [];
  const again = (now) => times.push(now);
  frames.requestAnimationFrame((now) => {
    times.push(now);
    frames.cancelAnimationFrame(cancelled);
    frames.requestAnimationFrame(again);
  });
  const cancelled = frames.requestAnimationFrame(() => times.push('cancelled'));
  frames.requestAnimationFrame(again);
  assert.equal(scheduled.size, 1);
  pulse(0);
  assert.deepStrictEqual(times, [0, 0]);
  frames.setHidden(true);
  assert.equal(scheduled.size, 0);
  pulse(50);
  frames.setHidden(false);
  pulse(5000);
  assert.deepStrictEqual(times, [0, 0, 5000]);
  assert.equal(scheduled.size, 0);
  frames.cancelAnimationFrame(frames.requestAnimationFrame(again));
  assert.equal(scheduled.size, 0);
});

test('tray and minimised windows throttle; covering the preview does not', () => {
  const src = read('src/main.cjs');
  const body = require('./renderer-source.cjs').fnBody(src, 'throttleHiddenWindow');
  const win = new (require('events').EventEmitter)();
  let visible = true, minimized = false;
  const changes = [];
  win.isVisible = () => visible;
  win.isMinimized = () => minimized;
  win.isDestroyed = () => false;
  win.webContents = Object.assign(new (require('events').EventEmitter)(), {
    isDestroyed: () => false,
    setBackgroundThrottling(on) { changes.push(on); this.backgroundThrottling = on; }
  });
  const notices = [];
  const preview = [];
  new Function('win', 'send', 'screenIndicator', `${body}\n}\nthrottleHiddenWindow(win);`)(win, (channel, hidden) => {
    assert.equal(channel, 'window:hidden');
    notices.push(hidden);
  }, { setPreviewHidden: (hidden) => preview.push(hidden) });
  win.emit('blur');
  minimized = true;
  win.emit('minimize');
  visible = false;
  win.emit('hide');
  minimized = false;
  win.emit('restore');
  assert.deepStrictEqual(changes, [true], 'still in the tray');
  win.webContents.emit('did-finish-load');
  assert.deepStrictEqual(notices, [true, true], 'a reloaded renderer learns it is hidden');
  visible = true;
  win.emit('show');
  visible = false;
  win.emit('hide');
  visible = true;
  win.emit('show');
  assert.deepStrictEqual(changes, [true, false, true, false]);
  assert.deepStrictEqual(notices, [true, true, false, true, false]);
  assert.deepStrictEqual(preview, notices, 'the live preview follows the same visibility signal');
  assert.ok(src.includes('  throttleHiddenWindow(win);'));
});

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

test('only persisted native pages cool down; small views stay warm longer without keeping the engine subscribed', () => {
  for (const engine of ['claude', 'gemini']) {
    const u = unloader();
    const completed = { id: 'done', status: 'completed', _historySaved: true, items: [] };
    const view = u.view({ meta: { engine }, turns: [completed] });
    u.S.views.set('a', view);
    u.unloadIdleThread('a');
    assert.equal(view.turns.length, 1);
    assert.equal(u.timers.length, 1);
    u.timers[0].fn();
    assert.deepStrictEqual(view.turns, []);
    assert.equal(view.loaded, false);
    assert.equal(view.resumed, false);
    assert.equal(view.turnsCursor, null);
    assert.deepStrictEqual(u.rpc, []);
    const large = u.view({ meta: { engine }, turns: [{ ...completed, items: [{ text: 'x'.repeat(600000) }] }] });
    u.S.views.set('b', large);
    u.unloadIdleThread('b');
    assert.equal(large.turns.length, 0);
    assert.deepStrictEqual(u.rpc, []);
  }
});

test('large saved attachments and tool responses leave the warm cache at the first idle check', () => {
  const large = 'x'.repeat(300000);
  for (const engine of ['claude', 'gemini']) {
    const u = unloader();
    for (const item of [
      { content: [{ type: 'image', url: large }, { type: 'text', text: large }] },
      { result: { content: [{ type: 'image', data: large }, { type: 'text', text: large }] } },
      { summary: [large], content: [large] }
    ]) {
      const turn = { id: 'done', status: 'completed', _historySaved: true, items: [item] };
      const view = u.view({ meta: { engine }, turns: [turn] });
      u.S.views.set('a', view);
      u.unloadIdleThread('a');
      assert.deepStrictEqual(view.turns, []);
      assert.equal(u.timers.length, 0);
      assert.deepStrictEqual(u.rpc, []);
    }
  }
});

test('native cache eviction keeps local changes, failed saves, loads, live work and outstanding approvals', () => {
  for (const extra of [
    { historyLoad: {} }, { olderPage: {} }, { historyOnly: true }, { goal: { status: 'active' } },
    { approvals: new Map([['id', {}]]) }, { answered: new Map([['question', {}]]) },
    ...[{ _historySaved: false }, { status: 'inProgress' }, { _placeholder: true }, { _pendingUser: [{}] },
      { items: [{ _editing: true }] }, { diff: 'unsaved' }].map((fields) => ({
      turns: [{ id: 't', status: 'completed', _historySaved: true, ...fields }]
    }))
  ]) {
    const u = unloader();
    const v = u.view({ meta: { engine: 'claude' }, turns: [{ _historySaved: true, status: 'completed' }], ...extra });
    u.S.views.set('a', v);
    u.unloadIdleThread('a', true);
    assert.equal(v.turns.length, 1);
    assert.ok(v.loaded && v.resumed);
    assert.deepStrictEqual(u.rpc, []);
  }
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

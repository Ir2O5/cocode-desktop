'use strict';

/*
 * Showing that the agent is driving the screen: the glow around the display and
 * the picture-in-picture fallback. The look was checked on a real display; this
 * pins the decisions around it — when it is on, what a setting turns into on a
 * given desktop, that the overlay can never take input or show up in a
 * screenshot, and that the relay only writes frames when asked to.
 *
 * Run: node test/screen-indicator.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-indicator-'));
process.env.CODEX_AGENT_HOME = tmpHome;
const { ActivityTracker, ScreenIndicator, resolveIndicator, glowSupported, PIP_DIR, NOTICE_MS } = require('../src/main/screen-indicator.cjs');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8');

let passed = 0;
const failures = [];
// Tests are queued and run one after another, so an async one (a real timer) is awaited.
const queue = [];
const heading = (text) => queue.push({ heading: text });
function test(name, fn) {
  queue.push({ name, fn });
}
async function runAll() {
  for (const item of queue) {
    if (item.heading !== undefined) { process.stdout.write(item.heading); continue; }
    try {
      await item.fn();
      passed++;
      process.stdout.write(`  ok   ${item.name}\n`);
    } catch (err) {
      failures.push(item.name);
      process.stdout.write(`  FAIL ${item.name}\n       ${err.message}\n`);
    }
  }
}

const call = (id, tool = 'click', server = 'cua-driver') => ({ threadId: 't1', item: { type: 'mcpToolCall', server, tool, id } });

function clock() {
  const c = { t: 1000, fns: [] };
  c.now = () => c.t;
  c.setInterval = (fn) => { const h = { fn }; c.fns.push(h); return h; };
  c.clearInterval = (h) => { c.fns = c.fns.filter((x) => x !== h); };
  c.advance = (ms) => { c.t += ms; for (const h of [...c.fns]) h.fn(); };
  return c;
}

function tracker(opts = {}) {
  const c = clock();
  const changes = [];
  const t = new ActivityTracker({ onChange: (a) => changes.push(a), now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval, ...opts });
  return { t, c, changes };
}

console.log('screen indicator: when it is on');

test('a screen action turns it on, and it stays on through the gaps between actions', () => {
  const { t, c, changes } = tracker();
  t.handle('item/started', call('a'));
  t.handle('item/completed', call('a'));
  c.advance(30000);
  assert.deepStrictEqual(changes, [true], 'the model thinking between two clicks must not flicker the light');
  assert.strictEqual(t.active, true);
});

test('it goes out shortly after the turn ends', () => {
  const { t, c, changes } = tracker();
  t.handle('item/started', call('a'));
  t.handle('turn/completed', { threadId: 't1' });
  assert.strictEqual(t.active, true, 'a short linger so the end is not abrupt');
  c.advance(2000);
  assert.deepStrictEqual(changes, [true, false]);
});

test('a lost "turn finished" can never leave it on', () => {
  const { t, c, changes } = tracker({ staleMs: 60000 });
  t.handle('item/started', call('a'));
  c.advance(59000);
  assert.strictEqual(t.active, true);
  c.advance(2000);
  assert.deepStrictEqual(changes, [true, false]);
});

test('the Claude engine spelling of the server still lights it', () => {
  // claude-engine/sdk-events builds mcp__cua_driver__click, so `server` is
  // `cua_driver` there. Underscore and hyphen must behave the same.
  const { t, c, changes } = tracker();
  t.handle('item/started', call('a', 'click', 'cua_driver'));
  t.handle('item/completed', call('a', 'click', 'cua_driver'));
  t.handle('turn/completed', { threadId: 't1' });
  c.advance(2000);
  assert.deepStrictEqual(changes, [true, false]);
});

test('reading the screen state lights it, like acting on it does', () => {
  const { t, changes } = tracker();
  // Operating the screen is reading it and clicking it; both go through the tool
  // server, so both must keep the light on between steps.
  for (const tool of ['get_window_state', 'get_accessibility_tree', 'get_desktop_state', 'browser_prepare', 'get_browser_state', 'click', 'type_text', 'press_key', 'run_steps', 'run_script']) {
    const one = tracker();
    one.t.handle('item/started', call('x', tool));
    assert.deepStrictEqual(one.changes, [true], `${tool} is part of driving the screen`);
  }
  // The static queries never touch the screen and may run in any turn.
  for (const tool of ['get_guide', 'check_permissions', 'get_screen_size', 'get_cursor_position', 'list_apps', 'list_windows']) {
    t.handle('item/started', call(tool, tool));
    t.handle('item/completed', call(tool, tool));
  }
  assert.deepStrictEqual(changes, [], 'a static query must not light it');
});

test('a shell command that runs the driver lights it too', () => {
  // On a third-party channel the MCP namespace cannot be called (engine.cjs), so
  // the agent drives the screen by running the driver as a command. That moves
  // the pointer and windows just the same.
  const { t, c, changes } = tracker();
  const cmd = (command) => ({ threadId: 't1', item: { type: 'commandExecution', id: 'c1', command } });
  for (const command of [
    '~/.local/bin/cua-driver click \'{"element_token":"s1:5"}\'',
    'cd /tmp && cua-driver run_steps \'{"steps":[]}\'',
    'cua-driver get_window_state \'{"pid":1}\'',
    'zsh -c "cua-driver click {}"',
    'sudo cua-driver press_key \'{"key":"return"}\'',
    ['/bin/zsh', '-lc', 'cua-driver type_text {}']
  ]) {
    const one = tracker();
    one.t.handle('item/started', { threadId: 't1', item: { type: 'commandExecution', id: 'c1', command } });
    assert.deepStrictEqual(one.changes, [true], `driving the screen by command: ${command}`);
  }
  t.handle('item/started', cmd('cua-driver click {}'));
  t.handle('turn/completed', { threadId: 't1' });
  c.advance(2000);
  assert.deepStrictEqual(changes, [true, false], 'and it goes out when the turn ends');
});

test('shell commands that only mention the driver do not light it', () => {
  // Reading the skill file, grepping the source or probing the version must not
  // be mistaken for operating the screen.
  const { t, changes } = tracker();
  for (const command of [
    'sed -n 1,80p /Users/x/.agents/skills/cua-driver/SKILL.md',
    'grep -rn "cua-driver" src',
    'rg -n "cua-driver click" .',
    'echo cua-driver click',
    'cua-driver --version',
    'cua-driver status',
    'cua-driver permissions status',
    'cua-driver mcp',
    'zsh -c "cua-driver --version"'
  ]) {
    t.handle('item/started', { threadId: 't1', item: { type: 'commandExecution', id: 'c1', command } });
  }
  assert.deepStrictEqual(changes, [], 'mentioning the driver is not driving the screen');
});

test('other tools and other servers do not light it', () => {
  const { t, changes } = tracker();
  t.handle('item/started', call('a', 'get_guide'));
  t.handle('item/started', call('b', 'check_permissions'));
  t.handle('item/started', call('c', 'click', 'playwright'));
  t.handle('item/started', { threadId: 't1', item: { type: 'commandExecution', id: 'd' } });
  t.handle('item/started', undefined);
  assert.deepStrictEqual(changes, []);
});

test('two conversations are independent', () => {
  const { t, c, changes } = tracker();
  t.handle('item/started', { ...call('a'), threadId: 'A' });
  t.handle('item/started', { ...call('b'), threadId: 'B' });
  t.handle('turn/completed', { threadId: 'A' });
  c.advance(2000);
  assert.strictEqual(t.active, true, 'B is still working');
  t.handle('turn/completed', { threadId: 'B' });
  c.advance(2000);
  assert.deepStrictEqual(changes, [true, false]);
});

test('a new action while it is winding down keeps it on', () => {
  const { t, c, changes } = tracker();
  t.handle('item/started', call('a'));
  t.handle('turn/completed', { threadId: 't1' });
  t.handle('item/started', call('b'));
  c.advance(5000);
  assert.deepStrictEqual(changes, [true]);
});

test('it reports idle when no screen action has come for a while', () => {
  const c = clock();
  const idles = [];
  const t = new ActivityTracker({ onIdle: (v) => idles.push(v), now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval, idleMs: 6000 });
  t.handle('item/started', call('a'));
  t.handle('item/completed', call('a'));
  c.advance(5000);
  assert.deepStrictEqual(idles, [], 'still moving just after an action');
  c.advance(2000);
  assert.deepStrictEqual(idles, [true], 'a long gap between actions holds the light still');
  t.handle('item/started', call('b'));
  assert.deepStrictEqual(idles, [true, false], 'the next action lets it move again');
  t.dispose();
});

test('reset (engine stopped) puts it out at once', () => {
  const { t, changes } = tracker();
  t.handle('item/started', call('a'));
  t.reset();
  assert.deepStrictEqual(changes, [true, false]);
});

test('it keeps no timer running while idle', () => {
  const { t, c } = tracker();
  assert.strictEqual(c.fns.length, 0);
  t.handle('item/started', call('a'));
  assert.strictEqual(c.fns.length, 1);
  t.reset();
  assert.strictEqual(c.fns.length, 0);
});

heading('\nscreen indicator: what a setting turns into\n');

test('auto and glow: the glow where it works, the preview where it does not', () => {
  for (const mode of ['auto', 'glow']) {
    assert.deepStrictEqual(resolveIndicator({ screenControl: { indicator: mode } }, true), { glow: true, pip: false });
    assert.deepStrictEqual(resolveIndicator({ screenControl: { indicator: mode } }, false), { glow: false, pip: true });
  }
});

test('pip, both and off mean what they say', () => {
  assert.deepStrictEqual(resolveIndicator({ screenControl: { indicator: 'pip' } }, true), { glow: false, pip: true });
  assert.deepStrictEqual(resolveIndicator({ screenControl: { indicator: 'both' } }, true), { glow: true, pip: true });
  assert.deepStrictEqual(resolveIndicator({ screenControl: { indicator: 'both' } }, false), { glow: false, pip: true });
  assert.deepStrictEqual(resolveIndicator({ screenControl: { indicator: 'off' } }, true), { glow: false, pip: false });
  assert.deepStrictEqual(resolveIndicator({}, true), { glow: true, pip: false }, 'default is auto');
});

test('macOS and Windows draw the glow; Wayland and bare X11 do not', () => {
  assert.strictEqual(glowSupported({}, 'darwin'), true);
  assert.strictEqual(glowSupported({}, 'win32'), true);
  assert.strictEqual(glowSupported({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }, 'linux'), false);
  assert.strictEqual(glowSupported({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), false);
  assert.strictEqual(glowSupported({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }, 'linux'), true);
  assert.strictEqual(glowSupported({}, 'linux'), false);
  assert.strictEqual(glowSupported({}, 'freebsd'), false);
});

test('COCODE_GLOW overrides detection either way', () => {
  assert.strictEqual(glowSupported({ COCODE_GLOW: '0' }, 'darwin'), false);
  assert.strictEqual(glowSupported({ COCODE_GLOW: '1' }, 'linux'), true);
});

heading('\nscreen indicator: the overlay window\n');

function fakeElectron({ throwOnCreate = false, withShortcut = false } = {}) {
  const made = [];
  const shortcuts = new Map();
  class FakeWin {
    constructor(opts) {
      if (throwOnCreate) throw new Error('no compositor');
      this.opts = opts;
      this.calls = [];
      this.visible = false;
      this.destroyed = false;
      this.webContents = {
        once: (ev, fn) => { if (ev === 'did-finish-load') this.onLoad = fn; if (ev === 'page-title-updated') this.onTitle = fn; },
        on: (ev, fn) => { if (ev === 'page-title-updated') this.onTitle = fn; },
        executeJavaScript: (code) => { this.calls.push(code); return Promise.resolve(); }
      };
      made.push(this);
    }
    on(ev, fn) { if (ev === 'page-title-updated') this.onTitle = fn; }
    /** Pretend the page pressed its one button. */
    press(action) { if (this.onTitle) this.onTitle({}, `cocode-screen:${action}:${this.calls.length}`); }
    setIgnoreMouseEvents(v) { this.calls.push(['ignoreMouse', v]); }
    setAlwaysOnTop(v, level) { this.calls.push(['top', v, level]); }
    setVisibleOnAllWorkspaces(v, o) { this.calls.push(['workspaces', v, o]); }
    setContentProtection(v) { this.calls.push(['protect', v]); }
    setBounds() {}
    loadFile(f) { this.file = f; }
    loadURL(u) { this.url = u; }
    showInactive() { this.calls.push(['show']); this.visible = true; }
    isVisible() { return this.visible; }
    hide() { this.visible = false; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  // workArea excludes the menu bar / Dock (macOS) and the taskbar (Windows).
  // The overlay has to use it: covering the menu bar broke its glass.
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1470, height: 956 }, workArea: { x: 0, y: 34, width: 1470, height: 922 } },
    { id: 2, bounds: { x: 1470, y: 0, width: 1920, height: 1080 }, workArea: { x: 1470, y: 25, width: 1920, height: 1055 } }
  ];
  const screen = { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0], on() {}, removeListener() {} };
  const electron = { screen, BrowserWindow: FakeWin, nativeImage: {} };
  if (withShortcut) electron.globalShortcut = { register: (k, fn) => { shortcuts.set(k, fn); return true; }, unregister: (k) => { shortcuts.delete(k); } };
  return { electron, made, shortcuts };
}

/** An Esc watcher we can drive by hand; never starts a real helper process. */
function fakeEsc({ supported = true } = {}) {
  const w = { started: 0, stopped: 0, supported, onEsc: null };
  w.create = (onEsc) => { w.onEsc = onEsc; return { supported, start: () => { w.started++; return supported; }, stop: () => { w.stopped++; } }; };
  return w;
}

/**
 * The main-process session, faked: a real one would touch the profile on disk
 * and has its own tests (screen-session / screen-access).
 */
function fakeScreenControl() {
  const sc = {
    stops: [], resumes: 0, pauseWrites: [], yields: [], mode: null, state: null, reason: null, updatedAt: 0,
    activity: [], activityCalls: 0,
    session: {
      stop(reason) { sc.stops.push(reason); sc.state = 'stopped'; sc.reason = reason; return { state: 'stopped', reason }; },
      resume() { sc.resumes++; sc.state = 'running'; sc.reason = null; return { state: 'running' }; },
      snapshot() {
        return sc.mode ? { mode: sc.mode, state: sc.state || 'running', reason: sc.reason || null, updatedAt: sc.updatedAt || 0 } : null;
      }
    },
    yieldSession(reason) {
      sc.yields.push(reason);
      sc.state = 'yielded';
      sc.reason = reason;
      return { state: 'yielded', reason };
    },
    async cursorActivity() {
      sc.activityCalls++;
      return sc.activity.length ? sc.activity.shift() : null;
    },
    setPaused(v) { sc.pauseWrites.push(v); if (v) sc.session.stop('paused_by_user'); else sc.session.resume(); return v; }
  };
  return sc;
}

/** An indicator wired to fakes. `quiet` skips the heads-up, as for a run that follows another closely. */
function rig({ settings = {}, supported = true, quiet = false, electronOpts = {}, escOpts = {}, fullscreenWatcher = null, holdEsc = false, screenControl = fakeScreenControl(), guide = undefined, guideFile = '', yieldFile = '', fallbackFile = '' } = {}) {
  const sent = [];
  const e = fakeElectron(electronOpts);
  const esc = fakeEsc(escOpts);
  const clock = { t: 1e12 };
  const ind = new ScreenIndicator({
    electron: e.electron, getSettings: () => ({ screenControl: { indicator: 'auto', ...settings } }), send: (c, p) => sent.push([c, p]),
    supported, now: () => clock.t, createEscWatcher: esc.create,
    t: (x, args) => (Array.isArray(args) ? args.reduce((acc, v, i) => acc.split(`{${i}}`).join(String(v)), x) : x),
    createFullscreenWatcher: fullscreenWatcher || (() => ({ start: () => true, stop() {} })),
    holdEsc, screenControl, guide, guideFile, yieldFile, fallbackFile
  });
  if (quiet) ind.lastEnd = clock.t;
  return { ind, sent, esc, clock, screenControl: screenControl === undefined ? null : screenControl, ...e };
}

/** Bring the control bar up now instead of after the heads-up (it is armed on a timer). */
function showBar({ ind, made }) {
  clearTimeout(ind.controlTimer);
  ind.controlTimer = null;
  ind._ensureControlSafely();
  ind._applyControl();
  return made.find((w) => w === ind.control);
}

const barCalls = (w, needle) => w.calls.some((c) => typeof c === 'string' && c.includes(needle));

/** A rig whose session grant is takeover: single Esc yields only there. */
function takeoverRig(opts = {}) {
  const screenControl = opts.screenControl || fakeScreenControl();
  screenControl.mode = 'takeover';
  return rig({ ...opts, screenControl });
}

/** What the card's page was last told to show. */
function cardView(w) {
  const last = w.calls.filter((c) => typeof c === 'string' && c.includes('setCard(')).pop();
  return last ? JSON.parse(last.slice(last.indexOf('setCard(') + 8, -1)) : {};
}
const barText = (w) => cardView(w).title || '';

const lit = (w) => w.calls.some((c) => typeof c === 'string' && /classList\.toggle\('on',true\)/.test(c));
/** What the light is doing NOW: the last 'on' class the page was told to set. */
const lastLit = (w) => {
  const hits = w.calls.filter((c) => typeof c === 'string' && /classList\.toggle\('on',(?:true|false)\)/.test(c));
  return hits.length ? /classList\.toggle\('on',true\)/.test(hits[hits.length - 1]) : false;
};
const idle = (w, on) => w.calls.some((c) => typeof c === 'string' && new RegExp(`classList\\.toggle\\('idle',${on}\\)`).test(c));

test('the overlay holds still while the model thinks, and moves again for the next action', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made[0].onLoad();
  ind.idle = true;
  ind._applyAll();
  assert.ok(idle(made[0], true), 'a long gap stops the animation');
  ind.idle = false;
  ind._applyAll();
  assert.ok(idle(made[0], false), 'the next action starts it again');
  ind.dispose();
});

test('the tracker pauses the overlay when the gap between actions gets long', async () => {
  const { ind, made, clock } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made[0].onLoad();
  clock.t += 7000;
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(idle(made[0], true), 'the sweep notices the silence and pauses the edge');
  ind.dispose();
});

const isBarWin = (w) => w.calls.some((c) => c[0] === 'top' && c[2] === 'status');

test('one overlay per display, plus a macOS menu strip, all click-through and above app windows', () => {
  const { ind, made, sent } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  const bars = made.filter(isBarWin);
  const mains = made.filter((w) => !isBarWin(w));
  assert.strictEqual(mains.length, 2);
  assert.strictEqual(bars.length, process.platform === 'darwin' ? 2 : 0);
  for (const w of made) {
    assert.strictEqual(w.opts.transparent, true);
    assert.strictEqual(w.opts.frame, false);
    assert.strictEqual(w.opts.focusable, false);
    assert.ok(w.calls.some((c) => c[0] === 'ignoreMouse' && c[1] === true), 'click-through');
    assert.ok(w.calls.some((c) => c[0] === 'workspaces' && c[2] && c[2].skipTransformProcessType === true), 'must not hide the Dock icon');
    assert.ok(w.calls.some((c) => c[0] === 'workspaces' && c[2] && c[2].visibleOnFullScreen === false), 'stays out of full-screen video and presentations');
    assert.strictEqual(w.opts.webPreferences.backgroundThrottling, true, 'hidden/covered windows must throttle');
    assert.ok(/glow\.html$/.test(w.file));
  }
  for (const w of mains) {
    // 'screen-saver' sits above the menu bar on macOS and tinted it; 'floating'
    // is still above every app window but below the system UI.
    const level = process.platform === 'darwin' ? 'floating' : 'screen-saver';
    assert.ok(w.calls.some((c) => c[0] === 'top' && c[1] === true && c[2] === level),
      `above app windows but below the menu bar (expected ${level})`);
  }
  for (const w of bars) {
    assert.ok(w.calls.some((c) => c[0] === 'top' && c[1] === true && c[2] === 'status'), 'the strip sits above the menu bar');
  }
  assert.deepStrictEqual(
    [mains[0].opts.x, mains[0].opts.y, mains[0].opts.width, mains[0].opts.height],
    [0, 0, 1470, 956], 'the light covers the whole display');
  if (bars.length) {
    assert.deepStrictEqual(
      [bars[0].opts.x, bars[0].opts.y, bars[0].opts.width, bars[0].opts.height],
      [0, 0, 1470, 90], 'the menu strip reaches below the menu bar to finish the fade');
  }
  assert.deepStrictEqual(sent[0], ['screen:indicator', { active: true, glow: true, pip: false, threads: ['t1'] }]);
  ind.dispose();
});

test('the main overlay is hidden from screenshots after it is on screen; the menu strip is not', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  for (const w of made.filter((x) => !isBarWin(x))) {
    assert.ok(!w.calls.some((c) => c[0] === 'protect'), 'nothing before the page is up and the window shown');
    w.onLoad();
    const show = w.calls.findIndex((c) => c[0] === 'show');
    const protect = w.calls.findIndex((c) => c[0] === 'protect' && c[1] === true);
    assert.ok(show >= 0 && protect > show, `protect (${protect}) must come after show (${show})`);
  }
  for (const w of made.filter(isBarWin)) {
    w.onLoad();
    assert.ok(!w.calls.some((c) => c[0] === 'protect'), 'the menu strip stays capturable so the menu bar is not erased from screenshots');
  }
  ind.dispose();
});

test('the overlay is lit only once its page is up, and wins whatever order things happen in', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  assert.strictEqual(made[0].visible, false, 'nothing is shown before the page loads');
  made[0].onLoad();
  assert.strictEqual(made[0].visible, true);
  assert.ok(lit(made[0]));
  ind.dispose();
});

test('the chosen look reaches the overlay page', () => {
  const { ind, made } = rig({ quiet: true, settings: { glowStyle: 'orange' } });
  ind.onNotification('item/started', call('a'));
  made[0].onLoad();
  assert.ok(made[0].calls.some((c) => typeof c === 'string' && /dataset\.style='orange'/.test(c)));
  ind.dispose();
  const r = rig({ quiet: true });
  r.ind.onNotification('item/started', call('a'));
  r.made[0].onLoad();
  assert.ok(r.made[0].calls.some((c) => typeof c === 'string' && /dataset\.style='rainbow'/.test(c)), 'rainbow is the default');
  r.ind.dispose();
});

test('it steps aside while another app is full screen, and comes back afterwards', () => {
  const fs = {
    started: 0, stopped: 0, onChange: null,
    start() { this.started++; return true; },
    stop() { this.stopped++; }
  };
  const { ind, made } = rig({ quiet: true, fullscreenWatcher: (opts) => { fs.onChange = opts.onChange; return fs; } });
  ind.onNotification('item/started', call('a'));
  made[0].onLoad();
  assert.strictEqual(fs.started, 1, 'watching starts with the light');
  assert.strictEqual(made[0].visible, true);
  fs.onChange(true);
  assert.strictEqual(made[0].visible, false, 'the light goes away for a full-screen video');
  assert.ok(made[0].calls.some((c) => typeof c === 'string' && /classList\.toggle\('calm',true\)/.test(c)), 'and its animation pauses');
  fs.onChange(false);
  assert.strictEqual(made[0].visible, true, 'it comes back when the video is over');
  ind.dispose();
  assert.strictEqual(fs.stopped, 1, 'and the watcher stops with the light');
});

test('an overlay that cannot be created falls back to the preview', () => {
  const { ind, sent } = rig({ quiet: true, electronOpts: { throwOnCreate: true } });
  ind.onNotification('item/started', call('a'));
  assert.deepStrictEqual(sent[sent.length - 1][1], { active: true, glow: false, pip: true, threads: ['t1'] });
  assert.strictEqual(ind.supported, false, 'and it does not keep trying');
  ind.dispose();
});

test('the overlay windows are recognisable, so they never count as "the app window"', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  assert.strictEqual(ind.owns(made[0]), true);
  assert.strictEqual(ind.owns({}), false);
  ind.dispose();
});

test('off shows nothing and creates no window', () => {
  const { ind, made, sent, esc } = rig({ settings: { indicator: 'off' } });
  ind.onNotification('item/started', call('a'));
  assert.strictEqual(made.length, 0);
  assert.strictEqual(esc.started, 0, 'nothing to watch Esc for');
  assert.deepStrictEqual(sent[0][1], { active: true, glow: false, pip: false, threads: ['t1'] });
  ind.dispose();
});

heading('\nscreen indicator: the heads-up, Esc and the preview\n');

test('which conversations are working is part of what the page is told, and follows them', () => {
  const { ind, sent, clock } = rig({ quiet: true, settings: { indicator: 'pip' } });
  ind.onNotification('item/started', { ...call('a'), threadId: 'A' });
  ind.onNotification('item/started', { ...call('b'), threadId: 'B' });
  ind.onNotification('turn/completed', { threadId: 'A' });
  clock.t += 2000; // the short wind-down after a turn ends
  ind.tracker._sweep();
  const payloads = sent.map(([, p]) => p);
  assert.deepStrictEqual(payloads[0], { active: true, glow: false, pip: true, threads: ['A'] });
  assert.ok(payloads.some((p) => p.threads.length === 2 && p.threads[0] === 'A' && p.threads[1] === 'B'));
  assert.deepStrictEqual(payloads[payloads.length - 1].threads, ['B'], 'A finished, B is still working');
  assert.strictEqual(new Set(payloads.map((p) => JSON.stringify(p))).size, payloads.length, 'the same state is not announced twice');
  ind.dispose();
});

test('the first run opens with the light and one heads-up, in the card', async () => {
  const { ind, made, esc } = rig({ electronOpts: { withShortcut: true } });
  ind.onNotification('item/started', call('a'));
  const mains = made.filter((w) => !isBarWin(w));
  assert.strictEqual(made.length, process.platform === 'darwin' ? 4 : 2, 'windows exist for the notice');
  made.forEach((w) => w.onLoad());
  const primary = mains[0];
  assert.ok(lit(primary), 'the light is on at once, so a short task cannot miss it');
  assert.strictEqual(esc.started, 1, 'Esc is watched for the whole run');
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(ind.control && ind.control.visible, 'the card does not wait for the heads-up: it is the heads-up');
  let v = cardView(ind.control);
  assert.deepStrictEqual([v.title, v.detail, v.folded], ['正在后台操作窗口', '双击 Esc 停止屏幕操作', false]);
  ind._clearNotice();
  v = cardView(ind.control);
  assert.deepStrictEqual([v.detail, v.folded], ['正在点击', true], 'then it folds by itself');
  assert.ok(lit(primary), 'and the light stays on while the run goes on');
  ind.dispose();
});

test('a short run still shows the light and lets it fade out before hiding', async () => {
  const r = rig({ quiet: true });
  const { ind, made } = r;
  ind.onNotification('item/started', call('a'));
  const main = made.find((w) => !isBarWin(w));
  main.onLoad();
  assert.ok(lit(main), 'the light is on while the task runs');
  ind.tracker.reset();
  assert.strictEqual(main.visible, true, 'the fade-out plays instead of an immediate hide');
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.strictEqual(main.visible, false, 'the window hides after the fade');
  ind.dispose();
});

test('user input disconnects takeover: the session yields, the light goes out, and 继续 brings it back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-yield-'));
  const yieldFile = path.join(dir, 'screen-yield.json');
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc, yieldFile, holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, made, shortcuts } = r;
  ind.onNotification('item/started', call('a'));
  const main = made.find((w) => !isBarWin(w));
  main.onLoad();
  assert.ok(shortcuts.has('Escape'), 'Esc is held while the agent drives');
  assert.ok(lit(main));

  fs.writeFileSync(yieldFile, JSON.stringify({ reason: 'user_input', at: Date.now() }));
  assert.strictEqual(ind._readYieldRequest(), true);
  assert.deepStrictEqual(sc.yields, ['user_input'], 'the session hears the same reason');
  assert.strictEqual(ind.screenState, 'yielded');
  assert.strictEqual(shortcuts.has('Escape'), false, 'the keyboard belongs to the user again');
  assert.ok(!lastLit(main), 'the operating light goes out with the agent\'s control');
  const hud = ind.hud;
  hud.onLoad();
  assert.strictEqual(hudView(hud).tone, 'yield');
  assert.ok(hudView(hud).action.includes('你已接管键鼠'), 'the HUD says who took over');
  const bar = showBar(r);
  assert.ok(barCalls(bar, '你动键鼠已让行，点击继续'));

  bar.press('resume');
  assert.strictEqual(ind.screenState, 'running');
  assert.ok(shortcuts.has('Escape'), '继续 re-arms the shortcut');
  assert.ok(lastLit(main), 'and the light comes back');
  fs.rmSync(dir, { recursive: true, force: true });
  ind.dispose();
});

test('takeover yields on the first event after an explicitly quiet native stream', async () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  sc.activity = [
    { monitorActive: true, lastUserInputAgeMs: null },
    { monitorActive: true, lastUserInputAgeMs: 7 }
  ];
  const r = rig({ quiet: true, screenControl: sc });
  const { ind } = r;
  ind.onNotification('item/started', call('a'));
  await ind._pollUserInput();
  assert.deepStrictEqual(sc.yields, []);
  r.clock.t += 100;
  await ind._pollUserInput();
  assert.deepStrictEqual(sc.yields, ['user_input']);
  assert.strictEqual(ind.activityTimer, null);
  ind.dispose();
});

test('takeover polls the driver activity and yields on a new physical input in a thinking gap', async () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  sc.activity = [
    { x: 10, y: 20, lastUserInputAgeMs: 9000, yieldLatched: false },
    { x: 10, y: 20, lastUserInputAgeMs: 9400, yieldLatched: false },
    { x: 10, y: 20, lastUserInputAgeMs: 20, yieldLatched: true }
  ];
  const r = rig({ quiet: true, screenControl: sc });
  const { ind } = r;
  ind.onNotification('item/started', call('a'));
  assert.ok(ind.activityTimer, 'takeover with a running screen task polls the quiet cursor activity');

  await ind._pollUserInput();
  r.clock.t += 500;
  await ind._pollUserInput();
  assert.deepStrictEqual(sc.yields, [], 'an unchanged clock and the first baseline are not an input');

  r.clock.t += 500;
  await ind._pollUserInput();
  assert.deepStrictEqual(sc.yields, ['user_input'], 'a younger input age disconnects the agent');
  assert.strictEqual(ind.screenState, 'yielded');
  assert.strictEqual(ind.activityTimer, null, 'polling stops once control is handed back');
  ind.dispose();
});

test('a null activity reading is not an input and reseeds the baseline', async () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  sc.activity = [
    { x: 10, y: 20, lastUserInputAgeMs: 9000, yieldLatched: false },
    { x: 10, y: 20, lastUserInputAgeMs: null, yieldLatched: false },
    { x: 10, y: 20, lastUserInputAgeMs: 9000, yieldLatched: false },
    { x: 10, y: 20, lastUserInputAgeMs: 9400, yieldLatched: false },
    { x: 10, y: 20, lastUserInputAgeMs: 20, yieldLatched: true }
  ];
  const r = rig({ quiet: true, screenControl: sc });
  const { ind } = r;
  ind.onNotification('item/started', call('a'));

  await ind._pollUserInput();
  r.clock.t += 500;
  await ind._pollUserInput();
  assert.deepStrictEqual(sc.yields, [], 'null is no reading, not an input at 0ms');
  r.clock.t += 500;
  await ind._pollUserInput();
  r.clock.t += 500;
  await ind._pollUserInput();
  assert.deepStrictEqual(sc.yields, [], 'the post-null reading is a fresh baseline, not a stale comparison');
  r.clock.t += 500;
  await ind._pollUserInput();
  assert.deepStrictEqual(sc.yields, ['user_input'], 'a younger age after the new baseline is a real input');
  ind.dispose();
});

test('an older driver without the activity fields stops the poll instead of spawning forever', async () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  sc.cursorActivity = async () => ({ supported: false, lastUserInputAgeMs: null });
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', call('a'));
  assert.ok(r.ind.activityTimer);
  for (let i = 0; i < 5; i++) await r.ind._pollUserInput();
  assert.strictEqual(r.ind.activityTimer, null, 'five unsupported reads retire the watch');
  assert.deepStrictEqual(sc.yields, []);
  r.ind.dispose();
});

test('the input watch only runs in takeover', () => {
  const r = rig({ quiet: true });
  r.ind.onNotification('item/started', call('a'));
  assert.strictEqual(r.ind.activityTimer, null, 'window-level work has no hands-off contract');
  r.ind.dispose();
});

test('turning the grant off ends the glow and the run indicator even if the turn runs on', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', call('a'));
  const main = r.made.find((w) => !isBarWin(w));
  main.onLoad();
  assert.ok(lit(main));
  sc.mode = 'off';
  assert.strictEqual(r.ind._syncFromSession(), false);
  assert.strictEqual(r.ind.tracker.active, false, 'no screen work is left under a withdrawn grant');
  assert.ok(!lastLit(main), 'the light goes out with the grant');
  r.ind.dispose();
});

test('a stop from outside (the pill or a spoken 停止) takes the bar path: light out, shortcut released', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc, holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, made, shortcuts } = r;
  ind.onNotification('item/started', call('a'));
  const main = made.find((w) => !isBarWin(w));
  main.onLoad();
  assert.ok(shortcuts.has('Escape'));
  sc.state = 'stopped';
  sc.reason = 'stopped_by_user';
  assert.strictEqual(ind._syncFromSession(), true);
  assert.strictEqual(ind.screenState, 'stopped');
  assert.strictEqual(shortcuts.has('Escape'), false, 'the key belongs to the user again');
  assert.ok(!lastLit(main), 'the light goes out');
  assert.deepStrictEqual(sc.pauseWrites, [true], 'the relay is told to refuse');
  const bar = showBar(r);
  assert.ok(barCalls(bar, '已停止'));
  ind.dispose();
});

test('a mode switch clears the double-press window instead of stopping the new mode', () => {
  const sc = fakeScreenControl();
  sc.mode = 'window';
  const r = rig({ quiet: true, holdEsc: true, electronOpts: { withShortcut: true }, screenControl: sc });
  const { ind, shortcuts, clock, sent } = r;
  ind.onNotification('item/started', call('a'));
  shortcuts.get('Escape')();
  assert.strictEqual(ind.screenState, 'running');
  clock.t += 300;
  sc.mode = 'takeover';
  ind._syncFromSession();
  shortcuts.get('Escape')();
  assert.ok(!sent.some(([c]) => c === 'screen:force-stop'), 'the second press belongs to a new mode, not a double press');
  assert.strictEqual(ind.screenState, 'yielded');
  assert.deepStrictEqual(sc.yields, ['user_esc']);
  ind.dispose();
});

test('a stale yield request is ignored after a newer grant or resume', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-yield-stale-'));
  const yieldFile = path.join(dir, 'screen-yield.json');
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  sc.updatedAt = 2000;
  const r = rig({ quiet: true, screenControl: sc, yieldFile });
  r.ind.onNotification('item/started', call('a'));
  fs.writeFileSync(yieldFile, JSON.stringify({ reason: 'user_input', at: 1000 }));
  assert.strictEqual(r.ind._readYieldRequest(), false, 'the session already moved past this request');
  assert.deepStrictEqual(sc.yields, []);
  r.ind.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('window mode never yields: one Esc does nothing, two stop the task', () => {
  const r = rig({ holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, made, shortcuts, clock, screenControl, sent } = r;
  ind.onNotification('item/started', call('a'));
  made.filter((w) => !isBarWin(w)).forEach((w) => w.onLoad());
  const card = showBar(r);
  assert.strictEqual(cardView(card).detail, '双击 Esc 停止屏幕操作', 'window mode promises only the double-press stop, not a yield');
  shortcuts.get('Escape')();
  assert.strictEqual(ind.screenState, 'running', 'one Esc does not hand control back in window mode');
  assert.deepStrictEqual(screenControl.yields, []);
  assert.ok(shortcuts.has('Escape'), 'the shortcut stays held so the second press can stop');
  clock.t += 300;
  shortcuts.get('Escape')();
  assert.ok(sent.some(([c, p]) => c === 'screen:force-stop' && p.paused === true), 'the double press still stops');
  assert.strictEqual(ind.screenState, 'stopped');
  assert.deepStrictEqual(screenControl.yields, [], 'window mode never enters yielded');
  ind.dispose();
});

test('Esc during the heads-up hands the key back, and the light stays as it was', () => {
  const r = takeoverRig({ electronOpts: { withShortcut: true } });
  const { ind, made, sent, shortcuts } = r;
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.strictEqual(hudView(ind.hud).action, '按 Esc 让行，双击 Esc 停止', 'the HUD says how to take it back');
  assert.ok(shortcuts.has('Escape'), 'the heads-up held Esc, so its promise holds everywhere');
  shortcuts.get('Escape')();
  assert.strictEqual(shortcuts.has('Escape'), false, 'the first press gives Esc back, so the user\'s own app receives it');
  assert.strictEqual(ind.screenState, 'yielded', 'a yield, not a pause');
  assert.deepStrictEqual(sent[sent.length - 1][1], { active: true, glow: true, pip: false, threads: ['t1'] },
    'nothing about the grant or the preview changes');
  const bar = showBar(r);
  assert.ok(bar && bar.visible, 'the control bar takes over from the heads-up');
  assert.ok(barCalls(bar, '已让行，点击继续'));
  ind.dispose();
});
test('Esc while the light is up (seen by the watcher) is still only a yield', () => {
  const r = takeoverRig({ quiet: true });
  const { ind, made, sent, esc } = r;
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.ok(lit(made[0]));
  esc.onEsc();
  assert.ok(lit(made[0]), 'the light stays: hiding the preview is its own setting, not part of yielding');
  assert.strictEqual(ind.screenState, 'yielded');
  assert.deepStrictEqual(sent[sent.length - 1][1], { active: true, glow: true, pip: false, threads: ['t1'] });
  assert.ok(!sent.some(([c]) => c === 'screen:force-stop'), 'a yield is not a stop');
  ind.dispose();
});
test('two Esc within a second stop the task through the session; one alone does not', () => {
  const r = takeoverRig({ quiet: true });
  const { ind, sent, esc, clock, screenControl } = r;
  esc.onEsc();
  assert.strictEqual(sent.length, 0, 'Esc with nothing running does nothing');
  ind.onNotification('item/started', call('a'));
  esc.onEsc();
  assert.ok(!sent.some(([c]) => c === 'screen:force-stop'), 'one press only yields');
  clock.t += 400;
  esc.onEsc();
  const stopped = sent.find(([c]) => c === 'screen:force-stop');
  assert.ok(stopped, 'the second press inside a second stops');
  assert.strictEqual(stopped[1].paused, true);
  assert.deepStrictEqual(screenControl.stops, ['paused_by_user', 'stopped_by_user'],
    'the session stops, and the reason the user sees is the last one written');
  assert.deepStrictEqual(screenControl.pauseWrites, [true], 'the relay is told to refuse');
  const indicator = sent.filter(([c]) => c === 'screen:indicator').pop()[1];
  assert.deepStrictEqual({ glow: indicator.glow, pip: indicator.pip }, { glow: false, pip: false },
    'the light goes; there is no grant change, so nothing falls back to the preview');
  assert.strictEqual(ind.screenState, 'stopped');
  ind.dispose();
});

test('a second press outside the window starts a new yield instead of stopping', () => {
  const r = takeoverRig({ quiet: true });
  const { ind, esc, clock, screenControl } = r;
  ind.onNotification('item/started', call('a'));
  esc.onEsc();
  clock.t += 1200;
  esc.onEsc();
  assert.deepStrictEqual(screenControl.stops, [], '1 second is the whole window');
  assert.strictEqual(ind.screenState, 'yielded');
  ind.dispose();
});

test('one press seen by both the shortcut and the watcher is not a double press', () => {
  const r = takeoverRig({ quiet: true, holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, shortcuts, esc, clock, screenControl } = r;
  ind.onNotification('item/started', call('a'));
  shortcuts.get('Escape')();
  clock.t += 20;
  esc.onEsc();
  assert.deepStrictEqual(screenControl.stops, [], 'the same physical press must not stop the run');
  assert.strictEqual(ind.screenState, 'yielded');
  ind.dispose();
});

test('the preview takes over only for the run in which Esc was pressed', () => {
  const { ind, sent, esc, clock } = takeoverRig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  esc.onEsc();
  ind.onNotification('turn/completed', { threadId: 't1' });
  clock.t += 60 * 1000;
  ind.tracker._sweep();
  ind.onNotification('item/started', call('b'));
  const last = sent[sent.length - 1][1];
  assert.deepStrictEqual({ glow: last.glow, pip: last.pip }, { glow: true, pip: false }, 'the next run has the glow again');
  ind.dispose();
});

test('a run soon after the last one gets no second notice', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.strictEqual(ind.notice, null);
  assert.ok(lit(made[0]), 'straight to the glow');
  ind.dispose();
});

test('the notice is gone after five seconds at most, and Esc is released with it', () => {
  assert.ok(NOTICE_MS <= 5000);
  const { ind, made, shortcuts } = rig({ electronOpts: { withShortcut: true } });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.ok(shortcuts.has('Escape'));
  ind._clearNotice();
  assert.strictEqual(shortcuts.has('Escape'), false);
  assert.strictEqual(ind.notice, null);
  ind.dispose();
});

test('macOS holds Esc while the light is up, and the first press gives it back', () => {
  const r = takeoverRig({ holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, made, sent, esc, shortcuts } = r;
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.strictEqual(esc.started, 0, 'no key-state polling: it needs Input Monitoring and never saw Esc');
  ind._clearNotice();
  assert.ok(shortcuts.has('Escape'), 'still held after the notice, so the on-screen promise holds');
  shortcuts.get('Escape')();
  assert.strictEqual(shortcuts.has('Escape'), false, 'the press releases it at once: the app underneath needs Esc');
  assert.strictEqual(ind.screenState, 'yielded');
  assert.deepStrictEqual(sent[sent.length - 1][1], { active: true, glow: true, pip: false, threads: ['t1'] });
  const bar = showBar(r);
  assert.ok(barCalls(bar, '已让行，点击继续'), 'the bar is the way back, since a second press cannot be seen here');
  ind.dispose();
});
test('macOS releases Esc when the run ends, and also for a quiet follow-up run', () => {
  const { ind, made, shortcuts } = rig({ holdEsc: true, quiet: true, electronOpts: { withShortcut: true } });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.ok(shortcuts.has('Escape'), 'held without a notice too');
  ind.onNotification('turn/completed', { threadId: 't1' });
  ind.tracker._sweep();
  ind._onActive(false);
  assert.strictEqual(shortcuts.has('Escape'), false);
  ind.dispose();
});

test('if Esc cannot be held, the watcher is the fallback', () => {
  const { ind, esc } = rig({ holdEsc: true, quiet: true });
  ind.onNotification('item/started', call('a'));
  assert.strictEqual(esc.started, 1);
  ind.dispose();
});

test('the operated window is read from the driver call', () => {
  const { screenTarget } = require('../src/main/screen-indicator.cjs');
  assert.deepStrictEqual(screenTarget({ type: 'mcpToolCall', arguments: { pid: 42, window_id: 1234 } }), { windowId: 1234, pid: 42, app: '' });
  assert.deepStrictEqual(screenTarget({ type: 'mcpToolCall', arguments: '{"target":{"kind":"window","pid":7,"window_id":99}}' }), { windowId: 99, pid: 7, app: '' });
  assert.strictEqual(screenTarget({ type: 'mcpToolCall', arguments: { text: 'hi' } }), null);
  assert.strictEqual(screenTarget({ type: 'commandExecution', command: 'x' }), null);
});

test('the preview plays the operated window live, and falls back to the whole screen', async () => {
  const { ind, sent } = rig({ quiet: true, settings: { indicator: 'pip' } });
  ind.e.systemPreferences = { getMediaAccessStatus: () => 'granted' };
  const lists = [];
  ind.e.desktopCapturer = { getSources: async (opts) => { lists.push(opts); return [{ id: 'screen:1:0', name: 'Screen' }, { id: 'window:1234:0', name: 'Finder' }]; } };
  ind.onNotification('item/started', { threadId: 't1', item: { type: 'mcpToolCall', id: 'x', server: 'cua-driver', tool: 'click', arguments: { pid: 5, window_id: 1234 }, status: 'inProgress' } });
  await new Promise((r) => setTimeout(r, 10));
  const sources = () => sent.filter(([c]) => c === 'screen:source').map(([, p]) => p.id);
  assert.strictEqual(sources().pop(), 'window:1234:0');
  assert.deepStrictEqual(lists[0].thumbnailSize, { width: 0, height: 0 }, 'listing only, no thumbnails');
  ind.onNotification('item/started', { threadId: 't1', item: { type: 'mcpToolCall', id: 'y', server: 'cua-driver', tool: 'click', arguments: { window_id: 777 }, status: 'inProgress' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(sources().pop(), 'screen:1:0', 'unknown window: the screen');
  ind._onActive(false);
  assert.strictEqual(sources().pop(), null, 'dropped when the work ends');
  ind.dispose();
});

test('hiding the main window suspends preview work but keeps the active target and activity tracker', async () => {
  const { ind, sent } = rig({ quiet: true, settings: { indicator: 'pip' } });
  ind.e.systemPreferences = { getMediaAccessStatus: () => 'granted' };
  const pending = [];
  ind.e.desktopCapturer = { getSources: () => new Promise((resolve) => pending.push(resolve)) };
  const target = (id) => ({ threadId: 't1', item: { ...call(String(id)).item, arguments: { window_id: id } } });
  const enabled = path.join(PIP_DIR, '.enabled');
  try {
    ind.onNotification('item/started', target(42));
    assert.ok(fs.existsSync(enabled));
    ind.setPreviewHidden(true);
    assert.equal(ind.tracker.active, true);
    assert.equal(ind.watcher, null);
    assert.ok(!fs.existsSync(enabled));
    for (const done of pending.splice(0)) done([{ id: 'window:42:0' }]);
    await Promise.resolve();
    assert.ok(!sent.some(([c]) => c === 'screen:source'), 'ignore a late source');
    ind.onNotification('item/started', target(43));
    assert.equal(pending.length, 0, 'no capture enumeration while hidden');
    ind.setPreviewHidden(false);
    ind.setPreviewHidden(false);
    assert.ok(fs.existsSync(enabled));
    assert.equal(pending.length, 1);
    pending[0]([{ id: 'window:43:0' }]);
    await Promise.resolve();
    assert.equal(ind.sourceId, 'window:43:0');
    ind.setPreviewHidden(true);
    ind.reset();
    ind.setPreviewHidden(false);
    assert.ok(!fs.existsSync(enabled), 'a finished run cannot restart on restore');
  } finally { ind.dispose(); }
});

test('without Screen Recording on macOS the preview keeps the screenshots', async () => {
  if (process.platform !== 'darwin') return;
  const { ind, sent } = rig({ quiet: true, settings: { indicator: 'pip' } });
  ind.e.systemPreferences = { getMediaAccessStatus: () => 'denied' };
  ind.e.desktopCapturer = { getSources: async () => [{ id: 'window:1:0', name: 'x' }] };
  ind.onNotification('item/started', { threadId: 't1', item: { type: 'mcpToolCall', id: 'x', server: 'cua-driver', tool: 'click', arguments: { window_id: 1 }, status: 'inProgress' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(!sent.some(([c, p]) => c === 'screen:source' && p.id), 'a wallpaper-only stream would cover the screenshots');
  ind.dispose();
});

test('without the glow there is no notice and no Esc to watch, only the preview and its bar', () => {
  const { ind, esc } = rig({ settings: { indicator: 'pip' } });
  ind.onNotification('item/started', call('a'));
  assert.strictEqual(ind.mode.glow, false);
  assert.ok(ind.mode.pip, 'the preview is what shows');
  assert.strictEqual(esc.started, 0, 'with no shortcut there is nothing to watch');
  ind.dispose();
});
heading('\nscreen indicator: the control bar and the stop\n');

test('the bar is there for the whole run, with a stop button that stops the task', () => {
  const r = rig({ quiet: true });
  const { ind, sent, screenControl } = r;
  ind.onNotification('item/started', call('a'));
  const bar = showBar(r);
  assert.strictEqual(bar.visible, true, 'a run under way always has its stop on screen');
  assert.ok(barCalls(bar, '"正在操作窗口"'));
  assert.ok(barCalls(bar, '"停止"'), 'the button says what it does');
  assert.strictEqual(ind.owns(bar), true, 'it is our window, never mistaken for the app being driven');
  assert.ok(!bar.calls.some((c) => c[0] === 'ignoreMouse'), 'unlike the glow, it takes the mouse it needs');
  bar.press('stop');
  assert.ok(sent.some(([c, p]) => c === 'screen:force-stop' && p.paused === true), 'the renderer hears it too');
  assert.deepStrictEqual(screenControl.pauseWrites, [true], 'the relay now refuses, without losing the mode');
  assert.strictEqual(screenControl.stops[screenControl.stops.length - 1], 'stopped_by_user');
  assert.strictEqual(ind.screenState, 'stopped');
  assert.ok(barCalls(bar, '"已停止"'), 'the bar says it stopped');
  assert.ok(barCalls(bar, '"继续屏幕操作"'), 'and keeps the way back');
  ind.dispose();
});

test('the bar says whole-screen fallback while window mode borrows the screen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fallback-bar-'));
  const fallbackFile = path.join(dir, 'screen-fallback.json');
  try {
    fs.writeFileSync(fallbackFile, JSON.stringify({ active: true, until: 1e12 + 60000, code: 'window_gone', at: 1e12 }));
    const r = rig({ quiet: true, fallbackFile });
    r.ind.onNotification('item/started', {
      threadId: 't1',
      item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'get_window_state', id: 'w1', arguments: { pid: 42, window_id: 7, app_name: '微信' } }
    });
    const bar = showBar(r);
    assert.deepStrictEqual([barText(bar), cardView(bar).detail], ['正在操作 微信', '窗口级 · 全屏兜底'], 'the bar says the screen is borrowed, not taken over');

    fs.writeFileSync(fallbackFile, JSON.stringify({ active: true, until: 1e12 - 1000, code: 'window_gone', at: 1e12 }));
    r.ind.desktopFallback = null;
    r.ind._applyControl();
    assert.strictEqual(cardView(bar).detail, '正在查看窗口', 'an expired fallback is just window mode again');
    r.ind.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the bar says window mode or takeover mode, and the two read differently', () => {
  const windowRun = rig({ quiet: true });
  windowRun.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'get_window_state', id: 'w1', arguments: { pid: 42, window_id: 7, app_name: '微信' } }
  });
  const windowBar = showBar(windowRun);
  const windowText = barText(windowBar);
  assert.strictEqual(windowText, '正在操作 微信', 'a window call says window mode and names the app');
  windowRun.ind.dispose();

  const takeoverRun = rig({ quiet: true });
  takeoverRun.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'get_desktop_state', id: 'd1', arguments: { display_id: 1 } }
  });
  const takeoverBar = showBar(takeoverRun);
  const takeoverText = barText(takeoverBar);
  assert.strictEqual(takeoverText, '接管中', 'a desktop call says takeover');
  assert.notStrictEqual(windowText, takeoverText, 'the two modes must not read as the same thing');
  takeoverRun.ind.dispose();
});

test('the bar follows the latest call: desktop scope, display ids and apps reported by results', () => {
  const r = rig({ quiet: true });
  const { ind, made } = r;
  const started = (id, tool, args) => ({ threadId: 't1', item: { type: 'mcpToolCall', server: 'cua-driver', tool, id, arguments: args } });
  const completed = (id, tool, args, result) => ({ threadId: 't1', item: { type: 'mcpToolCall', server: 'cua-driver', tool, id, arguments: args, status: 'completed', result } });

  ind.onNotification('item/started', started('w1', 'click', { pid: 42, window_id: 7, target: { app: '微信' } }));
  const bar = showBar(r);
  assert.strictEqual(barText(bar), '正在操作 微信', 'target.app names the app');

  ind.onNotification('item/completed', completed('w2', 'get_window_state', { pid: 42, window_id: 7 }, {
    structuredContent: { app_name: '备忘录' }
  }));
  assert.strictEqual(barText(bar), '正在操作 备忘录', 'the tool result can name the app');

  ind.onNotification('item/started', started('d1', 'click', { scope: 'desktop', x: 10, y: 20 }));
  assert.strictEqual(barText(bar), '接管中', 'scope:"desktop" is takeover mode');

  ind.onNotification('item/started', started('d2', 'click', { display_id: 2, x: 10, y: 20 }));
  assert.strictEqual(barText(bar), '接管中', 'a display id is takeover mode');

  ind.onNotification('item/started', started('d3', 'run_steps', {
    steps: [{ tool: 'click', args: { pid: 42, window_id: 7 } }, { get_desktop_state: {} }]
  }));
  assert.strictEqual(barText(bar), '接管中', 'a batch that reads the desktop runs in takeover mode');

  ind.onNotification('item/started', started('w3', 'get_window_state', { pid: 42, window_id: 7, app: 'Notes' }));
  assert.strictEqual(barText(bar), '正在操作 Notes', 'a window call goes back to window mode');
  assert.ok(made.includes(bar));
  ind.dispose();
});

test('the card folds and opens by hand, and opens itself when there is something to say', () => {
  const r = rig({ quiet: true });
  const { ind, clock } = r;
  ind.onNotification('item/started', call('a'));
  const card = showBar(r);
  const folded = () => cardView(card).folded;
  assert.strictEqual(folded(), true, 'a follow-up run starts small');
  assert.strictEqual(cardView(card).action, 'stop', 'the stop is there in both shapes');
  card.press('unfold');
  assert.strictEqual(folded(), false);
  ind.onNotification('item/started', call('b'));
  assert.strictEqual(folded(), false, 'the next action does not fold what the user opened');
  card.press('fold');
  assert.strictEqual(folded(), true);
  ind._onEsc();
  assert.deepStrictEqual([folded(), cardView(card).detail], [false, '再按一次 Esc 停止']);
  clock.t += 1100;
  ind._applyControl();
  assert.strictEqual(folded(), true, 'and back to the user\'s choice');
  card.press('stop');
  assert.deepStrictEqual([folded(), cardView(card).title], [false, '已停止'], 'a stop is always spelled out');
  card.press('fold');
  assert.strictEqual(folded(), true, 'even then it can be put away');
  ind.dispose();
});

test('clicks beside the card go through; on it, or when in doubt, they do not', () => {
  const r = rig({ quiet: true });
  const { ind, electron } = r;
  let point = { x: 0, y: 0 };
  electron.screen.getCursorScreenPoint = () => point;
  ind.onNotification('item/started', call('a'));
  const card = showBar(r);
  const through = () => { const c = card.calls.filter((x) => Array.isArray(x) && x[0] === 'ignoreMouse').at(-1); return Boolean(c && c[1]); };
  assert.strictEqual(through(), false, 'before the page has said where the card is');
  const { x, y } = card.opts;
  card.onTitle({}, 'cocode-screen:area:290,24,86,48:1');
  assert.strictEqual(through(), true);
  point = { x: x + 300, y: y + 40 };
  ind._trackControlPointer();
  assert.strictEqual(through(), false);
  point = { x: x + 100, y: y + 40 };
  ind._trackControlPointer();
  assert.strictEqual(through(), true);
  ind.dispose();
  assert.strictEqual(ind.controlPointerTimer, null, 'nothing is polled once the card is gone');
});

test('the card stays clear of the desktop preview in the same corner', () => {
  const r = rig({ quiet: true, settings: { indicator: 'pip' } });
  r.ind.onNotification('item/started', call('a'));
  const at = { x: 1014, y: 644, width: 432, height: 288 };
  r.ind.pipWindow.getBounds = () => at;
  const b = r.ind._controlLayout();
  assert.ok(b.y + b.height <= at.y, 'the stop button is never under the preview');
  r.ind.dispose();
});

test('a stop in preview-only mode does not build a light it never had', () => {
  const r = rig({ quiet: true, settings: { indicator: 'pip' } });
  const { ind } = r;
  ind.onNotification('item/started', call('a'));
  const bar = showBar(r);
  bar.press('stop');
  assert.strictEqual(ind.screenState, 'stopped');
  assert.strictEqual(ind.glowWindows.size, 0, 'no glow window is created just to hide it');
  ind.dispose();
});

test('a stop drops what was queued, and gives the keyboard back', async () => {
  const r = rig({ quiet: true, holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, shortcuts, made } = r;
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  const bar = showBar(r);
  assert.ok(shortcuts.has('Escape'), 'the run was holding Esc');
  let fired = 0;
  ind.noticeTimer = setTimeout(() => { fired++; }, 40);
  ind.leadTimer = setTimeout(() => { fired++; }, 40);
  ind.escBypassTimer = setTimeout(() => { fired++; }, 40);
  ind.doubleEscTimer = setTimeout(() => { fired++; }, 40);
  bar.press('stop');
  assert.strictEqual(ind.noticeTimer, null);
  assert.strictEqual(ind.leadTimer, null);
  assert.strictEqual(ind.escBypassTimer, null);
  assert.strictEqual(ind.doubleEscTimer, null);
  assert.strictEqual(shortcuts.has('Escape'), false, 'the key belongs to the user again');
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.strictEqual(fired, 0, 'nothing that was queued may run after a stop');
  ind.dispose();
});

test('continuing after a stop clears the pause and leaves the grant as it was', () => {
  const r = rig({ quiet: true });
  const { ind, screenControl, esc, clock } = r;
  ind.onNotification('item/started', call('a'));
  const bar = showBar(r);
  bar.press('stop');
  assert.strictEqual(ind.screenState, 'stopped');
  clock.t += 200;
  bar.press('resume');
  assert.strictEqual(ind.screenState, 'stopped', 'the second click of a double click does not undo the stop');
  assert.deepStrictEqual(screenControl.pauseWrites, [true]);
  clock.t += 1000;
  bar.press('resume');
  assert.ok(esc.started >= 2, 'the quiet watcher is started again after a stop released it');
  assert.deepStrictEqual(screenControl.pauseWrites, [true, false], 'the pause file is cleared');
  assert.strictEqual(screenControl.resumes, 1, 'and the session runs again');
  assert.strictEqual(ind.screenState, 'running');
  assert.ok(barCalls(bar, '"正在操作窗口"'), 'the bar goes back to offering the stop');
  assert.strictEqual(ind.owns(bar), true, 'still our window');
  ind.dispose();
});

test('after a yield the bar offers the way back, and pressing it resumes', () => {
  const r = takeoverRig({ quiet: true, holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, shortcuts, screenControl } = r;
  ind.onNotification('item/started', call('a'));
  ind._onEsc();
  assert.strictEqual(ind.screenState, 'yielded');
  assert.strictEqual(shortcuts.has('Escape'), false);
  const bar = showBar(r);
  assert.ok(barCalls(bar, '"已让行，点击继续"'));
  bar.press('resume');
  assert.strictEqual(ind.screenState, 'running');
  assert.ok(!screenControl.pauseWrites.includes(true), 'a yield never paused anything');
  assert.ok(shortcuts.has('Escape'), 'the shortcut is held again');
  ind.dispose();
});

test('the relay can still borrow Esc for the one press it sends to an app', async () => {
  const r = rig({ holdEsc: true, electronOpts: { withShortcut: true } });
  const { ind, shortcuts } = r;
  ind.onNotification('item/started', call('a'));
  assert.ok(shortcuts.has('Escape'));
  ind._bypassEscOnce();
  assert.strictEqual(shortcuts.has('Escape'), false, 'the AI\'s own Esc reaches the app it is driving');
  await new Promise((resolve) => setTimeout(resolve, 760));
  assert.ok(shortcuts.has('Escape'), 'and the shortcut comes back while the run still wants it');
  ind.dispose();
});

test('a stop also releases the borrowed Esc and does not take it back', async () => {
  const { ind, shortcuts } = rig({ holdEsc: true, electronOpts: { withShortcut: true } });
  ind.onNotification('item/started', call('a'));
  ind._bypassEscOnce();
  ind.stopScreen('stopped_by_user');
  await new Promise((resolve) => setTimeout(resolve, 760));
  assert.strictEqual(shortcuts.has('Escape'), false, 'a queued bypass must not re-arm the key after a stop');
  ind.dispose();
});

test('the Esc watcher only asks whether the key is down: it never takes the key', () => {
  const { helperCommand, EscWatcher } = require('../src/main/esc-watch.cjs');
  const [mac, macArgs] = helperCommand('darwin');
  assert.strictEqual(mac, '/usr/bin/osascript');
  assert.ok(macArgs.join(' ').includes('CGEventSourceKeyState'));
  const [win, winArgs] = helperCommand('win32');
  assert.strictEqual(win, 'powershell.exe');
  const decoded = Buffer.from(winArgs[winArgs.length - 1], 'base64').toString('utf16le');
  assert.ok(decoded.includes('GetAsyncKeyState(27)'));
  assert.strictEqual(helperCommand('linux'), null, 'where it cannot be done quietly it says so');
  assert.strictEqual(new EscWatcher({ platform: 'linux' }).supported, false);
  const src = fs.readFileSync(path.join(ROOT, 'src/main/esc-watch.cjs'), 'utf-8');
  assert.ok(!/globalShortcut|CGEventTap|SetWindowsHookEx/.test(src.replace(/\/\*[\s\S]*?\*\//, '')), 'no hook, no shortcut');
});

test('the Esc watcher reports one press per key-down and stops cleanly', () => {
  const { EscWatcher } = require('../src/main/esc-watch.cjs');
  const { EventEmitter } = require('events');
  const kids = [];
  const spawn = () => { const k = new EventEmitter(); k.stdout = new EventEmitter(); k.stderr = new EventEmitter(); k.killed = false; k.kill = () => { k.killed = true; }; kids.push(k); return k; };
  let presses = 0;
  const w = new EscWatcher({ platform: 'darwin', spawn, onEsc: () => presses++ });
  assert.strictEqual(w.start(), true);
  kids[0].stderr.emit('data', 'ESC\n');          // osascript logs on stderr
  kids[0].stdout.emit('data', 'noise\nES');      // a line split over two chunks
  kids[0].stdout.emit('data', 'C\n');
  assert.strictEqual(presses, 2);
  w.stop();
  assert.strictEqual(kids[0].killed, true);
  kids[0].stdout.emit('data', 'ESC\n');
  assert.strictEqual(presses, 2, 'nothing is reported once it is stopped');
});

heading('\nscreen indicator: the preview feed\n');

const RELAY = path.join(ROOT, 'src', 'main', 'mcp-image-relay.cjs');
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function runRelay(pipDir) {
  const server = path.join(pipDir, '..', 'fake-server.cjs');
  fs.writeFileSync(server, `
    const result = { content: [{ type: 'image', data: ${JSON.stringify(PNG_B64)}, mimeType: 'image/png' }], structuredContent: { app_name: 'Notes', window_title: 'Groceries', big: 'x' } };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result }) + '\\n');
  `);
  const res = spawnSync(process.execPath, [RELAY, process.execPath, server], { env: { ...process.env, COCODE_PIP_DIR: pipDir }, input: '', encoding: 'utf-8', timeout: 20000 });
  return JSON.parse(res.stdout.trim().split('\n')[0]);
}

test('without the flag no screenshot touches the disk', () => {
  const dir = path.join(tmpHome, 'off', 'pip');
  fs.mkdirSync(dir, { recursive: true });
  const out = runRelay(dir);
  assert.strictEqual(out.result.structuredContent, undefined, 'the relay still does its original job');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('with the flag the latest frame and its app are left for the preview', () => {
  const dir = path.join(tmpHome, 'on', 'pip');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.enabled'), '1');
  const out = runRelay(dir);
  assert.strictEqual(out.result.structuredContent, undefined);
  assert.ok(out.result.content.some((c) => c.type === 'image'), 'the model still gets the picture');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf-8'));
  assert.strictEqual(meta.app, 'Notes');
  assert.strictEqual(meta.title, 'Groceries');
  assert.ok(meta.seq > 0);
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, meta.file)), Buffer.from(PNG_B64, 'base64'));
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), 'writes are atomic');
});

test('the feed lives under the profile and is handed to the relay', () => {
  assert.ok(PIP_DIR.startsWith(tmpHome));
  assert.ok(/COCODE_PIP_DIR/.test(read('src/main/screen-control.cjs')));
});

heading('\nscreen indicator: wiring\n');

test('every engine feeds it, an engine that stops resets it, and the glow windows are not "the app window"', () => {
  const main = read('src/main.cjs');
  assert.strictEqual((main.match(/screenIndicator\.onNotification\(method, params\)/g) || []).length, 3);
  assert.ok(/state\.status !== 'ready'\) screenIndicator\.reset\(\)/.test(main));
  assert.ok(/screenIndicator\.owns\(w\)/.test(main));
  assert.ok(/screenIndicator\.dispose\(\)/.test(main));
});

test('the settings default to glow and migrate legacy auto without changing approval', () => {
  const s = read('src/main/settings.cjs');
  assert.ok(/indicator: \['glow', 'pip', 'both', 'off'\]\.includes\(sc\.indicator\) \? sc\.indicator : 'glow'/.test(s));
  assert.ok(/glowStyle: \['rainbow', 'orange'\]\.includes\(sc\.glowStyle\) \? sc\.glowStyle : 'rainbow'/.test(s));
  const { loadSettings, updateSettings } = require('../src/main/settings.cjs');
  assert.strictEqual(loadSettings().screenControl.indicator, 'glow');
  assert.strictEqual(updateSettings({ screenControl: { indicator: 'auto', approval: 'auto' } }).screenControl.indicator, 'glow');
  assert.strictEqual(loadSettings().screenControl.approval, 'auto');
  const ui = read('src/renderer/security.js');
  const choices = ui.slice(ui.indexOf('const INDICATORS ='), ui.indexOf('const GLOW_STYLES ='));
  assert.ok(!choices.includes("'auto'"));
  for (const key of ['glow', 'pip', 'both', 'off']) assert.ok(choices.includes(`'${key}'`));
});

test('the chosen look reaches the overlay page', () => {
  const sent = [];
  const { electron, made } = fakeElectron();
  const ind = new ScreenIndicator({ electron, getSettings: () => ({ screenControl: { glowStyle: 'orange' } }), send: () => {}, supported: true });
  ind.onNotification('item/started', call('a'));
  made[0].onLoad();
  assert.ok(made[0].calls.some((c) => typeof c === 'string' && /dataset\.style='orange'/.test(c)));
  ind.dispose();
  const ind2 = new ScreenIndicator({ electron: fakeElectron().electron, getSettings: () => ({}), send: (c, p) => sent.push(p), supported: true });
  const fe = fakeElectron();
  const ind3 = new ScreenIndicator({ electron: fe.electron, getSettings: () => ({}), send: () => {}, supported: true });
  ind3.onNotification('item/started', call('a'));
  fe.made[0].onLoad();
  assert.ok(fe.made[0].calls.some((c) => typeof c === 'string' && /dataset\.style='rainbow'/.test(c)), 'rainbow is the default');
  ind2.dispose();
  ind3.dispose();
});

test('the menu strip keeps its top edge, and only the main window drops its own top', () => {
  // dataset writes create attributes even when the value is empty, and the page's
  // CSS matches data-topbar / data-suppress-top by presence. Clearing either one
  // with '' therefore hid every edge: the strip hid its own top, and the main
  // window hid the other three. Both windows must remove what does not apply.
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  const js = (w) => w.calls.filter((c) => typeof c === 'string').join('\n');
  const bars = made.filter(isBarWin);
  const mains = made.filter((w) => !isBarWin(w));
  if (process.platform !== 'darwin') {
    assert.strictEqual(bars.length, 0, 'non-macOS desktops do not need a menu strip');
    for (const main of mains) {
      assert.ok(/delete h\.dataset\.topbar/.test(js(main)));
      assert.ok(/delete h\.dataset\.suppressTop/.test(js(main)), 'the full top edge remains visible');
    }
    ind.dispose();
    return;
  }
  assert.ok(bars.length >= 1, 'the menu strip exists');
  for (const bar of bars) {
    assert.ok(/dataset\.topbar='1'/.test(js(bar)), 'the strip draws the top edge');
    assert.ok(/delete h\.dataset\.suppressTop/.test(js(bar)), 'and keeps its own top');
    assert.ok(!/dataset\.(topbar|suppressTop)=''/.test(js(bar)), 'no empty attribute');
  }
  for (const main of mains) {
    assert.ok(/delete h\.dataset\.topbar/.test(js(main)), 'the main window is not a strip');
    assert.ok(!/dataset\.(topbar|suppressTop)=''/.test(js(main)), 'no empty attribute');
  }
  assert.ok(/dataset\.suppressTop='1'/.test(js(mains[0])), 'the main window suppresses its top under the strip');
  ind.dispose();
});

test('the menu strip carries the top corners and the real menu height', () => {
  const html = read('src/renderer/glow.html');
  assert.ok(/html\[data-topbar\] \.left, html\[data-topbar\] \.right/.test(html), 'the strip keeps both side strips');
  assert.ok(/clip-path: inset\(0 0 calc\(100% - var\(--menu/.test(html), 'clipped to the menu height');
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  const js = (w) => w.calls.filter((c) => typeof c === 'string').join('\n');
  const bars = made.filter(isBarWin);
  if (process.platform !== 'darwin') {
    assert.strictEqual(bars.length, 0, 'non-macOS desktops do not create a menu strip');
    ind.dispose();
    return;
  }
  assert.ok(bars.length >= 1, 'the menu strip exists');
  assert.ok(/setProperty\('--menu','34px'\)/.test(js(bars[0])), 'the primary display menu height');
  assert.ok(/setProperty\('--menu','25px'\)/.test(js(bars[1])), 'the second display measures its own menu');
  ind.dispose();
});

test('the glow stays a thin band, not a wash over the work', () => {
  const html = read('src/renderer/glow.html');
  const js = read('src/renderer/glow.js');
  // The band is a share of the short edge, so the same look holds on a small
  // laptop, a 4K display and a Retina panel (innerWidth is in CSS pixels).
  assert.ok(/Math\.min\(window\.innerWidth, window\.innerHeight\)/.test(js), 'the band follows the screen');
  assert.ok(/0\.045/.test(js), 'about 4.5% of the short edge');
  assert.ok(/Math\.max\(28, Math\.min\(56/.test(js), 'clamped between 28 and 56px');
  const spreads = [...html.matchAll(/inset 0 0 (\d+)px (\d+)px/g)].map((m) => Number(m[1]) + Number(m[2]));
  assert.ok(Math.max(...spreads) <= 80, `orange spread ${spreads}`);
  // A promoted 200%-long gradient tiles into compositor layers, and the tile
  // edge shows as a 1px seam that travels with the flow: a flicker at the
  // top-left corner. The band must stay in the edge's layer and repaint.
  assert.ok(!/#rainbow i \{[^}]*will-change/.test(html), 'the moving band is not its own composited layer');
});

test('menu-bar strip and full display calculate the same glow width', () => {
  const vm = require('vm');
  const source = read('src/renderer/glow.js');
  function render(width, height, displayHeight) {
    const values = new Map();
    const root = {
      dataset: displayHeight ? { topbar: '1' } : {},
      style: { setProperty: (k, v) => values.set(k, v), getPropertyValue: (k) => k === '--screen-h' ? `${displayHeight}px` : '' }
    };
    const window = { innerWidth: width, innerHeight: height, addEventListener() {} };
    vm.runInNewContext(source, { window, document: { documentElement: root } });
    return values.get('--fade');
  }
  for (const [w, h] of [[1470, 956], [1920, 1080], [800, 600]]) {
    assert.strictEqual(render(w, 90, h), render(w, h, 0));
  }
});

test('the renderer has the preview, the setting row and the translations', () => {
  assert.ok(/src="screen-pip\.js"/.test(read('src/renderer/index.html')));
  assert.ok(/screenIndicator: subscribe\('screen:indicator'\)/.test(read('src/preload.cjs')));
  assert.ok(/screenFrame: subscribe\('screen:frame'\)/.test(read('src/preload.cjs')));
  assert.ok(/api\.screen\.set\(\{ indicator: key \}\)/.test(read('src/renderer/security.js')));
  const en = read('src/renderer/i18n-en.js');
  for (const s of ['屏幕光晕', '画中画', '操作提示', '等待画面…', '正在操作 · {0}']) assert.ok(en.includes(`"${s}"`), s);
});

test('the preview card is taken out of the page when the work ends, so its pulse never idles', () => {
  const pip = read('src/renderer/screen-pip.js');
  assert.ok(/card\.remove\(\);\s*\n\s*card = imgEl = /.test(pip), 'destroy() removes the node');
  assert.ok(/if \(card === el && !wanted\(\)\) destroy\(\);/.test(pip), 'and the fade-out ends in destroy()');
});

test('the glow page cannot take input or run anything', () => {
  const html = read('src/renderer/glow.html');
  const js = read('src/renderer/glow.js');
  assert.ok(/pointer-events: none/.test(html));
  assert.ok(/Content-Security-Policy/.test(html));
  assert.ok(/script-src 'self'/.test(html), 'only the page\'s own script may run');
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'no inline script');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handlers');
  assert.ok(!/\brequire\(|\bprocess\./.test(js), 'the page script stays in the sandbox');
  assert.ok(!/\brequire\(|\bprocess\./.test(read('src/shared/glow-motion.js')), 'and so does the motion it loads');
  assert.ok(/prefers-reduced-motion/.test(read('src/renderer/glow.js')));
  assert.ok(/reduce\.matches/.test(js), 'reduced motion keeps the band still');
});

heading('\nscreen indicator: the breath and the flow\n');

const GlowMotion = require('../src/shared/glow-motion.js');

/** Largest change of any drawn value between two frames `step` ms apart over [from, to]. */
function largestStep(clockAt, from, to, step = 16) {
  let prev = GlowMotion.frame(clockAt(from), from);
  let worst = 0;
  for (let t = from + step; t <= to; t += step) {
    const f = GlowMotion.frame(clockAt(t), t);
    const flow = Math.abs(f.flow - prev.flow);
    worst = Math.max(worst, Math.abs(f.glow - prev.glow), Math.abs(f.spread - prev.spread), Math.min(flow, 1 - flow));
    prev = f;
  }
  return worst;
}

test('a breath draws in faster than it lets go, and rests softly at both turns', () => {
  const B = GlowMotion.BREATH_MS;
  assert.strictEqual(GlowMotion.breathe(0), 0, 'the light comes on gathered');
  const peak = [...Array(600).keys()].map((i) => i * B / 600).reduce((a, t) => (GlowMotion.breathe(t) > GlowMotion.breathe(a) ? t : a), 0);
  assert.ok(peak > 0.3 * B && peak < 0.5 * B, `fully open before mid-breath (${peak}ms of ${B})`);
  assert.ok(Math.abs(GlowMotion.breathe(B) - GlowMotion.breathe(0)) < 1e-9, 'one breath loops seamlessly');
  // No corner at the turns: the slope flattens out there.
  assert.ok(GlowMotion.breathe(60) < 0.01 && 1 - GlowMotion.breathe(peak + 60) < 0.01, 'still for a moment at both ends');
  assert.ok(B >= 3800 && B <= 5000, 'a lively breath, still soft at 4.2s');
});

test('the band widens a moment after it brightens', () => {
  const clock = GlowMotion.begin(0);
  const f = GlowMotion.frame(clock, 1000);
  assert.ok(f.glow > f.spread, 'on the in-breath the brightness leads');
});

test('thinking slows the colours and quiets the breath without stopping either, and never jumps', () => {
  const start = 1e12;
  const at = (t) => {
    let c = GlowMotion.begin(start);
    if (t >= start + 7000) c = GlowMotion.turn(c, true, start + 7000);
    if (t >= start + 20000) c = GlowMotion.turn(c, false, start + 20000);
    return c;
  };
  assert.ok(largestStep(at, start, start + 30000) < 0.02, 'every 16ms frame is a small step, across both changes');
  const resting = at(start + 19000);
  // Share of the colour loop travelled between two moments, handling the wrap.
  const travel = (c, from, to) => {
    const d = GlowMotion.frame(c, to).flow - GlowMotion.frame(c, from).flow;
    return (d + 1) % 1;
  };
  const restingTravel = travel(resting, start + 17000, start + 19000);
  const workingTravel = travel(at(start), start + 1000, start + 3000);
  assert.ok(restingTravel > workingTravel * 0.25, `the colours keep drifting while thinking (${restingTravel.toFixed(3)} of a loop)`);
  assert.ok(restingTravel < workingTravel * 0.75, `but slower than while working (${restingTravel.toFixed(3)} vs ${workingTravel.toFixed(3)})`);
  const swing = (c, from) => {
    const v = [...Array(60).keys()].map((i) => GlowMotion.frame(c, from + i * 100).glow);
    return Math.max(...v) - Math.min(...v);
  };
  const working = swing(at(start), start);
  const thinking = swing(resting, start + 13000);
  assert.ok(thinking > 0.2, 'the light still breathes while the model thinks');
  assert.ok(thinking > working * 0.5, `clearly, not a flicker (${thinking.toFixed(2)} vs ${working.toFixed(2)})`);
  assert.ok(thinking < working * 0.85, `but shallower (${thinking.toFixed(2)} vs ${working.toFixed(2)})`);
});

test('turning to the state it is already in changes nothing', () => {
  const c = GlowMotion.begin(5000);
  assert.strictEqual(GlowMotion.turn(c, false, 9000), c);
  const idle = GlowMotion.turn(c, true, 9000);
  assert.strictEqual(GlowMotion.turn(idle, true, 12000), idle);
});

const clockSent = (w) => w.calls.filter((c) => typeof c === 'string').map((c) => {
  const m = c.match(/setGlowClock\((.*?)\);\}\)\(\)$/);
  return m ? JSON.parse(m[1]) : undefined;
});

test('every update hands each window the same clock, and repeating it does not move the light', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  ind._applyAll();
  ind._applyAll();
  const sent = made.map((w) => clockSent(w).filter(Boolean));
  assert.ok(sent[0].length >= 2, 'the clock reaches the page with each update');
  const first = JSON.stringify(sent[0][0]);
  for (const list of sent) for (const c of list) assert.strictEqual(JSON.stringify(c), first, 'one unchanged clock for every window and update');
  assert.ok(!made.some((w) => w.calls.some((c) => typeof c === 'string' && /--glow-delay/.test(c))), 'no per-update delay any more');
  ind.dispose();
});

test('the model pausing turns the clock without a jump, and the next action turns it back', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made[0].onLoad();
  const before = ind.glowClock;
  ind._onIdle(true);
  const resting = ind.glowClock;
  assert.strictEqual(resting.idle, true);
  assert.ok(clockSent(made[0]).some((c) => c && c.idle === true), 'the page hears it');
  const t = resting.at;
  const a = GlowMotion.frame(before, t);
  const b = GlowMotion.frame(resting, t);
  assert.ok(Math.abs(a.glow - b.glow) < 1e-9 && Math.abs(a.flow - b.flow) < 1e-9, 'same frame at the moment it turns');
  ind._onIdle(false);
  assert.strictEqual(ind.glowClock.idle, false);
  ind.dispose();
});

test('a light that comes back while fading keeps its breath; one that went out starts afresh', () => {
  const { ind, made } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made[0].onLoad();
  const first = ind.glowClock;
  ind._endGlow();
  ind._glow(true);
  assert.strictEqual(ind.glowClock, first, 'back within the fade: no restart');
  ind._endGlow();
  ind.glowOffAt -= 5000;
  ind._glow(true);
  assert.notStrictEqual(ind.glowClock, first, 'after the fade: a fresh in-breath');
  assert.strictEqual(ind.glowClock.breath, 0);
  ind.dispose();
});

test('the glow page loads the shared motion before its own script', () => {
  const html = read('src/renderer/glow.html');
  const motion = html.indexOf('src="../shared/glow-motion.js"');
  assert.ok(motion > 0 && motion < html.indexOf('src="glow.js"'));
  const keyframes = [...html.matchAll(/@keyframes ([\w-]+)/g)].map((m) => m[1]);
  assert.deepStrictEqual(keyframes, [], 'no CSS animation left on the light to fight the frames glow.js writes');
});


heading('\nscreen indicator: the takeover HUD at the top of the screen\n');

/** The latest view the HUD page was told to show. */
function hudView(w) {
  const calls = w.calls.filter((c) => typeof c === 'string' && c.includes('setHud('));
  for (let i = calls.length - 1; i >= 0; i--) {
    const m = /setHud\((\{.*\})\)/.exec(calls[i]);
    if (!m) continue;
    try { return JSON.parse(m[1]); } catch (_) {}
  }
  return null;
}

test('takeover shows a click-through HUD with the current action at the top of the screen', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'h1', arguments: { scope: 'desktop', x: 10, y: 20, app: '微信' } }
  });
  const hud = r.ind.hud;
  assert.ok(hud, 'a takeover run gets the top HUD');
  assert.notStrictEqual(hud, r.ind.control, 'separate from the stop bar');
  assert.strictEqual(hud.opts.focusable, false, 'it never takes keyboard focus');
  assert.ok(hud.calls.some((c) => Array.isArray(c) && c[0] === 'ignoreMouse' && c[1] === true), 'never blocks the pointer');
  assert.ok(hud.calls.some((c) => Array.isArray(c) && c[0] === 'workspaces' && c[1] === true));
  assert.strictEqual(hud.visible, true);
  assert.ok(hud.calls.some((c) => Array.isArray(c) && c[0] === 'protect' && c[1] === true), 'kept out of captures');
  assert.strictEqual(hud.opts.y, 34, 'the window starts right under the menu bar; the page leaves the gap above the pill');
  assert.strictEqual(hud.opts.x, Math.round((1470 - 760) / 2), 'centred on the display');
  hud.onLoad();
  const view = hudView(hud);
  assert.strictEqual(view.modeLabel, 'AI 正在接管你的电脑');
  assert.strictEqual(view.action, '正在点击 · 微信');
  assert.strictEqual(view.voiceActive, false);
  assert.strictEqual(r.ind.owns(hud), true);
  r.ind.dispose();
});

test('no HUD in window mode; takeover keeps it even for a window-scoped call', () => {
  const win = rig({ quiet: true });
  win.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'h2', arguments: { pid: 42, window_id: 7, x: 1, y: 2, app_name: '微信' } }
  });
  assert.strictEqual(win.ind.hud, null, 'window mode keeps only the glow and stop bar');
  win.ind.dispose();

  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const take = rig({ quiet: true, screenControl: sc });
  take.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'get_window_state', id: 'h3', arguments: { pid: 42, window_id: 7, app_name: '备忘录' } }
  });
  assert.ok(take.ind.hud && take.ind.hud.visible, 'takeover keeps the HUD even when the latest call names one window');
  take.ind.hud.onLoad();
  assert.strictEqual(hudView(take.ind.hud).action, '正在查看窗口 · 备忘录');
  take.ind.dispose();
});

test('the HUD follows the display_id the latest call names, and returns to primary without one', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  const started = (id, tool, args) => ({ threadId: 't1', item: { type: 'mcpToolCall', server: 'cua-driver', tool, id, arguments: args } });
  r.ind.onNotification('item/started', started('md1', 'get_desktop_state', { display_id: 2 }));
  assert.strictEqual(r.ind.hudBounds, '2050,25,760,264', 'centred on display 2 (x=1470 + (1920-760)/2)');
  r.ind._ensureControlSafely();
  r.ind._applyControl();
  assert.strictEqual(r.ind.controlBounds, '2990,984,400,96', 'the stop bar moves to the target display too (bottom-right)');
  r.ind.onNotification('item/started', started('md2', 'run_steps', { steps: [{ click: { display_id: 1, x: 1, y: 2 } }] }));
  assert.strictEqual(r.ind.hudBounds, '355,34,760,264', 'display 1 is the fake primary (0 + (1470-760)/2, workArea.y 34)');
  assert.strictEqual(r.ind.controlBounds, '1070,860,400,96', 'the stop bar follows back to the primary display');
  r.ind.onNotification('item/started', started('md3', 'click', { pid: 42, window_id: 7, x: 1, y: 2 }));
  assert.strictEqual(r.ind.hudBounds, '355,34,760,264', 'a call without a display falls back to the primary display');
  r.ind.dispose();
});

test('the dictation line appears under the action and clears when recording ends', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'type_text', id: 'h4', arguments: { scope: 'desktop', text: 'hi', app: '备忘录' } }
  });
  const hud = r.ind.hud;
  hud.onLoad();
  assert.strictEqual(hudView(hud).action, '正在输入文字 · 备忘录');
  r.ind.setVoiceHud({ active: true, text: '' });
  assert.strictEqual(hudView(hud).voiceActive, true);
  assert.strictEqual(hudView(hud).voiceText, '正在聆听…');
  r.ind.setVoiceHud({ active: true, text: '帮我打开微信' });
  assert.strictEqual(hudView(hud).voiceActive, true);
  assert.strictEqual(hudView(hud).voiceText, '帮我打开微信');
  r.ind.setVoiceHud({ active: false, text: '' });
  assert.strictEqual(hudView(hud).voiceActive, false);
  r.ind.dispose();
});

/** Did the page get told to fold up since its last update? */
const folded = (w) => {
  const calls = w.calls.filter((c) => typeof c === 'string' && /setHud\(|hudLeave\(/.test(c));
  return calls.length > 0 && calls[calls.length - 1].includes('hudLeave(');
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the dictation line comes through the shared reporter, and voice keeps the HUD up after the run', async () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'get_desktop_state', id: 'h5', arguments: {} }
  });
  const hud = r.ind.hud;
  hud.onLoad();
  require('../src/main/screen-indicator.cjs').reportVoiceHud({ active: true, text: '向下滚动' });
  assert.strictEqual(hudView(hud).voiceText, '向下滚动');
  r.ind.setVoiceHud({ active: false, text: '' });

  r.ind._yield();
  assert.strictEqual(hudView(hud).tone, 'yield');
  assert.ok(hudView(hud).action.includes('已让行'));
  r.ind.stopScreen('stopped_by_user');
  assert.strictEqual(hudView(hud).tone, 'stop');
  assert.strictEqual(hudView(hud).action, '已停止');
  r.ind.tracker.reset();
  assert.strictEqual(r.ind.tracker.active, false);
  assert.strictEqual(folded(hud), false, 'it waits a moment: the next sentence may be about to start');
  await wait(800);
  assert.strictEqual(folded(hud), true, 'then the pill folds up');
  assert.strictEqual(hud.visible, true, 'on screen until it has');
  await wait(500);
  assert.strictEqual(hud.visible, false, 'nothing is showing and nobody is dictating: the HUD goes away with the run');

  r.ind.setVoiceHud({ active: true, text: '打开微信' });
  assert.strictEqual(hud.visible, true, 'dictation alone keeps the takeover HUD visible');
  assert.strictEqual(folded(hud), false, 'and opens the pill again');
  r.ind.setVoiceHud({ active: false, text: '' });
  await wait(300);
  r.ind.setVoiceHud({ active: true, text: '' });
  await wait(600);
  assert.strictEqual(folded(hud), false, 'a pause between two sentences does not close it');
  r.ind.setVoiceHud({ active: false, text: '' });
  await wait(1300);
  assert.strictEqual(hud.visible, false);
  assert.strictEqual(r.ind.tracker.active, false);
  r.ind.dispose();
});

test('withdrawing the grant folds the HUD without waiting, a full-screen app hides it at once', async () => {
  const watch = {};
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc, fullscreenWatcher: (opts) => { watch.onChange = opts.onChange; return { start: () => true, stop() {} }; } });
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'g1', arguments: { scope: 'desktop', x: 1, y: 2 } }
  });
  const hud = r.ind.hud;
  hud.onLoad();
  watch.onChange(true);
  assert.strictEqual(hud.visible, false, 'nothing is drawn over a full-screen app, not even a farewell');
  assert.strictEqual(folded(hud), true, 'and the hidden page is at rest');
  watch.onChange(false);
  assert.strictEqual(hud.visible, true);
  assert.strictEqual(folded(hud), false);

  sc.mode = 'off';
  r.ind._syncFromSession();
  assert.strictEqual(folded(hud), true, 'the user took the grant back: no lingering');
  await wait(500);
  assert.strictEqual(hud.visible, false);
  r.ind.dispose();
  assert.strictEqual(hud.destroyed, true);
  assert.strictEqual(r.ind.hudTimer, null, 'no timer is left behind');
});

test('the HUD is told about each action once, and rests while the model thinks', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  const started = (id) => ({ threadId: 't1', item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id, arguments: { scope: 'desktop', x: 1, y: 2, app: '微信' } } });
  r.ind.onNotification('item/started', started('b1'));
  const hud = r.ind.hud;
  hud.onLoad();
  const updates = () => hud.calls.filter((c) => typeof c === 'string' && c.includes('setHud(')).length;
  assert.strictEqual(hudView(hud).busy, true);
  assert.strictEqual(hudView(hud).beat, 'b1');
  const before = updates();
  r.ind._applyHud();
  r.ind._applyControl();
  assert.strictEqual(updates(), before, 'redrawing the same state sends nothing');
  r.ind.onNotification('item/started', started('b2'));
  assert.strictEqual(updates(), before + 1);
  assert.strictEqual(hudView(hud).beat, 'b2', 'the same action again is still a new beat');
  r.ind._onIdle(true);
  assert.strictEqual(hudView(hud).busy, false);
  assert.strictEqual(hudView(hud).action, '等待下一步…');
  r.ind._onIdle(false);
  r.ind._yield();
  assert.strictEqual(hudView(hud).busy, false, 'the agent has handed the screen back');
  r.ind.dispose();
});

/** An open takeover session with its HUD loaded and the buttons at (500,20)-(640,50) of the window. */
function sessionRig(ui = {}) {
  const r = takeoverRig({ quiet: true });
  r.pointer = { x: 0, y: 0 };
  r.electron.screen.getCursorScreenPoint = () => r.pointer;
  r.ind.setTakeoverHud({ active: true, mic: 'on', turn: false, ...ui });
  const hud = r.ind.hud;
  hud.onLoad();
  for (const name of ['focus', 'setFocusable']) hud[name] = (v) => { hud.calls.push([name, v]); };
  r.hud = hud;
  r.say = (action, data = '') => hud.onTitle({}, `cocode-hud:${action}:${data}:${hud.calls.length}`);
  r.say('tools', '500,20,140,30');
  r.over = (x, y) => { r.pointer = { x: r.ind.hudFrame.x + x, y: r.ind.hudFrame.y + y }; r.ind._trackHudPointer(); };
  r.passThrough = () => hud.calls.filter((c) => Array.isArray(c) && c[0] === 'ignoreMouse').at(-1)[1];
  return r;
}

test('a takeover session keeps the HUD up between tasks, with its own buttons instead of the stop bar', () => {
  const r = sessionRig();
  let v = hudView(r.hud);
  assert.strictEqual(r.hud.visible, true, 'nothing has been operated yet');
  assert.strictEqual(v.modeLabel, '接管模式');
  assert.strictEqual(v.action, '说出你想做的事');
  assert.deepStrictEqual([v.tools.mic, v.tools.run, v.tools.typing], ['on', 'idle', false]);
  r.ind.setTakeoverHud({ active: true, mic: 'off', turn: false });
  assert.strictEqual(hudView(r.hud).action, '麦克风已关闭，可以打字');
  r.ind.setTakeoverHud({ active: true, mic: 'on', turn: true });
  v = hudView(r.hud);
  assert.strictEqual(v.action, '正在思考…');
  assert.strictEqual(v.tools.run, 'stop');
  r.ind.onNotification('item/started', call('s1'));
  r.ind._ensureControlSafely();
  assert.ok(!r.ind.control || !r.ind.control.visible, 'one bar, not two');
  r.ind.setTakeoverHud({ active: false });
  assert.strictEqual(hudView(r.hud).tools, null);
  r.ind.dispose();
});

test('only the HUD buttons take the mouse, and never while the agent drives the pointer', () => {
  const r = sessionRig();
  r.over(100, 30);
  assert.strictEqual(r.passThrough(), true, 'the text of the pill lets clicks through');
  r.over(560, 30);
  assert.strictEqual(r.passThrough(), false, 'the buttons can be pressed');
  const item = { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'p1', arguments: { scope: 'desktop', x: 1, y: 2 } };
  r.ind.onNotification('item/started', { threadId: 't1', item });
  assert.strictEqual(r.passThrough(), true, 'an agent click aimed under the buttons reaches the app');
  r.ind.onNotification('item/completed', { threadId: 't1', item });
  assert.strictEqual(r.passThrough(), false);
  r.ind.onNotification('item/started', { threadId: 't1', item: { ...item, id: 'p2', tool: 'get_window_state' } });
  assert.strictEqual(r.passThrough(), false, 'looking does not move the pointer');
  r.ind.dispose();
});

test('the HUD buttons stop and resume here, and hand microphone and exit to the page', () => {
  const r = sessionRig({ turn: true });
  r.ind.onNotification('item/started', call('b1'));
  r.say('stop');
  assert.deepStrictEqual(r.screenControl.stops.at(-1), 'stopped_by_user');
  assert.strictEqual(hudView(r.hud).tools.run, 'resume');
  assert.strictEqual(r.hud.visible, true, 'stopping keeps listening');
  r.say('resume');
  assert.strictEqual(hudView(r.hud).tools.run, 'resume', 'a double click on stop stays a stop');
  r.clock.t += 1000;
  r.say('resume');
  assert.strictEqual(hudView(r.hud).tools.run, 'stop');
  r.say('mic');
  r.say('exit');
  assert.deepStrictEqual(r.sent.filter((m) => m[0] === 'screen:takeover-action').map((m) => m[1].action), ['mic', 'exit']);
  r.ind.dispose();
});

test('typing borrows the keyboard and returns it before the text is sent', async () => {
  const r = sessionRig();
  r.say('type');
  assert.strictEqual(hudView(r.hud).tools.typing, true);
  assert.ok(r.hud.calls.some((c) => c[0] === 'setFocusable' && c[1] === true) && r.hud.calls.some((c) => c[0] === 'focus'));
  assert.strictEqual(r.passThrough(), false);
  const run = r.hud.webContents.executeJavaScript;
  r.hud.webContents.executeJavaScript = (code) => (code.includes('hudTakeText') ? Promise.resolve(' 打开日历 ') : run(code));
  r.say('send');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(r.sent.at(-1), ['screen:takeover-action', { action: 'send', text: '打开日历' }]);
  assert.strictEqual(hudView(r.hud).tools.typing, false);
  assert.ok(r.hud.calls.some((c) => c[0] === 'setFocusable' && c[1] === false));
  assert.strictEqual(r.hud.visible, true);
  r.say('type');
  r.ind._onEsc();
  assert.strictEqual(hudView(r.hud).tools.typing, false, 'Esc leaves the field and nothing else');
  assert.deepStrictEqual(r.screenControl.yields, []);
  r.ind.dispose();
});

test('listening alone does not watch for a user takeover; operating does', () => {
  const r = sessionRig();
  r.ind.setVoiceHud({ active: true, text: '' });
  assert.strictEqual(r.ind.activityTimer, null, 'moving the mouse while idle takes nothing back');
  r.ind.onNotification('item/started', call('w1'));
  assert.ok(r.ind.activityTimer);
  r.ind.dispose();
});

test('in takeover the heads-up is a line in the HUD, then the action takes its place', () => {
  const r = takeoverRig();
  r.ind.onNotification('item/started', call('n1'));
  r.ind.hud.onLoad();
  assert.strictEqual(hudView(r.ind.hud).action, '按 Esc 让行，双击 Esc 停止');
  r.ind._clearNotice();
  assert.strictEqual(hudView(r.ind.hud).action, '正在点击');
  r.ind.dispose();
});

test('dictation does not bring up the HUD outside takeover mode', () => {
  const r = rig({ quiet: true });
  r.ind.setVoiceHud({ active: true, text: '打开微信' });
  assert.strictEqual(r.ind.hud, null);
  r.ind.dispose();
});


test('the HUD carries clamped mic level and phase, and keeps the old dictation path working', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'h6', arguments: { scope: 'desktop', x: 1, y: 2, app: '微信' } }
  });
  const hud = r.ind.hud;
  hud.onLoad();

  r.ind.setVoiceHud({ active: true, text: '帮我打开微信' });
  let v = hudView(hud);
  assert.strictEqual(v.voiceActive, true);
  assert.strictEqual(v.voiceText, '帮我打开微信');
  assert.strictEqual(v.voicePhase, 'listening', 'missing phase falls back to listening while active');
  assert.strictEqual(v.voiceLevel, 0, 'missing level falls back to zero');

  r.ind.setVoiceHud({ active: true, text: '', level: 0.7, phase: 'hearing' });
  v = hudView(hud);
  assert.strictEqual(v.voiceLevel, 0.7);
  assert.strictEqual(v.voicePhase, 'hearing');
  assert.strictEqual(v.voiceText, '正在聆听…', 'hearing with no text keeps the listening prompt');

  r.ind.setVoiceHud({ active: true, text: '旧转写', level: 1, phase: 'transcribing' });
  v = hudView(hud);
  assert.strictEqual(v.voiceLevel, 1);
  assert.strictEqual(v.voicePhase, 'transcribing');
  assert.strictEqual(v.voiceText, '正在识别…', 'transcribing gets its own status text');

  r.ind.setVoiceHud({ active: true, text: '', level: 1.8, phase: 'transcribing' });
  assert.strictEqual(hudView(hud).voiceLevel, 1, 'level clamps above one');
  r.ind.setVoiceHud({ active: true, text: '', level: -0.4, phase: 'nope' });
  v = hudView(hud);
  assert.strictEqual(v.voiceLevel, 0, 'level clamps below zero');
  assert.strictEqual(v.voicePhase, 'listening', 'an unknown phase falls back to listening');
  r.ind.setVoiceHud({ active: true, text: '', level: '0.5', phase: 42 });
  v = hudView(hud);
  assert.strictEqual(v.voiceLevel, 0, 'a non-numeric level is invalid');
  assert.strictEqual(v.voicePhase, 'listening');
  r.ind.setVoiceHud({ active: true, text: '转写结果', level: NaN, phase: 'hearing' });
  v = hudView(hud);
  assert.strictEqual(v.voiceLevel, 0, 'NaN is not a usable level');
  assert.strictEqual(v.voicePhase, 'hearing');
  assert.strictEqual(v.voiceText, '转写结果');

  r.ind.setVoiceHud({ active: false, text: '旧文字', level: 0.9, phase: 'transcribing' });
  v = hudView(hud);
  assert.strictEqual(v.voiceActive, false);
  assert.strictEqual(v.voiceLevel, 0);
  assert.strictEqual(v.voicePhase, 'idle');
  assert.strictEqual(v.voiceText, '');
  r.ind.dispose();
});

test('a streaming reply fills the HUD, truncates and clears, and the window keeps its size', () => {
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'h7', arguments: { scope: 'desktop', x: 1, y: 2, app: '微信' } }
  });
  const hud = r.ind.hud;
  hud.onLoad();
  assert.strictEqual(r.ind.hudBounds, '355,34,760,264', 'room for a reply from the start');

  r.ind.setReplyHud({ active: true, text: '好的，正在帮你…' });
  let v = hudView(hud);
  assert.strictEqual(v.replyActive, true);
  assert.strictEqual(v.replyText, '好的，正在帮你…');
  assert.strictEqual(v.action, '正在点击 · 微信', 'the action line is unchanged by a reply');
  assert.strictEqual(r.ind.hudBounds, '355,34,760,264', 'the page grows the pill; the window stays');

  r.ind.setReplyHud({ active: true, text: "  第一行\n\n\n\n第二行  " + 'x'.repeat(500) });
  v = hudView(hud);
  assert.strictEqual(v.replyText.length, 400, 'reply text is capped at 400 characters');
  assert.ok(v.replyText.startsWith('第一行\n\n第二行'), 'outer whitespace is trimmed and excess blank lines collapse');

  r.ind.setReplyHud({ active: true, text: '   ' });
  v = hudView(hud);
  assert.strictEqual(v.replyText, '');
  assert.strictEqual(r.ind.hudBounds, '355,34,760,264', 'a closing reply is not cut off by a shrinking window');

  r.ind.setReplyHud({ active: true, text: '好的' });
  r.ind.setReplyHud({ active: false, text: '不要显示' });
  v = hudView(hud);
  assert.strictEqual(v.replyActive, false);
  assert.strictEqual(v.replyText, '');
  assert.strictEqual(hud.visible, true, 'clearing the reply leaves the action HUD up');
  r.ind.dispose();
});

test('the reply reporter reaches setReplyHud, stopping clears it, and dispose unsubscribes', async () => {
  const mod = require('../src/main/screen-indicator.cjs');
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  const r = rig({ quiet: true, screenControl: sc });
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'h8', arguments: { scope: 'desktop', x: 1, y: 2, app: '微信' } }
  });
  const hud = r.ind.hud;
  hud.onLoad();

  let calls = 0;
  const original = r.ind.setReplyHud.bind(r.ind);
  r.ind.setReplyHud = (payload) => { calls++; return original(payload); };
  mod.reportReplyHud({ active: true, text: '第一段' });
  assert.strictEqual(calls, 1);
  assert.strictEqual(hudView(hud).replyActive, true);
  assert.strictEqual(hudView(hud).replyText, '第一段');
  mod.reportReplyHud({ active: true, text: '第一段，继续' });
  assert.strictEqual(calls, 2);
  assert.strictEqual(hudView(hud).replyText, '第一段，继续');

  r.ind.stopScreen('stopped_by_user');
  assert.strictEqual(hudView(hud).replyActive, false, 'stopping clears the reply');
  assert.strictEqual(hudView(hud).replyText, '');
  assert.strictEqual(hudView(hud).tone, 'stop', 'the stop tone is preserved');

  mod.reportReplyHud({ active: true, text: '第二次' });
  assert.strictEqual(calls, 3);
  r.ind.tracker.reset();
  await wait(1300);
  assert.strictEqual(hud.visible, false, 'a reply alone does not change the HUD visibility rule');

  r.ind.dispose();
  mod.reportReplyHud({ active: true, text: 'dispose 之后' });
  assert.strictEqual(calls, 3, 'dispose removes the module-level subscription');
  assert.strictEqual(r.ind.reply.active, false, 'dispose clears the stored reply');
});

test('the HUD page is self-contained, embeds the CoCode orb icon, and handles motion preferences', () => {
  const { HUD_HTML } = require('../src/main/screen-indicator.cjs');
  assert.strictEqual(typeof HUD_HTML, 'string');
  assert.ok(HUD_HTML.includes('window.setHud'), 'the page exposes setHud');
  assert.ok(/<img id="orbLogo" src="data:image\/png;base64,[A-Za-z0-9+/=]+"/.test(HUD_HTML), 'the CoCode orb icon is embedded as a data URI');
  assert.strictEqual((HUD_HTML.match(/class="bar"/g) || []).length, 9, 'nine waveform bars');
  assert.ok(HUD_HTML.includes('prefers-reduced-motion: reduce'), 'reduced motion is honoured');
  assert.ok(HUD_HTML.includes('textContent'), 'reply text is written with textContent');
  assert.ok(!HUD_HTML.includes('innerHTML'), 'no HTML injection path for reply text');
  assert.ok(!/(?:src|href)=["']https?:\/\//i.test(HUD_HTML), 'no external resources');
  assert.ok(!HUD_HTML.includes('${'), 'all template expressions are resolved');
});

heading('\nscreen indicator: the Guide layer (point, never click)\n');

function fakeGuide() {
  const g = {
    shown: [], cleared: 0, disposed: 0, win: { kind: 'guide-window' },
    show({ annotations }) { g.shown.push(annotations); },
    clear() { g.cleared++; g.shown.length = 0; },
    owns(w) { return w === g.win; },
    dispose() { g.disposed++; }
  };
  return g;
}

test('guide annotations from the relay file are drawn, and stop/dispose clean them up', () => {
  const g = fakeGuide();
  const guideFile = path.join(tmpHome, 'guide-test.json');
  fs.writeFileSync(guideFile, JSON.stringify({ annotations: [{ x: 100, y: 200, text: '在这里' }] }));
  const r = rig({ quiet: true, guide: g, guideFile });
  r.ind._readGuideFile();
  assert.deepStrictEqual(g.shown[0], [{ x: 100, y: 200, text: '在这里' }]);
  assert.strictEqual(r.ind.owns(g.win), true, 'the guide window counts as ours');

  r.ind.showGuide([]);
  assert.ok(g.cleared >= 1, 'an empty list clears the guide');
  r.ind.onNotification('item/started', {
    threadId: 't1',
    item: { type: 'mcpToolCall', server: 'cua-driver', tool: 'click', id: 'g1', arguments: { pid: 1, window_id: 2 } }
  });
  r.ind.showGuide([{ x: 1, y: 2, text: 'a' }]);
  assert.strictEqual(g.shown.length > 0, true);
  r.ind.stopScreen('stopped_by_user');
  const afterStop = g.cleared;
  assert.ok(afterStop >= 2, 'stopping the screen task clears stale pointers');
  r.ind.dispose();
  assert.ok(g.disposed >= 1, 'dispose releases the guide');
  assert.strictEqual(r.ind.owns(g.win), false, 'after dispose it is no longer ours');
});

test('late guides cannot outlive a grant or reappear after handoff, and physical pixels convert once', () => {
  const g = fakeGuide();
  const sc = fakeScreenControl();
  sc.mode = 'takeover';
  let revision = 4;
  sc.session.snapshot = () => ({ mode: sc.mode, state: sc.state || 'running', revision });
  const guideFile = path.join(tmpHome, 'guide-grant-test.json');
  const r = rig({ quiet: true, guide: g, guideFile, screenControl: sc });
  r.ind.e.screen.screenToDipPoint = ({ x, y }) => ({ x: x / 2, y: y / 2 });
  fs.writeFileSync(guideFile, JSON.stringify({ revision, physicalPixels: true, annotations: [{ x: -200, y: 400, text: '这里' }] }));
  r.ind._readGuideFile();
  assert.deepStrictEqual(g.shown[0], [{ x: -100, y: 200, text: '这里' }]);
  revision++;
  r.ind._readGuideFile();
  assert.strictEqual(g.shown.length, 1);
  r.ind._onUserYield();
  assert.strictEqual(g.shown.length, 0);
  fs.writeFileSync(guideFile, JSON.stringify({ revision, annotations: [{ x: 1, y: 2 }] }));
  r.ind._readGuideFile();
  assert.strictEqual(g.shown.length, 0);
  r.ind.dispose();
});

runAll().then(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
});

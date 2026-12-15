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
const { ActivityTracker, ScreenIndicator, resolveIndicator, glowSupported, PIP_DIR, NOTICE_LEAD_MS, NOTICE_MS } = require('../src/main/screen-indicator.cjs');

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
        once: (ev, fn) => { if (ev === 'did-finish-load') this.onLoad = fn; },
        executeJavaScript: (code) => { this.calls.push(code); return Promise.resolve(); }
      };
      made.push(this);
    }
    setIgnoreMouseEvents(v) { this.calls.push(['ignoreMouse', v]); }
    setAlwaysOnTop(v, level) { this.calls.push(['top', v, level]); }
    setVisibleOnAllWorkspaces(v, o) { this.calls.push(['workspaces', v, o]); }
    setContentProtection(v) { this.calls.push(['protect', v]); }
    setBounds() {}
    loadFile(f) { this.file = f; }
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

/** An indicator wired to fakes. `quiet` skips the heads-up, as for a run that follows another closely. */
function rig({ settings = {}, supported = true, quiet = false, electronOpts = {}, escOpts = {}, fullscreenWatcher = null, holdEsc = false } = {}) {
  const sent = [];
  const e = fakeElectron(electronOpts);
  const esc = fakeEsc(escOpts);
  const clock = { t: 1e12 };
  const ind = new ScreenIndicator({
    electron: e.electron, getSettings: () => ({ screenControl: { indicator: 'auto', ...settings } }), send: (c, p) => sent.push([c, p]),
    supported, now: () => clock.t, createEscWatcher: esc.create, t: (x) => x,
    createFullscreenWatcher: fullscreenWatcher || (() => ({ start: () => true, stop() {} })),
    holdEsc
  });
  if (quiet) ind.lastEnd = clock.t;
  return { ind, sent, esc, clock, ...e };
}

const lit = (w) => w.calls.some((c) => typeof c === 'string' && /classList\.toggle\('on',true\)/.test(c));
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
const noticeShown = (w) => w.calls.some((c) => typeof c === 'string' && /classList\.add\('notice'\)/.test(c));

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

test('the first run opens with a notice, and the glow follows a moment later', async () => {
  const { ind, made, esc } = rig({ electronOpts: { withShortcut: true } });
  ind.onNotification('item/started', call('a'));
  const mains = made.filter((w) => !isBarWin(w));
  assert.strictEqual(made.length, process.platform === 'darwin' ? 4 : 2, 'windows exist for the notice');
  made.forEach((w) => w.onLoad());
  const primary = mains[0];
  assert.ok(noticeShown(primary), 'the notice is on the main display');
  assert.ok(!noticeShown(mains[1]), 'and only there');
  assert.ok(!lit(primary), 'the glow has not started yet');
  assert.ok(primary.calls.some((c) => typeof c === 'string' && c.includes('AI 即将操作你的屏幕')));
  assert.ok(primary.calls.some((c) => typeof c === 'string' && c.includes('Esc')), 'it says how to stop the glow');
  assert.strictEqual(esc.started, 1, 'Esc is watched for the whole run');
  await new Promise((r) => setTimeout(r, NOTICE_LEAD_MS + 150));
  assert.ok(lit(primary), 'the glow comes in after the notice');
  ind.dispose();
});

test('Esc during the heads-up cancels the glow before it ever appears and switches to the preview', () => {
  const { ind, made, sent, esc, shortcuts } = rig({ electronOpts: { withShortcut: true } });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.ok(shortcuts.has('Escape'), 'for these few seconds Esc is also a shortcut, so the promise holds everywhere');
  shortcuts.get('Escape')();
  assert.strictEqual(shortcuts.has('Escape'), false, 'and it is given back at once');
  assert.ok(!made.some(lit), 'the glow never showed');
  assert.deepStrictEqual(sent[sent.length - 1][1], { active: true, glow: false, pip: true, threads: ['t1'] });
  assert.ok(made[0].calls.some((c) => typeof c === 'string' && c.includes('已改用画中画')), 'one short line says what happened');
  assert.ok(esc.stopped >= 1, 'no need to keep watching');
  ind.dispose();
});

test('Esc while the glow is on (seen by the watcher) drops it and shows the preview', async () => {
  const { ind, made, sent, esc } = rig({ quiet: true });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.ok(lit(made[0]));
  esc.onEsc();
  const last = made[0].calls.filter((c) => typeof c === 'string').pop();
  assert.ok(/classList\.toggle\('on',false\)/.test(last), 'the light fades out');
  assert.deepStrictEqual(sent[sent.length - 1][1], { active: true, glow: false, pip: true, threads: ['t1'] });
  ind.dispose();
});

test('Esc does nothing when nothing is running, and only counts once per run', () => {
  const { ind, sent, esc } = rig({ quiet: true });
  esc.onEsc();
  assert.strictEqual(sent.length, 0);
  ind.onNotification('item/started', call('a'));
  const before = sent.length;
  esc.onEsc();
  esc.onEsc();
  assert.strictEqual(sent.length - before, 1, 'the second press changes nothing');
  ind.dispose();
});

test('the preview takes over only for the run in which Esc was pressed', () => {
  const { ind, sent, esc, clock } = rig({ quiet: true });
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
  assert.ok(!noticeShown(made[0]));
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
  assert.ok(made[0].calls.filter((c) => typeof c === 'string').pop().includes("classList.remove('notice')"));
  ind.dispose();
});

test('macOS holds Esc for as long as the glow is up, and the first press ends it', () => {
  const { ind, made, sent, esc, shortcuts } = rig({ holdEsc: true, electronOpts: { withShortcut: true } });
  ind.onNotification('item/started', call('a'));
  made.forEach((w) => w.onLoad());
  assert.strictEqual(esc.started, 0, 'no key-state polling: it needs Input Monitoring and never saw Esc');
  ind._clearNotice();
  assert.ok(shortcuts.has('Escape'), 'still held after the notice, so the on-screen promise holds');
  shortcuts.get('Escape')();
  assert.strictEqual(shortcuts.has('Escape'), false, 'given back at the first press');
  assert.deepStrictEqual(sent[sent.length - 1][1], { active: true, glow: false, pip: true, threads: ['t1'] });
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

test('without the glow there is no notice and no Esc to watch', () => {
  const { ind, made, esc } = rig({ settings: { indicator: 'pip' } });
  ind.onNotification('item/started', call('a'));
  assert.strictEqual(made.length, 0);
  assert.strictEqual(esc.started, 0);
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
  assert.ok(/prefers-reduced-motion/.test(html));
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
  assert.deepStrictEqual(keyframes, ['notice-life'], 'no CSS animation left on the light to fight the frames glow.js writes');
});

runAll().then(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
});

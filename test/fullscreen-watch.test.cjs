'use strict';

/*
 * Stepping the glow aside for a full-screen video on Windows and X11.
 *
 * The desktop queries themselves cannot run in this test (there is no Windows
 * here, and a bare macOS has no xprop), so this pins the parsing and the
 * state-change contract of the watcher. The real commands are exercised by the
 * release smoke test on each platform.
 */

const assert = require('assert');
const {
  FullscreenWatcher,
  parseActiveWindow,
  parseXpropState,
  parsePid,
  parseWindowsLine,
  WINDOWS_SCRIPT,
  IGNORED_APPS
} = require('../src/main/fullscreen-watch.cjs');

let passed = 0;
const failures = [];
const queue = [];
const heading = (text) => queue.push({ heading: text });
function test(name, fn) { queue.push({ name, fn }); }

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

heading('fullscreen watch: parsing\n');

test('xprop active window ids, including the null window', () => {
  assert.strictEqual(parseActiveWindow('_NET_ACTIVE_WINDOW: window id # 0x3a00007'), '0x3a00007');
  assert.strictEqual(parseActiveWindow('_NET_ACTIVE_WINDOW: window id # 0x0'), null);
  assert.strictEqual(parseActiveWindow('no such atom on any window'), null);
  assert.strictEqual(parseActiveWindow(''), null);
});

test('only _NET_WM_STATE_FULLSCREEN counts, not maximised', () => {
  assert.strictEqual(parseXpropState('_NET_WM_STATE: _NET_WM_STATE_FULLSCREEN'), true);
  assert.strictEqual(parseXpropState('_NET_WM_STATE: _NET_WM_STATE_FULLSCREEN, _NET_WM_STATE_ABOVE'), true);
  assert.strictEqual(parseXpropState('_NET_WM_STATE: _NET_WM_STATE_MAXIMIZED_VERT, _NET_WM_STATE_MAXIMIZED_HORZ'), false);
  assert.strictEqual(parseXpropState(''), false);
});

test('the window pid is read so CoCode does not hide its own glow', () => {
  assert.strictEqual(parsePid('_NET_WM_PID: 1234'), 1234);
  assert.strictEqual(parsePid('_NET_WM_PID(CARDINAL) = 99'), 99);
  assert.strictEqual(parsePid(''), null);
});

test('Windows reports full screen only for a covering, caption-less window', () => {
  assert.deepStrictEqual(parseWindowsLine('1\tvlc'), { fullscreen: true, app: 'vlc' });
  assert.deepStrictEqual(parseWindowsLine('0\tchrome'), { fullscreen: false, app: 'chrome' });
  assert.deepStrictEqual(parseWindowsLine('1\texplorer'), { fullscreen: false, app: 'explorer' });
  assert.deepStrictEqual(parseWindowsLine('1\tCoCode'), { fullscreen: false, app: 'CoCode' });
  assert.strictEqual(parseWindowsLine(''), null);
  assert.strictEqual(parseWindowsLine('garbage'), null);
  for (const app of ['cocode', 'electron', 'explorer']) assert.ok(IGNORED_APPS.has(app));
  assert.ok(/GetForegroundWindow/.test(WINDOWS_SCRIPT));
  assert.ok(/GetMonitorInfo/.test(WINDOWS_SCRIPT));
  assert.ok(/WS_CAPTION/.test(WINDOWS_SCRIPT), 'a maximised window has a caption and must not count');
});

heading('\nfullscreen watch: the watcher\n');

test('macOS leaves full-screen handling to the window collection behaviour', () => {
  const w = new FullscreenWatcher({ platform: 'darwin' });
  assert.strictEqual(w.start(), false);
  w.stop();
});

test('a Linux full-screen window turns the watcher on, and leaving turns it off', async () => {
  const calls = [];
  const fakeExec = (cmd, args, opts, cb) => {
    calls.push(args.join(' '));
    if (args.includes('_NET_ACTIVE_WINDOW')) {
      cb(null, '_NET_ACTIVE_WINDOW: window id # 0x3a00007');
    } else {
      cb(null, '_NET_WM_STATE: _NET_WM_STATE_FULLSCREEN\n_NET_WM_PID: 4242');
    }
  };
  const seen = [];
  const w = new FullscreenWatcher({
    platform: 'linux', execFile: fakeExec, process: { pid: 9999 },
    onChange: (full) => seen.push(full)
  });
  assert.strictEqual(w.start(), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(seen, [true]);
  assert.ok(calls[0].includes('_NET_ACTIVE_WINDOW'));
  assert.ok(calls[1].includes('_NET_WM_STATE'));
  w.stop();
  assert.deepStrictEqual(seen, [true, false], 'stopping restores the glow');
});

test('a window owned by this process is ignored', async () => {
  const fakeExec = (cmd, args, opts, cb) => {
    if (args.includes('_NET_ACTIVE_WINDOW')) cb(null, '_NET_ACTIVE_WINDOW: window id # 0x3a00007');
    else cb(null, '_NET_WM_STATE: _NET_WM_STATE_FULLSCREEN\n_NET_WM_PID: 9999');
  };
  const seen = [];
  const w = new FullscreenWatcher({
    platform: 'linux', execFile: fakeExec, process: { pid: 9999 },
    onChange: (full) => seen.push(full)
  });
  w.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(seen, [], 'own full-screen window is not a video');
  w.stop();
});

test('missing xprop disables the watcher instead of spinning', async () => {
  let calls = 0;
  const fakeExec = (cmd, args, opts, cb) => {
    calls++;
    const err = new Error('not found');
    err.code = 'ENOENT';
    cb(err);
  };
  const w = new FullscreenWatcher({ platform: 'linux', execFile: fakeExec });
  assert.strictEqual(w.start(), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(w.running, false);
  assert.strictEqual(calls, 1);
  w.stop();
});

runAll().then(() => {
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
});

'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createPermissionHealth, detectSigning, PANELS } = require('../src/main/permission-health.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-perm-'));
}

function setup(dir, {
  version = '2.3.5',
  buildId = 'build-1',
  signature,
  screen = 'granted',
  accessibility = true,
  microphone = 'granted',
  extras = {},
  expected = { screen: true, accessibility: true },
  onReset,
  live,
  probeExtras,
  pollMs = 5,
  pollTimeoutMs = 200
} = {}) {
  const state = { version, screen, accessibility, microphone, extras };
  const opened = [];
  const published = [];
  const restarts = [];
  const resetCalls = [];
  const requestCalls = [];
  const health = createPermissionHealth({
    app: { getVersion: () => state.version },
    systemPreferences: {
      getMediaAccessStatus: (kind) => (kind === 'screen' ? state.screen : state.microphone),
      isTrustedAccessibilityClient: () => state.accessibility
    },
    shell: {
      openExternal: async (url) => { opened.push(url); }
    },
    onChange: (value) => { published.push(value); },
    configDir: dir,
    now: () => 1000,
    platform: 'darwin',
    buildId,
    ...(signature === undefined ? {} : { signature }),
    probeLive: async () => (live ? live(state) : { screen: state.screen === 'granted', accessibility: state.accessibility }),
    probeExtras: probeExtras || (async () => state.extras),
    expected: () => expected,
    restart: () => { restarts.push(true); },
    resetTcc: async (key) => { resetCalls.push(key); if (onReset) onReset(key, state); return true; },
    requestPermission: (key) => { requestCalls.push(key); },
    pollMs,
    pollTimeoutMs
  });
  return { health, state, opened, published, restarts, resetCalls, requestCalls };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const states = (health) => Object.fromEntries(health.guideState().items.map((item) => [item.key, item.state]));
// What macOS does after `tccutil reset`: the grant is gone until the user acts.
const revoke = (key, state) => {
  if (key === 'screen') state.screen = 'denied';
  if (key === 'accessibility') state.accessibility = false;
  if (key === 'microphone') state.microphone = 'not-determined';
};

/** An ad-hoc 2.3.4 -> 2.3.5 update whose status still claims "granted". */
async function updated(dir, options = {}) {
  await setup(dir, { version: '2.3.4', buildId: 'hash-old', signature: 'adhoc', expected: {} }).health.inspect();
  const next = setup(dir, { version: '2.3.5', buildId: 'hash-new', signature: 'adhoc', expected: {}, onReset: revoke, ...options });
  assert.equal(await next.health.promptIfNeeded(), true);
  return next;
}

test('the first launch records grants without nagging', async () => {
  const dir = tempDir();
  const { health } = setup(dir, { version: '2.3.5' });
  assert.deepEqual((await health.inspect()).needs, []);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'permission-state.json'), 'utf8'));
  assert.equal(saved.schema, 2);
  assert.equal(saved.current.screen, 'granted');
  assert.equal(saved.buildId, 'build-1');
});

test('an update that kept grants stays quiet', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  assert.deepEqual((await setup(dir, { version: '2.3.5' }).health.inspect()).needs, []);
});

test('a revoked Accessibility grant is reported too', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  assert.deepEqual((await setup(dir, { version: '2.3.5', accessibility: false }).health.inspect()).needs, ['accessibility']);
});

test('non-macOS platforms do nothing', async () => {
  const dir = tempDir();
  const health = createPermissionHealth({
    app: { getVersion: () => '2.3.5' }, systemPreferences: null, shell: null,
    configDir: dir, platform: 'win32', buildId: null, probeExtras: async () => ({})
  });
  assert.deepEqual((await health.inspect()).needs, []);
  assert.equal(await health.snapshotForUpdate(), false);
});

test('first launch without history stays quiet even though screen control is on by default', async () => {
  const dir = tempDir();
  const first = setup(dir, { version: '2.3.5', screen: 'denied', accessibility: false });
  assert.deepEqual((await first.health.inspect()).needs, [], 'no startup nag before anything was granted');
  assert.deepEqual((await first.health.inspect()).needs, []);
});

test('legacy all-denied state migrates without treating never-granted permissions as lost', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'permission-state.json'), JSON.stringify({
    version: '2.3.4', screen: 'denied', microphone: 'not-determined', accessibility: false, checkedAt: 1
  }));
  const migrated = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false, microphone: 'not-determined'
  });
  assert.deepEqual((await migrated.health.inspect()).needs, []);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'permission-state.json'), 'utf8'));
  assert.equal(saved.schema, 2);
  assert.equal(saved.current.screen, 'denied');
});

test('a cloned version with a new build identity reports lost grants', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.5', buildId: 'hash-a' }).health.inspect();
  const rebuilt = setup(dir, { version: '2.3.5', buildId: 'hash-b', screen: 'denied' });
  assert.deepEqual((await rebuilt.health.inspect()).needs, ['screen']);
});

test('pre-update snapshot keeps a grant made during the session', async () => {
  const dir = tempDir();
  const current = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: true
  });
  await current.health.promptIfNeeded();
  current.state.screen = 'granted';
  assert.equal(await current.health.snapshotForUpdate(), true);
  const next = setup(dir, { version: '2.3.6', screen: 'denied', accessibility: true });
  assert.deepEqual((await next.health.inspect()).needs, ['screen']);
});

test('a pre-update snapshot without a prior state file still survives into the new version', async () => {
  const dir = tempDir();
  const old = setup(dir, { version: '2.3.5', screen: 'granted' });
  assert.equal(await old.health.snapshotForUpdate(), true);
  const next = setup(dir, { version: '2.3.6', screen: 'denied' });
  assert.deepEqual((await next.health.inspect()).needs, ['screen']);
});

test('CoBot grants are reported when an update drops them', async () => {
  const dir = tempDir();
  await setup(dir, {
    version: '2.3.4', expected: {},
    extras: { calendar: 3, reminders: 3, contacts: 3 }
  }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', expected: {},
    extras: { calendar: 2, reminders: 2, contacts: 2 }
  });
  assert.deepEqual((await next.health.inspect()).needs, ['calendar', 'reminders', 'contacts']);
});

test('a failed extra probe does not fabricate a lost grant', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4', expected: {}, extras: { calendar: 3 } }).health.inspect();
  const next = setup(dir, { version: '2.3.5', expected: {}, probeExtras: async () => ({}) });
  assert.deepEqual((await next.health.inspect()).needs, []);
});

test('an ad-hoc update re-grants even when the status API still reports granted', async () => {
  const dir = tempDir();
  await setup(dir, {
    version: '2.3.4', buildId: 'hash-old', signature: 'adhoc',
    extras: { calendar: 3, reminders: 3, contacts: 3 }
  }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', buildId: 'hash-new', signature: 'adhoc',
    screen: 'granted', accessibility: true, microphone: 'granted',
    extras: { calendar: 3, reminders: 3, contacts: 3 }, expected: {}
  });
  assert.deepEqual((await next.health.inspect()).needs,
    ['screen', 'accessibility', 'microphone', 'calendar', 'reminders', 'contacts']);
});

test('an ad-hoc rebuild of the same version re-grants stale grants', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.5', buildId: 'hash-a', signature: 'adhoc' }).health.inspect();
  const rebuilt = setup(dir, { version: '2.3.5', buildId: 'hash-b', signature: 'adhoc' });
  assert.deepEqual((await rebuilt.health.inspect()).needs, ['screen', 'accessibility', 'microphone']);
});

test('a signed update trusts grants that macOS preserved', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4', buildId: 'hash-old', signature: 'developer-id' }).health.inspect();
  const next = setup(dir, { version: '2.3.5', buildId: 'hash-new', signature: 'developer-id', expected: {} });
  assert.deepEqual((await next.health.inspect()).needs, []);
});

test('an ad-hoc snapshot taken before the swap still re-grants when the API reports granted', async () => {
  const dir = tempDir();
  const old = setup(dir, { version: '2.3.5', buildId: 'hash-old', signature: 'adhoc', expected: {} });
  assert.equal(await old.health.snapshotForUpdate(), true);
  const next = setup(dir, { version: '2.3.6', buildId: 'hash-new', signature: 'adhoc', expected: {} });
  assert.deepEqual((await next.health.inspect()).needs, ['screen', 'accessibility', 'microphone']);
});

test('the recorded signing identity is kept in the state file', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.5', signature: 'adhoc', expected: {} }).health.inspect();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'permission-state.json'), 'utf8'));
  assert.equal(saved.signature, 'adhoc');
});

test('detectSigning reads the installed app identity', { skip: process.platform !== 'darwin' || !fs.existsSync('/Applications/CoCode.app') }, () => {
  const info = detectSigning({ isPackaged: true, getPath: () => '/Applications/CoCode.app/Contents/MacOS/CoCode' }, 'darwin');
  assert.ok(info && /^[0-9a-f]{40}$/.test(info.buildId));
  assert.equal(info.adhoc, !info.teamId);
});

test('the startup check only opens the guide and touches no system permission', async () => {
  const next = await updated(tempDir());
  await wait(40);
  assert.equal(next.health.guideState().open, true);
  assert.deepEqual(states(next.health), { screen: 'pending', accessibility: 'pending', microphone: 'pending' });
  assert.deepEqual([next.resetCalls, next.requestCalls, next.opened], [[], [], []]);
});

test('authorizing one permission never starts the next one', async () => {
  const next = await updated(tempDir());
  await next.health.authorize('screen');
  assert.equal(states(next.health).screen, 'requested');
  next.state.screen = 'granted';
  await wait(40);
  assert.deepEqual(states(next.health), { screen: 'granted', accessibility: 'pending', microphone: 'pending' });
  assert.deepEqual([next.resetCalls, next.requestCalls, next.opened], [['screen'], ['screen'], []]);
  assert.equal(next.published.at(-1).items[0].state, 'granted', 'the window hears about it');
});

test('a stale "granted" reading after the reset cannot tick a permission off', async () => {
  const next = await updated(tempDir(), { onReset: () => {} });
  await next.health.authorize('screen');
  await wait(40);
  const item = next.health.guideState().items[0];
  assert.deepEqual([item.state, item.auto], ['requested', false]);
  assert.equal((await next.health.confirm('screen')).items[0].state, 'confirmed');
  assert.equal(next.health.guideState().needsRestart, true);
});

test('a fresh process outranks the cached answer of this one', async () => {
  const next = await updated(tempDir(), { onReset: () => {}, live: () => ({ screen: false, accessibility: false }) });
  await next.health.authorize('screen');
  await wait(40);
  assert.equal(states(next.health).screen, 'requested');
  assert.equal(next.health.guideState().items[0].auto, true);
});

test('System Settings opens only on request, for that permission', async () => {
  const next = await updated(tempDir());
  await next.health.authorize('accessibility');
  assert.deepEqual(next.opened, []);
  await next.health.openSettings('accessibility');
  assert.deepEqual(next.opened, [PANELS.accessibility]);
  await next.health.openSettings('unknown');
  assert.equal(next.opened.length, 1);
});

test('waiting too long is reported instead of moving on', async () => {
  const next = await updated(tempDir(), { pollTimeoutMs: 25 });
  await next.health.authorize('screen');
  await wait(60);
  const item = next.health.guideState().items[0];
  assert.deepEqual([item.state, item.stalled], ['requested', true]);
  assert.equal(next.restarts.length, 0);
});

test('only Screen Recording and Accessibility ask for a restart, and only on click', async () => {
  const next = await updated(tempDir());
  await next.health.authorize('microphone');
  next.state.microphone = 'granted';
  await wait(40);
  assert.equal(next.health.guideState().needsRestart, false);
  await next.health.authorize('screen');
  next.state.screen = 'granted';
  await wait(40);
  assert.equal(next.health.guideState().needsRestart, true);
  assert.equal(next.restarts.length, 0);
  await next.health.restart();
  assert.equal(next.restarts.length, 1);
});

test('a restart halfway continues with the remaining permissions', async () => {
  const dir = tempDir();
  const first = await updated(dir);
  await first.health.authorize('screen');
  // macOS "Quit & Reopen" can end the process before the poll sees the grant.
  const reopened = setup(dir, {
    version: '2.3.5', buildId: 'hash-new', signature: 'adhoc', expected: {}, accessibility: false, microphone: 'not-determined'
  });
  assert.equal(await reopened.health.promptIfNeeded(), true);
  assert.deepEqual(states(reopened.health), { screen: 'granted', accessibility: 'pending', microphone: 'pending' });
  assert.equal(reopened.health.guideState().needsRestart, false);
  assert.deepEqual(reopened.resetCalls, []);
});

test('the launch after the restart verifies the grants', async () => {
  const run = async (screen) => {
    const dir = tempDir();
    const first = await updated(dir);
    await first.health.authorize('screen');
    await first.health.confirm('screen');
    first.health.skip('accessibility');
    first.health.skip('microphone');
    first.health.dismiss();
    const next = setup(dir, { version: '2.3.5', buildId: 'hash-new', signature: 'adhoc', expected: {}, screen });
    return { dir, next, opened: await next.health.promptIfNeeded() };
  };
  const good = await run('granted');
  assert.equal(good.opened, false);
  assert.equal(good.next.health.guideState().notice, 'restored');
  good.next.health.dismiss();
  const later = setup(good.dir, { version: '2.3.5', buildId: 'hash-new', signature: 'adhoc', expected: {} });
  assert.equal(await later.health.promptIfNeeded(), false);
  assert.equal(later.health.guideState().notice, null, 'the confirmation shows once');

  const bad = await run('denied');
  assert.equal(bad.opened, true);
  assert.equal(states(bad.next.health).screen, 'failed');
});

test('Later stays quiet for this version and asks again after the next update', async () => {
  const dir = tempDir();
  const next = await updated(dir);
  next.health.dismiss();
  assert.equal(next.health.guideState().open, false);
  assert.deepEqual([next.resetCalls, next.requestCalls, next.opened], [[], [], []]);
  const same = setup(dir, { version: '2.3.5', buildId: 'hash-new', signature: 'adhoc', expected: {} });
  assert.equal(await same.health.promptIfNeeded(), false);
  const later = setup(dir, { version: '2.3.6', buildId: 'hash-next', signature: 'adhoc', expected: {} });
  assert.equal(await later.health.promptIfNeeded(), true);
});

test('guide progress of an older build is dropped', async () => {
  const dir = tempDir();
  await updated(dir);
  const next = setup(dir, { version: '2.3.6', buildId: 'hash-next', signature: 'adhoc', expected: {} });
  assert.equal(await next.health.promptIfNeeded(), true);
  assert.deepEqual(states(next.health), { screen: 'pending', accessibility: 'pending', microphone: 'pending' });
});

test('manual repair lists the status and re-grants only what is clicked', async () => {
  const dir = tempDir();
  const cur = setup(dir, { signature: 'adhoc', microphone: 'denied', onReset: revoke });
  const state = await cur.health.start();
  assert.deepEqual([state.open, state.mode], [true, 'repair']);
  assert.deepEqual(states(cur.health), { screen: 'granted', accessibility: 'granted', microphone: 'pending' });
  assert.deepEqual(cur.resetCalls, []);
  await cur.health.authorize('accessibility');
  assert.deepEqual(cur.resetCalls, ['accessibility']);
});

test('first-time setup does not reset a permission macOS never asked about', async () => {
  const cur = setup(tempDir(), { screen: 'denied', accessibility: false, microphone: 'not-determined' });
  await cur.health.start({ mode: 'setup', keys: ['screen', 'accessibility', 'microphone'] });
  await cur.health.authorize('microphone');
  assert.deepEqual([cur.resetCalls, cur.requestCalls], [[], ['microphone']]);
});

test('the check waits for a visible window and stays pending if it closes', async () => {
  const hidden = () => Object.assign(new EventEmitter(), { isVisible: () => false, isDestroyed: () => false });
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  const parent = hidden();
  const next = setup(dir, { version: '2.3.5', screen: 'denied' });
  const running = next.health.promptIfNeeded({ parent });
  await wait(15);
  assert.equal(next.health.guideState().open, false);
  parent.isVisible = () => true;
  parent.emit('show');
  assert.equal(await running, true);

  const other = tempDir();
  const closing = hidden();
  const pending = setup(other, { version: '2.3.5', screen: 'denied' }).health.promptIfNeeded({ parent: closing });
  await wait(15);
  closing.emit('closed');
  assert.equal(await pending, false);
  assert.equal(fs.existsSync(path.join(other, 'permission-state.json')), false);
});

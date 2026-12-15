'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createPermissionHealth, PANELS } = require('../src/main/permission-health.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-perm-'));
}

function setup(dir, {
  version = '2.3.5',
  buildId = 'build-1',
  screen = 'granted',
  accessibility = true,
  microphone = 'granted',
  extras = {},
  expected = { screen: true, accessibility: true },
  responses = [],
  onOpen,
  probeExtras,
  pollMs = 5,
  pollTimeoutMs = 200
} = {}) {
  const state = { version, screen, accessibility, microphone, extras };
  const opened = [];
  const dialogs = [];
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
      openExternal: async (url) => {
        opened.push(url);
        if (onOpen) onOpen(url, state);
      }
    },
    dialog: {
      showMessageBox: async (...args) => {
        dialogs.push(args);
        return responses.length ? responses.shift() : { response: 1 };
      }
    },
    t: (text, params) => String(text).replace('{0}', (params || [])[0] || ''),
    configDir: dir,
    now: () => 1000,
    platform: 'darwin',
    buildId,
    probeExtras: probeExtras || (async () => state.extras),
    expected: () => expected,
    restart: () => { restarts.push(true); },
    resetTcc: async (key) => { resetCalls.push(key); return true; },
    requestPermission: (key) => { requestCalls.push(key); },
    pollMs,
    pollTimeoutMs
  });
  return { health, state, opened, dialogs, restarts, resetCalls, requestCalls };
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

test('an update that revoked Screen Recording reports it and opens System Settings', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: true,
    onOpen: (url, state) => { if (url === PANELS.screen) state.screen = 'granted'; },
    responses: [{ response: 0 }, { response: 1 }]
  });
  assert.equal(await next.health.promptIfNeeded(), true);
  assert.deepEqual(next.opened, [PANELS.screen]);
  assert.equal(next.dialogs.length, 2);
  assert.match(next.dialogs[0].at(-1).detail, /屏幕录制/);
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
    app: { getVersion: () => '2.3.5' }, systemPreferences: null, shell: null, dialog: null,
    t: (text) => text, configDir: dir, platform: 'win32', buildId: null, probeExtras: async () => ({})
  });
  assert.deepEqual((await health.inspect()).needs, []);
  assert.equal(await health.snapshotForUpdate(), false);
});

test('clicking Later does not hide the same lost grants from the next update', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false, microphone: 'denied',
    responses: [{ response: 1 }]
  });
  assert.equal(await next.health.promptIfNeeded(), true);
  assert.equal(next.opened.length, 0, 'Later does not open System Settings');
  const same = setup(dir, { version: '2.3.5', screen: 'denied', accessibility: false, microphone: 'denied' });
  assert.deepEqual((await same.health.inspect()).needs, [], 'no repeated prompt on a restart of the same version');
  const later = setup(dir, { version: '2.3.6', screen: 'denied', accessibility: false, microphone: 'denied' });
  assert.deepEqual((await later.health.inspect()).needs, ['screen', 'accessibility', 'microphone']);
});

test('first launch without history warns when screen control is enabled but grants are missing', async () => {
  const dir = tempDir();
  const first = setup(dir, { version: '2.3.5', screen: 'denied', accessibility: false });
  assert.deepEqual((await first.health.inspect()).needs, ['screen', 'accessibility']);
  assert.deepEqual((await first.health.inspect()).needs, [], 'the same build does not nag twice');
  const withoutFeature = setup(dir, {
    version: '2.3.6', screen: 'denied', accessibility: false,
    expected: { screen: false, accessibility: false }
  });
  assert.deepEqual((await withoutFeature.health.inspect()).needs, []);
});

test('legacy all-denied state migrates and still catches the first upgraded build', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'permission-state.json'), JSON.stringify({
    version: '2.3.4', screen: 'denied', microphone: 'not-determined', accessibility: false, checkedAt: 1
  }));
  const migrated = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false, microphone: 'not-determined'
  });
  assert.deepEqual((await migrated.health.inspect()).needs, ['screen', 'accessibility']);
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

test('multi-permission guide opens each pane in turn and offers to restart', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false, microphone: 'denied',
    responses: [{ response: 0 }, { response: 0 }],
    onOpen: (url, state) => {
      if (url === PANELS.screen) state.screen = 'granted';
      if (url === PANELS.accessibility) state.accessibility = true;
      if (url === PANELS.microphone) state.microphone = 'granted';
    }
  });
  assert.equal(await next.health.promptIfNeeded(), true);
  assert.deepEqual(next.opened, [PANELS.screen, PANELS.accessibility, PANELS.microphone]);
  assert.equal(next.restarts.length, 1);
  assert.match(next.dialogs.at(-1).at(-1).message, /重启 CoCode/);
});

test('the guide stops without restarting if the user does not grant access', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false,
    responses: [{ response: 0 }], pollMs: 5, pollTimeoutMs: 25
  });
  await next.health.promptIfNeeded();
  assert.deepEqual(next.opened, [PANELS.screen]);
  assert.equal(next.restarts.length, 0);
});

test('pre-update snapshot keeps a grant made during the session', async () => {
  const dir = tempDir();
  const current = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: true,
    responses: [{ response: 1 }]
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

test('re-grant clears stale TCC records and asks the system before opening each pane', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false,
    responses: [{ response: 0 }, { response: 1 }],
    onOpen: (url, state) => {
      if (url === PANELS.screen) state.screen = 'granted';
      if (url === PANELS.accessibility) state.accessibility = true;
    }
  });
  await next.health.promptIfNeeded();
  assert.deepEqual(next.resetCalls, ['screen', 'accessibility']);
  assert.deepEqual(next.requestCalls, ['screen', 'accessibility']);
  assert.deepEqual(next.opened, [PANELS.screen, PANELS.accessibility]);
});

test('clicking Later leaves the stale TCC records alone', async () => {
  const dir = tempDir();
  await setup(dir, { version: '2.3.4' }).health.inspect();
  const next = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false,
    responses: [{ response: 1 }]
  });
  await next.health.promptIfNeeded();
  assert.deepEqual(next.resetCalls, []);
  assert.deepEqual(next.requestCalls, []);
  assert.deepEqual(next.opened, []);
});

test('a hidden main window cannot swallow the update prompt', async () => {
  const dir = tempDir();
  const parent = new EventEmitter();
  parent.isVisible = () => false;
  parent.isDestroyed = () => false;
  const { health, dialogs } = setup(dir, {
    version: '2.3.5', screen: 'denied', accessibility: false,
    responses: [{ response: 1 }]
  });
  const running = health.promptIfNeeded({ parent });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(dialogs.length, 0, 'no sheet is attached to a hidden window');
  assert.equal(fs.existsSync(path.join(dir, 'permission-state.json')), false, 'the build is not marked checked yet');
  parent.isVisible = () => true;
  parent.emit('show');
  await running;
  assert.equal(dialogs.length, 1, 'the prompt appears after the window is visible');
  assert.ok(fs.existsSync(path.join(dir, 'permission-state.json')));
});

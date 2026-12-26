'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMicrophonePermission } = require('../src/main/voice-permission.cjs');

for (const allowed of [true, false]) {
  test(`macOS shares a microphone prompt and remembers ${allowed ? 'allow' : 'deny'}`, async () => {
    let status = 'not-determined';
    let calls = 0;
    let answer;
    const authorize = createMicrophonePermission('darwin', {
      getMediaAccessStatus: () => status,
      askForMediaAccess: () => { calls++; return new Promise((resolve) => { answer = resolve; }); }
    });
    const first = authorize();
    const second = authorize();
    await Promise.resolve();
    assert.equal(calls, 1);
    status = allowed ? 'granted' : 'denied';
    answer(allowed);
    assert.deepEqual(await Promise.all([first, second, authorize()]), [allowed, allowed, allowed]);
    assert.equal(await authorize(), allowed);
    assert.equal(calls, 1);
    status = 'denied';
    assert.equal(await authorize(), false);
    status = 'granted';
    assert.equal(await authorize(), true);
    assert.equal(calls, 1);
  });
}

test('a system answer that was not persisted does not trigger a second Chromium prompt', async () => {
  let calls = 0;
  const authorize = createMicrophonePermission('darwin', {
    getMediaAccessStatus: () => 'not-determined',
    askForMediaAccess: async () => { calls++; return true; }
  });
  assert.equal(await authorize(), false);
  assert.equal(await authorize(), false);
  assert.equal(calls, 1);
});

test('other platforms continue to use browser microphone permissions', async () => {
  assert.equal(await createMicrophonePermission('win32')(), true);
});

const { createMicrophoneGuidance, WINDOWS_MICROPHONE_SETTINGS } = require('../src/main/voice-permission.cjs');

test('Windows checks the desktop-app microphone privacy switch', async () => {
  for (const [status, allowed] of [['denied', false], ['restricted', false], ['granted', true], ['unknown', true], ['not-determined', true]]) {
    let calls = 0;
    const authorize = createMicrophonePermission('win32', {
      getMediaAccessStatus: (kind) => { calls++; assert.equal(kind, 'microphone'); return status; }
    });
    assert.equal(await authorize(), allowed, status);
    assert.equal(calls, 1);
  }
});

test('Windows falls back to Chromium when the status API is unavailable', async () => {
  assert.equal(await createMicrophonePermission('win32', {})(), true);
  assert.equal(await createMicrophonePermission('win32', null)(), true);
});

test('Linux leaves microphone permission to the browser/OS device layer', async () => {
  let calls = 0;
  const authorize = createMicrophonePermission('linux', { getMediaAccessStatus: () => { calls++; return 'denied'; } });
  assert.equal(await authorize(), true);
  assert.equal(calls, 0);
});

test('Windows microphone guidance opens the privacy settings page only when requested', async () => {
  const opened = [];
  const dialogs = [];
  let response = 0;
  const showHelp = createMicrophoneGuidance({
    platform: 'win32',
    dialog: { showMessageBox: async (...args) => { dialogs.push(args); return { response }; } },
    shell: { openExternal: async (url) => { opened.push(url); } },
    getWindow: () => null,
    t: (text) => text
  });
  assert.equal(await showHelp(), true);
  assert.equal(dialogs.length, 1);
  assert.deepEqual(opened, [WINDOWS_MICROPHONE_SETTINGS]);
  response = 1;
  assert.equal(await showHelp(), true);
  assert.equal(dialogs.length, 2);
  assert.deepEqual(opened, [WINDOWS_MICROPHONE_SETTINGS], 'Cancel does not open Settings');
});

test('Windows microphone guidance shares one dialog and skips hidden windows', async () => {
  let calls = 0;
  let finish;
  const showHelp = createMicrophoneGuidance({
    platform: 'win32',
    dialog: {
      showMessageBox: (...args) => {
        calls++;
        return new Promise((resolve) => { finish = resolve; });
      }
    },
    shell: { openExternal: async () => {} },
    getWindow: () => ({ isDestroyed: () => false, isVisible: () => false }),
    t: (text) => text
  });
  const first = showHelp();
  const second = showHelp();
  assert.equal(calls, 1);
  finish({ response: 1 });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test('microphone guidance is a no-op outside Windows', async () => {
  for (const platform of ['darwin', 'linux']) {
    let calls = 0;
    const showHelp = createMicrophoneGuidance({
      platform,
      dialog: { showMessageBox: async () => { calls++; return { response: 0 }; } },
      shell: { openExternal: async () => {} },
      getWindow: () => null
    });
    assert.equal(await showHelp(), false);
    assert.equal(calls, 0);
  }
});

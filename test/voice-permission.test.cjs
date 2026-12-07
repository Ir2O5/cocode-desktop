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

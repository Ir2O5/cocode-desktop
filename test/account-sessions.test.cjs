'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeDeviceEnvironment, groupAccountDevices } = require('../src/shared/account-sessions.js');
const { HttpAccountProvider } = require('../src/main/account/http-provider.cjs');

test('describeDeviceEnvironment formats browser, mobile, and desktop agents cleanly', () => {
  assert.equal(
    describeDeviceEnvironment({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' }),
    'macOS Safari'
  );
  assert.equal(
    describeDeviceEnvironment({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1' }),
    'iPhone Safari'
  );
  assert.equal(describeDeviceEnvironment({ userAgent: 'CoCodeAdmin/1.0 (iOS)' }), 'CoCodeAdmin iOS');
  assert.equal(
    describeDeviceEnvironment({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 CoCode/1.0 Electron/35.0.0 Chrome/134.0.0.0 Safari/537.36' }),
    'macOS'
  );
});

test('groupAccountDevices collapses repeated admin and same-device sessions while preserving current and distinct devices', () => {
  const devices = [
    { id: 'sess_1', client: 'desktop', ip: '192.0.2.1', userAgent: 'Mozilla/5.0 (Macintosh) Electron/35.0', lastUsedAt: 1000, isCurrent: true },
    { id: 'sess_2', client: 'admin', ip: '192.0.2.1', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', lastUsedAt: 950, isCurrent: false },
    { id: 'sess_3', client: 'admin', ip: '192.0.2.2', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', lastUsedAt: 900, isCurrent: false },
    { id: 'sess_4', client: 'admin', ip: '192.0.2.3', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1', lastUsedAt: 850, isCurrent: false },
    { id: 'sess_5', client: 'admin', ip: '192.0.2.1', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1', lastUsedAt: 800, isCurrent: false },
    { id: 'sess_6', client: 'desktop', deviceId: 'cc_d_abc', ip: '192.0.2.4', userAgent: 'Electron', lastUsedAt: 700, isCurrent: false },
    { id: 'sess_7', client: 'desktop', deviceId: 'cc_d_abc', ip: '192.0.2.5', userAgent: 'Electron', lastUsedAt: 600, isCurrent: false },
    { id: 'sess_8', client: 'desktop', deviceId: 'cc_d_abc', ip: '192.0.2.6', userAgent: 'Electron', lastUsedAt: 1100, isCurrent: false }
  ];

  const groups = groupAccountDevices(devices);
  assert.equal(groups.length, 4);
  assert.equal(groups[0].primary.id, 'sess_1');
  assert.equal(groups[0].duplicates.length, 0);

  // sess_8 has deviceId cc_d_abc and highest timestamp (1100) among non-current entries.
  assert.equal(groups[1].primary.id, 'sess_8');
  assert.deepEqual(groups[1].duplicates.map((d) => d.id), ['sess_6', 'sess_7']);

  // macOS Safari admin entries collapsed together.
  assert.equal(groups[2].primary.id, 'sess_2');
  assert.equal(groups[2].env, 'macOS Safari');
  assert.deepEqual(groups[2].duplicates.map((d) => d.id), ['sess_3']);

  // iPhone Safari admin entries collapsed across OS patch updates.
  assert.equal(groups[3].primary.id, 'sess_4');
  assert.equal(groups[3].env, 'iPhone Safari');
  assert.deepEqual(groups[3].duplicates.map((d) => d.id), ['sess_5']);
});

test('HttpAccountProvider attaches a stable desktop deviceId across all login endpoints', async () => {
  const provider = new HttpAccountProvider('https://example.test');
  const calls = [];
  provider._call = async (method, path, opts) => {
    calls.push({ method, path, body: opts?.body });
    return {
      status: 200,
      data: { accessToken: 'cca_1', refreshToken: 'ccr_1', expiresIn: 3600, user: { id: 'u1' } }
    };
  };

  await provider.loginWithPassword('a@example.test', 'secret123');
  await provider.loginWithEmailCode('a@example.test', '123456');
  await provider.pollDeviceLogin('dev_1');
  await provider.exchangeBrowserCode('ccb_1');

  assert.equal(calls.length, 4);
  const ids = calls.map((c) => c.body.deviceId);
  for (const id of ids) {
    assert.match(id, /^cc_d_[0-9a-f]{32}$/);
  }
  assert.equal(new Set(ids).size, 1);
});

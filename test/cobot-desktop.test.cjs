'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { COBOT_DESKTOP_TOOL, isDesktopTarget, observeDesktop } = require('../src/main/cobot-desktop.cjs');

const bundleId = 'com.example.Trusted-App';

test('publishes only a read-only tool with an exact, case-preserving target', () => {
  assert.equal(COBOT_DESKTOP_TOOL, 'desktop_observe');
  for (const invalid of [undefined, null, '  com.example.App', 'com.example.App\n', 'Safari', '/Applications/Safari.app', 'com.*.Safari', 'com..app', 'com.example.app;quit', '1']) {
    assert.equal(isDesktopTarget(invalid), false, JSON.stringify(invalid));
  }
  assert.equal(isDesktopTarget(bundleId), true);
});

test('requires a separate explicit host grant before calling the provider', async () => {
  let calls = 0;
  const observeTarget = async () => { calls += 1; };
  assert.equal((await observeDesktop({ bundleId }, { observeTarget })).code, 'desktop_not_authorized');
  assert.equal((await observeDesktop({ bundleId }, { authorized: 1, observeTarget })).code, 'desktop_not_authorized');
  assert.equal((await observeDesktop({ bundleId, authorized: true }, { observeTarget })).code, 'invalid_target');
  assert.equal((await observeDesktop({ bundleId, pid: 123 }, { authorized: true, observeTarget })).code, 'invalid_target');
  assert.equal((await observeDesktop({ bundleId: 'Safari' }, { authorized: true, observeTarget })).code, 'invalid_target');
  assert.equal(calls, 0);
});

test('provides only bounded window-state booleans for the proven app', async () => {
  const result = await observeDesktop({ bundleId }, {
    authorized: true,
    observeTarget: async target => {
      assert.equal(target, bundleId);
      return {
        ok: true, bundleId, pid: 123, title: 'private title', image: 'do not surface',
        windows: [
          { minimized: false, title: 'private title', contents: 'secret' },
          { minimized: true, password: 'secret' },
          ...Array.from({ length: 20 }, () => ({ minimized: 'not a trusted boolean' })),
        ],
        truncated: false,
      };
    },
  });
  assert.deepEqual(result, {
    ok: true,
    bundleId,
    windows: [{ minimized: false }, { minimized: true }, ...Array.from({ length: 10 }, () => ({ minimized: null }))],
    truncated: true,
  });
});

test('rejects another app even when the provider claims success', async () => {
  const result = await observeDesktop({ bundleId }, {
    authorized: true,
    observeTarget: async () => ({ ok: true, bundleId: bundleId.toLowerCase(), windows: [{ minimized: false }], truncated: false }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'desktop_target_mismatch');
  assert.equal('windows' in result, false);
});

test('reports a permission requirement without exposing raw provider output or requesting access', async () => {
  const result = await observeDesktop({ bundleId }, {
    authorized: true,
    observeTarget: async () => ({ ok: false, code: 'desktop_permission_required', message: 'raw private output' }),
  });
  assert.deepEqual(result, {
    ok: false,
    code: 'desktop_permission_required',
    message: 'macOS Accessibility permission is required. This tool does not request access.',
  });
  const failed = await observeDesktop({ bundleId }, {
    authorized: true,
    observeTarget: async () => { throw new Error('private provider failure'); },
  });
  assert.equal(failed.code, 'desktop_unavailable');
  assert.doesNotMatch(failed.message, /private/);
});

test('does not return observations after cancellation', async () => {
  const controller = new AbortController();
  let calls = 0;
  const observeTarget = async (_, { signal }) => {
    calls += 1;
    assert.equal(signal, controller.signal);
    controller.abort();
    return { ok: true, bundleId, windows: [{ minimized: false }], truncated: false };
  };
  const options = { authorized: true, observeTarget, signal: controller.signal };
  assert.equal((await observeDesktop({ bundleId }, options)).code, 'desktop_unavailable');
  assert.equal((await observeDesktop({ bundleId }, options)).code, 'desktop_unavailable');
  assert.equal(calls, 1);
});

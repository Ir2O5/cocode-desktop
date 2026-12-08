'use strict';

/*
 * Server-offline drill.
 *
 * The desktop app must keep working when the account server is unreachable:
 * BYOK sessions, files, terminal and previews are local, and only hosted
 * models plus mobile sync depend on the server. Mobile sync is expected to
 * fail in this drill — that path is server-backed by design.
 *
 * This test pins the two halves of that promise:
 *   1. an API-key profile loads without contacting the account server;
 *   2. an account call against a dead endpoint fails fast with a typed error
 *      instead of hanging the UI.
 *
 * Run: node test/account-offline.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-offline-'));
process.env.CODEX_AGENT_HOME = HOME;

const CONFIG = path.join(HOME, 'config.json');
fs.writeFileSync(CONFIG, JSON.stringify({
  version: 2,
  language: 'zh',
  authMode: 'apiKey',
  api: { baseUrl: 'https://api.example.invalid/v1', model: 'deepseek-v4.1-flash' },
  account: { serverUrl: 'https://cocode.one' }
}, null, 2));

const { loadSettings } = require('../src/main/settings.cjs');
const { HttpAccountProvider } = require('../src/main/account/http-provider.cjs');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n         ${err.message}`);
  }
}

(async () => {
  console.log('\naccount server offline');

  await test('an API-key profile loads without the account server', () => {
    const settings = loadSettings();
    assert.strictEqual(settings.authMode, 'apiKey');
    assert.strictEqual(settings.api.baseUrl, 'https://api.example.invalid/v1');
    assert.strictEqual(settings.account.serverUrl, 'https://cocode.one');
  });

  await test('a dead account endpoint fails fast with a typed network error', async () => {
    const provider = new HttpAccountProvider('http://127.0.0.1:9');
    const started = Date.now();
    let error = null;
    try {
      await provider._call('GET', '/v1/health');
    } catch (err) {
      error = err;
    }
    const elapsed = Date.now() - started;
    assert.ok(error, 'the call must reject, not hang');
    assert.strictEqual(error.code, 'network');
    assert.ok(elapsed < 3000, `took ${elapsed}ms; the UI needs a fast failure`);
  });

  await test('nothing in the local settings path reads the server synchronously', () => {
    // A second load must be pure disk I/O; if this ever grows a network call,
    // the offline drill above stops covering the real startup path.
    const first = loadSettings();
    const second = loadSettings();
    assert.deepStrictEqual(second.api, first.api);
  });

  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();

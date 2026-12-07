'use strict';

/*
 * Two CoCode windows can share one codex home. The newer one rewrites
 * codex_home/config.toml to its own loopback proxy port, while the codex process
 * launched by the older window keeps the key it read at launch. With a random key
 * per process that request fails as "invalid local gateway key" (feedback
 * FB-1115-1F9973, model GPT-6-Astra). The key now lives once per config home, so
 * every loopback proxy on this machine accepts the same client.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gwkey-'));
const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function get(port, key) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` }
  });
  return { status: res.status, body: await res.text() };
}

(async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"data":[]}');
  });
  const up = await listen(upstream);
  const a = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  const b = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await a.start();
  await b.start();
  try {
    assert.strictEqual(a.localKey, b.localKey, 'both proxies must use the shared key');

    const keyFile = path.join(process.env.CODEX_AGENT_HOME, 'gateway.key');
    assert.ok(fs.existsSync(keyFile), 'the key must be persisted');
    assert.strictEqual(fs.statSync(keyFile).mode & 0o777, 0o600, 'the key file must be private to this user');

    const cross = await get(b.port, a.localKey);
    assert.strictEqual(cross.status, 200, 'a key from instance A must open instance B');

    const denied = await get(a.port, 'x'.repeat(48));
    assert.strictEqual(denied.status, 401);
    const parsed = JSON.parse(denied.body);
    assert.strictEqual(parsed.error.type, 'invalid_local_key');
    assert.ok(parsed.error.message.includes('重启'), parsed.error.message);

    const log = fs.readFileSync(path.join(process.env.CODEX_AGENT_HOME, 'logs', 'gateway.log'), 'utf-8');
    assert.ok(/end=local-key-rejected/.test(log), `missing rejection in gateway.log:\n${log.slice(-400)}`);
    console.log('  ok   local key is shared by every proxy in one config home');
  } finally {
    a.stop();
    b.stop();
    upstream.close();
  }
})().catch((err) => {
  console.error(`  FAIL ${err.message}`);
  process.exit(1);
});

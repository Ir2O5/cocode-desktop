'use strict';

/*
 * Incremental upload, end to end through the real GatewayProxy.
 *
 * A fake account server speaks the same protocol as cocode/delta.py: it stores
 * every full body, acknowledges it with x-cocode-body-stored, rebuilds delta
 * frames, and answers 409 when it no longer has the base. What reaches "the
 * model" must always be byte-identical to what the engine sent.
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const zlib = require('zlib');
const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
const { DeltaBases, commonPrefix } = require('../src/main/account/delta-upload.cjs');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function fakeServer() {
  const store = new Map();
  const seen = []; // { delta, bytesOnWire, body }
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') return res.end(); // the proxy's start-up pre-warm
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let raw = Buffer.concat(chunks);
    const onWire = raw.length;
    if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
    let body = raw;
    const delta = Boolean(req.headers['x-cocode-delta']);
    if (delta) {
      const nl = raw.indexOf(10);
      const meta = JSON.parse(raw.subarray(0, nl).toString());
      const base = store.get(meta.base);
      if (!base) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'delta_base_missing' } }));
        seen.push({ delta, onWire, status: 409 });
        return;
      }
      body = Buffer.concat([base.subarray(0, meta.prefix), raw.subarray(nl + 1), base.subarray(base.length - meta.suffix)]);
      assert.strictEqual(sha(body), meta.sha256);
    }
    const h = sha(body);
    store.set(h, body);
    seen.push({ delta, onWire, body, status: 200 });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-cocode-body-stored': h });
    res.end('data: [DONE]\n\n');
  });
  return { server, store, seen };
}

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

async function send(port, key, text) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: text
  });
  await res.text();
  return res.status;
}

// Encrypted reasoning blobs make real requests barely compressible; mimic that.
const blob = () => crypto.randomBytes(60000).toString('base64');
const conv = (items) => JSON.stringify({ model: 'm', input: items, tools: [blob()], stream: true });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('later turns upload only the new part and arrive byte-identical', async () => {
  const fake = fakeServer();
  const up = await listen(fake.server);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}/v1`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const items = [{ role: 'user', content: blob() }];
    const t1 = conv(items);
    assert.strictEqual(await send(proxy.port, proxy.localKey, t1), 200);
    items.push({ role: 'assistant', content: 'done' }, { role: 'user', content: 'next' });
    const tools = JSON.parse(t1).tools; // same tool list every turn, as codex does
    const t2 = JSON.stringify({ model: 'm', input: items, tools, stream: true });
    assert.strictEqual(await send(proxy.port, proxy.localKey, t2), 200);
    const [first, second] = fake.seen;
    assert.ok(!first.delta && second.delta, 'second turn should be a delta');
    assert.strictEqual(second.body.toString(), t2, 'server must rebuild the exact request');
    assert.ok(second.onWire < first.onWire / 10, `delta too big: ${second.onWire} vs ${first.onWire}`);
  } finally {
    proxy.stop();
    fake.server.close();
  }
});

test('an edited earlier message still works (shorter shared prefix)', async () => {
  const fake = fakeServer();
  const up = await listen(fake.server);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}/v1`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const head = { role: 'user', content: blob() };
    const tools = [blob()];
    const mk = (rest) => JSON.stringify({ model: 'm', input: [head, ...rest], tools, stream: true });
    await send(proxy.port, proxy.localKey, mk([{ role: 'assistant', content: 'a' }, { role: 'user', content: 'b' }]));
    const edited = mk([{ role: 'assistant', content: 'a' }, { role: 'user', content: 'EDITED and longer' }]);
    assert.strictEqual(await send(proxy.port, proxy.localKey, edited), 200);
    const last = fake.seen[fake.seen.length - 1];
    assert.ok(last.delta);
    assert.strictEqual(last.body.toString(), edited);
  } finally {
    proxy.stop();
    fake.server.close();
  }
});

test('a server that lost the base gets the full body on the same request', async () => {
  const fake = fakeServer();
  const up = await listen(fake.server);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}/v1`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const items = [{ role: 'user', content: blob() }];
    const tools = [blob()];
    const mk = () => JSON.stringify({ model: 'm', input: items, tools, stream: true });
    await send(proxy.port, proxy.localKey, mk());
    fake.store.clear(); // server restarted
    items.push({ role: 'user', content: 'more' });
    const t2 = mk();
    assert.strictEqual(await send(proxy.port, proxy.localKey, t2), 200);
    const statuses = fake.seen.slice(1).map((s) => `${s.delta ? 'delta' : 'full'}:${s.status}`);
    assert.deepStrictEqual(statuses, ['delta:409', 'full:200']);
    assert.strictEqual(fake.seen[fake.seen.length - 1].body.toString(), t2);
  } finally {
    proxy.stop();
    fake.server.close();
  }
});

test('servers without delta support never receive a delta', async () => {
  // An old account server does not send x-cocode-body-stored, so no base is ever kept.
  let deltas = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    if (req.headers['x-cocode-delta']) deltas += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: [DONE]\n\n');
  });
  const up = await listen(server);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}/v1`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const items = [{ role: 'user', content: blob() }];
    for (let i = 0; i < 3; i++) {
      items.push({ role: 'user', content: `turn ${i}` });
      await send(proxy.port, proxy.localKey, conv(items));
    }
    assert.strictEqual(deltas, 0);
  } finally {
    proxy.stop();
    server.close();
  }
});

test('base selection prefers the closest body and respects the size budget', () => {
  const bases = new DeltaBases();
  const a = Buffer.from('A'.repeat(50000) + 'tail');
  const b = Buffer.from('A'.repeat(50000) + 'X'.repeat(40000));
  bases.remember('/v1/responses', sha(a), a);
  bases.remember('/v1/responses', sha(b), b);
  const next = Buffer.from('A'.repeat(50000) + 'X'.repeat(40000) + 'more');
  const plan = bases.plan('/v1/responses', next);
  assert.strictEqual(plan.base, sha(b));
  assert.strictEqual(bases.plan('/v1/messages', next), null, 'bases are per route');
  assert.strictEqual(commonPrefix(Buffer.from('abcX'), Buffer.from('abcY')), 3);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.message}`);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

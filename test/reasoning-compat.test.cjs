'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-reasoning-'));
const { removeMissingReasoning } = require('../src/main/account/reasoning-compat.cjs');
const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
const missing = (id) => JSON.stringify({ error: { message: `Item with id '${id}' not found. Items are not persisted when \`store\` is set to false.` } });

test('removes unencrypted reasoning only after a missing item is confirmed', () => {
  const input = [
    { type: 'message', role: 'user', content: 'hello' },
    { type: 'reasoning', id: 'rs_missing', summary: [] },
    { type: 'reasoning', id: 'rs_other_unencrypted', summary: [] },
    { type: 'reasoning', id: 'rs_encrypted', encrypted_content: 'opaque' },
    { type: 'function_call', id: 'rs_other', call_id: 'call_1', name: 'test', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' }
  ];
  const raw = Buffer.from(JSON.stringify({ store: false, input }));
  const result = JSON.parse(removeMissingReasoning(raw, missing('rs_missing')));
  assert.deepEqual(result.input, input.filter((item) => !['rs_missing', 'rs_other_unencrypted'].includes(item.id)));
  assert.equal(removeMissingReasoning(raw, missing('rs_encrypted')), null);
  assert.equal(removeMissingReasoning(raw, missing('rs_other')), null);
  assert.equal(removeMissingReasoning(raw, missing('rs_absent')), null);
  assert.equal(removeMissingReasoning(raw, 'not json'), null);
  assert.equal(removeMissingReasoning(Buffer.from(JSON.stringify({ store: true, input })), missing('rs_missing')), null);
  assert.equal(removeMissingReasoning(Buffer.from(JSON.stringify({ input })), missing('rs_missing')), null);
  const ref = Buffer.from(JSON.stringify({ store: false, input: [{ type: 'item_reference', id: 'rs_missing' }] }));
  assert.deepEqual(JSON.parse(removeMissingReasoning(ref, missing('rs_missing'))).input, []);
});

test('proxy retries GPT 404 after removing incompatible reasoning history', async () => {
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const body = JSON.parse((req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(bytes) : bytes).toString());
    received.push(body);
    const item = body.input.find((entry) => entry.id === 'rs_one' || entry.id === 'rs_two');
    res.writeHead(item ? 404 : 200, { 'content-type': 'application/json' });
    res.end(item ? missing(item.id) : JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = new GatewayProxy({
    getUpstream: () => `http://127.0.0.1:${upstream.address().port}`,
    getAccessToken: async () => 'test',
    deltaUpload: false
  });
  await proxy.start();
  try {
    const input = [
      { type: 'reasoning', id: 'rs_one', summary: [] },
      { type: 'item_reference', id: 'rs_two' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }
    ];
    const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${proxy.localKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'GPT-6.1-Terra', store: false, input })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(received.length, 2);
    assert.deepEqual(received[0].input, input);
    assert.deepEqual(received[1].input, input.slice(2));
  } finally {
    proxy.stop();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('proxy passes unrelated 404 errors through without retrying', async () => {
  let calls = 0;
  const upstream = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.end(); return; }
    calls++;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(missing('rs_missing'));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = new GatewayProxy({
    getUpstream: () => `http://127.0.0.1:${upstream.address().port}`,
    getAccessToken: async () => 'test',
    deltaUpload: false
  });
  await proxy.start();
  try {
    const input = [{ type: 'reasoning', id: 'rs_missing', summary: [] }];
    for (const model of ['Deepseek-v4.1-flash', 'GPT-6.1-Terra']) {
      const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${proxy.localKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, store: true, input })
      });
      assert.equal(response.status, 404);
      assert.equal(await response.text(), missing('rs_missing'));
    }
    assert.equal(calls, 2);
  } finally {
    proxy.stop();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

'use strict';

/*
 * The proxy must never let a silent upstream look like a live one.
 *
 * A provider that sends headers and a few bytes and then stops leaves the socket
 * open forever: codex has its own 90s idle rule, but the Claude channel has none,
 * so before this the turn just sat there. The proxy now kills the stream and the
 * client gets a real error it can retry — and every request leaves a line in
 * gateway.log with its end reason, so "it disconnected" becomes attributable.
 */

process.env.COCODE_STREAM_IDLE_MS = '150';
process.env.COCODE_KEEPALIVE_MS = '60';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('node:stream');

// Keep this test's gateway.log and key out of the user's real config home.
process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gateway-'));
const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

async function post(port, key, body, route = '/v1/chat/completions', headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  let text = '';
  let error = null;
  const decoder = new TextDecoder();
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (err) {
    error = err.message;
  }
  return { status: res.status, text, error };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('failed child requests cool down only the selected model on each channel', async () => {
  const tiers = require('../src/main/subagent-tiers.cjs');
  const { CONTRACT_MARK } = require('../src/main/subagent-contract.cjs');
  const upstream = http.createServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"unavailable"}}');
  });
  const port = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${port}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const send = async (body, route, headers) => {
      const result = await post(proxy.port, proxy.localKey, body, route, headers);
      assert.strictEqual(result.status, 503);
    };
    const input = (role) => [{ type: 'message', role, content: CONTRACT_MARK }];
    await send({ model: 'parent', input: input('user') }, '/v1/responses');
    assert.deepStrictEqual(tiers.coolingModels(), []);
    await send({ model: 'child', input: input('developer') }, '/v1/responses');
    await send({ model: 'Claude-test', system: [{ type: 'text', text: CONTRACT_MARK }] }, '/v1/messages', { 'x-api-key': proxy.localKey });
    await send({ systemInstruction: { parts: [{ text: CONTRACT_MARK }] } }, '/v1beta/models/Gemini-test:generateContent');
    assert.deepStrictEqual(tiers.coolingModels(), ['child', 'claude-test', 'gemini-test']);
  } finally {
    tiers.clearFailures();
    proxy.stop();
    upstream.close();
  }
});

test('Gemini enforces the uncompressed account limit before forwarding and warns near it', async () => {
  const limit = 4096;
  const notices = [];
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{}'); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let raw = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
    seen.push(raw);
    res.end('{}');
  });
  const port = await listen(upstream);
  const proxy = new GatewayProxy({
    getUpstream: () => `http://127.0.0.1:${port}`, getAccessToken: async () => 't',
    geminiPayloadLimit: limit, onGeminiPayload: (...event) => notices.push(event)
  });
  await proxy.start();
  try {
    const url = `http://127.0.0.1:${proxy.port}/v1beta/models/Gemini-test:streamGenerateContent?alt=sse`;
    const headers = { Authorization: `Bearer ${proxy.localKey}`, 'Content-Type': 'application/json', 'X-CoCode-Cost-Session': 'session' };
    const payload = (bytes) => Buffer.from(`{"text":"${'x'.repeat(bytes - 11)}"}`);
    const send = (body, extra = {}) => fetch(url, { method: 'POST', headers, body, ...extra });

    const atLimit = payload(limit);
    assert.equal(atLimit.length, limit);
    const ok = await send(zlib.gzipSync(atLimit), { headers: { ...headers, 'Content-Encoding': 'gzip' } });
    assert.equal(ok.status, 200);
    await ok.text();
    assert.deepEqual(seen, [atLimit], 'valid native body is forwarded without altering the contents');
    assert.deepEqual(notices, [['session', limit, limit]]);

    const tooLarge = payload(limit + 1);
    for (const response of [
      await send(tooLarge),
      await send(zlib.gzipSync(tooLarge), { headers: { ...headers, 'Content-Encoding': 'gzip' } }),
      await send(Readable.from([tooLarge.subarray(0, limit), tooLarge.subarray(limit)]), { duplex: 'half' })
    ]) {
      assert.equal(response.status, 413);
      assert.equal((await response.json()).error.code, 413);
    }
    assert.equal(seen.length, 1, 'oversized requests never reach the upstream');
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('Gemini bridges its trusted local session without forwarding internal cost headers', async () => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{}'); return; }
    for await (const _chunk of req) {}
    seen.push({ path: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  const port = await listen(upstream);
  const proxy = new GatewayProxy({
    getUpstream: () => `http://127.0.0.1:${port}`,
    getAccessToken: async () => 'test-token'
  });
  await proxy.start();
  try {
    await post(proxy.port, proxy.localKey, {
      contents: [{ role: 'user', parts: [{ text: 'test' }] }]
    }, '/v1beta/models/gemini-test:generateContent', {
      'x-cocode-cost-session': 'native-session',
      'x-session-id': 'caller-fallback'
    });
    await post(proxy.port, proxy.localKey, {
      model: 'test', messages: [{ role: 'user', content: 'test' }]
    }, '/v1/chat/completions', { 'x-cocode-cost-session': 'chat-session' });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].headers['x-session-id'], 'native-session');
    assert.equal(seen[0].headers['x-cocode-cost-session'], undefined);
    assert.equal(seen[1].headers['x-session-id'], undefined);
    assert.equal(seen[1].headers['x-cocode-cost-session'], undefined);
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('all model families keep historical images and large tool outputs', async () => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{}'); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let raw = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
    seen.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":0}}');
  });
  const port = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${port}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const messages = [
      { role: 'user', content: Array.from({ length: 14 }, (_, i) => ({
        type: 'image_url', image_url: { url: `data:image/png;base64,${i}AAA` }
      })) },
      { role: 'tool', tool_call_id: 'c', content: 'x'.repeat(10 * 1024 * 1024) }
    ];
    for (const model of ['gpt-6-astra', 'claude-fable-5-2', 'Deepseek-v4.1-flash', 'kimi-k3.1-pro']) {
      const result = await post(proxy.port, proxy.localKey, { model, messages });
      assert.strictEqual(result.status, 200);
      assert.deepStrictEqual(seen.at(-1).messages, messages, `${model}: cached history was rewritten`);
    }
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('a healthy stream is passed through and logged as done', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"a":1}\n\n');
    res.end('data: [DONE]\n\n');
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();

  const out = await post(proxy.port, proxy.localKey, { model: 'claude-x', stream: true });
  assert.strictEqual(out.status, 200);
  assert.ok(out.text.includes('[DONE]'), 'body should reach the client');
  proxy.stop();
  upstream.close();
});

test('a stalled stream is cut, not left hanging', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"a":1}\n\n');
    // ...and then nothing, forever.
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();

  const started = Date.now();
  const out = await post(proxy.port, proxy.localKey, { model: 'claude-stall', stream: true });
  const took = Date.now() - started;
  assert.ok(took < 3000, `should fail fast, took ${took}ms`);
  assert.ok(!out.text.includes('[DONE]'), 'the client must not see a clean end');
  // Before cutting, the proxy must have kept the socket warm: this is what stops
  // Cloudflare/Caddy from dropping a quiet SSE stream on their own.
  assert.ok(out.text.includes(': keepalive'), `expected a keepalive comment, got: ${out.text.slice(0, 200)}`);
  proxy.stop();
  upstream.close();
});

test('responses keepalives are real events even when upstream only sends comments', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const timer = setInterval(() => res.write(': keepalive\n\n'), 30);
    const stop = setTimeout(() => { clearInterval(timer); res.end(); }, 180);
    res.on('close', () => { clearInterval(timer); clearTimeout(stop); });
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'deepseek-v4-pro', stream: true }, '/v1/responses');
    assert.ok(out.text.includes('event: response.in_progress'), `missing responses keepalive: ${out.text.slice(0, 240)}`);
    assert.ok(out.text.includes('"type":"response.in_progress"'));
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('a split tool-input SSE frame produces progress before the tool completes without changing the stream', async () => {
  const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const delta = frame('response.function_call_arguments.delta', { item_id: 'call', delta: '中文工具输入' });
  const done = frame('response.output_item.done', { item: { type: 'function_call', id: 'call', name: 'test_tool' } });
  const body = Buffer.from(delta);
  const cut = body.indexOf(Buffer.from('中')) + 1;
  let release;
  const upstream = http.createServer((req, res) => {
    if (req.method !== 'POST') return res.end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(body.subarray(0, cut), () => res.write(body.subarray(cut)));
    release = () => res.end(done);
  });
  const up = await listen(upstream);
  const progress = [];
  const proxy = new GatewayProxy({
    getUpstream: () => `http://127.0.0.1:${up}`,
    getAccessToken: async () => 't',
    onToolProgress: (p) => {
      progress.push(p);
      if (p.characters !== null) release();
    }
  });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'GPT-6.2-Sol', stream: true }, '/v1/responses', {
      thread_id: 'test-thread',
      'x-codex-turn-metadata': '{"turn_id":"test-turn"}'
    });
    assert.strictEqual(out.text, delta + done);
    const id = progress[0]?.streamId;
    assert.deepStrictEqual(progress, [6, null].map((characters) => ({
      threadId: 'test-thread', turnId: 'test-turn', streamId: id, characters
    })));
    const log = path.join(require('../src/main/paths.cjs').CONFIG_DIR, 'logs', 'gateway.log');
    assert.match(fs.readFileSync(log, 'utf8'), /model=GPT-6\.2-Sol .*end=done timing=\{"attempts":1,"headersMs":\d+,"bodyMs":\d+\}/);
  } finally {
    proxy.stop();
    upstream.closeAllConnections();
    upstream.close();
  }
});

test('thinking and signatures survive fragmented UTF-8 and split SSE boundaries', async () => {
  const thought = `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '复杂视频规划😺'.repeat(2000) } })}\n\n`;
  const signature = 'data: {"type":"content_block_delta","delta":{"type":"signature_delta","signature":"opaque-signature"}}\n\n';
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const bytes = Buffer.from(thought);
    const split = bytes.indexOf(Buffer.from('复')) + 1;
    res.write(bytes.subarray(0, split));
    setTimeout(() => res.write(bytes.subarray(split, bytes.length - 1)), 10);
    setTimeout(() => res.write(bytes.subarray(bytes.length - 1)), 25);
    setTimeout(() => res.end(signature + 'data: [DONE]\n\n'), 130);
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'claude-thinking', stream: true });
    assert.strictEqual(out.error, null);
    assert.strictEqual(out.text.replace(/: keepalive\n\n/g, ''), thought + signature + 'data: [DONE]\n\n');
    assert.ok(out.text.includes(': keepalive\n\n'), 'heartbeat must recognize a boundary split across chunks');
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('native Messages tracing logs types and fingerprints without changing bytes or leaking text', async () => {
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private-user-instruction' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'private-signature' } },
    { type: 'content_block_stop', index: 0 }
  ];
  const wire = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(wire);
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'claude-channel-trace', stream: true }, '/v1/messages');
    assert.strictEqual(out.text, wire);
    const log = fs.readFileSync(path.join(require('../src/main/paths.cjs').CONFIG_DIR, 'logs', 'gateway.log'), 'utf8');
    const lines = log.split('\n').filter((line) => line.includes('model=claude-channel-trace '));
    const line = lines[lines.length - 1];
    const [, timingJson, channelsJson] = line.match(/ timing=(\S+) channels=(.+)$/);
    const timing = JSON.parse(timingJson);
    const channels = JSON.parse(channelsJson);
    assert.strictEqual(timing.attempts, 1);
    assert.ok(Number.isInteger(timing.headersMs) && timing.headersMs >= 0);
    assert.ok(timing.bodyMs >= timing.headersMs);
    assert.ok(channels.first.thinkingMs >= timing.bodyMs);
    assert.strictEqual(channels.first.textMs, null);
    assert.strictEqual(channels.blocks[0].type, 'thinking');
    assert.match(channels.blocks[0].sha256, /^[0-9a-f]{64}$/);
    assert.ok(!line.includes('private-user-instruction'));
    assert.ok(!line.includes('private-signature'));
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('a client Sec-Fetch-* header never reaches net.fetch', () => {
  const { forwardHeaders } = require('../src/main/account/gateway-proxy.cjs');
  const headers = forwardHeaders({
    'content-type': 'application/json',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'cross-site',
    'x-goog-api-key': 'secret',
    authorization: 'Bearer secret',
    'x-gemini-api-privileged-user-id': 'id'
  });
  assert.strictEqual(headers['sec-fetch-mode'], undefined, 'net.fetch rejects requests that set Sec-Fetch-*');
  assert.strictEqual(headers['sec-fetch-site'], undefined);
  assert.strictEqual(headers.authorization, undefined, 'the proxy replaces the credential itself');
  assert.strictEqual(headers['x-goog-api-key'], undefined, 'the proxy replaces the credential itself');
  assert.strictEqual(headers['content-type'], 'application/json');
  assert.strictEqual(headers['x-gemini-api-privileged-user-id'], 'id');
});

test('an empty 502 is explained instead of surfacing as Unknown error', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end();
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'empty-502', stream: true }, '/v1/responses');
    assert.strictEqual(out.status, 502);
    const body = JSON.parse(out.text);
    assert.ok(body.error.message.includes('502'), body.error.message);
    assert.ok(body.error.message.includes('代理'), `message should name the likely cause: ${body.error.message}`);
    assert.strictEqual(body.error.type, 'upstream_gateway_error');
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('a network-level failure is logged, not lost', async () => {
  const proxy = new GatewayProxy({ getUpstream: () => 'http://127.0.0.1:1', getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'dead-upstream', stream: true }, '/v1/responses');
    assert.strictEqual(out.status, 502);
    assert.ok(out.text.includes('账号网关不可用'), out.text.slice(0, 200));
  } finally {
    proxy.stop();
  }
});

test('a broken upstream stream records safe error codes without response content', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"private":"sensitive-response-content"}\n\n');
    setTimeout(() => res.destroy(), 30);
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'GPT-stream-failure', stream: true }, '/v1/responses');
    assert.ok(out.error, 'a truncated upstream must not appear to finish successfully');
    const log = fs.readFileSync(path.join(require('../src/main/paths.cjs').CONFIG_DIR, 'logs', 'gateway.log'), 'utf8');
    const line = log.split('\n').find((entry) => entry.includes('model=GPT-stream-failure '));
    assert.ok(line && /end=upstream-error .*note="[A-Za-z0-9_./-]+"/.test(line), line);
    assert.ok(!line.includes('sensitive-response-content'));
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('stream diagnostics do not log arbitrary error names or messages', () => {
  const { streamErrorCode } = require('../src/main/account/gateway-proxy.cjs');
  const err = { name: 'sk-secret-token', message: 'private body', cause: { name: 'TypeError', code: 'UND_ERR_SOCKET' } };
  assert.strictEqual(streamErrorCode(err), 'TypeError/UND_ERR_SOCKET');
  assert.strictEqual(streamErrorCode({ name: 'sk-secret-token', code: 'private-body' }), 'unknown');
});

test('an orphaned tool call is answered before the upstream sees it', async () => {
  let seen = null;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(200); res.end(); return; }
      const raw = Buffer.concat(chunks);
      const text = req.headers['content-encoding'] === 'gzip'
        ? zlib.gunzipSync(raw).toString('utf8')
        : raw.toString('utf8');
      seen = JSON.parse(text);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, {
      model: 'Deepseek-v4.1-flash',
      input: [
        { type: 'message', role: 'user', content: 'look' },
        { type: 'function_call', call_id: 'c1', name: 'get_desktop_state', arguments: '{}' }
      ]
    }, '/v1/responses');
    assert.strictEqual(out.status, 200);
    assert.ok(seen, 'upstream never received a body');
    assert.strictEqual(seen.input.length, 3);
    assert.deepStrictEqual(seen.input[2].type, 'function_call_output');
    assert.strictEqual(seen.input[2].call_id, 'c1');
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('an agent hand-off keeps its recipient through the proxy', async () => {
  let seen = null;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(200); res.end(); return; }
      const raw = Buffer.concat(chunks);
      const text = req.headers['content-encoding'] === 'gzip'
        ? zlib.gunzipSync(raw).toString('utf8')
        : raw.toString('utf8');
      seen = JSON.parse(text);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, {
      model: 'GPT-6-Astra',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'agent_message', author: '/root', recipient: '/root/worker', content: [{ type: 'input_text', text: 'task' }] }
      ]
    }, '/v1/responses');
    assert.strictEqual(out.status, 200);
    assert.ok(seen, 'upstream never received a body');
    assert.strictEqual(seen.input[1].recipient, '/root/worker', JSON.stringify(seen.input[1]));
    assert.strictEqual(seen.input[1].author, '/root');
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('plaintext in an agent hand-off is normalized before reaching the upstream', async () => {
  let seen = null;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(200); res.end(); return; }
      const raw = Buffer.concat(chunks);
      const text = req.headers['content-encoding'] === 'gzip'
        ? zlib.gunzipSync(raw).toString('utf8')
        : raw.toString('utf8');
      seen = JSON.parse(text);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, {
      model: 'GPT-6-Astra',
      input: [{
        type: 'agent_message', author: '/root', recipient: '/root/worker',
        content: [
          { type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
          { type: 'encrypted_content', encrypted_content: '只回复一行：OK' }
        ]
      }]
    }, '/v1/responses');
    assert.strictEqual(out.status, 200);
    assert.deepStrictEqual(seen.input[0].content[1], { type: 'input_text', text: '只回复一行：OK' });
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('ChatGPT citation markers are stripped from the reply', async () => {
  const open = '\ue200';
  const sep = '\ue202';
  const close = '\ue201';
  const cite = `${open}cite${sep}turn747746view0${close}`;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({
      type: 'response.output_text.delta', delta: `答案${cite}`
    })}\n\n`);
    res.write(`event: response.output_item.done\ndata: ${JSON.stringify({
      type: 'response.output_item.done',
      item: { type: 'message', content: [{ type: 'output_text', text: `答案${cite}` }] }
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't' });
  await proxy.start();
  try {
    const out = await post(proxy.port, proxy.localKey, { model: 'GPT-6-Astra', input: [], stream: true }, '/v1/responses');
    assert.strictEqual(out.status, 200);
    assert.ok(!out.text.includes(open), `citation marker leaked: ${JSON.stringify(out.text.slice(0, 300))}`);
    assert.ok(out.text.includes('答案'), out.text.slice(0, 300));
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test('gateway.log records the end reason', async () => {
  const log = path.join(require('../src/main/paths.cjs').CONFIG_DIR, 'logs', 'gateway.log');
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
  assert.ok(/model=claude-x .*end=done/.test(text), `missing done line:\n${text.slice(-400)}`);
  assert.ok(/model=claude-stall .*end=stalled/.test(text), `missing stalled line:\n${text.slice(-400)}`);
  assert.ok(/model=empty-502 .*end=empty-upstream-error/.test(text), `missing empty-502 line:\n${text.slice(-400)}`);
  assert.ok(/model=dead-upstream .*end=upstream-error .*note=/.test(text), `missing upstream-error line:\n${text.slice(-400)}`);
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

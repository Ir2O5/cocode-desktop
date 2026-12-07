'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { PluginHost } = require('../src/main/plugin-host.cjs');

test('Fetch routes stream through the runner and host', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fetch-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    export function apply(ctx) {
      for (const route of ['events', 'empty', 'head', 'echo', 'fail', 'broken', 'slow']) {
        ctx.connection.fetch.register({
          path: '/' + route,
          methods: route === 'echo' ? ['POST'] : undefined,
          async fetch(req) {
            if (route === 'empty') return new Response(null, { status: 204 });
            if (route === 'head') return new Response('not sent', { headers: { 'x-test': 'head' } });
            if (route === 'echo') return new Response(await req.text(), { status: 201 });
            if (route === 'fail') throw new Error('fixture error');
            if (route === 'slow') {
              await new Promise(resolve => req.signal.addEventListener('abort', resolve, { once: true }));
              ctx.logger.info('slow aborted');
              return new Response('late');
            }
            req.signal.addEventListener('abort', () => ctx.logger.info('signal aborted'));
            return new Response(new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('data: first\\n\\n'));
                if (route === 'broken') setTimeout(() => c.error(new Error('broken stream')), 30);
              },
              cancel() { ctx.logger.info('body cancelled'); }
            }), { headers: { 'content-type': 'text/event-stream' } });
          }
        });
      }
    }
  `);
  const child = spawn(process.execPath, [path.resolve(__dirname, '../src/plugin-host/runner.mjs')], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: dir },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const exited = once(child, 'exit');
  const host = new PluginHost({ settings: () => ({}) });
  const messages = [];
  const state = { requests: new Map(), write: (m) => child.stdin.write(JSON.stringify(m) + '\n') };
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const m = JSON.parse(line);
    messages.push(m);
    if (['res', 'chunk', 'end', 'res-error'].includes(m.t)) host.onData('fixture', state, Buffer.from(line + '\n'));
  });
  state.buf = '';
  child.stderr.resume();
  const waitFor = async (fn) => {
    const end = Date.now() + 2000;
    while (!fn()) {
      if (Date.now() > end) throw new Error('condition timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const request = (route, options) => {
    const req = new Request('http://127.0.0.1/' + route, options);
    return host.handle(state, req, new URL(req.url));
  };
  try {
    state.write({ t: 'init' });
    await waitFor(() => messages.some((m) => m.t === 'ready'));
    await t.test('SSE headers and first chunk arrive before the producer closes', async () => {
      const res = await request('events');
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      const reader = res.body.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n');
      assert.equal(state.requests.size, 1);
      await reader.cancel();
      await waitFor(() => messages.some((m) => m.msg === 'body cancelled'));
      assert.ok(messages.some((m) => m.msg === 'signal aborted'));
      assert.equal(state.requests.size, 0);
    });
    await t.test('204 and HEAD return null bodies', async () => {
      const empty = await request('empty');
      assert.equal(empty.status, 204);
      assert.equal(empty.body, null);
      const head = await request('head', { method: 'HEAD' });
      assert.equal(head.body, null);
      assert.equal(head.headers.get('x-test'), 'head');
      await waitFor(() => state.requests.size === 0);
    });
    await t.test('POST body, status and method restrictions survive forwarding', async () => {
      const res = await request('echo', { method: 'POST', body: '你好', headers: { 'content-type': 'text/plain' } });
      assert.equal(res.status, 201);
      assert.equal(await res.text(), '你好');
      assert.equal((await request('echo')).status, 405);
    });
    await t.test('handler failures produce 500', async () => {
      const res = await request('fail');
      assert.equal(res.status, 500);
      assert.equal(await res.text(), 'plugin error');
    });
    await t.test('mid-stream failure rejects the body instead of reporting success', async () => {
      const res = await request('broken');
      await assert.rejects(res.text(), /plugin response stream failed/);
      assert.equal(state.requests.size, 0);
    });
    await t.test('abort before headers reaches the handler and removes the request', async () => {
      const abort = new AbortController();
      const pending = request('slow', { signal: abort.signal });
      // A FIFO barrier ensures the handler is running before cancellation.
      await (await request('empty')).text();
      abort.abort();
      assert.equal((await pending).status, 499);
      await waitFor(() => messages.some((m) => m.msg === 'slow aborted'));
      assert.equal(state.requests.size, 0);
    });
    await t.test('already aborted requests are not sent to the runner', async () => {
      const count = messages.filter((m) => m.t === 'res').length;
      const res = await request('events', { signal: AbortSignal.abort() });
      assert.equal(res.status, 499);
      assert.equal(state.requests.size, 0);
      assert.equal(messages.filter((m) => m.t === 'res').length, count);
    });
    await t.test('abort after headers errors the consumer and cancels the producer', async () => {
      const before = messages.filter((m) => m.msg === 'body cancelled').length;
      const abort = new AbortController();
      const res = await request('events', { signal: abort.signal });
      const reader = res.body.getReader();
      await reader.read();
      abort.abort();
      await assert.rejects(reader.read(), /plugin request aborted/);
      await waitFor(() => messages.filter((m) => m.msg === 'body cancelled').length > before);
      assert.equal(state.requests.size, 0);
    });
    await t.test('stopping the runner cancels its open Fetch streams', async () => {
      const before = messages.filter((m) => m.msg === 'body cancelled').length;
      const res = await request('events');
      const reader = res.body.getReader();
      await reader.read();
      state.write({ t: 'stop' });
      await waitFor(() => messages.filter((m) => m.msg === 'body cancelled').length > before);
      await assert.rejects(reader.read(), /plugin response stream failed/);
      assert.equal(state.requests.size, 0);
    });
  } finally {
    child.kill();
    await exited;
    lines.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

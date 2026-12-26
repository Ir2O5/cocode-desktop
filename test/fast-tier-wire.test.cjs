'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { gunzipSync } = require('node:zlib');
const { on, once } = require('node:events');
const { appSource, fnBody } = require('./renderer-source.cjs');
const { CodexAppServer } = require('../src/main/codex-client.cjs');

async function run() {
  const platform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
  const dir = path.join(__dirname, '..', 'bin', `${platform}-${process.arch}`);
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const binary = [path.join(dir, 'bin', exe), path.join(dir, exe)].find((file) => fs.existsSync(file));
  if (!binary) {
    console.log('skip: Fast wire test requires the bundled Codex binary');
    return;
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fast-wire-'));
  process.env.CODEX_AGENT_HOME = home;
  const { ensureAppDirs, CODEX_HOME } = require('../src/main/paths.cjs');
  const { writeCatalog } = require('../src/main/model-catalog.cjs');
  const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
  const { TurnCosts, RECEIPT_HEADER } = require('../src/main/account/turn-costs.cjs');
  const gpt = 'gpt-6-astra';
  const other = 'deepseek-v4.1-flash';
  const threadPrefs = new Map();
  const renderer = vm.createContext({
    S: { models: [], views: new Map() },
    window: {},
    findThreadMeta: () => null,
    threadConfig: () => ({}),
    threadPref: (id) => threadPrefs.get(id)
  });
  const app = appSource();
  for (const name of ['isFastModel', 'fastModeOn', 'fastTierFor']) vm.runInContext(`${fnBody(app, name)}\n}`, renderer);
  vm.runInContext(`${fnBody(app, 'isMissingThreadError')}\n}`, renderer);
  for (const name of ['resumeThreadSession', 'startComposerTurn']) vm.runInContext(`async ${fnBody(app, name)}\n}`, renderer);

  const requests = [];
  const receipts = [];
  const settled = [];
  const turnCosts = new TurnCosts({
    scope: () => 'account:test',
    lookup: async (_, ids) => {
      assert.deepEqual(ids, receipts.slice(-1));
      return { cost: 0.0146 };
    },
    publish: (value) => settled.push(value),
    delays: [0]
  });
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    const { model, service_tier: tier } = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(data) : data);
    requests.push({ model, tier });
    receipts.push(req.headers[RECEIPT_HEADER]);
    const response = { id: `response_${requests.length}`, model, status: 'completed', output: [] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const type of ['response.created', 'response.completed']) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`);
    }
    res.end();
  });
  let proxy;
  let client;
  try {
    ensureAppDirs();
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    proxy = new GatewayProxy({
      getUpstream: () => `http://127.0.0.1:${upstream.address().port}/v1`,
      getAccessToken: async () => 'test-token',
      deltaUpload: false,
      turnCosts
    });
    await proxy.start();
    const catalog = writeCatalog(binary, [gpt, other], { model: gpt, contextWindow: 100000 });
    assert.ok(catalog);
    fs.writeFileSync(path.join(CODEX_HOME, 'config.toml'), [
      `model = ${JSON.stringify(gpt)}`,
      'model_provider = "local"',
      `model_catalog_json = ${JSON.stringify(catalog)}`,
      '[features]',
      'plugins = false',
      '[model_providers.local]',
      'name = "Local test"',
      `base_url = ${JSON.stringify(proxy.baseUrl)}`,
      'env_key = "FAST_TEST_KEY"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0'
    ].join('\n'));
    async function connect() {
      client = new CodexAppServer({
        binary, cwd: home, clientInfo: { name: 'fast-wire-test', version: '1' },
        env: { ...process.env, CODEX_HOME, FAST_TEST_KEY: proxy.localKey }
      });
      client.on('notification', (method, params) => turnCosts.notification('codex', method, params));
      await client.start();
    }
    const calls = [];
    renderer.api = { rpc: (method, params) => {
      calls.push({ method, params });
      return client.request(method, params, 10000);
    } };
    await connect();
    const start = (params = {}) => client.request('thread/start', {
      cwd: home, model: gpt, sandbox: 'read-only', approvalPolicy: 'never', ...params
    }, 10000);
    const first = (await start({ serviceTier: 'priority' })).thread.id; // An engine thread from the old client.
    const second = (await start()).thread.id;
    threadPrefs.set(first, { fastMode: true });

    async function turn(threadId, model, tier) {
      const abort = new AbortController();
      const completed = (async () => {
        for await (const [method, params] of on(client, 'notification', {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)])
        })) {
          if (method === 'turn/completed' && params.threadId === threadId) return params.turn;
        }
      })();
      try {
        const count = requests.length;
        const [, result] = await Promise.all([renderer.startComposerTurn({
          threadId, model, input: [{ type: 'text', text: 'Local test' }], ...renderer.fastTierFor(model, threadId)
        }, () => false), completed]);
        assert.equal(result.status, 'completed', result.error?.message);
        assert.deepEqual(requests.slice(count), [{ model, tier }]);
        assert.match(receipts.at(-1) || '', /^[a-f0-9]{32}$/);
        assert.deepEqual(settled.at(-1), { threadId, turnId: result.id, scope: 'account:test', cost: 0.0146 });
      } finally {
        abort.abort();
        await completed.catch(() => {});
      }
    }

    await turn(first, gpt, 'priority');
    await turn(second, gpt, undefined);
    threadPrefs.set(second, { fastMode: true });
    await turn(second, gpt, 'priority');
    await turn(first, other, undefined);
    await turn(first, gpt, 'priority');
    threadPrefs.set(first, { fastMode: false });
    await turn(first, gpt, undefined);
    console.log('ok: bundled engine and account proxy forward priority only for Fast GPT turns');

    const exited = once(client, 'exit');
    client.stop();
    await exited;
    await connect();
    calls.length = 0;
    threadPrefs.set(first, { model: gpt, fastMode: true });
    await turn(first, gpt, 'priority');
    assert.deepEqual(calls.map(c => c.method), ['turn/start', 'thread/resume', 'turn/start']);
    assert.equal(calls[1].params.threadId, first);
    assert.equal(calls[1].params.model, gpt);
    assert.strictEqual(calls[0].params, calls[2].params);
    console.log('ok: replaced engine resumes the original thread and delivers one upstream request');
  } finally {
    if (client?.alive) {
      const exited = once(client, 'exit');
      client.stop();
      await exited;
    }
    proxy?.stop();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
}

run().catch((err) => { console.error(err); process.exitCode = 1; });

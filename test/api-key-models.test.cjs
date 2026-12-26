'use strict';

/*
 * API-key mode: reading the model list of a user's own endpoint.
 * Every server here is a local stand-in; nothing leaves the machine.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-api-models-'));
process.env.CODEX_AGENT_HOME = home;
const { loadSettings, updateSettings } = require('../src/main/settings.cjs');
const { AuthService } = require('../src/main/auth.cjs');
const { createModelRefresher } = require('../src/main/model-refresh.cjs');

const servers = [];
/** `routes`: path → body (object = JSON, string = HTML, number = bare status) or a function returning one. */
async function serve(routes) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    hits.push({ path: req.url, auth: req.headers.authorization || '' });
    let body = routes[req.url];
    if (typeof body === 'function') body = await body(req);
    if (body === undefined) body = 404;
    if (typeof body === 'number') { res.writeHead(body); return res.end('nope'); }
    res.writeHead(200, { 'Content-Type': typeof body === 'string' ? 'text/html' : 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}`, hits };
}

function service() {
  const engine = Object.assign(new EventEmitter(), { restarts: 0, async restart() { this.restarts++; }, async syncCatalog() {}, app: {} });
  return new AuthService({ engine, accountManager: Object.assign(new EventEmitter(), { status: () => ({}) }), gatewayProxy: {} });
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push(name); console.log(`  FAIL ${name}\n       ${err.stack}`); }
}
const list = (...ids) => ({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) });
const ids = (models) => models.map((m) => m.id);

(async () => {
  await test('the address works with or without /v1, or pasted as a full endpoint', async () => {
    const site = await serve({ '/': '<html>', '/models': '<html>home page</html>', '/v1/models': list('gpt-6', 'claude-opus-5') });
    const auth = service();
    for (const suffix of ['/v1', '/v1/', '', '/', '/v1/responses', '/v1/chat/completions', '/v1/models']) {
      const res = await auth.testApi({ baseUrl: site.url + suffix, apiKey: 'sk-a' });
      assert.ok(res.ok, `${suffix}: ${res.error}`);
      assert.strictEqual(res.baseUrl, `${site.url}/v1`, suffix);
      assert.deepStrictEqual(ids(res.models), ['claude-opus-5', 'gpt-6']);
    }
    assert.ok(site.hits.every((h) => h.auth === 'Bearer sk-a'));
  });

  await test('an endpoint served at its root or under another version keeps its address', async () => {
    const site = await serve({ '/models': list('a-1'), '/api/v3/models': list('b-1') });
    assert.strictEqual((await service().testApi({ baseUrl: site.url, apiKey: 'k' })).baseUrl, site.url);
    assert.strictEqual((await service().testApi({ baseUrl: `${site.url}/api/v3`, apiKey: 'k' })).baseUrl, `${site.url}/api/v3`);
  });

  await test('failures say what is wrong', async () => {
    const page = await serve({ '/models': '<html>', '/v1/models': '<html>' });
    assert.match((await service().testApi({ baseUrl: page.url, apiKey: 'k' })).error, /不是模型列表/);
    const locked = await serve({ '/models': 401 });
    assert.match((await service().testApi({ baseUrl: locked.url, apiKey: 'k' })).error, /HTTP 401/, 'the rejected key, not the later 404');
    const noList = await serve({ '/v1/models': { error: { message: 'x' } } });
    assert.strictEqual((await service().testApi({ baseUrl: `${noList.url}/v1`, apiKey: 'k' })).ok, false);
  });

  await test('different list shapes are read, repeated and non-chat models dropped', async () => {
    const shapes = {
      '/v1/models': { models: ['kimi-k3', { name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon' }, { model: 'qwen3:8b' }, { id: 'kimi-k3' }, null, {}] },
      '/v2/models': list('text-embedding-3-large', 'whisper-1', 'tts-1-hd', 'bge-m3', 'omni-moderation-latest', 'gpt-4o-transcribe', 'jina-reranker-v2', 'gpt-6', 'embedded-coder', 'gpt-image-2'),
      '/v3/models': [{ id: 'anthropic/claude', name: 'Anthropic: Claude', description: ' Long\n\n text ' }, { id: 'c-2', display_name: 'C 2' }]
    };
    const site = await serve(shapes);
    const read = async (v) => (await service().testApi({ baseUrl: `${site.url}/${v}`, apiKey: 'k' })).models;
    assert.deepStrictEqual((await read('v1')).map((m) => [m.id, m.displayName]), [['gemini-4-neon', 'Gemini 4 Neon'], ['kimi-k3', 'kimi-k3'], ['qwen3:8b', 'qwen3:8b']]);
    assert.deepStrictEqual(ids(await read('v2')), ['embedded-coder', 'gpt-6', 'gpt-image-2']);
    assert.deepStrictEqual((await read('v3')).map((m) => [m.displayName, m.description]), [['Anthropic: Claude', 'Long text'], ['C 2', '']]);
  });

  await test('a CoCode key keeps prices, sections and colours; foreign prices are never shown as ¥', async () => {
    const price = { input: 2.4, output: 8.4, cache: 0.6, cacheWrite: null };
    const site = await serve({ '/v1/models': { data: [
      { id: 'GLM-5.3', price, priceUnit: '元 / 百万 token', multiplier: 0.6, section: 'discount', sectionNote: '限时', accent: 'amber', description: 'd', isDefault: true },
      { id: 'other', price: { input: 3, output: 15 }, pricing: { prompt: '0.000003' }, multiplier: 0.5, section: 'made-up', accent: 'neon' },
      { id: 'plain' }
    ] } });
    const [glm, other, plain] = (await service().testApi({ baseUrl: site.url, apiKey: 'k' })).models;
    assert.deepStrictEqual([glm.price, glm.multiplier, glm.section, glm.sectionNote, glm.accent, glm.isDefault], [price, 0.6, 'discount', '限时', 'amber', true]);
    for (const m of [other, plain]) assert.deepStrictEqual([m.price, m.multiplier, m.section, m.accent, m.isDefault], [null, null, null, null, false]);
  });

  await test('saving stores the address that answers and drops a model the new endpoint lacks', async () => {
    const one = await serve({ '/v1/models': list('gpt-6', 'glm-5') });
    const two = await serve({ '/v1/models': list('glm-5', 'kimi-k3') });
    const none = await serve({});
    const auth = service();
    updateSettings({ authMode: 'account', model: 'gpt-6' });
    await auth.saveApi({ baseUrl: one.url, apiKey: 'k1' });
    assert.deepStrictEqual([loadSettings().authMode, loadSettings().api.baseUrl, loadSettings().model], ['apiKey', `${one.url}/v1`, 'gpt-6']);
    await auth.saveApi({ baseUrl: two.url, apiKey: 'k2' });
    assert.strictEqual(loadSettings().model, '', 'gpt-6 is not offered there');
    updateSettings({ model: 'typed-by-hand' });
    await auth.saveApi({ baseUrl: `${two.url}/v1`, apiKey: null });
    assert.strictEqual(loadSettings().model, 'typed-by-hand', 'the same endpoint keeps a custom name');
    assert.strictEqual(two.hits.at(-1).auth, 'Bearer k2', 'an empty key field keeps the saved key');
    await auth.saveApi({ baseUrl: `${none.url}/v1`, apiKey: 'k' });
    assert.deepStrictEqual([loadSettings().api.baseUrl, loadSettings().model], [`${none.url}/v1`, 'typed-by-hand'], 'no list: saved as typed');
  });

  await test('an address saved without /v1 by an older version is corrected on first read', async () => {
    const site = await serve({ '/v1/models': list('gpt-6') });
    updateSettings({ authMode: 'apiKey', api: { baseUrl: site.url } });
    assert.deepStrictEqual(ids(await service().listModels({ force: true })), ['gpt-6']);
    assert.strictEqual(loadSettings().api.baseUrl, `${site.url}/v1`);
  });

  await test('switching endpoints never shows the previous list, cached or still loading', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let slow = false;
    const one = await serve({ '/v1/models': async () => { if (slow) await gate; return list('old'); } });
    const two = await serve({ '/v1/models': list('new') });
    const auth = service();
    await auth.saveApi({ baseUrl: `${one.url}/v1`, apiKey: 'k' });
    const refresher = createModelRefresher({ auth, log: () => {} });
    assert.deepStrictEqual(ids(await auth.listModels()), ['old']);
    assert.deepStrictEqual(ids(await refresher.refresh()), ['old']);
    slow = true;
    const pending = auth.listModels({ force: true });
    await auth.saveApi({ baseUrl: `${two.url}/v1`, apiKey: 'k' });
    assert.deepStrictEqual(ids(await auth.listModels()), ['new']);
    assert.deepStrictEqual(ids(await refresher.refresh()), ['new']);
    release();
    assert.deepStrictEqual(ids(await pending), ['new'], 'the late answer is replaced');
    assert.deepStrictEqual(ids(await auth.listModels()), ['new']);
  });

  for (const server of servers) { server.closeAllConnections?.(); server.close(); }
  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();

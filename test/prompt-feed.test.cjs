'use strict';

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-prompt-feed-'));
process.env.CODEX_AGENT_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const remote = require('../src/main/prompt-feed.cjs');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const signed = (revision, models, schema = 1) => {
  const payload = { schema, revision, models };
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
  return JSON.stringify({ payload, signature });
};

test('rejects untrusted, oversized, ambiguous and malformed notes', () => {
  const raw = signed(1, { 'GPT-new': 'valid' });
  assert.throws(() => remote.verifySnapshot(raw));
  assert.throws(() => remote.verifySnapshot(raw.replace('valid', 'other'), publicKey));
  for (const models of [{ '../file': 'bad' }, { 'GPT-A': 'a', 'gpt-a': 'b' }, { model: '' },
    { model: 1 }, { model: 'x'.repeat(16385) }, []]) {
    assert.throws(() => remote.verifySnapshot(signed(1, models), publicKey));
  }
  assert.throws(() => remote.verifySnapshot(signed(1, {}, 2), publicKey));
  assert.throws(() => remote.verifySnapshot(' '.repeat(524289), publicKey));
});

test('first model list, additions, manual refresh, timer and last verified offline copy', async () => {
  const file = path.join(home, 'cache.json');
  let now = 0, raw = signed(2, { 'GPT-New': 'first' });
  const hits = [];
  const feed = remote.createPromptFeed({ publicKey, file, now: () => now, request: async (etag) => {
    hits.push(etag);
    if (raw instanceof Error) throw raw;
    return raw && { raw, etag: 'v2' };
  } });
  const models = ['GPT-New'];
  await Promise.all([feed.refresh(models), feed.refresh(models)]);
  assert.equal(hits.length, 1);
  assert.equal(feed.note('gpt-new'), 'first');
  raw = null;
  await feed.refresh(models);
  assert.equal(hits.length, 1);
  models.push('another');
  await feed.refresh(models);
  assert.deepEqual(hits, [null, 'v2']);
  now += remote.INTERVAL_MS;
  raw = signed(3, { 'gpt-new': 'second' });
  await feed.refresh();
  assert.equal(feed.note('GPT-New'), 'second');
  for (raw of [signed(1, {}), signed(4, {}).replace('"revision":4', '"revision":5'), new Error('offline')]) {
    assert.equal(await feed.refresh(models, { force: true }), false);
    assert.equal(feed.note('GPT-New'), 'second');
  }
  assert.equal(remote.createPromptFeed({ file, publicKey }).note('GPT-New'), 'second');
  raw = signed(4, {});
  await feed.refresh(models, { force: true });
  assert.equal(feed.note('GPT-New'), undefined);
  assert.equal(remote.createPromptFeed({ file, publicKey }).note('GPT-New'), undefined);
});

test('model sync applies supplements without replacing tools, user edits or other model defaults', async () => {
  let hits = 0;
  const notes = { 'GPT-7-Preview': 'remote GPT', 'Claude-Opus-7': 'remote Claude',
    'Gemini-5-Carbon': 'remote Gemini', 'Deepseek-v5': 'remote DeepSeek', 'GPT-6.3-Astra': 'override Astra' };
  remote.feed = remote.createPromptFeed({ publicKey, file: path.join(home, 'integration.json'),
    request: async () => ({ raw: signed(++hits, notes) }) });
  const { AuthService } = require('../src/main/auth.cjs');
  const store = require('../src/main/prompt-store.cjs');
  const { promptSignature } = require('../src/main/model-catalog.cjs');
  const { FAMILIES, instructionsFor } = require('../src/main/model-profiles.cjs');
  const claude = require('../src/main/claude-engine/runtime.cjs');
  const gemini = require('../src/main/gemini-engine/runtime.cjs');
  const ids = Object.keys(notes);
  const auth = new AuthService({ accountManager: new EventEmitter(), promptFeed: remote.feed,
    engine: { syncCatalog: async () => {} } });
  auth._listModels = async () => ids.map((id) => ({ id }));
  const hash = () => promptSignature({}, ids);
  const prompt = (id, settings = {}) => instructionsFor('BASE', id, settings);
  const before = hash();
  const sibling = prompt('GPT-7-Preview-B');
  await auth.listModels();
  assert.notEqual(hash(), before);
  assert.match(prompt('vendor/gpt-7-preview-high'), /CoCode overlay[\s\S]*remote GPT/);
  assert.equal(prompt('GPT-7-Preview-B'), sibling);
  assert.match(prompt('GPT-6.3-Astra'), /override Astra/);
  assert.doesNotMatch(prompt('GPT-6.3-Astra'), /Completing open-ended work/);
  assert.match(claude.basePrompt({}, 'claude-opus-7'), /bash_background[\s\S]*remote Claude/);
  assert.equal(gemini.modelNotes('gemini-5-carbon--cocode-effort-high', {}), 'remote Gemini');
  assert.match(prompt('Gemini-5-Carbon'), /exec_command[\s\S]*remote Gemini/);
  assert.match(prompt('Deepseek-v5'), /No Repetition[\s\S]*remote DeepSeek/);
  assert.doesNotMatch(prompt('Deepseek-v4.1-flash'), /remote DeepSeek/);
  assert.doesNotMatch(prompt('GPT-7-Preview', { promptMounts: { models: { openai: false } } }), /remote GPT/);

  const dir = store.materialize('openai', FAMILIES, ids);
  const local = path.join(dir, 'GPT-7-Preview.md');
  assert.match(fs.readFileSync(local, 'utf8'), /remote GPT/);
  fs.writeFileSync(local, 'local prompt');
  fs.writeFileSync(path.join(store.USER_MODELS, 'deepseek.md'), 'local family');
  const custom = hash();
  notes['GPT-7-Preview'] = 'new GPT';
  notes['Deepseek-v5'] = 'new DS';
  await auth.listModels({ force: true });
  assert.equal(hits, 2);
  assert.equal(hash(), custom);
  assert.match(prompt('GPT-7-Preview'), /local prompt/);
  assert.doesNotMatch(prompt('Deepseek-v5'), /new DS/);
  store.materialize('openai', FAMILIES, ids);
  assert.equal(fs.readFileSync(local, 'utf8'), 'local prompt');
  fs.unlinkSync(local);
  assert.match(prompt('GPT-7-Preview'), /new GPT/);
  delete notes['GPT-6.3-Astra'];
  await auth.listModels({ force: true });
  assert.match(prompt('GPT-6.3-Astra'), /Completing open-ended work/);
});

test('transport uses only the pinned public URL, validates streamed data and accepts 304', async (t) => {
  const requests = [];
  let response;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return response;
  });
  const feed = remote.createPromptFeed({ publicKey, file: path.join(home, 'http.json') });
  response = new Response(signed(1, { 'GPT-New': 'cached' }), { headers: { ETag: '"one"' } });
  assert.equal(await feed.refresh(['private-vendor/private-model']), true);
  assert.equal(requests[0].url, 'https://cocode.one/prompts/v1.json');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(requests[0].options.credentials, 'omit');
  assert.deepEqual(requests[0].options.headers, { 'Cache-Control': 'no-cache' });
  response = new Response(null, { status: 304 });
  assert.equal(await feed.refresh(undefined, { force: true }), false);
  assert.equal(requests[1].options.headers['If-None-Match'], '"one"');
  for (response of [new Response('missing', { status: 404 }), new Response('x'.repeat(524289))]) {
    assert.equal(await feed.refresh(undefined, { force: true }), false);
    assert.equal(feed.note('gpt-new'), 'cached');
  }
});

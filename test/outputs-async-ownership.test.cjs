'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-async-ownership-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CODEX_AGENT_HOME = path.join(tmp, 'home');
const outputs = require('../src/main/outputs.cjs');
const store = path.join(require('../src/main/paths.cjs').CONFIG_DIR, 'outputs');
assert.ok(store.startsWith(tmp + path.sep));
const root = path.join(tmp, 'workspace');
fs.mkdirSync(root);
fs.mkdirSync(store, { recursive: true });

test('async claims match sync filtering and explicit priority without synchronous ownership I/O', async (t) => {
  const since = Date.now() - 5000;
  const [mine, shared, old, foreign] = ['mine', 'shared', 'old', 'foreign'].map((name) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, name);
    return file;
  });
  outputs.save('self', [{ path: mine, mtimeMs: since }]);
  fs.writeFileSync(path.join(store, 'broken.json'), '{');
  fs.writeFileSync(path.join(store, 'object.json'), '{}');
  fs.writeFileSync(path.join(store, 'other.json'), JSON.stringify([
    null, { path: mine, mtimeMs: { toString: 1 } }, { path: old, mtimeMs: since - 1 },
    { path: shared, mtimeMs: since }, { path: foreign, mtimeMs: String(since) },
    { path: root, mtimeMs: since }, { path: path.join(root, 'missing'), mtimeMs: since },
  ]));
  const opts = { threadId: 'se/lf', include: [shared] };
  const expected = outputs.scan(root, since, opts);
  const syncCalls = [];
  for (const name of ['readdirSync', 'readFileSync', 'statSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (...args) => {
      syncCalls.push(name);
      return original(...args);
    });
  }
  const found = await outputs.scanAsync(root, since, opts);
  assert.deepEqual(syncCalls, []);
  assert.equal(found[0].path, shared);
  assert.deepEqual(found.map((f) => f.rel).sort(), ['mine', 'old', 'shared']);
  assert.deepEqual(found, expected);
  assert.equal(found.complete, expected.complete);
});

test('aborting during ownership reads stops further batches', async (t) => {
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(store, i + '.json'), '[]');
  const controller = new AbortController();
  const signals = [];
  t.mock.method(fs.promises, 'readFile', async (file, options) => {
    signals.push(options.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    return '[]';
  });
  await assert.rejects(outputs.scanAsync(root, 0, { threadId: 'self', signal: controller.signal }), { name: 'AbortError' });
  assert.ok(signals.length > 0 && signals.length < 20);
  assert.ok(signals.every((signal) => signal === controller.signal));
});

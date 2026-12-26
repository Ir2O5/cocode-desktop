'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { pathToFileURL } = require('node:url');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-attachments-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CODEX_AGENT_HOME = tmp;
const { registerAttachmentIpc } = require('../src/main/ipc/attachments.cjs');
assert.equal(require('../src/main/paths.cjs').CONFIG_DIR, tmp);

function setup() {
  const handlers = new Map();
  const calls = [];
  const results = [];
  const texts = [];
  const dialog = (kind) => (options, key) => {
    calls.push({ kind, options, key });
    return Promise.resolve(results.shift());
  };
  registerAttachmentIpc({
    handle(key, fn) {
      assert.ok(!handlers.has(key));
      handlers.set(key, fn);
    },
    app: { getPath: (name) => path.join(tmp, name) },
    windowDialogs: { open: dialog('open'), save: dialog('save') },
    clipboard: { writeText(text) { texts.push(text); } }
  });
  assert.equal(handlers.size, 8);
  return { invoke: (key, ...args) => handlers.get(key)(...args), calls, results, texts };
}

test('stat paths preserves order and missing entries, limiting async work to 50', async (t) => {
  const { invoke } = setup();
  const file = path.join(tmp, 'test.txt');
  fs.writeFileSync(file, 'abc');
  const missing = path.join(tmp, 'missing');
  const stat = t.mock.method(fs.promises, 'stat');
  const items = await invoke('fs:stat-paths', [missing, tmp, file, null, ...Array(50).fill(file)]);
  assert.equal(items.length, 50);
  assert.equal(stat.mock.callCount(), 50);
  assert.deepEqual(items.slice(0, 4), [
    { path: missing, missing: true },
    { path: tmp, isDir: true, size: fs.statSync(tmp).size },
    { path: file, isDir: false, size: 3 },
    { path: null, missing: true }
  ]);
  assert.deepEqual(await invoke('fs:stat-paths', file), []);
});

test('clipboard converts text and stores pasted bytes under userData', () => {
  const { invoke, texts } = setup();
  invoke('clipboard:write', 123);
  invoke('clipboard:write', null);
  assert.deepEqual(texts, ['123', '']);
  const file = invoke('clipboard:save-file', '../file.txt', Uint8Array.of(0, 255));
  assert.equal(path.dirname(file), path.join(tmp, 'userData', 'pasted-files'));
  assert.match(path.basename(file), /-file\.txt$/);
  assert.deepEqual(fs.readFileSync(file), Buffer.from([0, 255]));
  assert.throws(() => invoke('clipboard:save-file', 'empty', []), /25 MB/);
});

test('picker queue keys, selection modes, filters and cancellation values', async () => {
  const { invoke, results, calls } = setup();
  for (const [key, properties, extensions] of [
    ['dialog:pick-folder', ['openDirectory']],
    ['dialog:pick-folders', ['openDirectory', 'multiSelections']],
    ['dialog:pick-database', ['openFile'], [['db', 'sqlite', 'sqlite3', 'db3'], ['*']]],
    ['dialog:pick-images', ['openFile', 'multiSelections'], [['*'], ['png', 'jpg', 'jpeg', 'gif', 'webp']]]
  ]) {
    const multi = properties.includes('multiSelections');
    const filePaths = ['one', 'two'];
    results.push({ filePaths }, { canceled: true, filePaths }, { filePaths: [] });
    assert.deepEqual(await invoke(key), multi ? filePaths : 'one');
    const call = calls.at(-1);
    assert.equal(call.kind, 'open');
    assert.equal(call.key, key);
    assert.deepEqual(call.options.properties, properties);
    assert.deepEqual(call.options.filters?.map((f) => f.extensions), extensions);
    assert.deepEqual(await invoke(key), multi ? [] : null);
    assert.deepEqual(await invoke(key), multi ? [] : null);
  }
});

test('save generated JPEG and copy encoded local file URLs through the save queue', async () => {
  const { invoke, results, calls } = setup();
  const source = path.join(tmp, '图 片 #100%.PNG');
  fs.writeFileSync(source, 'abc');
  for (const [url, ext] of [['data:image/jpeg;base64,YW\nJj', 'jpg'], [pathToFileURL(source).href + '?v=1#preview', 'png']]) {
    const filePath = path.join(tmp, 'out.' + ext);
    results.push({ filePath });
    assert.equal(await invoke('image:save', url), filePath);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'abc');
    const { kind, key, options } = calls.at(-1);
    assert.equal(kind, 'save');
    assert.equal(key, 'image:save');
    assert.equal(path.dirname(options.defaultPath), path.join(tmp, 'downloads'));
    assert.equal(path.extname(options.defaultPath), '.' + ext);
    assert.deepEqual(options.filters[0].extensions, [ext]);
  }
});

test('invalid sources never open a dialog and cancellation leaves files untouched', async () => {
  const { invoke, results, calls } = setup();
  for (const raw of [null, 'https://example.invalid/a.png', 'data:text/plain;base64,YQ==', 'file://remote/share/a.png', 'file:///bad%2Fname.png']) {
    await assert.rejects(invoke('image:save', raw));
  }
  assert.equal(calls.length, 0);
  const filePath = path.join(tmp, 'cancel.png');
  results.push({ canceled: true, filePath }, {});
  assert.equal(await invoke('image:save', 'data:image/png;base64,YQ=='), null);
  assert.equal(await invoke('image:save', pathToFileURL(filePath).href), null);
  assert.equal(fs.existsSync(filePath), false);
});

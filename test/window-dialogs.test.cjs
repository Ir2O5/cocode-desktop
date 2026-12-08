'use strict';

/*
 * Native dialogs on the main window run one at a time (window-dialogs.cjs).
 * A second sheet on a macOS window never appears and never settles, which
 * surfaced as "Error invoking remote method 'projects:add': reply was never sent".
 *
 * Run: node test/window-dialogs.test.cjs
 */

const assert = require('assert');
const { createWindowDialogs } = require('../src/main/window-dialogs.cjs');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.stack || err.message}`);
  }
}

/** A fake dialog module whose sheets stay open until closed by hand. */
function fakeDialog() {
  const open = [];
  const log = [];
  const sheet = (method) => (a, b) => {
    const parent = b === undefined ? null : a;
    const opts = b === undefined ? a : b;
    log.push({ method, title: opts.title, parent: Boolean(parent) });
    return new Promise((resolve) => open.push({ method, opts, resolve }));
  };
  return {
    open,
    log,
    dialog: { showOpenDialog: sheet('showOpenDialog'), showSaveDialog: sheet('showSaveDialog'), showMessageBox: sheet('showMessageBox') },
    close(value) { open.shift().resolve(value); }
  };
}

function fakeWindow() {
  const calls = [];
  return {
    calls,
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: () => calls.push('restore'),
    show: () => calls.push('show'),
    focus: () => calls.push('focus')
  };
}

const tick = () => new Promise((r) => setImmediate(r));

(async () => {
  await test('a second dialog waits until the first one closes', async () => {
    const f = fakeDialog();
    const d = createWindowDialogs({ dialog: f.dialog, getWindow: () => fakeWindow() });
    const first = d.open({ title: 'pick' }, 'projects:add');
    const second = d.message({ title: 'plugin asks' });
    await tick();
    assert.strictEqual(f.log.length, 1, 'only one sheet may be up');
    f.close({ canceled: true, filePaths: [] });
    assert.deepStrictEqual(await first, { canceled: true, filePaths: [] });
    await tick();
    assert.strictEqual(f.log.length, 2);
    assert.strictEqual(f.log[1].title, 'plugin asks');
    f.close({ response: 0 });
    assert.deepStrictEqual(await second, { response: 0 });
  });

  await test('the same picker twice: the repeat is cancelled and the window comes forward', async () => {
    const f = fakeDialog();
    const win = fakeWindow();
    const d = createWindowDialogs({ dialog: f.dialog, getWindow: () => win });
    const first = d.open({ title: 'pick' }, 'projects:add');
    const repeat = await d.open({ title: 'pick' }, 'projects:add');
    assert.deepStrictEqual(repeat, { canceled: true, filePaths: [] });
    assert.deepStrictEqual(win.calls, ['restore', 'show', 'focus']);
    await tick();
    assert.strictEqual(f.log.length, 1);
    f.close({ canceled: false, filePaths: ['/tmp/a'] });
    assert.deepStrictEqual(await first, { canceled: false, filePaths: ['/tmp/a'] });
    // Once closed, the picker can be opened again.
    const again = d.open({ title: 'pick' }, 'projects:add');
    await tick();
    assert.strictEqual(f.log.length, 2);
    f.close({ canceled: true, filePaths: [] });
    await again;
  });

  await test('a repeated save picker resolves as a cancelled save', async () => {
    const f = fakeDialog();
    const d = createWindowDialogs({ dialog: f.dialog, getWindow: () => fakeWindow() });
    d.save({ title: 'save' }, 'image:save');
    assert.deepStrictEqual(await d.save({ title: 'save' }, 'image:save'), { canceled: true, filePath: '' });
  });

  await test('message boxes are never dropped', async () => {
    const f = fakeDialog();
    const d = createWindowDialogs({ dialog: f.dialog, getWindow: () => fakeWindow() });
    const a = d.message({ title: 'one' });
    const b = d.message({ title: 'one' });
    await tick();
    f.close({ response: 1 });
    await a;
    await tick();
    f.close({ response: 0 });
    assert.deepStrictEqual(await b, { response: 0 });
    assert.deepStrictEqual(f.log.map((x) => x.title), ['one', 'one']);
  });

  await test('a failing dialog does not block the queue', async () => {
    const calls = [];
    const dialog = {
      showOpenDialog: () => { calls.push('open'); return Promise.reject(new Error('boom')); },
      showMessageBox: () => { calls.push('message'); return Promise.resolve({ response: 0 }); }
    };
    const d = createWindowDialogs({ dialog, getWindow: () => fakeWindow() });
    await assert.rejects(d.open({ title: 'x' }, 'k'), /boom/);
    assert.deepStrictEqual(await d.message({ title: 'y' }), { response: 0 });
    // The key is released after a failure too.
    await assert.rejects(d.open({ title: 'x' }, 'k'), /boom/);
    assert.deepStrictEqual(calls, ['open', 'message', 'open']);
  });

  await test('without a live window the dialog opens detached', async () => {
    const f = fakeDialog();
    const d = createWindowDialogs({ dialog: f.dialog, getWindow: () => ({ isDestroyed: () => true }) });
    const p = d.open({ title: 'pick' });
    await tick();
    assert.strictEqual(f.log[0].parent, false);
    f.close({ canceled: true, filePaths: [] });
    await p;
  });

  await test('dialogs remember the last directory (Electron 43 defaults to Downloads)', async () => {
    const seen = [];
    const queue = [];
    const record = (method) => async (a, b) => {
      const opts = b === undefined ? a : b;
      seen.push({ method, opts });
      return queue.shift();
    };
    const dialog = {
      showOpenDialog: record('open'),
      showSaveDialog: record('save'),
      showMessageBox: async () => ({ response: 0 })
    };
    const d = createWindowDialogs({ dialog, getWindow: () => fakeWindow() });

    queue.push({ canceled: false, filePaths: ['/tmp/proj'] });
    await d.open({ properties: ['openDirectory'] }, 'a');
    queue.push({ canceled: false, filePaths: ['/tmp/proj2'] });
    await d.open({ properties: ['openDirectory'] }, 'b');
    assert.strictEqual(seen[1].opts.defaultPath, '/tmp/proj');

    queue.push({ canceled: false, filePaths: ['/tmp/proj2/file.txt'] });
    await d.open({ properties: ['openFile'] }, 'c');
    queue.push({ canceled: false, filePaths: ['/tmp/proj2/file2.txt'] });
    await d.open({ properties: ['openFile'] }, 'd');
    assert.strictEqual(seen[3].opts.defaultPath, '/tmp/proj2');

    queue.push({ canceled: false, filePath: '/tmp/out/report.md' });
    await d.save({}, 'e');
    queue.push({ canceled: false, filePath: '/tmp/out/report2.md' });
    await d.save({}, 'f');
    assert.strictEqual(seen[5].opts.defaultPath, '/tmp/out');

    queue.push({ canceled: true, filePaths: [] });
    await d.open({ defaultPath: '/explicit', properties: ['openDirectory'] }, 'g');
    assert.strictEqual(seen[6].opts.defaultPath, '/explicit');
  });

  console.log(`window-dialogs: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error(f);
    process.exit(1);
  }
})();

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-workspace-ipc-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CODEX_AGENT_HOME = tmp;
const { createIpcHandler } = require('../src/main/ipc/handler.cjs');
const { registerWorkspaceIpc } = require('../src/main/ipc/workspace.cjs');
assert.equal(require('../src/main/paths.cjs').CONFIG_DIR, tmp);

function makeWindow() {
  const webContents = { mainFrame: {} };
  return { webContents, isDestroyed: () => false };
}

function setup() {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, fn) {
      assert.ok(!handlers.has(channel), 'duplicate handler: ' + channel);
      handlers.set(channel, fn);
    }
  };
  let win;
  const getMainWindow = () => win;
  const handle = createIpcHandler({ ipcMain, getMainWindow });
  const setWindow = (next) => { win = next; };
  return { handle, getMainWindow, handlers, setWindow };
}

test('the shared handler forwards arguments, reply values and errors without exposing the Electron event', async () => {
  const { handle, handlers } = setup();
  handle('echo', async (...args) => args);
  handle('sync', () => undefined);
  handle('bad', () => { throw Object.assign(new Error('refused'), { code: -32000 }); });
  handle('rejected', async () => { throw new Error('not ready'); });
  assert.deepEqual(await handlers.get('echo')({}, 0, null, 'text'), { ok: true, value: [0, null, 'text'] });
  assert.deepEqual(await handlers.get('sync')({}), { ok: true, value: undefined });
  assert.deepEqual(await handlers.get('bad')({}), { ok: false, error: { message: 'refused', code: -32000 } });
  assert.equal((await handlers.get('rejected')({})).error.message, 'not ready');
});

test('all workspace calls reject non-main frames before any service runs and follow window replacement', async () => {
  const { handle, getMainWindow, handlers, setWindow } = setup();
  const copied = [];
  const services = registerWorkspaceIpc({
    handle, getMainWindow,
    app: { getPath: () => tmp },
    clipboard: { writeText: (text) => copied.push(text) }
  });
  assert.equal(handlers.size, 36);
  const win = makeWindow();
  const sender = win.webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  const copy = handlers.get('clipboard:write');
  assert.equal((await copy(event, 'no window')).ok, false);
  setWindow(win);
  for (const [channel, fn] of handlers) {
    for (const bad of [
      { ...event, senderFrame: null }, { ...event, senderFrame: {} },
      { ...event, sender: makeWindow().webContents }
    ]) {
      const result = await fn(bad);
      assert.equal(result.ok, false, channel);
      assert.match(result.error.message, /^Invalid (workspace|preview) sender$/, channel);
    }
  }
  assert.deepEqual(copied, []);
  assert.equal((await copy(event, 'original')).ok, true);
  win.isDestroyed = () => true;
  assert.equal((await copy(event, 'closed')).ok, false);
  const replacement = makeWindow();
  setWindow(replacement);
  assert.equal((await copy(event, 'old')).ok, false);
  const next = { sender: replacement.webContents, senderFrame: replacement.webContents.mainFrame };
  assert.equal((await copy(next, 'current')).ok, true);
  assert.deepEqual(copied, ['original', 'current']);
  assert.equal(services.outputs, require('../src/main/outputs.cjs'));
  assert.ok(services.previewRoots().includes(tmp));
});

'use strict';

// Run with Electron: electron test/ipc-clone-guard.electron.cjs
//
// A renderer payload that carries a click handler used to make the whole IPC
// call fail with "An object could not be cloned." and surface as an opaque
// toast. The preload now drops those fields; this test proves the call still
// reaches main with the data it can use.
const assert = require('assert');
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');

app.setPath('userData', path.join(__dirname, '..', '.tmp', 'ipc-clone-guard-profile'));
const timeout = setTimeout(() => { console.error('IPC clone guard test timed out'); app.exit(1); }, 15000);

const seen = [];
ipcMain.on('app:boot-language', (event) => { event.returnValue = 'zh'; });
ipcMain.handle('memory:status', (_event, list, project) => {
  seen.push({ list, project });
  return { ok: true, value: { count: Array.isArray(list) ? list.length : -1, project } };
});

app.whenReady().then(async () => {
  if (app.dock) app.dock.hide();
  const win = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(__dirname, '../src/preload.cjs'), contextIsolation: true, sandbox: true }
  });
  await win.loadURL('about:blank');
  const result = await win.webContents.executeJavaScript(`(async () => {
    const out = {};
    try { out.withHandler = await window.agent.memory.status([{ label: 'a', onClick() {} }], 'p'); }
    catch (err) { out.withHandler = 'ERR ' + err.message; }
    try { out.plain = await window.agent.memory.status(['x'], 'p'); }
    catch (err) { out.plain = 'ERR ' + err.message; }
    try { out.drops = window.agent.ipcDrops(); }
    catch (err) { out.drops = 'ERR ' + err.message; }
    try { out.path = window.agent.pathForFile(new File(['x'], 'a.txt')); }
    catch (err) { out.path = 'ERR ' + err.message; }
    return out;
  })()`);

  assert.deepStrictEqual(result.withHandler, { count: 1, project: 'p' }, 'function-bearing payload should still reach main');
  assert.deepStrictEqual(seen[0].list, [{ label: 'a' }], 'the handler must be stripped from the IPC payload');
  assert.deepStrictEqual(result.plain, { count: 1, project: 'p' }, 'plain payload should pass through');
  assert.deepStrictEqual(seen[1].list, ['x']);
  assert.ok(Array.isArray(result.drops) && result.drops.length === 1, 'the dropped field should be reported');
  assert.match(result.drops[0], /memory:status.*onClick.*function/);
  assert.ok(!String(result.path).startsWith('ERR'), 'a File must still cross the preload bridge: ' + result.path);

  console.log('ipc-clone-guard: ok');
  clearTimeout(timeout);
  win.destroy();
  app.exit(0);
}).catch((err) => {
  console.error('ipc-clone-guard failed:', err && err.stack || err);
  clearTimeout(timeout);
  app.exit(1);
});

'use strict';

const fs = require('fs');
const path = require('path');
const { attachEditingMenu } = require('./context-menu.cjs');

function registerFileWindows({ ipcMain, BrowserWindow, app, outputs, previewRoots, resourceDir, getMainWindow, loadSettings, browserPreview, showWindow, textPreview, fileApps, shell, Menu, t }) {
  const windows = new Map();
  const reply = async (fn) => {
    try { return { ok: true, value: await fn() }; }
    catch (err) { return { ok: false, error: { message: err.message, code: err.code } }; }
  };
  const record = (event) => {
    const item = windows.get(event.sender.id);
    if (!item || event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid file window');
    return item;
  };
  ipcMain.handle('preview:open-window', (event, file) => reply(async () => {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame) throw new Error('Invalid preview sender');
    const data = await outputs.preview(file, previewRoots(), resourceDir(app, 'office-runtime'));
    const win = new BrowserWindow({
      width: 1000, height: 760, minWidth: 480, minHeight: 360, show: false,
      title: data.name || 'CoCode',
      webPreferences: {
        preload: path.join(__dirname, 'file-window-preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, plugins: true
      }
    });
    const id = win.webContents.id;
    const settings = loadSettings();
    windows.set(id, { win, file, data, language: settings.language, theme: settings.theme });
    attachEditingMenu(win, Menu, t);
    win.on('closed', () => windows.delete(id));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('ready-to-show', () => win.show());
    try { await win.loadFile(path.join(__dirname, '..', 'renderer', 'file-window.html')); }
    catch (err) { windows.delete(id); if (!win.isDestroyed()) win.destroy(); throw err; }
    return true;
  }));
  ipcMain.handle('file-window:load', (event) => reply(() => {
    const { file, data, language, theme } = record(event);
    return { file, data, language, theme };
  }));
  ipcMain.handle('file-window:text', (event) => reply(() => textPreview.read(record(event).file)));
  ipcMain.handle('file-window:save-text', (event, draft) => reply(() => textPreview.save(record(event).file, draft)));
  ipcMain.handle('file-window:apps', (event) => reply(() => fileApps.list(record(event).file)));
  ipcMain.handle('file-window:open-app', (event, id) => reply(() => fileApps.open(record(event).file, id)));
  ipcMain.handle('file-window:choose-app', (event) => reply(() => {
    const { file, win } = record(event);
    return fileApps.choose(file, win);
  }));
  ipcMain.handle('file-window:reveal', (event) => reply(() => shell.showItemInFolder(record(event).file)));
  ipcMain.handle('file-window:quote', (event, text) => reply(() => {
    const { file } = record(event);
    if (typeof text !== 'string' || !text.trim()) return;
    const main = getMainWindow();
    if (!main || main.isDestroyed()) throw new Error(t('窗口不可用'));
    showWindow();
    main.webContents.send('preview:quote', { text: text.slice(0, 20000), file });
  }));
  ipcMain.handle('file-window:open-browser', (event) => reply(async () => {
    const { file } = record(event);
    const url = await browserPreview(file);
    showWindow();
    const main = getMainWindow();
    const send = () => {
      if (!main.isDestroyed()) main.webContents.send('browser:open-tab', { url, localPreview: true });
    };
    if (main.webContents.isLoadingMainFrame()) main.webContents.once('did-finish-load', send);
    else send();
    return true;
  }));
  ipcMain.handle('file-window:pdf', (event) => reply(() => {
    const { file, data } = record(event);
    if (data.kind !== 'pdf' || !outputs.isInside(file, previewRoots())) throw new Error('Invalid PDF');
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 200 * 1024 * 1024) throw new Error('PDF 文件不可用或过大');
    return fs.readFileSync(file);
  }));
}

module.exports = { registerFileWindows };

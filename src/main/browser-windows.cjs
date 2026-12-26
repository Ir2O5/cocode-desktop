'use strict';

/**
 * Standalone browser windows ("大窗模式").
 *
 * The side panel is narrow, so a page there either scales down or reflows to a
 * mobile layout. This window is the full-size counterpart the file preview has
 * always offered: a 1280×800 page viewport in its own window, with the same
 * browser bar. It shares the side panel's session partition, so the user is
 * already logged in, but it owns its webview: it is for reading and browsing,
 * not the tab the agent is driving.
 */

const path = require('path');
const { protectBrowserGuests, LOCAL_BROWSER_PARTITION, WEB_BROWSER_PARTITION } = require('./browser-guest.cjs');
const { GuestViewports } = require('./guest-viewport.cjs');

const PAGE_VIEW = { width: 1280, height: 800 };
const BAR_HEIGHT = 45;

/** Never open a window larger than the display; the page keeps its 16:10 ratio. */
function windowSize(screen) {
  let work = { width: 1440, height: 900 };
  try {
    const display = screen && screen.getPrimaryDisplay && screen.getPrimaryDisplay();
    if (display && display.workAreaSize && display.workAreaSize.width > 0 && display.workAreaSize.height > 0) {
      work = display.workAreaSize;
    }
  } catch (_) {}
  const availW = Math.max(320, work.width - 48);
  const availH = Math.max(240, work.height - 64 - BAR_HEIGHT);
  const scale = Math.max(0.25, Math.min(1, availW / PAGE_VIEW.width, availH / PAGE_VIEW.height));
  const pageW = Math.round(PAGE_VIEW.width * scale);
  const pageH = Math.round(PAGE_VIEW.height * scale);
  return { width: pageW, height: pageH + BAR_HEIGHT };
}

function registerBrowserWindows({ ipcMain, BrowserWindow, getMainWindow, loadSettings, screen, shell, showWindow = true, t = (s) => s }) {
  const viewports = new GuestViewports();
  const windows = new Map(); // webContents.id -> { win, url, partition, mobile }
  const reply = (fn) => Promise.resolve().then(fn).then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, error: { message: (err && err.message) || String(err) } })
  );
  const record = (event) => {
    const item = windows.get(event.sender.id);
    if (!item || event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid browser window');
    return item;
  };

  ipcMain.handle('browser:open-window', (event, payload) => reply(async () => {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame) {
      throw new Error('Invalid browser window sender');
    }
    const p = payload && typeof payload === 'object' ? payload : {};
    const rawUrl = typeof p.url === 'string' ? p.url.trim() : '';
    const url = rawUrl || 'about:blank';
    if (!/^https?:\/\//i.test(url) && url !== 'about:blank') throw new Error(t('无效的网址'));
    const size = windowSize(screen);
    const win = new BrowserWindow({
      width: size.width,
      height: size.height,
      useContentSize: true,
      center: true,
      minWidth: 520,
      minHeight: 400,
      show: false,
      title: 'CoCode',
      webPreferences: {
        preload: path.join(__dirname, 'browser-window-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: true
      }
    });
    const id = win.webContents.id;
    windows.set(id, {
      win,
      url,
      partition: p.localPreview ? LOCAL_BROWSER_PARTITION : WEB_BROWSER_PARTITION,
      mobile: Boolean(p.mobile),
      language: (loadSettings() || {}).language === 'en' ? 'en' : 'zh',
      theme: (loadSettings() || {}).theme || 'system',
      palette: (loadSettings() || {}).pluginTheme || ''
    });
    protectBrowserGuests(win.webContents, (guest) => {
      const item = windows.get(id);
      if (item) item.guest = guest;
      // A link with target=_blank stays in this window rather than spawning a
      // second browser window the user did not ask for.
      guest.setWindowOpenHandler(({ url: next }) => {
        if (/^https?:\/\//i.test(String(next || ''))) guest.loadURL(next).catch(() => {});
        return { action: 'deny' };
      });
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('closed', () => windows.delete(id));
    if (showWindow) win.once('ready-to-show', () => win.show());
    try {
      await win.loadFile(path.join(__dirname, '..', 'renderer', 'browser-window.html'));
    } catch (err) {
      windows.delete(id);
      if (!win.isDestroyed()) win.destroy();
      throw err;
    }
    return true;
  }));

  ipcMain.handle('browser-window:load', (event) => reply(() => {
    const { url, partition, mobile, language, theme, palette } = record(event);
    return { url, partition, mobile, language, theme, palette };
  }));

  ipcMain.handle('browser-window:viewport', (event, payload) => reply(() => {
    const { guest } = record(event);
    if (!guest || guest.isDestroyed()) return false;
    return viewports.apply(guest, payload);
  }));

  ipcMain.handle('browser-window:open-external', (event, rawUrl) => reply(() => {
    record(event);
    const url = String(rawUrl || '');
    if (!/^https?:\/\//i.test(url)) throw new Error('无效的网址');
    return shell.openExternal(url);
  }));
}

module.exports = { registerBrowserWindows, windowSize, PAGE_VIEW, BAR_HEIGHT };

'use strict';

const { t } = require('../i18n.cjs');

function isWindowMainFrame(event, win) {
  if (!win || win.isDestroyed() || !event.senderFrame) return false;
  const contents = win.webContents;
  return event.sender === contents && event.senderFrame === contents.mainFrame;
}

// The preload unwraps the same result for synchronous and asynchronous handlers.
async function reply(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, error: { message: err?.message || String(err), code: err?.code } };
  }
}

function createIpcHandler({ ipcMain, getMainWindow }) {
  return (channel, fn, { mainFrameOnly = false, senderError } = {}) => {
    ipcMain.handle(channel, (event, ...args) => reply(() => {
      // IPC is registered before the first window exists and survives recreation.
      if (mainFrameOnly && !isWindowMainFrame(event, getMainWindow())) {
        throw new Error(senderError || t('此运行没有 CoBot 工具权限'));
      }
      return fn(...args);
    }));
  };
}

module.exports = { createIpcHandler, isWindowMainFrame, reply };

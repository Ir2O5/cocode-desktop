'use strict';

const { app, BrowserWindow } = require('electron');

// Dedicated renderer tests only. showInactive() avoids activation on show,
// but an invisible window can still receive a later click and activate its app.
if (process.platform === 'darwin') app.setActivationPolicy('prohibited');

function createPassiveWindow(options) {
  const win = new BrowserWindow({
    ...options,
    show: false, focusable: false, skipTaskbar: true, opacity: 0
  });
  win.setIgnoreMouseEvents(true);
  return win;
}

module.exports = { createPassiveWindow };

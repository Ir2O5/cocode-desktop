'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && result.ok) return result.value;
  throw new Error((result && result.error && result.error.message) || 'Preview unavailable');
}

contextBridge.exposeInMainWorld('fileWindow', {
  platform: process.platform,
  load: () => call('file-window:load'),
  readPdf: () => call('file-window:pdf'),
  openBrowser: () => call('file-window:open-browser'),
  text: () => call('file-window:text'),
  saveText: (draft) => call('file-window:save-text', draft),
  apps: () => call('file-window:apps'),
  openApp: (id) => call('file-window:open-app', id),
  chooseApp: () => call('file-window:choose-app'),
  reveal: () => call('file-window:reveal'),
  quote: (text) => call('file-window:quote', text)
});

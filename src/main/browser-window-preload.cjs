'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && result.ok) return result.value;
  throw new Error((result && result.error && result.error.message) || 'Browser window unavailable');
}

contextBridge.exposeInMainWorld('browserWindow', {
  platform: process.platform,
  load: () => call('browser-window:load'),
  viewport: (payload) => call('browser-window:viewport', payload),
  openExternal: (url) => call('browser-window:open-external', url)
});

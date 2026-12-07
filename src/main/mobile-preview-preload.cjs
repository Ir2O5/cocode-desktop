'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mobilePreviewInput', {
  onData(callback) { ipcRenderer.on('mobile-preview:input', (_event, data) => callback(data)); }
});

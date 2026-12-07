'use strict';

// Render mode of the app (`CoCode --render-pdf <input.html> <output.pdf>`):
// prints an HTML file to an A4 PDF in a hidden window and exits. Used by the
// `office` tools, since a packaged Electron cannot run arbitrary scripts.

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const at = process.argv.indexOf('--render-pdf');
const [input, output] = process.argv.slice(at + 1, at + 3);

app.disableHardwareAcceleration();
if (process.platform === 'darwin' && app.dock) app.dock.hide();
// Keep the renderer's profile away from the main app's data.
app.setPath('userData', path.join(require('os').tmpdir(), 'codexagent-render-pdf'));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: { javascript: false, sandbox: true, offscreen: true }
  });
  try {
    await win.loadURL(pathToFileURL(path.resolve(input)).href);
    const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
    fs.writeFileSync(path.resolve(output), pdf);
    app.exit(0);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    app.exit(1);
  }
});

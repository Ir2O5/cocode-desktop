'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');

const { resourceDir } = require('../paths.cjs');

// Starting PowerShell to enumerate children can itself take several seconds.
// Use the system script host. If policy disables it, keep the engine alive.
function hasWindowsWork(child, { app = { isPackaged: false }, run = execFile } = {}) {
  const root = process.env.SystemRoot;
  if (!root || !path.win32.isAbsolute(root) || !Number.isSafeInteger(child?.pid) || child.pid <= 1 ||
      !path.win32.isAbsolute(child.spawnfile || '') || child.killed || child.exitCode != null) return Promise.resolve(true);
  const exe = path.win32.join(root, 'System32', 'cscript.exe');
  const script = path.join(resourceDir(app, 'tools'), 'lib', 'windows-idle.js');
  const bridges = ['browser-agent-mcp.cjs', 'plugin-tools-mcp.cjs'].map((file) => path.join(__dirname, '..', 'mcp', file));
  return new Promise((resolve) => {
    run(exe, ['//B', '//NoLogo', script, String(child.pid), String(process.pid), child.spawnfile, process.execPath, ...bridges, root], {
      windowsHide: true, timeout: 8000, maxBuffer: 4096, encoding: 'utf8'
    }, (err, stdout) => resolve(Boolean(err) || stdout !== 'idle' || child.killed || child.exitCode != null));
  }).catch(() => true);
}

module.exports = { hasWindowsWork };

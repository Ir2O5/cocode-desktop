'use strict';

/*
 * Cold-start smoke test for a packaged macOS app.
 *
 * A release is not shippable because electron-builder exited 0; it is
 * shippable when the packaged main process stays alive and reaches Electron.
 * 2.3.3 passed every static check and still exited on a missing module, so
 * this starts the real bundle with an isolated CODEX_AGENT_HOME.
 *
 * usage: node scripts/release/smoke.cjs <CoCode.app> [seconds]
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (process.platform !== 'darwin') {
  console.log('smoke: skipped (macOS only)');
  process.exit(0);
}

const app = path.resolve(process.argv[2] || 'dist/mac-arm64/CoCode.app');
const seconds = Math.max(5, Number(process.argv[3] || 15));
const exe = path.join(app, 'Contents/MacOS/CoCode');
if (!fs.existsSync(exe)) {
  console.error(`smoke: missing executable ${exe}`);
  process.exit(1);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-smoke-'));
const env = { ...process.env, CODEX_AGENT_HOME: home };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = spawn(exe, [], { env, stdio: 'ignore', detached: true });
let exited = null;
child.on('exit', (code, signal) => { exited = { code, signal }; });

function stop() {
  try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
  }, 1500).unref();
}

setTimeout(() => {
  if (exited) {
    console.error(`smoke: exited during startup (${JSON.stringify(exited)})`);
    stop();
    process.exit(1);
  }
  let children = 0;
  try {
    children = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
      .trim().split(/\s+/).filter(Boolean).length;
  } catch (_) {}
  if (children === 0) {
    console.error('smoke: process stayed up but spawned no Electron helpers');
    stop();
    process.exit(1);
  }
  console.log(`smoke: ok (pid ${child.pid}, ${children} helpers, alive ${seconds}s)`);
  stop();
  process.exit(0);
}, seconds * 1000);

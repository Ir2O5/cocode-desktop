'use strict';

const { spawn } = require('child_process');

/*
 * Notices an Escape key press anywhere on the desktop WITHOUT taking it away.
 *
 * An Electron global shortcut would swallow Esc for every program while it is
 * registered, so someone pressing Esc in another window would find it dead. That
 * is exactly what must not happen while the agent is working next to the user.
 * This only asks the system whether the key is down, a few dozen times a second,
 * through a tiny helper process:
 *
 *   macOS    osascript (JXA) -> CGEventSourceKeyState
 *   Windows  powershell      -> GetAsyncKeyState
 *   others   unsupported (the caller falls back to something else)
 *
 * Each helper reports one "ESC" line per press (key-down edge) and ends itself
 * after MAX_RUN_SEC, so an orphan from a crash cannot run forever; while the
 * watcher is wanted it is simply started again.
 */

const MAX_RUN_SEC = 1200;
const POLL_MS = 25;

const MAC_SCRIPT = `
ObjC.import('CoreGraphics');
var down = false, t0 = Date.now();
while (Date.now() - t0 < ${MAX_RUN_SEC * 1000}) {
  var d = $.CGEventSourceKeyState(1, 53);
  if (d && !down) console.log('ESC');
  down = d;
  delay(${POLL_MS / 1000});
}`;

const WIN_SCRIPT = `
Add-Type 'using System;using System.Runtime.InteropServices;public class K{[DllImport("user32.dll")]public static extern short GetAsyncKeyState(int v);}'
$d = $false
$t = [Diagnostics.Stopwatch]::StartNew()
while ($t.Elapsed.TotalSeconds -lt ${MAX_RUN_SEC}) {
  $s = ([K]::GetAsyncKeyState(27) -band 0x8000) -ne 0
  if ($s -and -not $d) { [Console]::Out.WriteLine('ESC'); [Console]::Out.Flush() }
  $d = $s
  Start-Sleep -Milliseconds ${POLL_MS}
}`;

/** [command, args] that start the helper on this platform, or null. */
function helperCommand(platform = process.platform) {
  if (platform === 'darwin') return ['/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_SCRIPT]];
  if (platform === 'win32') {
    const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded]];
  }
  return null;
}

class EscWatcher {
  /** @param {{ onEsc: () => void, platform?: string, spawn?: Function }} opts */
  constructor({ onEsc, platform = process.platform, spawn: spawnFn = spawn } = {}) {
    this.onEsc = onEsc || (() => {});
    this.cmd = helperCommand(platform);
    this.spawn = spawnFn;
    this.child = null;
    this.wanted = false;
    this.restarts = 0;
    this.buf = '';
  }

  /** Can this platform watch for Esc without taking it? */
  get supported() {
    return Boolean(this.cmd);
  }

  start() {
    if (!this.supported || this.wanted) return this.supported;
    this.wanted = true;
    this.restarts = 0;
    this._run();
    return true;
  }

  stop() {
    this.wanted = false;
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.kill(); } catch (_) {}
    }
  }

  _run() {
    if (!this.wanted || this.child) return;
    const [command, args] = this.cmd;
    let child;
    try {
      child = this.spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      console.error('[esc-watch] cannot start:', err.message);
      return;
    }
    this.child = child;
    const startedAt = Date.now();
    const feed = (chunk) => {
      this.buf += String(chunk);
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line === 'ESC' && this.wanted) this.onEsc();
      }
    };
    // osascript logs on stderr, PowerShell on stdout; accept both.
    if (child.stdout) child.stdout.on('data', feed);
    if (child.stderr) child.stderr.on('data', feed);
    child.on('error', (err) => console.error('[esc-watch]', err.message));
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      if (!this.wanted) return;
      // It ends itself after MAX_RUN_SEC (fine, start another). One that dies at
      // once is broken: do not spin.
      const lived = Date.now() - startedAt;
      this.restarts = lived > 5000 ? 0 : this.restarts + 1;
      if (this.restarts <= 3) setTimeout(() => this._run(), lived > 5000 ? 0 : 500).unref?.();
    });
  }
}

module.exports = { EscWatcher, helperCommand, MAX_RUN_SEC, POLL_MS };

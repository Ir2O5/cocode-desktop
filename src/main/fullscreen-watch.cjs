'use strict';

const { spawn, execFile } = require('child_process');

/*
 * Notices when another application is full screen, so the glow can step aside.
 *
 * macOS handles this with `visibleOnFullScreen: false` (screen-indicator.cjs).
 * Windows and X11 have no equivalent window flag that reliably covers every
 * player and browser, so this asks the desktop who is in front:
 *
 *   Windows  GetForegroundWindow + GetWindowRect + GetMonitorInfo, once every
 *            1.5s in one long-lived PowerShell helper (Add-Type is expensive;
 *            doing it per poll would cost more than the glow itself).
 *   Linux    _NET_ACTIVE_WINDOW + _NET_WM_STATE_FULLSCREEN via xprop, every 2s.
 *            Wayland does not expose this; the glow is not drawn there either.
 *   macOS    unsupported: the window collection behaviour already keeps the
 *            overlay out of full-screen spaces.
 *
 * A window only counts when it covers its monitor, has no title bar and is not
 * maximised, so a maximised browser is not mistaken for a full-screen video. CoCode itself,
 * Explorer and Electron are ignored: the user should still see the light while
 * working inside CoCode.
 *
 * Failure is silent and non-fatal: if the helper cannot run (PowerShell
 * disabled, xprop missing), the glow simply keeps its normal behaviour.
 */

const WINDOWS_INTERVAL_MS = 1500;
const LINUX_INTERVAL_MS = 2000;
const MAX_FAILURES = 3;
const MAX_RUN_SEC = 1800;
const RESTART_MS = 2000;

// Processes whose "full screen" is not a video/presentation, or is CoCode
// itself. Compared case-insensitively against the foreground process name.
const IGNORED_APPS = new Set(['cocode', 'codex-agent-desktop', 'electron', 'explorer']);

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Diagnostics;

public class CoCodeFullscreen {
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
  [DllImport("user32.dll")] private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] private static extern bool IsZoomed(IntPtr hWnd);

  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] private struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }

  private const int GWL_STYLE = -16;
  private const int WS_CAPTION = 0x00C00000;

  public static string Check() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "0\\t";
    RECT r;
    if (!GetWindowRect(h, out r)) return "0\\t";
    IntPtr mon = MonitorFromWindow(h, 2);
    MONITORINFO mi = new MONITORINFO();
    mi.cbSize = Marshal.SizeOf(mi);
    if (!GetMonitorInfo(mon, ref mi)) return "0\\t";

    int w = r.Right - r.Left, hh = r.Bottom - r.Top;
    int mw = mi.rcMonitor.Right - mi.rcMonitor.Left, mh = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
    bool covers = w >= mw - 8 && hh >= mh - 8
      && r.Left <= mi.rcMonitor.Left + 8 && r.Top <= mi.rcMonitor.Top + 8
      && r.Right >= mi.rcMonitor.Right - 8 && r.Bottom >= mi.rcMonitor.Bottom - 8;
    bool caption = (GetWindowLong(h, GWL_STYLE) & WS_CAPTION) == WS_CAPTION;
    // A maximised window is never full screen. Chromium, Edge and frameless
    // Electron apps draw their own title bar (no WS_CAPTION), and with an
    // auto-hiding taskbar a maximised one covers the monitor: the glow then
    // stepped aside exactly while the agent was working in that window.
    if (IsZoomed(h)) caption = true;
    uint pid = 0;
    GetWindowThreadProcessId(h, out pid);
    string name = "";
    try { name = Process.GetProcessById((int)pid).ProcessName; } catch {}
    return ((covers && !caption) ? "1" : "0") + "\\t" + name;
  }
}
'@
$clock = [Diagnostics.Stopwatch]::StartNew()
while ($clock.Elapsed.TotalSeconds -lt ${MAX_RUN_SEC}) {
  [Console]::Out.WriteLine([CoCodeFullscreen]::Check())
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds ${WINDOWS_INTERVAL_MS}
}`;

/** The active X11 window id in xprop -root _NET_ACTIVE_WINDOW output. */
function parseActiveWindow(text) {
  const m = String(text || '').match(/_NET_ACTIVE_WINDOW[^#]*#\s*(0x[0-9a-f]+)/i);
  if (!m) return null;
  return /^0x0+$/i.test(m[1]) ? null : m[1];
}

/** Does this xprop _NET_WM_STATE output say the window is full screen? */
function parseXpropState(text) {
  return /_NET_WM_STATE_FULLSCREEN\b/.test(String(text || ''));
}

/** The _NET_WM_PID value in xprop output, or null. */
function parsePid(text) {
  const m = String(text || '').match(/_NET_WM_PID[^:=]*[:=]\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

/** A Windows helper line: "1<TAB>vlc" or "0<TAB>". */
function parseWindowsLine(text) {
  const line = String(text || '').replace(/\r/g, '').replace(/^\uFEFF/, '').trim();
  if (!line) return null;
  const tab = line.indexOf('\t');
  const flag = tab < 0 ? line : line.slice(0, tab);
  const app = tab < 0 ? '' : line.slice(tab + 1).trim();
  if (flag !== '0' && flag !== '1') return null;
  return { fullscreen: flag === '1' && !IGNORED_APPS.has(app.toLowerCase()), app };
}

class FullscreenWatcher {
  /**
   * @param {{
   *   onChange?: (fullscreen: boolean) => void,
   *   platform?: string,
   *   spawn?: Function,
   *   execFile?: Function,
   *   process?: NodeJS.Process
   * }} opts
   */
  constructor({ onChange, platform = process.platform, spawn: spawnFn = spawn, execFile: execFn = execFile, process: proc = process } = {}) {
    this.onChange = onChange || (() => {});
    this.platform = platform;
    this.spawn = spawnFn;
    this.execFile = execFn;
    this.proc = proc;
    this.running = false;
    this.fullscreen = false;
    this.child = null;
    this.timer = null;
    this.watchdog = null;
    this.buf = '';
    this.restarts = 0;
    this.gotLine = false;
  }

  /** Start watching; returns false where the platform has no usable signal. */
  start() {
    if (this.running) return true;
    if (this.platform !== 'win32' && this.platform !== 'linux') return false;
    this.running = true;
    this.restarts = 0;
    this.gotLine = false;
    if (this.platform === 'win32') this._startWindows();
    else this._pollLinux();
    return true;
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    clearTimeout(this.watchdog);
    this.timer = null;
    this.watchdog = null;
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.kill(); } catch (_) {}
    }
    this.buf = '';
    if (this.fullscreen) {
      this.fullscreen = false;
      this.onChange(false);
    }
  }

  _set(fullscreen) {
    if (this.fullscreen === fullscreen) return;
    this.fullscreen = fullscreen;
    this.onChange(fullscreen);
  }

  _unavailable() {
    this.running = false;
    clearTimeout(this.timer);
    clearTimeout(this.watchdog);
    this.timer = null;
    this.watchdog = null;
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.kill(); } catch (_) {}
    }
    this._set(false);
  }

  // ---- Windows -------------------------------------------------------------

  _startWindows() {
    if (!this.running || this.child) return;
    const encoded = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64');
    let child;
    try {
      child = this.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
      });
    } catch (err) {
      console.error('[fullscreen-watch] cannot start PowerShell:', err.message);
      this._unavailable();
      return;
    }
    this.child = child;
    this.buf = '';
    this.gotLine = false;
    const startedAt = Date.now();

    // Add-Type can take a second or two. If nothing arrives, stop trying rather
    // than leaving a broken helper running for the whole session.
    this.watchdog = setTimeout(() => {
      if (this.child === child && !this.gotLine) {
        console.error('[fullscreen-watch] PowerShell produced no output');
        this._unavailable();
      }
    }, 12000);
    if (this.watchdog.unref) this.watchdog.unref();

    const feed = (chunk) => {
      this.buf += String(chunk);
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        const parsed = parseWindowsLine(line);
        if (!parsed) continue;
        clearTimeout(this.watchdog);
        this.watchdog = null;
        this.gotLine = true;
        this._set(parsed.fullscreen);
      }
    };
    if (child.stdout) child.stdout.on('data', feed);
    child.on('error', (err) => {
      console.error('[fullscreen-watch]', err.message);
      this._unavailable();
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      clearTimeout(this.watchdog);
      this.watchdog = null;
      if (!this.running) return;
      // It ends itself after MAX_RUN_SEC; restart quietly. A helper that dies
      // immediately is broken: stop after a few tries.
      const lived = Date.now() - startedAt;
      this.restarts = lived > 5000 ? 0 : this.restarts + 1;
      if (this.restarts > MAX_FAILURES) {
        this._unavailable();
        return;
      }
      this.timer = setTimeout(() => this._startWindows(), RESTART_MS);
      if (this.timer.unref) this.timer.unref();
    });
  }

  // ---- Linux ---------------------------------------------------------------

  _pollLinux() {
    if (!this.running) return;
    this.execFile('xprop', ['-root', '-notype', '_NET_ACTIVE_WINDOW'], { timeout: 1200 }, (err, stdout) => {
      if (!this.running) return;
      if (err) {
        if (err.code === 'ENOENT') return this._unavailable();
        return this._scheduleLinux(false);
      }
      const id = parseActiveWindow(stdout);
      if (!id) return this._scheduleLinux(false);
      this.execFile('xprop', ['-id', id, '-notype', '_NET_WM_STATE', '_NET_WM_PID'], { timeout: 1200 }, (err2, out2) => {
        if (!this.running) return;
        if (err2 && err2.code === 'ENOENT') return this._unavailable();
        if (err2) return this._scheduleLinux(false);
        const pid = parsePid(out2);
        const own = pid && this.proc && pid === this.proc.pid;
        this._scheduleLinux(!own && parseXpropState(out2));
      });
    });
  }

  _scheduleLinux(fullscreen) {
    if (!this.running) return;
    this._set(Boolean(fullscreen));
    this.timer = setTimeout(() => this._pollLinux(), LINUX_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
  }
}

module.exports = {
  FullscreenWatcher,
  parseActiveWindow,
  parseXpropState,
  parsePid,
  parseWindowsLine,
  IGNORED_APPS,
  WINDOWS_SCRIPT,
  WINDOWS_INTERVAL_MS,
  LINUX_INTERVAL_MS
};

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFile } = require('child_process');
const { CONFIG_DIR } = require('./paths.cjs');
const { CuaDaemon } = require('./cua-daemon.cjs');
const { ScreenSession } = require('./screen-session.cjs');
const { createMicrophonePermission } = require('./voice-permission.cjs');
const quick = require('./screen-quick.cjs');
const screenApps = require('./screen-apps.cjs');
const { loadSettings } = require('./settings.cjs');

/*
 * Screen control through Cocode-cua (MIT, a modified build based on an
 * open-source screen-control project), registered with codex as the MCP
 * server "cocode-cua". Upstream attribution lives in licenses/NOTICE.md.
 *
 * The installer includes the verified archive for this platform.
 * First use unpacks it into ~/.codex-agent/tools/cua-driver/<version>.
 * Builds without an archive can still use the download fallback.
 *
 * macOS: the driver runs in embedded mode (`mcp --embedded --direct`). It is
 * spawned inside CoCode's process tree and does not disclaim responsibility, so
 * macOS answers its Accessibility / Screen Recording checks with CoCode's own
 * grants: the user authorizes CoCode once, there is no second app and no second
 * prompt. CoCode asks for those two permissions itself (permission-health.cjs).
 * Windows has no OS permission prompt (elevated windows stay under UIPI) and
 * Linux X11 needs none; Wayland runs through the native backend / portal.
 */

const SERVER_NAME = 'cocode-cua';
const TOOL_ID = 'cua-driver';
const HOST_BUNDLE_ID = 'com.cocode.desktop';

// Tools offered to the model. Left out on purpose: kill_app, clipboard_read
// (may expose passwords), browser_set_input_files / browser_download (move local
// files), recording/replay, config, extension and update tools. run_script is
// safe only with the driver policy in place: QuickJS has no filesystem/network/
// process/env API, and every nested call goes through the same registry policy.
const ENABLED_TOOLS = [
  'get_guide', 'check_permissions', 'get_screen_size', 'get_cursor_position',
  'list_apps', 'list_windows', 'launch_app', 'bring_to_front', 'set_window_frame',
  'get_accessibility_tree', 'get_window_state', 'verify_state', 'get_desktop_state', 'list_displays', 'invoke_menu',
  'click', 'double_click', 'right_click', 'drag', 'scroll', 'move_cursor',
  'type_text', 'set_value', 'select_text', 'paste', 'press_key', 'hotkey', 'run_steps', 'run_script', 'clipboard_write',
  'browser_prepare', 'get_browser_state', 'browser_navigate', 'browser_click', 'browser_type',
  'browser_pointer', 'browser_select', 'browser_dialog',
  'zoom', 'agent_display', 'parse_visual_regions'
];

// Driver tools used by the relay itself (session cursor) or by CoBot cleanup.
// They stay out of the model-facing whitelist but must pass the driver policy.
const INTERNAL_TOOLS = [
  'set_agent_cursor_enabled', 'set_agent_cursor_theme', 'set_agent_cursor_motion',
  'set_agent_cursor_badge', 'get_agent_cursor_state', 'end_session'
];
const DENIED_TOOLS = [
  'kill_app', 'clipboard_read', 'browser_download', 'browser_set_input_files',
  ...(ENABLED_TOOLS.includes('run_script') ? [] : ['run_script'])
];

const SESSION_LABEL = 'cocode';

const toolsDir = () => path.join(CONFIG_DIR, 'tools', TOOL_ID);

/*
 * Resident service. The driver can serve every MCP connection over one local
 * socket instead of one embedded runtime per conversation; this is the
 * Skydive-style shape and the lower-latency path. `CuaDaemon` owns the memory
 * guard rails (idle stop, RSS cap) and the embedded path stays the fallback
 * whenever the socket is not ready.
 */
function daemonSocketPath() {
  if (process.platform === 'win32') return `\\\\.\\pipe\\cocode-cua-${process.pid}`;
  return path.join(toolsDir(), 'cua.sock');
}
const daemonPidFile = () => path.join(toolsDir(), 'cua.pid');
const daemonUsedFile = () => path.join(toolsDir(), 'cua-used');
const daemon = new CuaDaemon({
  bin: '',
  socket: daemonSocketPath(),
  pidFile: daemonPidFile(),
  usedFile: daemonUsedFile(),
  log: (msg) => console.log('[cua-daemon]', msg)
});
function daemonBin() {
  return modPath() || (component() ? component().path : legacyPath()) || '';
}

/*
 * The old standalone CuaDriver.app may still be running from an earlier
 * install. Its agent-cursor window is a borderless full-screen NSWindow that
 * does not ignore the mouse, so every click lands on it instead of the app
 * under it — the AI looks like it is clicking into the void. The app ships its
 * own driver, so once that driver exists the standalone daemon has no job
 * left; stop it (SIGTERM only, never the bundled one).
 */
function retireLegacyStandalone() {
  if (process.platform !== 'darwin' || !modPath()) return null;
  const legacy = '/Applications/CuaDriver.app/Contents/MacOS/cua-driver';
  let pids = [];
  try {
    pids = require('child_process')
      .execFileSync('pgrep', ['-f', legacy], { encoding: 'utf-8' })
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch (_) {
    return null;
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch (_) {}
  }
  return pids.length ? pids : null;
}

async function ensureDaemon() {
  retireLegacyStandalone();
  daemon.bin = daemonBin();
  // The resident service must run under the same driver policy as the embedded
  // path: same reviewed tool list, same optional run_script gate.
  const env = {};
  const policy = ensurePolicyFile();
  if (policy) env.CUA_DRIVER_POLICY_FILE = policy;
  else env.CUA_DRIVER_DISABLE_RUN_SCRIPT = '1';
  // A batch already dispatched to the resident driver still has to see the
  // stop the user pressed in the relay, so the driver reads this file itself.
  env.COCODE_SCREEN_PAUSE_FILE = pauseFile();
  // Pacing mode is read by the resident driver too: in fast mode a direct
  // click no longer waits the full cursor-glide / report window.
  const pacing = (loadSettings().screenControl || {}).actionSpeed;
  env.COCODE_SCREEN_ACTION_SPEED = ['deliberate', 'balanced', 'fast'].includes(pacing) ? pacing : 'balanced';
  applyDesktopEnv(env);
  daemon.env = env;
  return daemon.ensure();
}
function stopDaemon() { daemon.stop(); }
function daemonStatus() { return { ...daemon.status(), bin: Boolean(daemon.bin) }; }
let daemonSweep = null;
/** Stop an idle or oversized daemon; `onStop` lets the host reload MCP config. */
function startDaemonSweep({ onStop, isBusy, intervalMs = 60000 } = {}) {
  if (daemonSweep) return;
  daemonSweep = setInterval(() => {
    const why = daemon.sweep({ isBusy });
    if (why && typeof onStop === 'function') {
      try { onStop(why); } catch (_) {}
    }
  }, intervalMs);
  daemonSweep.unref?.();
}

/** The component installed from the CoCode server: { version, path } or null. */
function component() {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(toolsDir(), 'installed.json'), 'utf-8'));
    const p = path.join(toolsDir(), info.version, ...info.entry.split('/'));
    return fs.existsSync(p) ? { version: String(info.version).replace(/^cua-driver-rs-v/, ''), path: p } : null;
  } catch (_) {
    return null;
  }
}

/** A driver from Cua's own installer, from before CoCode shipped the component. */
function legacyPath() {
  const candidates = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe')]
    : [path.join(os.homedir(), '.local', 'bin', 'cua-driver'), '/usr/local/bin/cua-driver'];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * afterPack selects the native build for this package's OS and architecture.
 * CUA_DRIVER_MOD_PATH selects a locally built copy for development and tests.
 */
function modPath() {
  if (!['darwin', 'win32', 'linux'].includes(process.platform) || !['arm64', 'x64'].includes(process.arch)) return null;
  const executable = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const candidates = [];
  if (process.env.CUA_DRIVER_MOD_PATH) candidates.push(process.env.CUA_DRIVER_MOD_PATH);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'engines', 'cua-mod', executable));
  return candidates.find((p) => {
    try { return fs.statSync(p).isFile(); } catch (_) { return false; }
  }) || null;
}

function driverPath() {
  const mod = modPath();
  if (mod) return mod;
  const c = component();
  return c ? c.path : legacyPath();
}

const run = (cmd, args, timeout = 30000, env) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...(env ? { env } : {}) }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}` }));
});

// Grants made while CoCode is running only take effect after a relaunch on
// macOS. Remember what the process started with so status() can say so.
let accessibilityAtStart = null;
let screenRecordingAtStart = null;
function noteStartPermissions(permissions) {
  if (!permissions) return;
  if (accessibilityAtStart === null && typeof permissions.accessibility === 'boolean') accessibilityAtStart = permissions.accessibility;
  if (screenRecordingAtStart === null && typeof permissions.screenRecording === 'boolean') screenRecordingAtStart = permissions.screenRecording;
}

/** macOS grants of CoCode itself (the driver inherits them). null off macOS. */
function hostPermissions() {
  if (process.platform !== 'darwin') return null;
  try {
    const { systemPreferences } = require('electron');
    const screenRecordingStatus = systemPreferences.getMediaAccessStatus('screen') || 'unknown';
    const microphoneStatus = systemPreferences.getMediaAccessStatus('microphone') || 'unknown';
    const permissions = {
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
      screenRecording: screenRecordingStatus === 'granted',
      // not-determined | denied | restricted | granted | unknown
      screenRecordingStatus,
      // Voice commands use the same grant flow; a refusal never blocks manual
      // screen control, it only disables the microphone button.
      microphone: microphoneStatus === 'granted',
      microphoneStatus
    };
    noteStartPermissions(permissions);
    return permissions;
  } catch (_) {
    return { accessibility: null, screenRecording: null, screenRecordingStatus: 'unknown', microphone: null, microphoneStatus: 'unknown' };
  }
}

let microphonePermission = null;
/** Ask for the microphone once, next to the screen grants (user-initiated only). */
function ensureMicrophonePermission() {
  if (!microphonePermission) {
    let sp = null;
    if (process.platform === 'darwin' || process.platform === 'win32') {
      try { sp = require('electron').systemPreferences; } catch (_) {}
    }
    microphonePermission = createMicrophonePermission(process.platform, sp);
  }
  return microphonePermission();
}

function needsRelaunchFor(permissions) {
  if (!permissions) return false;
  return Boolean(
    (permissions.accessibility === true && accessibilityAtStart === false) ||
    (permissions.screenRecording === true && screenRecordingAtStart === false)
  );
}

// Capture the process-start state early; if Electron is not ready yet the
// first status()/requestPermissions() call fills it in instead.
if (process.platform === 'darwin') {
  try { hostPermissions(); } catch (_) {}
}

/** Linux desktops: X11 works out of the box; Wayland needs its backend and portal. */
function linuxSession(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return null;
  const xdg = String(env.XDG_SESSION_TYPE || '').toLowerCase();
  const display = Boolean(env.DISPLAY);
  const waylandDisplay = Boolean(env.WAYLAND_DISPLAY);
  // The native driver selects Wayland by socket presence. XDG_SESSION_TYPE
  // can still name the parent Wayland desktop in an X11-only environment.
  const type = waylandDisplay ? 'wayland' : display ? 'x11'
    : (xdg === 'wayland' || xdg === 'x11' ? xdg : 'unknown');
  return {
    type,
    desktop: env.XDG_CURRENT_DESKTOP || '',
    display,
    waylandDisplay,
    waylandEnabled: waylandDisplay,
    xwayland: waylandDisplay && display,
    dbusSession: Boolean(env.DBUS_SESSION_BUS_ADDRESS)
  };
}

// MCP hosts and CoBot may start the driver with a filtered environment.
// Pass desktop endpoints explicitly, without copying unrelated host variables.
function applyDesktopEnv(env) {
  if (process.platform === 'win32') {
    // The driver scans both Start menus and resolves state under LOCALAPPDATA.
    // A filtered child environment otherwise loses the per-user app list.
    for (const key of ['ProgramData', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    return;
  }
  const linux = linuxSession();
  if (!linux) return;
  const keys = [
    'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_DESKTOP',
    'DESKTOP_SESSION', 'KDE_FULL_SESSION', 'DBUS_SESSION_BUS_ADDRESS', 'AT_SPI_BUS_ADDRESS'
  ];
  if (linux.display) keys.push('DISPLAY', 'XAUTHORITY');
  if (linux.waylandEnabled) {
    keys.push('WAYLAND_DISPLAY', 'HYPRLAND_INSTANCE_SIGNATURE', 'NIRI_SOCKET', 'SWAYSOCK');
    env.CUA_DRIVER_RS_ENABLE_WAYLAND = '1';
  }
  for (const key of keys) {
    if (process.env[key]) env[key] = process.env[key];
  }
}

let portalProbe = { at: 0, promise: null };
/** Whether xdg-desktop-portal answers on the session bus. null when unknown. */
function portalAvailable() {
  const now = Date.now();
  if (portalProbe.promise && now - portalProbe.at < 15000) return portalProbe.promise;
  portalProbe = {
    at: now,
    promise: new Promise((resolve) => {
      if (process.platform !== 'linux') return resolve(null);
      execFile('dbus-send', [
        '--session', '--reply-timeout=800',
        '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus',
        'org.freedesktop.DBus.NameHasOwner', 'string:org.freedesktop.portal.Desktop'
      ], { timeout: 1500, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(null);
        const out = String(stdout || '');
        if (/boolean\s+true/.test(out)) return resolve(true);
        if (/boolean\s+false/.test(out)) return resolve(false);
        resolve(null);
      });
    })
  };
  return portalProbe.promise;
}

async function linuxInfo() {
  const info = linuxSession();
  if (!info) return null;
  if (!info.display && !info.waylandDisplay) return { ...info, portal: null, warning: 'no-display' };
  if (info.type !== 'wayland') return { ...info, portal: null, warning: null };
  const portal = await portalAvailable();
  const desktop = info.desktop.toLowerCase();
  const portalDesktop = /gnome|kde|plasma|unity|pantheon|budgie/.test(desktop);
  let warning = null;
  // GNOME/KDE rely on xdg-desktop-portal for capture/input; other compositors
  // only need it when there is no XWayland DISPLAY to fall back to.
  if (portal === false && (portalDesktop || !info.display)) warning = 'wayland-portal-missing';
  return { ...info, portal, warning };
}

/** Install state, version, permissions and platform limits. */
async function status(nativeTools) {
  const c = component();
  const mod = modPath();
  const legacy = !c && !mod ? legacyPath() : null;
  const permissions = hostPermissions();
  const needsRelaunch = needsRelaunchFor(permissions);
  const linux = await linuxInfo();
  // Windows has no TCC prompts; the limit is UIPI (a medium-integrity process
  // cannot drive elevated windows) and UAC consent sits on the secure desktop.
  const windows = process.platform === 'win32' ? { requiresElevation: false, elevated: null, uipiLimit: true } : null;
  const base = {
    platform: process.platform,
    linux,
    windows,
    bundled: Boolean(nativeTools?.bundled(TOOL_ID)),
    modded: Boolean(mod),
    permissions,
    needsRelaunch
  };
  if (!c && !mod && !legacy) return { ...base, installed: false };
  let version = !mod && c ? c.version : '';
  const driver = mod || legacy;
  if (!version && driver) version = ((await run(driver, ['--version'], 10000)).out.match(/\d+\.\d+\.\d+/) || [''])[0];
  return { ...base, installed: true, embedded: Boolean(c || mod), legacy: !c && !mod, path: mod || (c ? c.path : legacy), version };
}

/**
 * Install the bundled component, or download it in builds without one.
 * @param {import('./native-tools.cjs').NativeTools} nativeTools
 * @param {(p: { received: number, total: number }) => void} [onProgress]
 */
async function install(nativeTools, onProgress) {
  const relay = (p) => { if (p && p.id === TOOL_ID && onProgress) onProgress({ received: p.received, total: p.total }); };
  nativeTools.on('progress', relay);
  try {
    await nativeTools.ensureEngine(TOOL_ID);
  } finally {
    nativeTools.off('progress', relay);
  }
  const c = component();
  if (!c) throw new Error('安装完成，但没有找到屏幕操作组件');
  // The upstream binary reports anonymous usage by default; CoCode opts out.
  await run(c.path, ['telemetry', 'disable'], 15000);
  return status(nativeTools);
}

/**
 * Windows and Linux only need the microphone, for voice commands; a refusal
 * just disables the microphone button. macOS uses the permission guide
 * (permission-health.cjs) instead.
 */
async function requestPermissions() {
  await ensureMicrophonePermission().catch(() => false);
  return hostPermissions();
}

/** The driver's own deny-by-default policy, matching the relay whitelist. */
function policyYaml() {
  const lines = [
    '# Managed by CoCode. Deny by default; only reviewed tools are allowed.',
    'allow:',
    '  tools:',
    ...[...ENABLED_TOOLS, ...INTERNAL_TOOLS].map((tool) => `    - ${tool}`),
    'deny:',
    '  tools:',
    ...DENIED_TOOLS.map((tool) => `    - ${tool}`),
    ''
  ];
  return lines.join('\n');
}

let policyCache = { path: '', content: '' };
/** Write the policy atomically once; empty string when it cannot be written. */
function ensurePolicyFile() {
  const file = path.join(toolsDir(), 'cocode-policy.yaml');
  const content = policyYaml();
  try {
    if (policyCache.path === file && policyCache.content === content) {
      try { if (fs.readFileSync(file, 'utf-8') === content) return file; } catch (_) {}
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let existing = '';
    try { existing = fs.readFileSync(file, 'utf-8'); } catch (_) {}
    if (existing !== content) {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, content, { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    policyCache = { path: file, content };
    return file;
  } catch (err) {
    console.error('[screen-control] policy file:', err.message);
    return '';
  }
}

function callDaemonTool(tool, args) {
  return new Promise((resolve, reject) => {
    const socket = daemon.socketPath();
    const bin = daemonBin();
    if (!socket || !bin) return reject(new Error('resident service is not ready'));
    execFile(bin, ['call', tool, JSON.stringify(args), '--socket', socket],
      { timeout: 4000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message || 'daemon call failed')));
        try { resolve(JSON.parse(stdout)); } catch (_) { resolve(null); }
      });
  });
}

/** Normalise get_cursor_position's structured fields; also unit-tested. */
function normalizeCursorActivity(values) {
  const source = values && typeof values === 'object' ? values : {};
  // An older driver returns x/y only; the indicator stops polling after a few
  // of those instead of spawning a process twice a second forever.
  const supported = Object.hasOwn(source, 'last_user_input_age_ms');
  const raw = source.last_user_input_age_ms;
  // null means "no reading yet / only the agent's own input was filtered",
  // NOT "an input a moment ago": Number(null) === 0 would otherwise yield on
  // every poll.
  const age = raw === null || raw === undefined || raw === ''
    ? null
    : Number(raw);
  return {
    x: Number(source.x),
    y: Number(source.y),
    supported,
    monitorActive: source.input_monitor_active === true,
    lastUserInputAgeMs: Number.isFinite(age) && age >= 0 ? age : null,
    yieldLatched: Boolean(source.yield_latched)
  };
}

/**
 * Read the driver's shared-control fields without operating anything:
 * { x, y, lastUserInputAgeMs, yieldLatched } or null when the resident service
 * is not up. The indicator polls this during takeover so a physical input in a
 * thinking gap yields too; get_cursor_position is a quiet read (no glow).
 */
/**
 * One newline-delimited JSON request over the daemon's local socket. This is
 * the same protocol `cua-driver call` uses, without spawning a process:
 * ~1-3 ms per poll instead of ~22 ms, so the input watch can run at 100 ms.
 */
function daemonSocketCall(tool, args, timeoutMs = 700) {
  return new Promise((resolve) => {
    const socketPath = daemon.socketPath();
    if (!socketPath || !daemon.ready) return resolve(null);
    let done = false;
    let buffer = '';
    let sock = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (sock) { try { sock.destroy(); } catch (_) {} }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      sock = net.createConnection({ path: socketPath });
    } catch (_) {
      return finish(null);
    }
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      try {
        sock.write(`${JSON.stringify({
          method: 'call',
          name: tool,
          args,
          session_id: tool === 'get_cursor_position' ? 'cocode-main-activity' : 'cocode-main-shortcuts',
          observation_origin: 'direct',
          client_kind: 'cli'
        })}\n`);
      } catch (_) {
        finish(null);
      }
    });
    sock.on('data', (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const resp = JSON.parse(buffer.slice(0, end));
        finish(resp && resp.ok ? resp.result || null : null);
      } catch (_) {
        finish(null);
      }
    });
    sock.on('error', () => finish(null));
    sock.on('close', () => finish(null));
  });
}

let activityFailureAt = 0;
async function cursorActivity() {
  if (!daemon.ready) return null;
  // A failed socket/CLI path must not spawn a process on every 50 ms tick.
  if (Date.now() - activityFailureAt < 1000) return null;
  // Keep the resident service alive while a pure-voice takeover is polling.
  try { daemon.touch(); } catch (_) {}
  try {
    // Socket first (no process spawn); the CLI stays as a fallback for a
    // daemon build with a different handshake. The two use distinct public
    // session labels: a daemon binds a named session to its first transport,
    // so sharing one label would make the fallback fail with
    // session_owned_by_other_transport.
    let fast = true;
    let result = await daemonSocketCall('get_cursor_position', { session: 'cocode-activity-socket' });
    if (result && result.isError) result = null;
    if (!result || typeof result !== 'object') {
      fast = false;
      // A stable label keeps the daemon from creating and retiring a
      // disposable transport session on every poll.
      result = await callDaemonTool('get_cursor_position', { session: 'cocode-activity-cli' });
      if (result && result.isError) result = null;
    }
    if (!result || typeof result !== 'object') {
      activityFailureAt = Date.now();
      return null;
    }
    activityFailureAt = 0;
    const values = result.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : result;
    return { ...normalizeCursorActivity(values), fast };
  } catch (_) {
    activityFailureAt = Date.now();
    return null;
  }
}

const quickGate = require('./quick-utterance.cjs').createUtteranceGate(quick.createExecutor({
  snapshot: () => session.snapshot(),
  ready: () => daemon.ready,
  call: (name, args) => {
    daemon.touch();
    return daemonSocketCall(name, args, 2500);
  },
  allowed: (app) => !require('./mcp/screen-scope.cjs').sensitiveApp('bring_to_front', { app }) && screenApps.check(app).allowed
}));

async function quickCommand({ text, utteranceId } = {}) {
  const cmd = quick.parseQuickCommand(text);
  if (!cmd) return { handled: false };
  const id = typeof utteranceId === 'string' ? utteranceId.slice(0, 80) : '';
  return quickGate.run(id, { ...cmd, revision: session.revision });
}

/*
 * Active screen scope. The composer's 屏幕操作 button is a per-conversation
 * grant, but the MCP relay is one process per engine connection; the renderer
 * writes the active conversation's mode here before each turn and the relay
 * enforces it per tool call (whole-screen reads, desktop-scope actions and
 * machine-wide tools need takeover; run_script runs in window mode too, with
 * the driver refusing desktop-scope, launch_app and foreground calls inside a
 * script). The relay stamps the scope on each run_script call so its nested
 * calls stay inside the window. Missing/invalid reads as takeover in the relay so
 * an older build or a manual launch keeps its previous behavior.
 */
const SCREEN_MODES = new Set(['off', 'window', 'takeover']);
// One authority for "who may drive the screen now". The mode file below is its
// wire format for the relay; this object is what the main process answers from.
const session = new ScreenSession();
function modeFile() {
  return path.join(toolsDir(), 'screen-mode.json');
}
/** Write the session the relay reads (mode + task state + cursor key). */
function writeSessionFile() {
  const file = modeFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const snap = session.snapshot();
    fs.writeFileSync(tmp, JSON.stringify({
      mode: snap.mode,
      state: snap.state,
      revision: snap.revision,
      // Each conversation drives its own agent cursor: the relay uses this as
      // the cursor key, so two conversations working at once show two
      // pointers instead of one that jumps between windows.
      threadId: snap.threadId,
      owner: snap.takeoverOwner,
      at: Date.now()
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error('[screen-control] screen mode:', err.message);
  }
}

/**
 * Grant a screen mode. Takeover is exclusive: a different conversation gets
 * accepted:false and the current session stays as it was. That holds for a
 * window grant too, since the relay reads one grant for the whole machine; an
 * `off` from elsewhere is that conversation's own answer and changes nothing.
 */
function setModeEx(mode, threadId = null) {
  const value = SCREEN_MODES.has(mode) ? mode : 'off';
  if (value !== 'takeover' && session.heldByOther(threadId)) {
    return {
      mode: session.mode,
      accepted: value === 'off',
      reason: 'takeover-busy',
      owner: session.takeoverOwner
    };
  }
  if (value === 'takeover' && !session.claimTakeover(threadId || null)) {
    return {
      mode: session.mode,
      accepted: false,
      reason: 'takeover-busy',
      owner: session.takeoverOwner
    };
  }
  if (value === 'off') session.revoke('mode_off');
  else session.grant({ mode: value, threadId: threadId || null });
  if (value !== 'window') {
    try { fs.rmSync(fallbackFile(), { force: true }); } catch (_) {}
  }
  writeSessionFile();
  return {
    mode: value,
    accepted: true,
    owner: value === 'takeover' ? session.takeoverOwner : null
  };
}

/** The takeover session is over, whichever conversation it ended up in. */
function endTakeover() {
  if (session.mode !== 'takeover' && !session.takeoverOwner) return session.snapshot();
  session.revoke('takeover_ended');
  // A stop pressed during the session must not outlive it.
  try { fs.rmSync(pauseFile(), { force: true }); } catch (_) {}
  writeSessionFile();
  return session.snapshot();
}

/** Compatibility wrapper for callers that only need the resulting mode. */
function setMode(mode, threadId = null) {
  return setModeEx(mode, threadId).mode;
}

/**
 * The user pressed Esc to take the keyboard back: reads stay allowed, writes
 * are refused by the relay until the task resumes.
 */
function yieldSession(reason = 'user_esc') {
  // Window-level screen work is background parallel work: a user takeover is
  // not a thing it can yield to. Only takeover has a live shared-control
  // session to hand back; window mode is ended with a double Esc instead.
  if (session.mode !== 'takeover') return session.snapshot();
  const snap = session.yield(reason);
  writeSessionFile();
  return snap;
}

/** The user chose to continue: clear a stop/yield and let the task run. */
function resumeSession() {
  if (session.state === 'yielded' || session.state === 'stopped') session.resume();
  const paused = pauseFile();
  try { fs.rmSync(paused, { force: true }); } catch (_) {}
  writeSessionFile();
  return session.snapshot();
}
function sessionSnapshot() {
  return session.snapshot();
}

function readMode() {
  try {
    const parsed = JSON.parse(fs.readFileSync(modeFile(), 'utf-8'));
    return SCREEN_MODES.has(parsed && parsed.mode) ? parsed.mode : null;
  } catch (_) {
    return null;
  }
}

/*
 * Double Esc pauses the screen tools without changing the grant: the relay reads
 * this file and refuses calls with a message telling the model to explain and
 * continue the conversation. The next user turn (or clicking the pill) clears it.
 */
function pauseFile() {
  return path.join(toolsDir(), 'screen-paused.json');
}

/** Latest Guide annotations written by the relay for the overlay to draw. */
function guideFile() {
  return path.join(toolsDir(), 'screen-guide.json');
}

/**
 * The relay's whole-screen fallback for window mode: an app with no usable
 * window (window_gone / ax_tree_empty / background_unavailable /
 * app_unresponsive) lets the model address the display for three minutes. The
 * file is written by mcp-image-relay.cjs and read by the control bar; a mode
 * change removes it so a stale grant can never outlive the session.
 */
function fallbackFile() {
  return path.join(toolsDir(), 'screen-fallback.json');
}

/**
 * User-input yield request written by the relay when the driver reports
 * user_interrupted: the user took the keyboard or mouse, so the main process
 * moves the takeover session to yielded (reads stay, writes are refused).
 */
function yieldFile() {
  return path.join(toolsDir(), 'screen-yield.json');
}

/**
 * Bounded JSONL of screen actions for coordinate-offset diagnosis: the read's
 * capture frame vs the action's coordinates, target app/window, and result.
 * No image or text content is written; the relay rotates it at 2 MB.
 */
function diagnosticsFile() {
  return path.join(toolsDir(), 'screen-diagnostics.jsonl');
}

/*
 * The indicator holds a global Escape shortcut while the AI is driving
 * (single press = picture-in-picture, double = stop the screen work). A global
 * shortcut consumes the key, so an Escape the AI means for the app never
 * arrives. The relay touches this file right before such a key press; the
 * indicator drops its shortcut for a moment and picks it up again.
 */
function escBypassFile() {
  return path.join(toolsDir(), 'screen-esc-bypass');
}
function setPaused(paused) {
  const value = Boolean(paused);
  if (value) session.stop('paused_by_user');
  else session.resume();
  const file = pauseFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ paused: value, at: Date.now() }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error('[screen-control] screen pause:', err.message);
  }
  // Keep the relay's mode file in step with the in-memory stop/resume. A lone
  // setPaused() used to leave disk saying stopped (or running) and split the
  // two authorities.
  writeSessionFile();
  return value;
}
function readPaused() {
  try {
    const parsed = JSON.parse(fs.readFileSync(pauseFile(), 'utf-8'));
    return Boolean(parsed && parsed.paused);
  } catch (_) {
    return false;
  }
}

/** Direct drivers own their overlay. Shared services use per-session cursor controls. */
function mcpArgs(bin, embedded, cursor, { direct = false } = {}) {
  const args = direct ? directLaunchArgs(bin, embedded) : launchArgs(bin, embedded, process.env);
  if (cursor === false && !args.includes('--socket') && (embedded || process.platform === 'darwin')) args.push('--no-overlay');
  return args;
}

/** How codex starts the driver on this platform. */
function launchArgs(bin, embedded, env = process.env) {
  const explicit = env && typeof env.COCODE_CUA_DAEMON_SOCKET === 'string' ? env.COCODE_CUA_DAEMON_SOCKET.trim() : '';
  const socket = explicit || daemon.socketPath();
  if (socket) return [bin, 'mcp', '--embedded', '--socket', socket];
  return directLaunchArgs(bin, embedded);
}

/** The driver inside the conversation's own process tree, without the resident service. */
function directLaunchArgs(bin, embedded) {
  if (embedded) {
    const args = [bin, 'mcp', '--embedded', '--direct'];
    if (process.platform === 'darwin') args.push('--host-bundle-id', HOST_BUNDLE_ID);
    return args;
  }
  return [bin, 'mcp'];
}

/** The MCP server entry for config.toml, or null when the feature is off or not installed. */
function mcpServer(settings) {
  const sc = settings.screenControl || {};
  // Missing means the default (on); only an explicit false turns it off.
  if (sc.enabled === false) return null;
  const c = component();
  const mod = modPath();
  const bin = mod || (c ? c.path : legacyPath());
  if (!bin) return null;
  const embedded = Boolean(c || mod);
  const cursor = sc.cursor !== false;
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    COCODE_PIP_DIR: require('./screen-indicator.cjs').PIP_DIR,
    // Enforced again in mcp-image-relay.cjs for every engine (ACP/SDK included).
    COCODE_MCP_ALLOWED_TOOLS: JSON.stringify(ENABLED_TOOLS),
    COCODE_SCREEN_CURSOR: cursor ? '1' : '0',
    COCODE_SCREEN_ACTION_SPEED: ['deliberate', 'balanced', 'fast'].includes(sc.actionSpeed) ? sc.actionSpeed : 'balanced',
    COCODE_SCREEN_CURSOR_THEME: 'cua.default',
    COCODE_SCREEN_SESSION: SESSION_LABEL,
    // Soft scope lock read by mcp-image-relay.cjs on every tools/call.
    COCODE_SCREEN_MODE_FILE: modeFile(),
    // The relay touches this on every screen call so the daemon sweep knows it is busy.
    COCODE_DAEMON_USED_FILE: daemonUsedFile(),
    COCODE_SCREEN_PAUSE_FILE: pauseFile(),
    COCODE_SCREEN_GUIDE_FILE: guideFile(),
    COCODE_SCREEN_YIELD_FILE: yieldFile(),
    COCODE_SCREEN_FALLBACK_FILE: fallbackFile(),
    COCODE_SCREEN_DIAGNOSTICS_FILE: diagnosticsFile(),
    COCODE_SCREEN_ESC_BYPASS: escBypassFile(),
    // What the relay runs when the resident service it was given is gone.
    COCODE_CUA_DIRECT_ARGS: JSON.stringify(mcpArgs(bin, embedded, cursor, { direct: true }).slice(1)),
    // Per-app allow/deny decisions read by mcp-image-relay.cjs on every tools/call.
    COCODE_SCREEN_APPS_FILE: screenApps.appsFile()
  };
  const policy = ensurePolicyFile();
  if (policy) env.CUA_DRIVER_POLICY_FILE = policy;
  // Only offer run_script when the driver-level policy enforcing it is in place.
  if (!policy || !ENABLED_TOOLS.includes('run_script')) env.CUA_DRIVER_DISABLE_RUN_SCRIPT = '1';
  if (embedded && process.platform === 'darwin') {
    env.CUA_DRIVER_EMBEDDED = '1';
    env.CUA_DRIVER_HOST_BUNDLE_ID = HOST_BUNDLE_ID;
  }
  applyDesktopEnv(env);
  return {
    name: SERVER_NAME,
    title: '屏幕操作',
    enabled: true,
    transport: 'stdio',
    // Through mcp-image-relay.cjs so screenshots reach the model (see that file).
    command: process.execPath,
    args: [path.join(__dirname, 'mcp-image-relay.cjs'), ...mcpArgs(bin, embedded, cursor)],
    // COCODE_PIP_DIR: where the relay leaves the latest screenshot for the
    // picture-in-picture preview (only while the app has switched that on).
    env,
    url: '',
    bearerToken: '',
    approvalMode: { step: 'writes', auto: 'auto', full: 'approve' }[sc.approval] || 'approve',
    enabledTools: ENABLED_TOOLS,
    toolTimeoutSec: 180
  };
}

/**
 * How the main process starts its own driver for CoBot desktop tools (no relay:
 * the CoBot policy reads results directly). null when off or not installed.
 */
function driverLaunch(settings) {
  const sc = settings.screenControl || {};
  if (sc.enabled === false) return null;
  const c = component();
  const mod = modPath();
  const bin = mod || (c ? c.path : legacyPath());
  if (!bin) return null;
  const embedded = Boolean(c || mod);
  const [command, ...args] = mcpArgs(bin, embedded, sc.cursor !== false);
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'LC_ALL']
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  env.COCODE_SCREEN_CURSOR = sc.cursor === false ? '0' : '1';
  env.COCODE_SCREEN_ACTION_SPEED = ['deliberate', 'balanced', 'fast'].includes(sc.actionSpeed) ? sc.actionSpeed : 'balanced';
  env.COCODE_SCREEN_SESSION = SESSION_LABEL;
  // The driver itself reads the stop marker before every run_steps step.
  env.COCODE_SCREEN_PAUSE_FILE = pauseFile();
  const policy = ensurePolicyFile();
  if (policy) env.CUA_DRIVER_POLICY_FILE = policy;
  // Only offer run_script when the driver-level policy enforcing it is in place.
  if (!policy || !ENABLED_TOOLS.includes('run_script')) env.CUA_DRIVER_DISABLE_RUN_SCRIPT = '1';
  if (embedded && process.platform === 'darwin') {
    env.CUA_DRIVER_EMBEDDED = '1';
    env.CUA_DRIVER_HOST_BUNDLE_ID = HOST_BUNDLE_ID;
  }
  applyDesktopEnv(env);
  return { command, args, env };
}

let autoInstall = null;
/**
 * Prepare the bundled screen-control component in the background (default-on
 * first launch / app upgrade). Runs only when the build ships the archive,
 * shares one job across callers, never downloads from the server, never asks
 * for OS permissions, and reports failures instead of throwing.
 * @param {import('./native-tools.cjs').NativeTools} nativeTools
 * @param {object} [settings]
 */
function ensureInstalled(nativeTools, settings) {
  const sc = settings && settings.screenControl;
  if (sc && sc.enabled === false) {
    return Promise.resolve({ changed: false, installed: Boolean(driverPath()), skipped: 'disabled' });
  }
  if (!nativeTools || typeof nativeTools.bundled !== 'function' || !nativeTools.bundled(TOOL_ID)) {
    return Promise.resolve({ changed: false, installed: Boolean(driverPath()), skipped: 'not-bundled' });
  }
  if (autoInstall) return autoInstall;
  const before = driverPath();
  autoInstall = install(nativeTools).then(() => {
    const after = driverPath();
    return { changed: before !== after, installed: Boolean(after) };
  }).catch((err) => {
    console.error('[screen-control] automatic install failed:', err.message);
    return { changed: false, installed: Boolean(driverPath()), error: err.message };
  }).finally(() => { autoInstall = null; });
  return autoInstall;
}

module.exports = { status, install, escBypassFile, retireLegacyStandalone, session, sessionSnapshot, writeSessionFile, yieldSession, resumeSession, ensureInstalled, ensureDaemon, stopDaemon, daemonStatus, startDaemonSweep, daemonSocketPath, requestPermissions, ensureMicrophonePermission, parseQuickCommand: quick.parseQuickCommand, quickCommand, cursorActivity, normalizeCursorActivity, mcpServer, setMode, setModeEx, endTakeover, readMode, modeFile, setPaused, readPaused, pauseFile, guideFile, yieldFile, fallbackFile, diagnosticsFile, appsFile: screenApps.appsFile, listScreenApps: screenApps.list, setScreenApp: screenApps.set, driverLaunch, driverPath, modPath, launchArgs, linuxSession, ENABLED_TOOLS, SERVER_NAME, TOOL_ID, HOST_BUNDLE_ID };

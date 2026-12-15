'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { CONFIG_DIR } = require('./paths.cjs');
const { resetTccService } = require('./permission-health.cjs');

/*
 * Optional screen control through Cua Driver (MIT, https://github.com/trycua/cua),
 * registered with codex as the MCP server "cua-driver".
 *
 * The installer includes the verified official archive for this platform.
 * First use unpacks it into ~/.codex-agent/tools/cua-driver/<version>.
 * Builds without an archive can still use the download fallback.
 *
 * macOS: the driver runs in embedded mode (`mcp --embedded --direct`). It is
 * spawned inside CoCode's process tree and does not disclaim responsibility, so
 * macOS answers its Accessibility / Screen Recording checks with CoCode's own
 * grants: the user authorizes CoCode once, there is no second app and no second
 * prompt. CoCode asks for those two permissions itself (requestPermissions).
 * Windows and Linux need no permission: `cua-driver mcp` owns its runtime there.
 */

const SERVER_NAME = 'cua-driver';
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
  'get_accessibility_tree', 'get_window_state', 'verify_state', 'get_desktop_state', 'invoke_menu',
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
 * CoCode's patched cua-driver (macOS arm64) that hosts the AppKit agent-cursor
 * overlay inside the embedded direct MCP runtime. Packaged builds ship it at
 * resources/engines/cua-mod/cua-driver; CUA_DRIVER_MOD_PATH selects a locally
 * built copy during development and tests.
 */
function modPath() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return null;
  const candidates = [];
  if (process.env.CUA_DRIVER_MOD_PATH) candidates.push(process.env.CUA_DRIVER_MOD_PATH);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'engines', 'cua-mod', 'cua-driver'));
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

/** macOS grants of CoCode itself (the driver inherits them). null off macOS. */
function hostPermissions() {
  if (process.platform !== 'darwin') return null;
  try {
    const { systemPreferences } = require('electron');
    return {
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
      screenRecording: systemPreferences.getMediaAccessStatus('screen') === 'granted'
    };
  } catch (_) {
    return { accessibility: null, screenRecording: null };
  }
}

/** Linux desktops: X11 works out of the box; Wayland needs a compositor helper. */
function linuxSession() {
  if (process.platform !== 'linux') return null;
  const type = String(process.env.XDG_SESSION_TYPE || (process.env.WAYLAND_DISPLAY ? 'wayland' : 'x11')).toLowerCase();
  return { type, desktop: process.env.XDG_CURRENT_DESKTOP || '' };
}

// Accessibility granted while CoCode runs only takes effect after a relaunch.
let accessibilityAtStart = null;

/** Install state, version and permissions. */
async function status(nativeTools) {
  const c = component();
  const mod = modPath();
  const legacy = !c && !mod ? legacyPath() : null;
  const base = { platform: process.platform, linux: linuxSession(), bundled: Boolean(nativeTools?.bundled(TOOL_ID)), modded: Boolean(mod) };
  if (!c && !mod && !legacy) return { ...base, installed: false, permissions: hostPermissions() };
  let version = c ? c.version : '';
  const driver = mod || legacy;
  if (!version && driver) version = ((await run(driver, ['--version'], 10000)).out.match(/\d+\.\d+\.\d+/) || [''])[0];
  const permissions = hostPermissions();
  if (permissions && accessibilityAtStart === null) accessibilityAtStart = permissions.accessibility;
  const needsRelaunch = Boolean(permissions && permissions.accessibility && accessibilityAtStart === false);
  return { ...base, installed: true, embedded: Boolean(c || mod), legacy: !c && !mod, path: mod || (c ? c.path : legacy), version, permissions, needsRelaunch };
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
  if (!c) throw new Error('安装完成，但没有找到屏幕操控组件');
  // The upstream binary reports anonymous usage by default; CoCode opts out.
  await run(c.path, ['telemetry', 'disable'], 15000);
  return status(nativeTools);
}

/**
 * macOS: ask for Accessibility and Screen Recording for CoCode itself. Each call
 * raises the system prompt for what is still missing and opens the matching
 * System Settings pane, since a prompt that was dismissed once never comes back.
 */
async function requestPermissions() {
  if (process.platform !== 'darwin') return hostPermissions();
  const { systemPreferences, desktopCapturer, shell } = require('electron');
  const before = hostPermissions();
  // Both at the first request. Screen Recording used to wait for a second
  // click after Accessibility, and without it neither the driver's screenshots
  // nor the live preview (screen-pip.js) can see anything.
  //
  // Reset the TCC record first when the grant is missing: after an ad-hoc
  // update the old build's entry can stay enabled in System Settings while its
  // code requirement no longer matches this binary, so toggling the switch
  // grants nothing. Removing it lets the request below register the new build.
  if (!before.accessibility) {
    await resetTccService('accessibility');
    systemPreferences.isTrustedAccessibilityClient(true);
  }
  if (!before.screenRecording) {
    await resetTccService('screen');
    // The first capture attempt registers CoCode in the Screen Recording list and shows the system prompt.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
  }
  const pane = !before.accessibility ? 'Privacy_Accessibility' : !before.screenRecording ? 'Privacy_ScreenCapture' : '';
  if (pane) await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`).catch(() => {});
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

/** Driver launch argv including the cursor-off switch for the patched macOS driver. */
function mcpArgs(bin, embedded, cursor) {
  const args = launchArgs(bin, embedded, process.env);
  if (process.platform === 'darwin' && cursor === false && !args.includes('--no-overlay')) args.push('--no-overlay');
  return args;
}

/** How codex starts the driver on this platform. */
function launchArgs(bin, embedded, env = process.env) {
  const socket = env && typeof env.COCODE_CUA_DAEMON_SOCKET === 'string' ? env.COCODE_CUA_DAEMON_SOCKET.trim() : '';
  if (socket) return [bin, 'mcp', '--embedded', '--socket', socket];
  if (process.platform === 'darwin' && embedded) return [bin, 'mcp', '--embedded', '--direct', '--host-bundle-id', HOST_BUNDLE_ID];
  return [bin, 'mcp'];
}

/** The MCP server entry for config.toml, or null when the feature is off or not installed. */
function mcpServer(settings) {
  const sc = settings.screenControl || {};
  if (!sc.enabled) return null;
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
    COCODE_SCREEN_CURSOR_THEME: 'cua.default',
    COCODE_SCREEN_SESSION: SESSION_LABEL
  };
  const policy = ensurePolicyFile();
  if (policy) env.CUA_DRIVER_POLICY_FILE = policy;
  // Only offer run_script when the driver-level policy enforcing it is in place.
  if (!policy || !ENABLED_TOOLS.includes('run_script')) env.CUA_DRIVER_DISABLE_RUN_SCRIPT = '1';
  if (embedded && process.platform === 'darwin') {
    env.CUA_DRIVER_EMBEDDED = '1';
    env.CUA_DRIVER_HOST_BUNDLE_ID = HOST_BUNDLE_ID;
  }
  const linux = linuxSession();
  if (linux && linux.type === 'wayland') env.CUA_DRIVER_RS_ENABLE_WAYLAND = '1';
  return {
    name: SERVER_NAME,
    title: '屏幕操控',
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
  if (!(settings.screenControl || {}).enabled) return null;
  const c = component();
  const mod = modPath();
  const bin = mod || (c ? c.path : legacyPath());
  if (!bin) return null;
  const embedded = Boolean(c || mod);
  const [command, ...args] = mcpArgs(bin, embedded, settings.screenControl.cursor !== false);
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'LC_ALL']
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  env.COCODE_SCREEN_CURSOR = settings.screenControl.cursor === false ? '0' : '1';
  env.COCODE_SCREEN_SESSION = SESSION_LABEL;
  const policy = ensurePolicyFile();
  if (policy) env.CUA_DRIVER_POLICY_FILE = policy;
  // Only offer run_script when the driver-level policy enforcing it is in place.
  if (!policy || !ENABLED_TOOLS.includes('run_script')) env.CUA_DRIVER_DISABLE_RUN_SCRIPT = '1';
  if (embedded && process.platform === 'darwin') {
    env.CUA_DRIVER_EMBEDDED = '1';
    env.CUA_DRIVER_HOST_BUNDLE_ID = HOST_BUNDLE_ID;
  }
  return { command, args, env };
}

module.exports = { status, install, requestPermissions, mcpServer, driverLaunch, driverPath, modPath, launchArgs, ENABLED_TOOLS, SERVER_NAME, TOOL_ID, HOST_BUNDLE_ID };

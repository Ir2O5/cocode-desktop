'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('./paths.cjs');
const { EscWatcher } = require('./esc-watch.cjs');
const { FullscreenWatcher } = require('./fullscreen-watch.cjs');
const GlowMotion = require('../shared/glow-motion.js');
const { floatCss } = require('../shared/color-themes.js');
const { HUD_HTML } = require('./screen-hud-page.cjs');
const { CARD_HTML, CARD_WIDTH, CARD_HEIGHT, RESUME_GUARD_MS } = require('./screen-card-page.cjs');

/*
 * Showing that the agent is driving the screen.
 *
 * While screen control is working CoCode makes it obvious, the way Claude Code
 * does with its orange glow: a soft light around the edge of every display. It
 * is a transparent, click-through window per display, hidden from screenshots so
 * the model never sees it. Where such a window cannot be drawn reliably (a
 * Wayland desktop, or a compositor-less Linux one) CoCode falls back to a small
 * picture-in-picture preview in a corner of its own window, which needs nothing
 * from the desktop. `screenControl.indicator` chooses: glow | pip | both | off.
 *
 * This file has three parts: ActivityTracker (decides *when* the agent is
 * working — pure, tested with a fake clock), resolveIndicator (decides *what* to
 * show) and ScreenIndicator (the Electron side that does it).
 */

// Current server name plus the old upstream spelling for running configs.
const SERVER = 'cocode-cua';
const SCREEN_SERVERS = new Set(['cocode-cua', 'cua-driver']);
const SCREEN_CLI_NAMES = new Set(['cocode-cua', 'cua-driver']);

// Driving the screen means clicking and reading its state, and both happen over
// the MCP server, so both light it: get_window_state, get_accessibility_tree,
// get_browser_state and the browser preparation reads are part of operating the
// screen exactly as click and type_text are. Only the tools that never touch the
// screen at all stay quiet — they may run in any turn, and lighting up for them
// would teach the user to ignore the light.
const QUIET_TOOLS = new Set([
  'get_guide', 'check_permissions', 'get_screen_size', 'get_cursor_position',
  'list_apps', 'list_windows'
]);


const PIP_HTML = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:12px -apple-system,sans-serif}
#box{position:fixed;inset:0;border-radius:14px;overflow:hidden;background:#0d0d0f;box-shadow:0 10px 34px rgba(0,0,0,.5)}
#img{width:100%;height:100%;object-fit:contain;display:block}
#bar{position:absolute;left:0;right:0;top:0;padding:5px 9px;color:#fff;background:linear-gradient(rgba(0,0,0,.72),rgba(0,0,0,0));font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style><div id="box"><img id="img" alt=""><div id="bar"></div></div>
<script>
window.setFrame = (url, label) => {
  const img = document.getElementById('img');
  if (url) img.src = url;
  document.getElementById('bar').textContent = label || '';
};
</script>`;

const PIP_DIR = path.join(process.env.CODEX_AGENT_HOME || CONFIG_DIR, 'screen-pip');
const PIP_FLAG = path.join(PIP_DIR, '.enabled');

// The same server reaches us under several spellings: codex reports our config
// name (`cocode-cua`, or `cua-driver` in an older config), while the Claude
// engines build the item from the tool name (`mcp__cocode_cua__click`), which
// cannot contain a hyphen. Compare loosely so no engine loses the light.
const isScreenServer = (name) => typeof name === 'string' && SCREEN_SERVERS.has(name.replace(/_/g, '-'));

// The driver is also reachable from a shell. Third-party channels reach the MCP
// tools through the gateway's tool-shape adapter (account/tool-shape.cjs), but
// a model may still run `cua-driver click ...` as a command, and a channel the
// adapter does not cover has no other route. Those commands move the real
// pointer and windows, so they light the screen too.
// Subcommands that manage the driver rather than use it. The tools that do
// operate the screen are everything else, the same split QUIET_TOOLS makes for
// the MCP spelling: reading a window counts, `--version` and `status` do not.
const CLI_NON_TOOLS = new Set([
  'status', 'permissions', 'doctor', 'install', 'uninstall', 'update', 'config',
  'describe', 'mcp', 'version', 'skill', 'recording', 'replay', 'extension', 'help'
]);

// Words that may precede a command without being the command itself.
const CLI_PREFIXES = new Set(['sudo', 'env', 'nohup', 'command', 'exec', 'time']);
// Where one command ends and the next begins in a shell line.
const CLI_BREAKS = new Set(['&&', '||', ';', '|', '&', '(', ')', '!', '\n', '{', '}']);

/** Split a shell line into words, keeping the separators that end a command. */
function shellWords(text) {
  const words = [];
  let cur = '';
  let quote = null;
  const push = () => { if (cur) words.push(cur); cur = ''; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\') { cur += text[++i] || ''; }
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\') { cur += text[++i] || ''; continue; }
    if (ch === '\n') { push(); words.push('\n'); continue; }
    if (ch === '#' && !cur) break; // a comment ends the line
    if ((ch === '&' || ch === '|') && text[i + 1] === ch) { push(); words.push(ch === '&' ? '&&' : '||'); i++; continue; }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}') { push(); words.push(ch); continue; }
    if (ch === '!' && !cur) { words.push('!'); continue; }
    if (ch === ' ' || ch === '\t') { push(); continue; }
    cur += ch;
  }
  push();
  return words;
}

const baseName = (word) => String(word || '').replace(/\\/g, '/').split('/').pop();

/** Does this line run one of the driver's action tools? */
function isScreenCommand(command, depth = 0) {
  // An argv array is already split into words by whoever ran it; a shell line
  // still has to be split here.
  const argv = Array.isArray(command);
  const text = argv ? command.join(' ') : String(command || '');
  if (!text.includes('cua-driver') && !text.includes('cocode-cua')) return false;
  const words = argv ? command.map(String) : shellWords(text);
  // `sh -c "cua-driver click ..."` passes its script as one quoted word, so the
  // driver is inside an argument rather than a word of its own. Read the script
  // as a command line again.
  if (depth < 3) {
    const c = words.findIndex((w) => /^-[A-Za-z]*c$/.test(w));
    if (c >= 0 && words[c + 1] && isScreenCommand(words[c + 1], depth + 1)) return true;
  }
  for (let i = 0; i < words.length; i++) {
    if (!SCREEN_CLI_NAMES.has(baseName(words[i]))) continue;
    const prev = words[i - 1];
    // In command position: first word, or after a separator, a prefix word or an
    // assignment. `grep cua-driver`, `sed` over the skill file and `--version`
    // probes all stay quiet.
    const commandPosition = i === 0
      || CLI_BREAKS.has(prev)
      || CLI_PREFIXES.has(prev)
      || /^[A-Za-z_][A-Za-z0-9_]*=/.test(prev || '');
    if (!commandPosition) continue;
    const tool = words[i + 1];
    if (!tool || tool.startsWith('-')) continue;
    if (QUIET_TOOLS.has(tool) || CLI_NON_TOOLS.has(tool)) continue;
    return true;
  }
  return false;
}

const isScreenCall = (item) => {
  if (!item) return false;
  if (item.type === 'mcpToolCall') return isScreenServer(item.server) && !QUIET_TOOLS.has(item.tool);
  // A shell that runs a tool is still the agent operating the screen; reading a
  // file or grepping for the driver is not.
  if (item.type === 'commandExecution') return isScreenCommand(item.command);
  return false;
};

const DESKTOP_TOOL_NAMES = new Set(['get_desktop_state']);
const DESKTOP_TARGET_KINDS = new Set(['desktop', 'display', 'screen']);

/** An app display name, trimmed to something the control bar can carry. */
function cleanAppName(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, 60);
}

/** The app an object names through `app_name` / `app`. */
function appFromFields(value) {
  if (!value || typeof value !== 'object') return '';
  return cleanAppName(value.app_name || value.app);
}

/** The app a driver call names in its arguments. */
function argsAppName(args) {
  if (!args || typeof args !== 'object') return '';
  const top = cleanAppName(args.app_name || args.app || args.name);
  if (top) return top;
  return appFromFields(args.target);
}

/** The app a tool result reports: structuredContent, its observation or its steps. */
function appFromResult(result) {
  if (!result || typeof result !== 'object') return '';
  const sc = result.structuredContent;
  if (!sc || typeof sc !== 'object') return '';
  const fromState = (state) => {
    if (!state || typeof state !== 'object') return '';
    return appFromFields(state) || appFromFields(state.target) || appFromFields(state.window) || appFromFields(state.window_state);
  };
  const direct = appFromFields(sc) || appFromFields(sc.target) || appFromFields(sc.window) || appFromFields(sc.state);
  if (direct) return direct;
  const observation = sc.observation && typeof sc.observation === 'object' ? sc.observation : null;
  if (observation) {
    const state = observation.state && typeof observation.state === 'object' ? observation.state : observation;
    const name = fromState(state);
    if (name) return name;
  }
  const steps = Array.isArray(sc.steps) ? sc.steps : [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const name = appFromFields(step) || fromState(step.state) || appFromFields(step.target) || appFromFields(step.window);
    if (name) return name;
  }
  return '';
}

/** The window a driver call acts on: { windowId, pid, app }, or null. */
function screenTarget(item) {
  if (!item || item.type !== 'mcpToolCall') return null;
  let args = item.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch (_) { return null; }
  }
  if (!args || typeof args !== 'object') return null;
  const nested = args.target && typeof args.target === 'object' ? args.target : {};
  const windowId = Number(args.window_id ?? args.windowId ?? nested.window_id ?? nested.windowId);
  const pid = Number(args.pid ?? nested.pid);
  const app = (argsAppName(args) || cleanAppName(item.app_name) || appFromFields(item.target) || appFromResult(item.result)).slice(0, 120);
  if (!(windowId > 0) && !app) return null;
  return { windowId: windowId > 0 ? Math.trunc(windowId) : null, pid: pid > 0 ? Math.trunc(pid) : null, app };
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function parseObject(value) {
  if (typeof value === 'string') {
    try { return objectValue(JSON.parse(value)); } catch (_) { return {}; }
  }
  return objectValue(value);
}

/** Does this call address the whole desktop or one display rather than a window? */
/** The display_id a call names (top level, typed target or a batch step). */
function displayIdFromArgs(args) {
  const a = objectValue(args);
  const pick = (obj) => {
    const direct = obj.display_id ?? obj.displayId;
    if (direct !== undefined && direct !== null && direct !== '') return String(direct);
    const target = objectValue(obj.target);
    const nested = target.display_id ?? target.displayId;
    return nested !== undefined && nested !== null && nested !== '' ? String(nested) : '';
  };
  const own = pick(a);
  if (own) return own;
  const steps = Array.isArray(a.steps) ? a.steps : [];
  for (const step of steps) {
    const entry = screenStep(step);
    if (!entry) continue;
    const found = pick(screenStepArgs(step, entry));
    if (found) return found;
  }
  return '';
}

function desktopScopedArgs(args) {
  const a = objectValue(args);
  if (String(a.scope || '').toLowerCase() === 'desktop') return true;
  if (a.display_id !== undefined && a.display_id !== null && a.display_id !== '') return true;
  const target = objectValue(a.target);
  if (String(target.scope || '').toLowerCase() === 'desktop') return true;
  if (target.display_id !== undefined && target.display_id !== null && target.display_id !== '') return true;
  return DESKTOP_TARGET_KINDS.has(String(target.kind || '').toLowerCase());
}

/** A script that drives the desktop directly is a takeover too. */
function scriptUsesDesktop(tool, args) {
  if (tool !== 'run_script') return false;
  const script = args && typeof args.script === 'string' ? args.script : '';
  if (!script) return false;
  return /\bget_desktop_state\b/.test(script)
    || /\bdisplay_id\b/.test(script)
    || /\bscope\s*[:=]\s*['"]desktop['"]/i.test(script);
}

/** One `run_steps` entry, in the `{tool, args}` or `{click: {...}}` shape. */
function screenStep(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return null;
  if (typeof step.tool === 'string' && step.tool) return { tool: step.tool, args: parseObject(step.args) };
  for (const key of Object.keys(step)) {
    if (key === 'args' || key === 'wait_for' || key === 'expect' || key === 'timeout_ms') continue;
    if (step[key] && typeof step[key] === 'object') return { tool: key, args: objectValue(step[key]) };
  }
  return null;
}

function screenStepArgs(step, entry) {
  const out = { ...entry.args };
  for (const key of ['scope', 'display_id', 'target']) {
    if (step[key] !== undefined && out[key] === undefined) out[key] = step[key];
  }
  return out;
}

/**
 * How the latest screen call is driving: `takeover` for the whole desktop,
 * otherwise `window`; plus the app it names, when the call or its result says.
 */
function describeScreenCall(item) {
  if (!item || typeof item !== 'object') return null;
  let tool = typeof item.tool === 'string' ? item.tool : '';
  const args = parseObject(item.arguments);
  if (item.type === 'commandExecution' && !tool) {
    const text = Array.isArray(item.command) ? item.command.join(' ') : String(item.command || '');
    const words = shellWords(text);
    const at = words.findIndex((word) => SCREEN_CLI_NAMES.has(baseName(word)));
    if (at >= 0 && words[at + 1] && !words[at + 1].startsWith('-')) tool = words[at + 1];
  }
  let takeover = DESKTOP_TOOL_NAMES.has(tool) || desktopScopedArgs(args) || scriptUsesDesktop(tool, args);
  let app = cleanAppName(item.app_name) || appFromFields(item.target) || argsAppName(args) || appFromResult(item.result);
  if (tool === 'run_steps') {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    for (const step of steps) {
      const entry = screenStep(step);
      if (!entry) continue;
      const stepArgs = screenStepArgs(step, entry);
      if (DESKTOP_TOOL_NAMES.has(entry.tool) || desktopScopedArgs(stepArgs) || scriptUsesDesktop(entry.tool, stepArgs)) takeover = true;
      if (!app) app = argsAppName(stepArgs);
    }
  }
  const id = typeof item.id === 'string' || typeof item.id === 'number' ? String(item.id) : '';
  const display = displayIdFromArgs(args);
  return { id, tool, mode: takeover ? 'takeover' : 'window', app, display };
}

/**
 * Tracks which conversations are using the screen right now.
 *
 * A conversation counts from its first screen action until its turn ends (the
 * model thinks for a while between two clicks, and the light should not flicker
 * in those gaps). If no event arrives for `staleMs` it is dropped anyway, so a
 * lost "turn finished" can never leave the light on.
 */
class ActivityTracker {
  constructor({ onChange, onThreads, onIdle, staleMs = 90000, idleMs = 6000, lingerMs = 1200, now = Date.now, setInterval: si = setInterval, clearInterval: ci = clearInterval } = {}) {
    this.onChange = onChange || (() => {});
    // Which conversations are working changes more often than "is anything
    // working": the preview belongs to a conversation, so it needs the list.
    this.onThreads = onThreads || (() => {});
    // Streaming a long answer leaves the light on for minutes between two tool
    // calls. The glow rests while that happens: its colours glide to a stop and
    // its breath turns slower and shallower (../shared/glow-motion.js), since
    // the light only has to say "the agent is still here".
    this.onIdle = onIdle || (() => {});
    this._sig = '';
    this.staleMs = staleMs;
    this.idleMs = idleMs;
    this.idle = false;
    this.lingerMs = lingerMs;
    this.now = now;
    this._si = si;
    this._ci = ci;
    this.threads = new Map(); // threadId -> { last, inflight:Set, endsAt }
    this.active = false;
    this.timer = null;
    // The latest screen call's mode and target: { id, tool, mode, app }.
    this.lastCall = null;
  }

  handle(method, params) {
    if (!params) return;
    if (method === 'item/started' || method === 'item/completed') {
      if (!isScreenCall(params.item)) return;
      const id = params.threadId || '';
      const t = this.threads.get(id) || { last: 0, inflight: new Set(), endsAt: 0 };
      t.last = this.now();
      t.endsAt = 0;
      if (method === 'item/started') t.inflight.add(params.item.id);
      else t.inflight.delete(params.item.id);
      this.threads.set(id, t);
      const call = describeScreenCall(params.item);
      if (call) {
        const prev = this.lastCall;
        // A completed item may report the app its result read; keep what the
        // started item already knew about the same call.
        if (prev && prev.id && prev.id === call.id) {
          call.tool = call.tool || prev.tool;
          call.mode = prev.mode === 'takeover' || call.mode === 'takeover' ? 'takeover' : 'window';
          call.app = call.app || prev.app;
          call.display = call.display || prev.display || '';
        }
        this.lastCall = call;
      }
      this._update();
    } else if (method === 'turn/completed') {
      const t = this.threads.get(params.threadId || '');
      if (!t) return;
      t.inflight.clear();
      t.endsAt = this.now() + this.lingerMs;
      this._update();
    }
  }

  /** Engine stopped or crashed: nothing is working any more. */
  reset() {
    this.threads.clear();
    this.lastCall = null;
    this._update();
  }

  _sweep() {
    const now = this.now();
    for (const [id, t] of this.threads) {
      if (t.endsAt && now >= t.endsAt) this.threads.delete(id);
      else if (now - t.last >= this.staleMs) this.threads.delete(id);
    }
    this._update();
  }

  _update() {
    const active = this.threads.size > 0;
    if (!active) this.lastCall = null;
    if (active && !this.timer) this.timer = this._si(() => this._sweep(), 500);
    if (!active && this.timer) {
      this._ci(this.timer);
      this.timer = null;
    }
    if (this.timer && this.timer.unref) this.timer.unref();
    if (active !== this.active) {
      this.active = active;
      this.onChange(active);
    }
    const sig = this.threadIds().join('\n');
    if (sig !== this._sig) {
      this._sig = sig;
      this.onThreads(this.threadIds());
    }
    // Nothing has been done on screen for a while: let the light rest until the
    // next action. A long answer leaves the light up for minutes, and a resting
    // edge says the same thing more quietly.
    let last = 0;
    for (const t of this.threads.values()) if (t.last > last) last = t.last;
    const idle = active && last > 0 && this.now() - last >= this.idleMs;
    if (idle !== this.idle) {
      this.idle = idle;
      this.onIdle(idle);
    }
  }

  /** Conversations that are operating the screen right now (sorted, stable). */
  threadIds() {
    return [...this.threads.keys()].filter((id) => typeof id === 'string' && id).sort();
  }

  dispose() {
    this.threads.clear();
    this._update();
  }
}

/** Can a transparent click-through overlay be drawn reliably on this desktop? */
function glowSupported(env = process.env, platform = process.platform) {
  if (env.COCODE_GLOW === '0') return false;
  if (env.COCODE_GLOW === '1') return true;
  if (platform === 'darwin' || platform === 'win32') return true;
  if (platform === 'linux') {
    // Wayland does not let a client keep a window above everything else, and a
    // bare X server has no compositor to make it transparent.
    if (String(env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland' || env.WAYLAND_DISPLAY) return false;
    return Boolean(env.DISPLAY);
  }
  return false;
}

/** What to show for a given setting on this desktop. */
function resolveIndicator(settings, supported = glowSupported()) {
  const mode = (settings && settings.screenControl && settings.screenControl.indicator) || 'glow';
  if (mode === 'off') return { glow: false, pip: false };
  if (mode === 'pip') return { glow: false, pip: true };
  if (mode === 'both') return { glow: supported, pip: true };
  // Glow (including legacy auto): fall back to a preview on unsupported desktops.
  return supported ? { glow: true, pip: false } : { glow: false, pip: true };
}


const GLOW_FILE = path.join(__dirname, '..', 'renderer', 'glow.html');
// Height of the soft edge drawn by glow.html (its --fade default).
// Upper bound of glow.js's adaptive band; the strip only needs to reach this
// far below the menu bar to finish the fade.
const GLOW_EDGE = 56;
const GLOW_FADE_MS = 700;
// Keep the (now paused) windows for a few seconds so a quick follow-up run does
// not pay for another page load; then free the renderer and its GPU textures.
const GLOW_KEEP_MS = 10000;

// The heads-up that comes with the glow: a line in the card for window-level
// work, in the HUD for takeover. An Esc at any point hands the keyboard back to the app
// the user is working in and opens the control bar; it never changes the grant
// and never hides the preview. The heads-up is not repeated for a run that
// starts soon after the last one ended.
const NOTICE_MS = 5000;
const NOTICE_QUIET_MS = 5 * 60 * 1000;
// A second Esc inside this window stops the screen work (Skydive's rule). The
// grant stays: stopping a task is not withdrawing the permission.
const DOUBLE_ESC_MS = 1000;
// Physical-input watch while takeover is active. get_cursor_position is a quiet
// read carrying the driver's source-filtered last-user-input age, so an input
// during a thinking gap still disconnects the agent.
const INPUT_POLL_ACTIVE_MS = 50; // a screen task is in flight: socket poll costs ~0.3 ms
const INPUT_POLL_IDLE_MS = 200; // takeover voice only: cheaper
const INPUT_POLL_ACTIVE_SLOW_MS = 250; // CLI fallback spawns a process per poll
const INPUT_POLL_IDLE_SLOW_MS = 600;
const INPUT_TOLERANCE_MS = 120;
// The quiet watcher can report the same physical press the shortcut already
// handled; an event this soon after arming is that press, not a second one.
const ESC_SAME_PRESS_MS = 60;

// The card (screen-card-page.cjs): the always-available stop, and the way back
// after a yield or a stop. It is its own small window because the glow windows
// are click-through by design, and a button inside one could never be pressed.
// It comes up right after the light.
const CARD_LEAD_MS = 150;
const CARD_LEAVE_MS = 200; // the page's fade, then the window goes

// The takeover HUD's window. One size for every state: the page moves the pill
// inside it, and a window that resized along with it cut off the shadow and the
// closing reply. 12 points under the menu bar is drawn by the page, so the pill
// has room to arrive.
const HUD_WIDTH = 760;
const HUD_HEIGHT = 264;
// Dictation stops and starts again between two sentences; the pill waits this
// long before it takes that for the end.
const HUD_LINGER_MS = 700;
// The page's fold-up (window.hudLeave), then the window goes.
const HUD_LEAVE_MS = 420;
// A hidden window is kept for the next run, then its renderer is freed.
const HUD_KEEP_MS = 30000;

// What the takeover HUD calls each screen tool in words. Keys are the MCP tool
// names the tracker sees; the values are main-process i18n keys.
const HUD_VERBS = {
  click: '点击', double_click: '双击', right_click: '右键点击', drag: '拖拽', scroll: '滚动',
  move_cursor: '移动光标', type_text: '输入文字', paste: '粘贴', press_key: '按键', hotkey: '快捷键',
  set_value: '设置控件', select_text: '选择文字', launch_app: '打开应用', bring_to_front: '切换到应用',
  get_window_state: '查看窗口', get_desktop_state: '查看屏幕', list_windows: '查找窗口',
  run_steps: '连续操作', run_script: '运行屏幕脚本', verify_state: '核对界面',
  parse_visual_regions: '查看屏幕内容', list_displays: '查看显示器', clipboard_write: '写入剪贴板',
  invoke_menu: '选择菜单', set_window_frame: '调整窗口', kill_app: '关闭应用',
  get_accessibility_tree: '查看界面结构', list_apps: '查找应用', zoom: '放大查看'
};

// The renderer reports live dictation here (preload → IPC → main.cjs). The
// listener set keeps the module free of Electron in tests.
const voiceHudListeners = new Set();
/** Live dictation text from the composer: { active, text }. */
function reportVoiceHud(payload) {
  for (const fn of voiceHudListeners) {
    try { fn(payload); } catch (_) {}
  }
}

const VOICE_PHASES = new Set(['idle', 'listening', 'hearing', 'transcribing']);
const REPLY_HUD_LIMIT = 400;

function normalizeVoiceLevel(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function normalizeVoicePhase(value, active = false) {
  if (!active) return 'idle';
  return VOICE_PHASES.has(value) ? value : 'listening';
}

function normalizeReplyText(value) {
  if (typeof value !== 'string') return '';
  let text = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > REPLY_HUD_LIMIT) {
    text = text.slice(0, REPLY_HUD_LIMIT);
    if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
  }
  return text;
}

const takeoverHudListeners = new Set();
/** The takeover session from the renderer: { active, mic, turn }. */
function reportTakeoverHud(payload) {
  for (const fn of takeoverHudListeners) {
    try { fn(payload); } catch (_) {}
  }
}

const TAKEOVER_MIC = new Set(['on', 'off', 'blocked']);
// Screen calls that never move the pointer or press a key. While any other call
// is in flight the pointer over the HUD may be the agent's, not the user's.
const LOOK_TOOLS = new Set(['get_window_state', 'get_desktop_state', 'get_accessibility_tree', 'get_cursor_position',
  'get_guide', 'list_windows', 'list_apps', 'list_displays', 'verify_state', 'parse_visual_regions', 'zoom']);
// How often the pointer is compared with the HUD's buttons.
const HUD_POINTER_MS = 60;

const replyHudListeners = new Set();
/** Live reply text from the streaming assistant: { active, text }. */
function reportReplyHud(payload) {
  for (const fn of replyHudListeners) {
    try { fn(payload); } catch (_) {}
  }
}

// Live indicators: the session can change from IPC without any engine
// notification (the composer pill, the control bar), so main asks them to
// redraw after those changes.
const indicatorInstances = new Set();
function refreshScreenIndicator() {
  for (const ind of indicatorInstances) {
    try { ind._syncFromSession(); } catch (_) {}
    try { ind._syncInputWatch(); } catch (_) {}
    try { ind._applyControl(); } catch (_) {}
    try { ind._applyHud(); } catch (_) {}
  }
}

/** The Electron side: glow windows, the notice, Esc, the preview feed and the renderer events. */
class ScreenIndicator {
  /**
   * @param {{
   *   electron: { screen, BrowserWindow, nativeImage, globalShortcut? },
   *   getSettings: () => object,
   *   send: (channel: string, payload: object) => void,
   *   supported?: boolean, t?: (s: string) => string, now?: () => number,
   *   createEscWatcher?: (onEsc: () => void) => { start(): boolean, stop(): void, supported: boolean },
   *   createFullscreenWatcher?: (opts: object) => { start(): boolean, stop(): void },
   *   screenControl?: { session: object, setPaused?: (paused: boolean) => boolean }
   * }} deps
   */
  constructor({ electron, getSettings, send, supported = glowSupported(), t = (s) => s, now = Date.now, createEscWatcher, createFullscreenWatcher, escBypassFile = '', guideFile = '', yieldFile = '', fallbackFile = '', guide = undefined, holdEsc = process.platform === 'darwin', screenControl = undefined }) {
    this.e = electron;
    // The relay touches this file right before it sends Escape to an app (the
    // AI closing a menu, backing out of a field). The shortcut below consumes
    // Escape globally, so it has to step aside for that one press.
    this.escBypassFile = escBypassFile;
    this.escBypassWatched = false;
    this.escBypassTimer = null;
    // macOS: reading the key state of other apps needs Input Monitoring, which
    // the app does not have, so the quiet watcher never saw Esc and the promise
    // on screen ("Esc drops the glow") did not hold after the notice. There Esc
    // is held as a shortcut for as long as the glow is up and released by the
    // first press: one Esc while the light is visible ends the light.
    this.holdEsc = holdEsc;
    this.getSettings = getSettings;
    this.paletteCss = new WeakMap(); // floating window → { css, key } inserted last
    this.send = send;
    this.supported = supported;
    this.t = t;
    this.now = now;
    this.glowWindows = new Map(); // display id -> { main, bar | null }
    this.loaded = new WeakSet(); // glow windows whose page is up
    this.glowOn = false; // the light itself
    // The light's motion (../shared/glow-motion.js), shared by every glow window
    // so the menu strip and the main edge always draw the same frame.
    this.glowClock = null;
    this.glowOffAt = 0; // when the light last went out (its fade may still be running)
    this.notice = null; // { hint } while the heads-up is on screen
    this.escaped = false; // Esc was pressed during this run
    this.hideTimer = null;
    this.destroyTimer = null;
    this.leadTimer = null;
    this.noticeTimer = null;
    this.watcher = null;
    this.lastSeq = 0;
    this.lastEnd = 0;
    this.lastPayload = '';
    this.shortcutOn = false;
    this.lastEscAt = 0;
    this.doubleEscTimer = null;
    // Three separate things, never one switch: a yield hands the keyboard back
    // for a moment, a stop cancels the task, and hiding the preview only changes
    // what is drawn. 'running' is the state a new run starts in.
    this.screenState = 'running'; // 'running' | 'yielded' | 'stopped'
    this.yieldedBy = ''; // 'user_input' | 'user_esc' while yielded
    this._escMode = ''; // mode of the first Esc, so a cross-mode press is not a double
    this._sessionMode = '';
    this.watcherArmedAt = 0; // when the second-press window opened
    this.stoppedAt = 0; // when the last stop happened (see RESUME_GUARD_MS)
    this.control = null; // the card: stop/continue
    this.controlScript = ''; // the last update its page was sent
    this.controlArea = null; // the card itself, in window coordinates
    this.controlHot = true; // the window currently takes the mouse
    this.controlPointerTimer = null;
    this.controlLeaveTimer = null;
    this.cardFold = null; // the user's own choice; null follows the run
    this.cardState = 'running'; // the state the card last showed
    this.controlProtected = false;
    this.controlBounds = '';
    this.controlTimer = null;
    // The takeover HUD: a top-of-screen strip with the current action and the
    // live dictation preview. Click-through, never focused, hidden from captures.
    this.hud = null;
    this.hudLoaded = false;
    this.hudProtected = false;
    this.hudBounds = '';
    this.hudScript = ''; // the last update the page was sent
    this.hudLeaving = false;
    this.hudTimer = null; // linger, then fold, then free: one step at a time
    this.voice = { active: false, text: '', level: 0, phase: 'idle' };
    this.voiceTimer = null;
    this.reply = { active: false, text: '' };
    // A takeover session is open: the HUD stays up between tasks and carries the
    // buttons, so the separate stop bar is not needed.
    this.takeoverUi = { active: false, mic: 'off', turn: false };
    this.hudFrame = null; // the HUD window's bounds on screen
    this.hudTools = null; // the clickable part, in window coordinates
    this.hudHot = false; // the window currently takes the mouse
    this.hudTyping = false;
    this.hudPointerTimer = null;
    // The takeover input watch: { timer, inFlight, seen: { at, age } }.
    this.activityTimer = null;
    this.activityInFlight = false;
    this.activitySeen = null;
    this._onVoiceHud = (payload) => this.setVoiceHud(payload);
    this._onReplyHud = (payload) => this.setReplyHud(payload);
    voiceHudListeners.add(this._onVoiceHud);
    replyHudListeners.add(this._onReplyHud);
    this._onTakeoverHud = (payload) => this.setTakeoverHud(payload);
    takeoverHudListeners.add(this._onTakeoverHud);
    indicatorInstances.add(this);
    // Guide layer: arrows/text pointing things out for the user (never input).
    // The relay writes guideFile when the model calls cocode_guide.
    this.guide = guide;
    this.guideFile = guideFile;
    this.guideWatched = false;
    this.guideMtime = 0;
    // User-input yields from the relay: { reason: 'user_input', at }.
    this.yieldFile = yieldFile;
    // Whole-screen fallback written by the relay: window mode with no usable
    // window. It never changes the mode or the session state, only the bar text.
    this.fallbackFile = fallbackFile;
    this.fallbackWatched = false;
    this.fallbackMtime = 0;
    this.desktopFallback = null;
    this.yieldWatched = false;
    this.yieldSeenAt = 0;
    this.yieldWatcher = null;
    this.activityPollMs = 0;
    this.activityFast = true; // daemon socket transport, not a CLI spawn
    this.activityLatch = false;
    this.yieldFallbackWatched = false;
    this.screenControl = screenControl; // injected in tests; loaded on first use otherwise
    this.mode = { glow: false, pip: false };
    this.target = null; // { windowId, pid, app } the agent last acted on
    this.sourceId = null; // the capture source the preview plays
    this.previewHidden = false;
    // The watcher never takes the key, so a press it reports is the user's own;
    // the shortcut's press is the one we are holding. They are told apart so a
    // single press cannot be counted twice.
    this.esc = (createEscWatcher || ((onEsc) => new EscWatcher({ onEsc })))(() => this._onEsc('watcher'));
    this.createFullscreenWatcher = createFullscreenWatcher || ((opts) => new FullscreenWatcher(opts));
    this.fullscreenWatcher = null;
    this.fullscreen = false;
    this.idle = false; // no screen action for a while: the light rests (slower, shallower breath, no flow)
    this.tracker = new ActivityTracker({
      onChange: (active) => this._onActive(active),
      onThreads: () => this._emit(),
      onIdle: (idle) => this._onIdle(idle),
      now: () => this.now()
    });
    this._onDisplays = () => { if (this.glowWindows.size) { this._ensureWindowsSafely(); this._applyAll(); } };
    this.displayEvents = false;
    this._watchGuideFile();
    this._watchYieldFile();
    this._watchFallbackFile();
  }

  /** Feed every engine notification through here. */
  onNotification(method, params) {
    this.tracker.handle(method, params);
    if ((method === 'item/started' || method === 'item/completed') && params && isScreenCall(params.item)) {
      const target = screenTarget(params.item);
      if (target && target.windowId && target.windowId !== (this.target && this.target.windowId)) {
        this.target = target;
        if (this.mode.pip) this._resolveSource();
      }
      // The bar names the mode and target of the latest call; follow along.
      this._applyControl();
      this._applyHud();
      this._trackHudPointer();
    }
  }

  foregroundAction(tool, { pid, window_id }) {
    const id = Symbol('cobot-screen');
    const params = { threadId: id, item: { id, type: 'mcpToolCall', server: SERVER,
      tool, arguments: { pid, window_id } } };
    this.onNotification('item/started', params);
    return () => this.onNotification('turn/completed', params);
  }

  // ---- live preview ---------------------------------------------------------
  //
  // The preview used to show only the driver's screenshots, which arrive when
  // the agent looks at the screen (get_window_state), not when it clicks or
  // types, so it sat on "waiting" for whole runs. Now the window the agent
  // operates is captured directly: the driver's window_id is the CGWindowID,
  // which is also the id Chromium's desktop capture uses ("window:<id>:0").
  // The page plays it as a low-frame-rate stream (screen-pip.js); without the
  // Screen Recording permission it keeps showing the screenshots instead.

  /**
   * macOS hands out a stream without the Screen Recording permission too, but it
   * shows only the wallpaper: that would hide the screenshots behind a blank
   * picture. Only a granted permission (or another platform) gets the stream.
   */
  _captureAllowed() {
    if (process.platform !== 'darwin') return true;
    const sp = this.e.systemPreferences;
    if (!sp || typeof sp.getMediaAccessStatus !== 'function') return false;
    try { return sp.getMediaAccessStatus('screen') === 'granted'; } catch (_) { return false; }
  }

  async _resolveSource() {
    if (this.previewHidden) return;
    const dc = this.e.desktopCapturer;
    if (!dc || typeof dc.getSources !== 'function') return;
    if (!this._captureAllowed()) return;
    const seq = (this._sourceSeq = (this._sourceSeq || 0) + 1);
    let sources = [];
    try {
      // No thumbnails: only the list is needed, and drawing one per window is the expensive part.
      sources = await dc.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
    } catch (_) {
      return;
    }
    if (seq !== this._sourceSeq || !this.mode.pip) return;
    const windowId = this.target && this.target.windowId;
    let src = windowId ? sources.find((s) => s.id.startsWith(`window:${windowId}:`)) : null;
    if (!src && this.target && this.target.app) {
      const app = String(this.target.app).toLowerCase();
      src = sources.find((s) => s.id.startsWith('window:') && String(s.name || '').toLowerCase().includes(app));
    }
    if (!src) src = sources.find((s) => s.id.startsWith('screen:'));
    const id = src ? src.id : null;
    if (id === this.sourceId) return;
    this.sourceId = id;
    this.send('screen:source', { id, name: src ? String(src.name || '') : '' });
  }

  _dropSource() {
    this._sourceSeq = (this._sourceSeq || 0) + 1;
    if (this.sourceId === null || this.sourceId === undefined) return;
    this.sourceId = null;
    this.send('screen:source', { id: null, name: '' });
  }

  // Only the optional desktop preview sleeps. Keep tracking the active
  // target and leave the agent, the display-edge indicator and Esc alone.
  setPreviewHidden(hidden) {
    if (this.previewHidden === hidden) return;
    this.previewHidden = hidden;
    if (!this.tracker.active || !this.mode.pip) return;
    if (hidden) this._stopFrames({ keepTarget: true });
    else this._startFrames();
  }

  reset() {
    this.tracker.reset();
  }

  /** Is `win` one of our own windows? (They must not count as "the app has a window".) */
  owns(win) {
    if (win && win === this.control) return true;
    if (win && win === this.hud) return true;
    if (win && this.guide && typeof this.guide.owns === 'function' && this.guide.owns(win)) return true;
    for (const entry of this.glowWindows.values()) {
      if (entry.main === win || entry.bar === win) return true;
    }
    return false;
  }

  _emit(force = false) {
    const payload = { active: this.tracker.active, glow: this.mode.glow, pip: this.mode.pip, threads: this.tracker.threadIds() };
    const sig = JSON.stringify(payload);
    if (!force && sig === this.lastPayload) return;
    this.lastPayload = sig;
    // Read back from this.mode: if the overlay could not be created, or Esc was
    // pressed, it has already been switched to the preview, and that is what the
    // page must hear.
    this.send('screen:indicator', payload);
  }

  _onActive(active) {
    if (active) {
      this.escaped = false;
      this.screenState = 'running';
      this.yieldedBy = '';
      this.lastEscAt = 0;
      this.watcherArmedAt = 0;
      // A card folded by hand opens again for the next heads-up; one kept open stays open.
      if (this.cardFold) this.cardFold = null;
      this.mode = resolveIndicator(this.getSettings(), this.supported);
      if (this.mode.pip) this._startFrames();
      if (this.mode.glow) {
        this._startFullscreenWatch();
        this._beginGlow();
      }
      // Nothing to drive, nothing to stop: the bar only appears for a mode that
      // actually touches the screen.
      if (this.mode.glow || this.mode.pip) this._armControl();
    } else {
      this.lastEnd = this.now();
      this._setIdle(false);
      this._clearTimers();
      this.esc.stop();
      this._unregisterShortcut();
      this._stopFullscreenWatch();
      this._endGlow();
      this._stopFrames();
      this._hideControl();
    }
    this._applyHud();
    this._emit(true);
    this._syncInputWatch();
  }

  /**
   * The model is thinking between two actions: the colours glide to a stop and
   * the breath slows down; the next action eases them back.
   */
  _onIdle(idle) {
    if (idle === this.idle) return;
    this._setIdle(idle);
    if (this.tracker.active && this.mode.glow) this._applyAll();
    this._applyControl();
    this._applyHud();
  }

  _setIdle(idle) {
    this.idle = idle;
    if (this.glowClock) this.glowClock = GlowMotion.turn(this.glowClock, idle, Date.now());
  }

  /**
   * A full-screen video or presentation must not have the light over it. macOS
   * gets this from the window collection behaviour; Windows and X11 need to be
   * asked, so the glow hides itself while another application owns the screen.
   */
  _startFullscreenWatch() {
    if (this.fullscreenWatcher) return;
    this.fullscreenWatcher = this.createFullscreenWatcher({
      onChange: (full) => {
        if (this.fullscreen === full) return;
        this.fullscreen = full;
        this._applyAll();
        this._applyHud();
      }
    });
    try {
      this.fullscreenWatcher.start();
    } catch (err) {
      console.error('[screen-indicator] fullscreen watch:', err.message);
      this.fullscreenWatcher = null;
    }
  }

  _stopFullscreenWatch() {
    const w = this.fullscreenWatcher;
    this.fullscreenWatcher = null;
    this.fullscreen = false;
    if (!w) return;
    try { w.stop(); } catch (_) {}
  }

  _clearTimers() {
    clearTimeout(this.leadTimer);
    clearTimeout(this.noticeTimer);
    clearTimeout(this.doubleEscTimer);
    // A bypass that has not fired yet would re-arm the shortcut after a stop.
    clearTimeout(this.escBypassTimer);
    this.leadTimer = null;
    this.noticeTimer = null;
    this.doubleEscTimer = null;
    this.escBypassTimer = null;
  }

  // ---- the heads-up, then the glow ------------------------------------------

  _beginGlow() {
    this._clearTimers();
    // Esc is watched for the whole run where the system lets us do that without
    // taking the key away from other programs; on macOS it is held instead.
    if (this.holdEsc) this._registerShortcut();
    if (!this.shortcutOn) this.esc.start();
    if (this.now() - this.lastEnd <= NOTICE_QUIET_MS) {
      this._glow(true);
      return;
    }
    this.notice = { hint: this.t(this._mode() === 'takeover' ? '按 Esc 让行，双击 Esc 停止' : '双击 Esc 停止屏幕操作') };
    // For these few seconds Esc is also registered as a shortcut, so the promise
    // on screen holds even where it cannot be watched. It is released as soon as
    // the notice goes, so other programs get their Esc back.
    this._registerShortcut();
    // Light the edges together with the notice. A short task used to finish
    // before a delayed light ever came on, so the user saw no glow at all.
    this._glow(true);
    this.noticeTimer = setTimeout(() => this._clearNotice(), NOTICE_MS);
  }

  /**
   * Escape, from the global shortcut or the quiet watcher.
   *
   * Once: hand the gesture back to whatever the user is working in — the global
   * shortcut stops eating Esc, so the app underneath gets its own key — and show
   * the control bar. Twice inside a second: stop the screen task.
   */
  _onEsc(source = 'shortcut') {
    // Esc belongs to the text field while the user is typing in the HUD.
    if (this.hudTyping) return this._closeHudInput();
    if (!this.tracker.active) return;
    const now = this.now();
    // The watcher can see the press the shortcut already handled: that is not a
    // second one.
    if (source === 'watcher' && this.watcherArmedAt && now - this.watcherArmedAt < ESC_SAME_PRESS_MS) return;
    const mode = this._mode();
    if (this.lastEscAt && now - this.lastEscAt <= DOUBLE_ESC_MS && this._escMode === mode) {
      this.lastEscAt = 0;
      this.watcherArmedAt = 0;
      this._escMode = '';
      this.stopScreen('stopped_by_user');
      return;
    }
    if (this._shownState() === 'stopped') return;
    this.lastEscAt = now;
    this._escMode = mode;
    // Only takeover is a live shared-control session that a single Esc can
    // yield. Window-mode work runs beside the person: one Esc neither yields
    // nor pauses it; it arms the double-press stop and shows that in the bar.
    if (mode === 'takeover') {
      this._yield();
    } else {
      this._armSecondEsc();
      this._ensureControlSafely();
      this._applyControl();
      this._emit(true);
    }
  }

  /**
   * Give the keyboard back without changing what was granted. Releasing the
   * shortcut is the whole point: the user's next Esc reaches their own app. This
   * does not pause the session, does not hide the light and does not touch the
   * picture-in-picture — hiding the preview is its own setting.
   */
  _yield() {
    // Window-level screen work has no live takeover to release: a stray call
    // must not turn it into a yielded task that refuses later writes.
    if (this._mode() !== 'takeover') return false;
    this.screenState = 'yielded';
    this.yieldedBy = 'user_esc';
    this.clearGuide();
    this._stopInputWatch();
    // Tell the session too: the relay reads it and refuses writes until the
    // user resumes, instead of only the UI knowing about the yield.
    try {
      const sc = this._screenControl();
      if (sc && typeof sc.yieldSession === 'function') sc.yieldSession('user_esc');
    } catch (_) {}
    this.escaped = false;
    this._unregisterShortcut();
    // The heads-up has said its line; from here the control bar speaks.
    this.notice = null;
    this._armSecondEsc();
    this._applyAll();
    this._ensureControlSafely();
    this._applyControl();
    this._emit(true);
  }

  /**
   * Open the window in which a second press counts. On macOS the shortcut has
   * just been released, so only the quiet watcher could notice another press —
   * and it needs Input Monitoring, which is exactly why the control bar also
   * carries a stop button instead of relying on the double press.
   */
  _armSecondEsc() {
    clearTimeout(this.doubleEscTimer);
    this.watcherArmedAt = this.now();
    this.doubleEscTimer = setTimeout(() => {
      this.doubleEscTimer = null;
      this.lastEscAt = 0;
      this.watcherArmedAt = 0;
      this._escMode = '';
      try { this._applyControl(); } catch (_) {}
    }, DOUBLE_ESC_MS);
    if (this.doubleEscTimer.unref) this.doubleEscTimer.unref();
  }

  /**
   * Stop the current screen task: drop everything queued, release the shortcut
   * and the key the automation may be holding, and tell the main-process
   * session. The grant stays — stopping a task is not withdrawing permission —
   * so the next message, or the control bar, starts a fresh task.
   */
  stopScreen(reason = 'stopped_by_user') {
    this._clearTimers();
    this.esc.stop();
    this._unregisterShortcut();
    this.escaped = true;
    this.screenState = 'stopped';
    this.stoppedAt = this.now();
    this.lastEscAt = 0;
    this.watcherArmedAt = 0;
    this._lightOut();
    this.notice = null;
    this.reply = { active: false, text: '' };
    // Keep the picture-in-picture if it was already on: its last frame stays
    // while the model is told to stop.
    this.mode = { glow: false, pip: this.mode.pip };
    this._stopFullscreenWatch();
    this._stopInputWatch();
    this._stopFrames();
    this._sessionStop(reason);
    this.clearGuide();
    // Only touch windows that exist: stopping must not build a glow on a desktop
    // that never had one.
    if (this.glowWindows.size) this._applyAll();
    this._ensureControlSafely();
    this._applyControl();
    const threadId = (typeof this.tracker.threadIds === 'function' && this.tracker.threadIds()[0]) || null;
    this.send('screen:force-stop', { paused: true, threadId });
    this._emit(true);
    this._maybeRetire();
  }

  /** Undo a stop or a yield: nothing was withdrawn, so this only re-arms the run. */
  resumeScreen() {
    if (this.screenState === 'running' && this._shownState() === 'running') return;
    this._clearPaused();
    this.screenState = 'running';
    this.yieldedBy = '';
    this.escaped = false;
    this.lastEscAt = 0;
    this.watcherArmedAt = 0;
    if (this.tracker.active) {
      this.mode = resolveIndicator(this.getSettings(), this.supported);
      if (this.mode.pip) this._startFrames();
      if (this.mode.glow) {
        this._startFullscreenWatch();
        this._glow(true);
        // A stop released both ways of hearing Esc; take one back up.
        if (this.holdEsc) this._registerShortcut();
        if (!this.shortcutOn) this.esc.start();
      }
    }
    this._ensureControlSafely();
    this._applyControl();
    this._emit(true);
    this._syncInputWatch();
  }

  // ---- the screen session ---------------------------------------------------

  /** screen-control.cjs, loaded on first use so building the indicator stays cheap. */
  _screenControl() {
    if (this.screenControl !== undefined) return this.screenControl;
    try {
      this.screenControl = require('./screen-control.cjs');
    } catch (err) {
      console.error('[screen-indicator] screen control:', err.message);
      this.screenControl = null;
    }
    return this.screenControl;
  }

  /**
   * Stop the session and leave the pause file the relay reads, without touching
   * the mode: the relay refuses calls, and the grant is still there to resume.
   */
  _sessionStop(reason) {
    const sc = this._screenControl();
    if (!sc) return null;
    try {
      // Writes screen-paused.json (the relay's gate); it stops the session too.
      if (typeof sc.setPaused === 'function') sc.setPaused(true);
      const s = sc.session;
      if (s && typeof s.stop === 'function') {
        const snap = s.stop(reason);
        if (typeof sc.writeSessionFile === 'function') sc.writeSessionFile();
        return snap;
      }
    } catch (err) {
      console.error('[screen-indicator] stop:', err.message);
    }
    return null;
  }

  /** Clear the pause file and let the session run again. */
  _clearPaused() {
    const sc = this._screenControl();
    if (!sc) return;
    try {
      if (typeof sc.resumeSession === 'function') sc.resumeSession();
      else if (typeof sc.setPaused === 'function') sc.setPaused(false);
      else if (sc.session && typeof sc.session.resume === 'function') sc.session.resume();
    } catch (err) {
      console.error('[screen-indicator] resume:', err.message);
    }
  }

  // ---- the card -------------------------------------------------------------

  /** A moment after the light, so the two do not load at once. */
  _armControl() {
    clearTimeout(this.controlTimer);
    this.controlTimer = setTimeout(() => {
      this.controlTimer = null;
      if (!this.tracker.active) return;
      this._ensureControlSafely();
      this._applyControl();
    }, CARD_LEAD_MS);
    if (this.controlTimer.unref) this.controlTimer.unref();
  }

  /** The takeover HUD is up with its own buttons, so no second bar. */
  _hudHasControls() {
    return Boolean(this.takeoverUi.active && !this.fullscreen && this.hud && !this.hud.isDestroyed());
  }

  _ensureControlSafely() {
    if (this._hudHasControls()) return;
    try {
      this._ensureControl();
    } catch (err) {
      console.error('[screen-indicator] control bar:', err.message);
      this.control = null;
    }
  }

  /** The window sits in the corner; the card inside keeps its own distance from the edges. */
  _controlLayout() {
    let area = null;
    let primary = true;
    const call = this.tracker && this.tracker.lastCall;
    const want = call && call.display ? String(call.display) : '';
    try {
      const screen = this.e.screen;
      const displays = want && typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
      const match = want ? displays.find((d) => d && String(d.id) === want) : null;
      const main = screen.getPrimaryDisplay();
      primary = !match || match.id === main.id;
      area = (match || main).workArea;
    } catch (_) {}
    if (!area) return null;
    let bottom = area.y + area.height;
    // The desktop preview has the same corner: the card goes above it, never under it.
    const pip = this.pipWindow;
    if (primary && pip && !pip.isDestroyed() && pip.isVisible()) {
      try { bottom = Math.max(area.y + CARD_HEIGHT, pip.getBounds().y); } catch (_) {}
    }
    return {
      x: Math.round(area.x + area.width - CARD_WIDTH),
      y: Math.round(bottom - CARD_HEIGHT),
      width: CARD_WIDTH, height: CARD_HEIGHT
    };
  }

  /** Give a floating window the colours of the chosen built-in theme. */
  async _paintPalette(win) {
    const page = win && !win.isDestroyed() && win.webContents;
    if (!page || typeof page.insertCSS !== 'function') return;
    const css = floatCss((this.getSettings() || {}).pluginTheme);
    const old = this.paletteCss.get(win);
    if (old && old.css === css) return;
    const entry = { css, key: null };
    this.paletteCss.set(win, entry);
    try {
      if (old && old.key) await page.removeInsertedCSS(old.key);
      if (css) entry.key = await page.insertCSS(css);
    } catch (err) {
      if (!win.isDestroyed()) console.warn('[screen-indicator] palette:', err.message);
    }
  }

  /** The theme changed in Settings while floating windows are open. */
  refreshPalette() {
    for (const win of [this.control, this.hud]) this._paintPalette(win);
  }

  _ensureControl() {
    const { BrowserWindow } = this.e;
    if (!BrowserWindow) return null;
    if (this.control && !this.control.isDestroyed()) return this.control;
    const bounds = this._controlLayout() || { x: 0, y: 0, width: CARD_WIDTH, height: CARD_HEIGHT };
    const win = new BrowserWindow({
      ...bounds,
      show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      hasShadow: false, focusable: false, skipTaskbar: true, resizable: false,
      maximizable: false, fullscreenable: false, roundedCorners: false,
      type: process.platform === 'darwin' ? 'panel' : undefined,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
    });
    this.controlBounds = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    // One step above the other floating windows: any of them comes forward when
    // it is clicked and would lie over the stop.
    win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver', 1);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
    // Pressing the button must not pull CoCode forward: the card takes the mouse
    // and never the keyboard focus. The press arrives as a title change, so the
    // page needs no preload and no IPC channel.
    win.on('page-title-updated', (_ev, title) => { if (this.control === win) this._onControlTitle(title); });
    if (typeof win.webContents?.once === 'function') win.webContents.once('did-finish-load', () => this._paintPalette(win));
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(CARD_HTML)}`);
    this.control = win;
    this.controlProtected = false;
    this.controlScript = '';
    this.controlArea = null;
    this.controlHot = true;
    return win;
  }

  _onControlTitle(title) {
    const m = /^cocode-screen:([a-z]+):([^:]*)/.exec(String(title || ''));
    if (!m) return;
    if (m[1] === 'stop') {
      if (this.screenState !== 'stopped') this.stopScreen('stopped_by_user');
    } else if (m[1] === 'resume') {
      this._resumePressed();
    } else if (m[1] === 'fold' || m[1] === 'unfold') {
      this.cardFold = m[1] === 'fold';
      this._applyControl();
    } else if (m[1] === 'area') {
      const [x, y, width, height] = m[2].split(',').map(Number);
      this.controlArea = [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? { x, y, width, height } : null;
      this._trackControlPointer();
    }
  }

  /** 继续 takes the place of 停止: the second click of a double press is not a wish to go on. */
  _resumePressed() {
    if (this._shownState() === 'stopped' && this.now() - this.stoppedAt < RESUME_GUARD_MS) return;
    this.resumeScreen();
  }

  /**
   * The window is larger than the card, so clicks beside the card go through to
   * the app underneath. When in doubt the window takes the mouse: a stop that
   * cannot be pressed is worse than a corner that cannot be clicked.
   */
  _trackControlPointer() {
    const win = this.control;
    if (!win || win.isDestroyed() || !win.isVisible()) {
      clearInterval(this.controlPointerTimer);
      this.controlPointerTimer = null;
      return;
    }
    if (!this.controlPointerTimer) {
      this.controlPointerTimer = setInterval(() => this._trackControlPointer(), HUD_POINTER_MS);
      if (this.controlPointerTimer.unref) this.controlPointerTimer.unref();
    }
    const area = this.controlArea;
    const [left, top] = this.controlBounds.split(',').map(Number);
    let point = null;
    try { point = this.e.screen.getCursorScreenPoint(); } catch (_) {}
    const hot = !area || !point
      || (point.x >= left + area.x && point.x < left + area.x + area.width
        && point.y >= top + area.y && point.y < top + area.y + area.height);
    if (hot === this.controlHot) return;
    this.controlHot = hot;
    win.setIgnoreMouseEvents(!hot);
  }

  _escArmed() {
    return Boolean(this._mode() !== 'takeover' && this.lastEscAt && this.now() - this.lastEscAt <= DOUBLE_ESC_MS);
  }

  /** What the card says for the current state. */
  _controlView() {
    const state = this._shownState();
    if (state === 'stopped') {
      return { title: this.t('已停止'), detail: this.t('AI 不再操作屏幕，对话仍在继续'), label: this.t('继续'), hint: this.t('继续屏幕操作'), action: 'resume', tone: 'stop' };
    }
    if (state === 'yielded') {
      const title = this._yieldReason() === 'user_input' ? this.t('你动键鼠已让行，点击继续') : this.t('已让行，点击继续');
      return { title, detail: '', label: this.t('继续'), action: 'resume', tone: 'yield' };
    }
    const call = this.tracker.lastCall;
    const app = (call && call.app) || '';
    const takeover = this._mode() === 'takeover';
    let title;
    if (takeover) title = app ? `${this.t('接管中')} · ${app}` : this.t('接管中');
    else title = app ? this.t('正在操作 {0}', [app]) : this.t('正在操作窗口');
    let detail;
    if (this._escArmed()) detail = this.t('再按一次 Esc 停止');
    else if (this.notice && !takeover) {
      title = this.t('正在后台操作窗口');
      detail = this.notice.hint;
    } else if (!takeover && this._fallbackActive()) detail = this.t('窗口级 · 全屏兜底');
    else if (!call) detail = this.t('准备中');
    else detail = this.idle ? this.t('等待下一步…') : this.t('正在{0}', [this.t(HUD_VERBS[call.tool] || '操作')]);
    return { title, detail, label: this.t('停止'), action: 'stop', tone: 'run', busy: !this.idle };
  }

  /** Small while nothing needs saying; open for the heads-up, an Esc, a yield and a stop. */
  _cardFolded() {
    const state = this._shownState();
    if (state !== this.cardState) {
      this.cardState = state;
      if (state !== 'running') this.cardFold = null;
    }
    if (state === 'running' && this._escArmed()) return false;
    if (this.cardFold !== null) return this.cardFold;
    return state === 'running' && !(this.notice && this._mode() !== 'takeover');
  }

  _applyControl() {
    if (this.takeoverUi.active) this._applyHud();
    const win = this.control;
    if (!win || win.isDestroyed()) return;
    if (!this.tracker.active || this._hudHasControls()) {
      this._hideControl({ now: this._hudHasControls() });
      return;
    }
    clearTimeout(this.controlLeaveTimer);
    this.controlLeaveTimer = null;
    if (!win.isVisible()) win.showInactive();
    const bounds = this._controlLayout();
    if (bounds) {
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key !== this.controlBounds) {
        this.controlBounds = key;
        try { win.setBounds(bounds); } catch (_) {}
      }
    }
    if (!this.controlProtected) {
      this.controlProtected = true;
      this._protect(win);
    }
    const view = { ...this._controlView(), folded: this._cardFolded(), foldLabel: this.t('收起'), unfoldLabel: this.t('展开') };
    const script = `if(window.setCard)window.setCard(${JSON.stringify(view)})`;
    if (script !== this.controlScript) {
      this.controlScript = script;
      win.webContents.executeJavaScript(script).catch(() => {});
    }
    this._trackControlPointer();
    this._applyHud();
  }

  _hideControl({ now = false } = {}) {
    clearTimeout(this.controlTimer);
    this.controlTimer = null;
    const win = this.control;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    if (!now && this.controlLeaveTimer) return;
    this.controlScript = '';
    win.webContents.executeJavaScript('if(window.cardLeave)window.cardLeave()').catch(() => {});
    clearTimeout(this.controlLeaveTimer);
    this.controlLeaveTimer = null;
    const hide = () => {
      this.controlLeaveTimer = null;
      if (!win.isDestroyed() && win.isVisible()) win.hide();
      this._trackControlPointer();
    };
    if (now) return hide();
    this.controlLeaveTimer = setTimeout(hide, CARD_LEAVE_MS);
    if (this.controlLeaveTimer.unref) this.controlLeaveTimer.unref();
  }

  // ---- the Guide layer (point at things, never click) -------------------------

  _guideLayer() {
    if (this.guide !== undefined) return this.guide;
    try {
      const { ScreenGuide } = require('./screen-guide.cjs');
      this.guide = new ScreenGuide({ electron: this.e, t: this.t });
    } catch (err) {
      console.error('[screen-indicator] guide:', err.message);
      this.guide = null;
    }
    return this.guide;
  }

  /** Draw arrows/labels for the user; click-through and never focused. */
  showGuide(annotations) {
    const list = Array.isArray(annotations) ? annotations.filter((a) => a && typeof a === 'object') : [];
    if (!list.length) {
      this.clearGuide();
      return false;
    }
    const layer = this._guideLayer();
    if (!layer || typeof layer.show !== 'function') return false;
    try {
      layer.show({ annotations: list });
      return true;
    } catch (err) {
      console.error('[screen-indicator] guide:', err.message);
      return false;
    }
  }

  clearGuide() {
    const layer = this.guide;
    if (layer && typeof layer.clear === 'function') {
      try { layer.clear(); } catch (_) {}
    }
  }

  _watchGuideFile() {
    if (this.guideWatched || !this.guideFile) return;
    this.guideWatched = true;
    try {
      fs.watchFile(this.guideFile, { interval: 120 }, (cur) => {
        if (!cur || !cur.mtimeMs || cur.mtimeMs === this.guideMtime) return;
        this.guideMtime = cur.mtimeMs;
        this._readGuideFile();
      });
    } catch (_) {
      this.guideWatched = false;
    }
  }

  _readGuideFile() {
    if (!this.guideFile) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.guideFile, 'utf-8'));
      if (!Array.isArray(parsed?.annotations) || this.screenState !== 'running') return;
      // A stop or a new grant may have arrived during the file watch interval.
      const session = this._sessionSnapshot();
      if (parsed.revision != null && (session?.revision !== parsed.revision || session.state !== 'running' || session.mode === 'off')) return;
      let annotations = parsed.annotations;
      if (parsed.physicalPixels) {
        // On Windows and X11 the driver reports physical pixels. Electron
        // places the overlay in device-independent coordinates per display.
        annotations = annotations.map((a) => ({ ...a,
          ...this.e.screen.screenToDipPoint({ x: Math.round(a.x), y: Math.round(a.y) }) }));
      }
      this.showGuide(annotations);
    } catch (_) {
      // The relay is mid-write or the file is gone: nothing to draw.
    }
  }

  _watchFallbackFile() {
    if (this.fallbackWatched || !this.fallbackFile) return;
    this.fallbackWatched = true;
    try {
      // watchFile fires once when it starts, so the first state is read without
      // an extra poll on every control-bar refresh.
      fs.watchFile(this.fallbackFile, { interval: 120 }, (cur) => {
        if (!cur || !cur.mtimeMs || cur.mtimeMs === this.fallbackMtime) return;
        this.fallbackMtime = cur.mtimeMs;
        this._readFallbackFile();
        this._applyControl();
      });
    } catch (_) {
      this.fallbackWatched = false;
    }
  }

  _readFallbackFile() {
    if (!this.fallbackFile) { this.desktopFallback = null; return null; }
    try { this.desktopFallback = JSON.parse(fs.readFileSync(this.fallbackFile, 'utf-8')); } catch (_) { this.desktopFallback = null; }
    return this.desktopFallback;
  }

  /** Whether the relay's whole-screen fallback is open right now. */
  _fallbackActive() {
    const value = this.desktopFallback || this._readFallbackFile();
    const until = Number(value && value.until);
    return Boolean(value && value.active && Number.isFinite(until) && until > this.now());
  }

  _watchYieldFile() {
    if (this.yieldWatched || !this.yieldFile) return;
    this.yieldWatched = true;
    const dir = path.dirname(this.yieldFile);
    const base = path.basename(this.yieldFile);
    try {
      // Directory watch (FSEvents on macOS): the relay writes by atomic rename,
      // which watchFile only noticed up to 120 ms later.
      this.yieldWatcher = fs.watch(dir, { persistent: false }, (_event, name) => {
        if (name && String(name) !== base) return;
        this._readYieldRequest();
      });
      this.yieldWatcher.on?.('error', () => this._fallbackYieldWatch());
      return;
    } catch (_) {
      this._fallbackYieldWatch();
    }
  }

  _fallbackYieldWatch() {
    if (this.yieldFallbackWatched) return;
    this.yieldFallbackWatched = true;
    try {
      if (this.yieldWatcher) { try { this.yieldWatcher.close(); } catch (_) {} this.yieldWatcher = null; }
      fs.unwatchFile(this.yieldFile);
      fs.watchFile(this.yieldFile, { interval: 120 }, (cur) => {
        if (!cur || !cur.mtimeMs || cur.mtimeMs === this.yieldSeenAt) return;
        this.yieldSeenAt = cur.mtimeMs;
        this._readYieldRequest();
      });
    } catch (_) {
      this.yieldWatched = false;
    }
  }

  /** The relay saw user_interrupted: the user took the keyboard or mouse back. */
  _readYieldRequest() {
    if (!this.yieldFile) return false;
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(this.yieldFile, 'utf-8')); } catch (_) { return false; }
    if (!parsed || parsed.reason !== 'user_input') return false;
    // A request older than the session's last grant/yield/resume has already
    // been consumed (the file is not deleted, and directory events fire for
    // other files too); never replay it onto a fresh running turn.
    const snap = this._sessionSnapshot();
    const at = Number(parsed.at);
    if (snap && Number.isFinite(at) && Number.isFinite(Number(snap.updatedAt)) && at <= Number(snap.updatedAt)) return false;
    return this._onUserYield();
  }

  /**
   * Disconnect the agent's screen control in takeover: the session becomes
   * yielded (the relay refuses writes), the keyboard shortcut is released, the
   * light goes out, and the control bar offers 继续. The turn itself keeps
   * running so the model can explain on the HUD and wait.
   */
  _onUserYield() {
    const sc = this._screenControl();
    const snap = this._sessionSnapshot();
    if (!snap || snap.mode !== 'takeover' || snap.state === 'stopped' || snap.state === 'idle') return false;
    if (snap.state !== 'yielded') {
      try {
        if (sc && typeof sc.yieldSession === 'function') sc.yieldSession('user_input');
        else if (sc && sc.session && typeof sc.session.yield === 'function') {
          sc.session.yield('user_input');
          if (typeof sc.writeSessionFile === 'function') sc.writeSessionFile();
        }
      } catch (err) {
        console.error('[screen-indicator] user yield:', err.message);
        return false;
      }
    }
    this.screenState = 'yielded';
    this.yieldedBy = 'user_input';
    this.clearGuide();
    this.escaped = false;
    this._stopInputWatch();
    this._clearTimers();
    this._unregisterShortcut();
    this.notice = null;
    // The agent has handed control back: the operating light goes out too.
    this._lightOut();
    if (this.glowWindows.size) this._applyAll();
    this._maybeRetire();
    this._ensureControlSafely();
    this._applyControl();
    this._emit(true);
    return true;
  }

  /**
   * Poll the driver's quiet cursor activity during takeover. get_cursor_position
   * carries the last physical input age with the driver's own synthetic events
   * filtered out, so this catches a touch in a thinking gap that no action is
   * holding. It never lights the glow (QUIET_TOOLS) and never moves anything.
   */
  _syncInputWatch() {
    const snap = this._sessionSnapshot();
    // An open takeover session listens all the time; moving the mouse while
    // nothing is being operated is not taking anything back.
    const wanted = Boolean(snap && snap.mode === 'takeover' && snap.state === 'running'
      && (this.tracker.active || (this.voice.active && !this.takeoverUi.active)));
    if (!wanted) {
      this._stopInputWatch();
      return;
    }
    // Tighter cadence while a screen task is in flight; takeover voice alone
    // keeps the cheaper one. The socket transport costs ~0.3 ms per read, the
    // CLI fallback ~22 ms, so each has its own cadence. Changing cadence keeps
    // the current baseline.
    const interval = this.tracker.active
      ? (this.activityFast ? INPUT_POLL_ACTIVE_MS : INPUT_POLL_ACTIVE_SLOW_MS)
      : (this.activityFast ? INPUT_POLL_IDLE_MS : INPUT_POLL_IDLE_SLOW_MS);
    if (this.activityTimer && this.activityPollMs === interval) return;
    if (!this.activityTimer) {
      this.activitySeen = null; // the first reading is the baseline, not an event
      this.activityInFlight = false;
      this.activityUnsupported = 0;
    }
    clearInterval(this.activityTimer);
    this.activityPollMs = interval;
    this.activityTimer = setInterval(() => { void this._pollUserInput(); }, interval);
    if (this.activityTimer.unref) this.activityTimer.unref();
  }

  _stopInputWatch() {
    clearInterval(this.activityTimer);
    this.activityTimer = null;
    this.activityPollMs = 0;
    this.activityInFlight = false;
    this.activitySeen = null;
    this.activityUnsupported = 0;
    this.activityLatch = false;
  }

  async _pollUserInput() {
    if (this.activityInFlight) return;
    const sc = this._screenControl();
    if (!sc || typeof sc.cursorActivity !== 'function') return this._stopInputWatch();
    const before = this._sessionSnapshot();
    if (!before || before.mode !== 'takeover' || before.state !== 'running') return this._stopInputWatch();
    this.activityInFlight = true;
    let info = null;
    try { info = await sc.cursorActivity(); } catch (_) {}
    this.activityInFlight = false;
    if (!this.activityTimer) return;
    if (info && info.supported === false) {
      if (++this.activityUnsupported >= 5) this._stopInputWatch();
      return;
    }
    this.activityUnsupported = 0;
    if (info && info.fast !== undefined && Boolean(info.fast) !== this.activityFast) {
      // Transport changed (socket up/down): pick the matching cadence without
      // dropping the baseline.
      this.activityFast = Boolean(info.fast);
      this._syncInputWatch();
    }
    const latched = Boolean(info && info.yieldLatched);
    const latchBecame = latched && !this.activityLatch;
    this.activityLatch = latched;
    if (latchBecame && this.activitySeen) {
      // The driver already judged a real user takeover; this covers a null or
      // slowly changing age clock.
      this._onUserYield();
      return;
    }
    if (!info || info.lastUserInputAgeMs === null || info.lastUserInputAgeMs === undefined || !Number.isFinite(Number(info.lastUserInputAgeMs))) {
      // No reading (monitor starting, or only the agent's own input so far):
      // the next real reading is a fresh baseline, never compared with a stale
      // one across the gap.
      // An active device stream with no event yet has a reliable baseline.
      // A legacy clock's null sample is still just a gap.
      this.activitySeen = info?.monitorActive ? { at: this.now(), quiet: true } : null;
      return;
    }
    const after = this._sessionSnapshot();
    if (!after || after.mode !== 'takeover' || after.state !== 'running') return this._stopInputWatch();
    const now = this.now();
    const age = Math.max(0, Number(info.lastUserInputAgeMs));
    const prev = this.activitySeen;
    this.activitySeen = { at: now, age };
    if (!prev) return;
    if (prev.quiet) {
      if (info.monitorActive && age <= now - prev.at + INPUT_TOLERANCE_MS) this._onUserYield();
      return;
    }
    // A new physical input makes the age younger than the elapsed time since
    // the previous sample; the tolerance absorbs clock rounding.
    if (prev.age + (now - prev.at) - INPUT_TOLERANCE_MS > age) this._onUserYield();
  }

  _sessionSnapshot() {
    const sc = this._screenControl();
    if (!sc || !sc.session || typeof sc.session.snapshot !== 'function') return null;
    try { return sc.session.snapshot() || null; } catch (_) { return null; }
  }

  /** The state the UI should show: a local stop/yield first, else the session. */
  _shownState() {
    if (this.screenState !== 'running') return this.screenState;
    const snap = this._sessionSnapshot();
    if (snap && (snap.state === 'stopped'
      || (snap.mode === 'takeover' && snap.state === 'yielded'))) return snap.state;
    return 'running';
  }

  _yieldReason() {
    const snap = this._sessionSnapshot();
    if (snap && snap.state === 'yielded' && typeof snap.reason === 'string') return snap.reason;
    return this.yieldedBy || '';
  }

  /**
   * The main-process session is the authority: mirror a state changed from
   * outside the indicator (a relay user_input yield, a new turn resuming the
   * session) so the control bar, the HUD and Esc follow it.
   */
  _syncFromSession() {
    const snap = this._sessionSnapshot();
    if (!snap || typeof snap.state !== 'string') return false;
    const prevMode = this._sessionMode;
    this._sessionMode = snap.mode;
    if (prevMode && prevMode !== snap.mode) {
      this.clearGuide();
      // A mode switch ends the old double-press window; otherwise a window Esc
      // followed within a second by a takeover Esc would stop the takeover run.
      this.lastEscAt = 0;
      this._escMode = '';
      this.watcherArmedAt = 0;
      clearTimeout(this.doubleEscTimer);
      this.doubleEscTimer = null;
      if (this.notice) {
        this.notice = {
          hint: this.t(snap.mode === 'takeover' ? '按 Esc 让行，双击 Esc 停止' : '双击 Esc 停止屏幕操作')
        };
        this._applyAll();
      }
    }
    // Screen control was withdrawn for this conversation: nothing may keep
    // glowing or showing a stop bar, even when the model's turn runs on.
    if (snap.mode === 'off') {
      this._stopInputWatch();
      if (this.tracker.active) this.tracker.reset();
      else if (this.glowOn || this.notice) this._endGlow();
      return false;
    }
    const state = snap.state;
    if (state === 'running' && this.screenState !== 'running') {
      this.yieldedBy = '';
      this.resumeScreen();
      return true;
    }
    if (state === 'stopped' && this.screenState !== 'stopped') {
      // A stop from the renderer (double Esc, the pill, a spoken 停止) must
      // take the same path as the bar: light out, shortcut released, bar says
      // 已停止 and keeps the way back.
      this.stopScreen('stopped_by_user');
      return true;
    }
    if (state === 'yielded' && snap.mode === 'takeover' && this.screenState === 'running') {
      this.clearGuide();
      this.screenState = state;
      if (state === 'yielded') this.yieldedBy = typeof snap.reason === 'string' ? snap.reason : '';
      this._unregisterShortcut();
      this._stopInputWatch();
      return true;
    }
    return false;
  }

  // ---- the takeover HUD -----------------------------------------------------

  /**
   * Dictation state from the composer. `active` true with empty text means the
   * microphone is listening but nothing has been recognised yet. Text, the
   * microphone level and the recognition phase are shown in a click-through
   * strip at the top of the screen while takeover is on.
   */
  setVoiceHud(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const active = Boolean(p.active);
    const text = typeof p.text === 'string' ? p.text.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
    const level = active ? normalizeVoiceLevel(p.level) : 0;
    const phase = normalizeVoicePhase(p.phase, active);
    this.voice = { active, text, level, phase };
    clearTimeout(this.voiceTimer);
    this.voiceTimer = null;
    if (active) {
      // A renderer that goes away mid-dictation must not pin the strip forever.
      this.voiceTimer = setTimeout(() => {
        this.voiceTimer = null;
        if (!this.voice.active) return;
        this.voice = { active: false, text: '', level: 0, phase: 'idle' };
        this._applyHud();
        this._syncInputWatch();
      }, 12000);
      if (this.voiceTimer.unref) this.voiceTimer.unref();
    }
    this._applyHud();
    this._syncInputWatch();
  }

  /**
   * Streaming reply text shown in the HUD while takeover is on. Inactive or
   * empty text hides the reply block without changing the rest of the strip.
   */
  setReplyHud(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const active = Boolean(p.active);
    const text = active ? normalizeReplyText(p.text) : '';
    if (this.reply.active === active && this.reply.text === text) return;
    this.reply = { active, text };
    this._applyHud();
  }

  /** The takeover session: opened, closed, microphone or turn changed. */
  setTakeoverHud(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const active = p.active === true;
    this.takeoverUi = { active, mic: active && TAKEOVER_MIC.has(p.mic) ? p.mic : 'off', turn: active && p.turn === true };
    if (!active) {
      this._closeHudInput();
      this.reply = { active: false, text: '' };
    }
    this._applyHud();
    this._applyControl();
    this._syncInputWatch();
  }

  /** The active mode for the HUD: the real session when known, else the last call. */
  /** The grant in force: the session first, else the latest call's scope. */
  _mode() {
    const snap = this._sessionSnapshot();
    if (snap && (snap.mode === 'window' || snap.mode === 'takeover')) return snap.mode;
    const call = this.tracker.lastCall;
    return call && call.mode === 'takeover' ? 'takeover' : 'window';
  }

  _hudMode() {
    return this._mode();
  }

  _hudLayout() {
    let area = null;
    const call = this.tracker && this.tracker.lastCall;
    const wantDisplay = call && call.display ? String(call.display) : '';
    try {
      const screen = this.e.screen;
      const displays = wantDisplay && typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
      const match = wantDisplay ? displays.find((d) => d && String(d.id) === wantDisplay) : null;
      area = (match || screen.getPrimaryDisplay()).workArea;
    } catch (_) {}
    if (!area) return null;
    const width = Math.min(HUD_WIDTH, Math.max(320, Math.round(area.width - 32)));
    return {
      x: Math.round(area.x + (area.width - width) / 2),
      y: Math.round(area.y),
      width,
      height: HUD_HEIGHT
    };
  }

  _sessionState() {
    const snap = this._sessionSnapshot();
    return snap && typeof snap.state === 'string' ? snap.state : '';
  }

  _hudView() {
    const call = this.tracker.lastCall;
    let action;
    let tone = 'run';
    const shownState = this._shownState();
    if (shownState === 'stopped') {
      action = this.t('已停止');
      tone = 'stop';
    } else if (shownState === 'yielded') {
      action = this._yieldReason() === 'user_input' ? this.t('你已接管键鼠，AI 已让行') : this.t('已让行，等待继续');
      tone = 'yield';
    } else if (!call) {
      action = this.t('准备中');
    } else {
      const verb = this.t(HUD_VERBS[call.tool] || '操作');
      action = call.app ? this.t('正在{0} · {1}', [verb, call.app]) : this.t('正在{0}', [verb]);
      if (!this.tracker.active || this.idle) action = this.t('等待下一步…');
    }
    if (this.notice && shownState === 'running' && this.tracker.active) action = this.notice.hint;
    const ui = this.takeoverUi;
    const resting = ui.active && shownState === 'running' && !this.tracker.active;
    if (resting) {
      if (ui.turn) action = this.t('正在思考…');
      else if (ui.mic === 'on') action = this.t('说出你想做的事');
      else action = this.t(ui.mic === 'blocked' ? '麦克风不可用，可以打字' : '麦克风已关闭，可以打字');
    }
    const voiceActive = Boolean(this.voice.active);
    const voicePhase = voiceActive ? normalizeVoicePhase(this.voice.phase, true) : 'idle';
    const voiceLevel = voiceActive ? normalizeVoiceLevel(this.voice.level) : 0;
    let voiceText = '';
    if (voiceActive) {
      if (voicePhase === 'transcribing') voiceText = this.t('正在识别…');
      else if (this.voice.text) voiceText = this.voice.text;
      else if (voicePhase === 'listening' || voicePhase === 'hearing') voiceText = this.t('正在聆听…');
    }
    const replyActive = Boolean(this.reply && this.reply.active);
    const replyText = replyActive ? this.reply.text : '';
    const modeLabel = shownState === 'stopped'
      ? this.t('AI 已停止接管')
      : shownState === 'yielded' ? this.t('AI 已让行') : this.t(resting && !ui.turn ? '接管模式' : 'AI 正在接管你的电脑');
    const halted = shownState !== 'running';
    const tools = ui.active ? {
      mic: ui.mic,
      typing: this.hudTyping,
      run: halted ? 'resume' : (this.tracker.active || ui.turn ? 'stop' : 'idle'),
      labels: {
        mic: this.t(ui.mic === 'on' ? '关闭麦克风' : '打开麦克风'),
        type: this.t('打字'),
        run: this.t(halted ? '继续' : '停止'),
        exit: this.t('退出接管'),
        input: this.t('告诉 AI 要做什么，按回车发送')
      }
    } : null;
    return {
      modeLabel,
      action,
      voiceActive,
      voiceText,
      tone,
      voiceLevel,
      voicePhase,
      replyActive,
      replyText,
      // The ring turns while the agent acts and rests while it thinks; a new
      // `beat` (one per call) lets the orb answer each action, even a repeated one.
      busy: shownState === 'running' && Boolean(call) && this.tracker.active && !this.idle,
      beat: call ? call.id : '',
      tools
    };
  }

  _ensureHudSafely() {
    try {
      return this._ensureHud();
    } catch (err) {
      console.error('[screen-indicator] takeover hud:', err.message);
      this.hud = null;
      return null;
    }
  }

  _ensureHud() {
    const { BrowserWindow } = this.e;
    if (!BrowserWindow) return null;
    if (this.hud && !this.hud.isDestroyed()) return this.hud;
    const bounds = this._hudLayout() || { x: 0, y: 0, width: HUD_WIDTH, height: HUD_HEIGHT };
    const win = new BrowserWindow({
      ...bounds,
      show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
      focusable: false, skipTaskbar: true, resizable: false, movable: false, minimizable: false,
      maximizable: false, fullscreenable: false, roundedCorners: false,
      acceptFirstMouse: true,
      type: process.platform === 'darwin' ? 'panel' : undefined,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
    });
    if (typeof win.setIgnoreMouseEvents === 'function') win.setIgnoreMouseEvents(true);
    this.hudHot = false;
    this.hudTools = null;
    // Same channel as the control bar: a title change, no preload, no IPC.
    win.on('page-title-updated', (_ev, title) => { if (this.hud === win) this._onHudTitle(title); });
    win.on('blur', () => { if (this.hud === win) this._closeHudInput(); });
    if (typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver');
    if (typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
    }
    win.webContents.once('did-finish-load', () => {
      if (this.hud !== win) return;
      this.hudLoaded = true;
      this._paintPalette(win);
      this._applyHud();
    });
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(HUD_HTML)}`);
    this.hud = win;
    this.hudLoaded = false;
    this.hudProtected = false;
    this.hudBounds = '';
    this.hudScript = '';
    return win;
  }

  // ---- the HUD's buttons ----------------------------------------------------

  _onHudTitle(title) {
    const m = /^cocode-hud:([a-z]+):([^:]*):/.exec(String(title || ''));
    if (!m) return;
    const [, action, data] = m;
    if (action === 'tools') {
      const [x, y, width, height] = data.split(',').map(Number);
      this.hudTools = [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? { x, y, width, height } : null;
      this._trackHudPointer();
      return;
    }
    if (!this.takeoverUi.active) return;
    if (action === 'stop') {
      if (this._shownState() !== 'stopped') this.stopScreen('stopped_by_user');
    } else if (action === 'resume') this._resumePressed();
    else if (action === 'type') { if (this.hudTyping) this._closeHudInput(); else this._openHudInput(); }
    else if (action === 'close') this._closeHudInput();
    else if (action === 'send') void this._sendHudText();
    else if (action === 'mic' || action === 'exit') this.send('screen:takeover-action', { action });
  }

  async _sendHudText() {
    const win = this.hud;
    if (!win || win.isDestroyed()) return;
    let text = '';
    try { text = await win.webContents.executeJavaScript('window.hudTakeText?window.hudTakeText():""'); } catch (_) {}
    // The keyboard goes back first: the agent types into whatever has it.
    this._closeHudInput();
    text = typeof text === 'string' ? text.trim().slice(0, 4000) : '';
    if (text) this.send('screen:takeover-action', { action: 'send', text });
  }

  _openHudInput() {
    const win = this.hud;
    if (!win || win.isDestroyed() || this.hudTyping) return;
    this.hudTyping = true;
    // A panel on macOS takes the keyboard without bringing CoCode forward.
    if (typeof win.setFocusable === 'function') win.setFocusable(true);
    this._setHudHot(true);
    if (typeof win.focus === 'function') win.focus();
    this._applyHud();
  }

  _closeHudInput() {
    if (!this.hudTyping) return;
    this.hudTyping = false;
    const win = this.hud;
    if (win && !win.isDestroyed()) {
      if (typeof win.setFocusable === 'function') win.setFocusable(false);
      if (win.isVisible()) {
        // Only leaving the screen makes a panel give up the keyboard; both
        // happen in one step, so nothing is seen of it.
        win.hide();
        win.showInactive();
      }
    }
    this._applyHud();
    this._trackHudPointer();
  }

  _setHudHot(hot) {
    if (hot === this.hudHot) return;
    this.hudHot = hot;
    const win = this.hud;
    if (win && !win.isDestroyed() && typeof win.setIgnoreMouseEvents === 'function') win.setIgnoreMouseEvents(!hot);
  }

  /** An action that moves the pointer or presses keys is being carried out. */
  _agentActing() {
    if (this._shownState() !== 'running') return false;
    const call = this.tracker.lastCall;
    if (!call || LOOK_TOOLS.has(call.tool)) return false;
    for (const t of this.tracker.threads.values()) if (t.inflight.size) return true;
    return false;
  }

  /**
   * The HUD lets every click through except on its buttons. It is hidden from
   * the agent's screenshots, so the agent cannot know it is there: while it
   * drives the pointer the buttons let clicks through as well.
   */
  _trackHudPointer() {
    const win = this.hud;
    const wanted = Boolean(this.takeoverUi.active && win && !win.isDestroyed() && win.isVisible());
    if (!wanted) {
      clearInterval(this.hudPointerTimer);
      this.hudPointerTimer = null;
      this._setHudHot(false);
      return;
    }
    if (!this.hudPointerTimer) {
      this.hudPointerTimer = setInterval(() => this._trackHudPointer(), HUD_POINTER_MS);
      if (this.hudPointerTimer.unref) this.hudPointerTimer.unref();
    }
    const tools = this.hudTools;
    const frame = this.hudFrame;
    let point = null;
    try { point = this.e.screen.getCursorScreenPoint(); } catch (_) {}
    const inside = Boolean(tools && frame && point
      && point.x >= frame.x + tools.x && point.x < frame.x + tools.x + tools.width
      && point.y >= frame.y + tools.y && point.y < frame.y + tools.y + tools.height);
    this._setHudHot(inside && !this._agentActing());
  }

  _hudLater(fn, ms) {
    clearTimeout(this.hudTimer);
    this.hudTimer = setTimeout(() => { this.hudTimer = null; fn(); }, ms);
    if (this.hudTimer.unref) this.hudTimer.unref();
  }

  /** Let the pill fold back into its orb, then take the window away. */
  _retireHud(linger = 0) {
    const win = this.hud;
    if (!win || win.isDestroyed() || !win.isVisible() || this.hudLeaving) return;
    if (linger) {
      if (!this.hudTimer) this._hudLater(() => this._retireHud(), linger);
      return;
    }
    this._foldHud();
    this._hudLater(() => this._hideHud(), HUD_LEAVE_MS);
  }

  _foldHud() {
    this.hudLeaving = true;
    this.hudScript = '';
    if (this.hudLoaded) this.hud.webContents.executeJavaScript('if(window.hudLeave)window.hudLeave()').catch(() => {});
  }

  /** Off the screen at once; the page folds too, so nothing keeps moving in a hidden window. */
  _hideHud() {
    const win = this.hud;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    if (!this.hudLeaving) this._foldHud();
    this.hudTyping = false;
    win.hide();
    this._trackHudPointer();
    this._hudLater(() => this._destroyHud(), HUD_KEEP_MS);
  }

  _destroyHud() {
    clearInterval(this.hudPointerTimer);
    this.hudPointerTimer = null;
    this.hudTools = null;
    this.hudHot = false;
    this.hudTyping = false;
    clearTimeout(this.hudTimer);
    this.hudTimer = null;
    const win = this.hud;
    this.hud = null;
    this.hudLoaded = false;
    this.hudLeaving = false;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch (_) {}
    }
  }

  /** Show/update the top strip while takeover is operating (or dictating). */
  _applyHud() {
    const takeover = this._hudMode() === 'takeover';
    const want = takeover && (this.tracker.active || Boolean(this.voice.active) || this.takeoverUi.active);
    if (this.fullscreen) {
      this._hideHud();
      return;
    }
    if (!want) {
      this._retireHud(takeover ? HUD_LINGER_MS : 0);
      return;
    }
    const win = this._ensureHudSafely();
    if (!win) return;
    clearTimeout(this.hudTimer);
    this.hudTimer = null;
    this.hudLeaving = false;
    const bounds = this._hudLayout();
    if (bounds) {
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key !== this.hudBounds) {
        this.hudBounds = key;
        this.hudFrame = bounds;
        try { win.setBounds(bounds); } catch (_) {}
      }
    }
    if (!win.isVisible()) win.showInactive();
    if (this.takeoverUi.active && !this.hudPointerTimer) this._trackHudPointer();
    if (!this.hudProtected) {
      this.hudProtected = true;
      this._protect(win);
    }
    if (!this.hudLoaded) return;
    const script = `if(window.setHud)window.setHud(${JSON.stringify(this._hudView())})`;
    // Several callers redraw after one event; the page only needs what changed.
    if (script === this.hudScript) return;
    this.hudScript = script;
    win.webContents.executeJavaScript(script).catch(() => {});
  }


  _clearNotice() {
    this.notice = null;
    this._applyControl();
    this._applyHud();
    const glowUp = this.tracker.active && this.mode.glow && !this.escaped;
    if (!(this.holdEsc && glowUp)) this._unregisterShortcut();
    this._applyAll();
    this._maybeRetire();
  }

  /// Drop the global Escape shortcut for a moment so the app the AI is
  /// driving receives the key, then arm it again while the run still wants it.
  _bypassEscOnce() {
    if (!this.shortcutOn) return;
    this._unregisterShortcut();
    clearTimeout(this.escBypassTimer);
    this.escBypassTimer = setTimeout(() => {
      if (this.notice && this.holdEsc && !this.escaped) this._registerShortcut();
    }, 700);
  }

  _watchEscBypass() {
    if (this.escBypassWatched || !this.escBypassFile) return;
    const fs = require('fs');
    this.escBypassWatched = true;
    try {
      fs.watchFile(this.escBypassFile, { interval: 80 }, (cur) => {
        if (!cur || !cur.mtimeMs || Date.now() - cur.mtimeMs > 2000) return;
        this._bypassEscOnce();
      });
    } catch (_) {
      this.escBypassWatched = false;
    }
  }

  _registerShortcut() {
    // After an explicit stop the key belongs to the user until they continue.
    if (this._shownState() === 'stopped') return;
    this._watchEscBypass();
    const gs = this.e.globalShortcut;
    if (!gs || this.shortcutOn) return;
    try {
      this.shortcutOn = Boolean(gs.register('Escape', () => this._onEsc()));
    } catch (_) {
      this.shortcutOn = false;
    }
  }

  _unregisterShortcut() {
    const gs = this.e.globalShortcut;
    if (!gs || !this.shortcutOn) return;
    this.shortcutOn = false;
    try { gs.unregister('Escape'); } catch (_) {}
  }

  // ---- the windows ----------------------------------------------------------

  _glow(on) {
    if (on) {
      // One clock for every window: the strip and the main window draw the same
      // frame, so their colours line up across the seam where they meet. A light
      // that is still fading out keeps its clock and simply comes back; one that
      // had gone out starts afresh, with an in-breath as it fades in.
      const now = Date.now();
      if (!this.glowOn && (!this.glowClock || now - this.glowOffAt > GLOW_FADE_MS)) {
        this.glowClock = GlowMotion.begin(now, this.idle);
      }
      this.glowOn = true;
      clearTimeout(this.hideTimer);
      clearTimeout(this.destroyTimer);
      this._ensureWindowsSafely();
    } else {
      this._lightOut();
      this.glowClock = null;
    }
    this._applyAll();
  }

  _lightOut() {
    if (this.glowOn) this.glowOffAt = Date.now();
    this.glowOn = false;
  }

  /** Create or resize one window per display; if that is impossible, fall back to the preview. */
  _ensureWindowsSafely() {
    clearTimeout(this.hideTimer);
    clearTimeout(this.destroyTimer);
    try {
      this._ensureWindows();
    } catch (err) {
      // No usable overlay on this desktop: say so, and let the preview take over.
      console.error('[screen-indicator] glow unavailable:', err.message);
      this.supported = false;
      this._destroyGlow();
      this.glowOn = false;
      this.notice = null;
      this._clearTimers();
      this.esc.stop();
      this._unregisterShortcut();
      this.mode = { glow: false, pip: true };
      this._stopFullscreenWatch();
      this._startFrames();
      // The bar is its own window, so the stop is still there without the glow.
      this._ensureControlSafely();
      this._applyControl();
    }
  }

  _ensureWindows() {
    const { screen } = this.e;
    const displays = screen.getAllDisplays();
    const live = new Set(displays.map((d) => d.id));
    for (const [id, entry] of this.glowWindows) {
      if (!live.has(id)) {
        for (const win of [entry.main, entry.bar]) {
          if (!win) continue;
          try { win.destroy(); } catch (_) {}
        }
        this.glowWindows.delete(id);
      }
    }
    for (const d of displays) {
      let entry = this.glowWindows.get(d.id);
      if (!entry || !entry.main || entry.main.isDestroyed()) {
        if (entry && entry.bar && !entry.bar.isDestroyed()) {
          try { entry.bar.destroy(); } catch (_) {}
        }
        entry = this._createGlow(d);
        this.glowWindows.set(d.id, entry);
        continue;
      }
      entry.main.setBounds(d.bounds);
      const barBounds = this._barBounds(d);
      if (barBounds) {
        if (!entry.bar || entry.bar.isDestroyed()) entry.bar = this._createBar(d, barBounds);
        else {
          entry.bar.__menu = Math.max(0, Math.round(barBounds.height - GLOW_EDGE));
          entry.bar.__screenH = Math.max(0, Math.round(d.bounds.height));
          entry.bar.setBounds(barBounds);
        }
      } else if (entry.bar) {
        if (!entry.bar.isDestroyed()) entry.bar.destroy();
        entry.bar = null;
      }
    }
    if (!this.displayEvents) {
      this.displayEvents = true;
      for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, this._onDisplays);
    }
  }

  /**
   * The strip that carries the light across the macOS menu bar.
   *
   * A full-screen window cannot do this: at `screen-saver` level a
   * content-protected window also hides the menu bar from screenshots, which is
   * the black band this used to show. The strip is a second, small window at
   * `status` level — above the menu bar, below menus and notifications — and it
   * draws only the top edge. It is deliberately not content-protected so the
   * menu bar survives screen recordings; the model's per-window captures never
   * include it anyway.
   */
  _barBounds(display) {
    if (process.platform !== 'darwin') return null;
    const top = display.bounds.y;
    const workTop = display.workArea ? display.workArea.y : top;
    const menu = Math.max(0, Math.round(workTop - top));
    if (!menu) return null;
    return { x: display.bounds.x, y: top, width: display.bounds.width, height: menu + GLOW_EDGE };
  }

  _createBar(display, bounds) {
    const { BrowserWindow } = this.e;
    const win = new BrowserWindow({
      x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
      show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
      focusable: false, skipTaskbar: true, resizable: false, movable: false, minimizable: false,
      maximizable: false, fullscreenable: false, roundedCorners: false, enableLargerThanScreen: true,
      type: 'panel',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: true }
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'status');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
    // Height of the menu bar on this display; the page clips its side strips to it.
    win.__menu = Math.max(0, Math.round(bounds.height - GLOW_EDGE));
    // The side strips are drawn at the full display height so their colours line
    // up with the main window's strips at the seam under the menu bar.
    win.__screenH = Math.max(0, Math.round(display.bounds.height));
    win.webContents.once('did-finish-load', () => {
      this.loaded.add(win);
      this._apply(win, { bar: true });
    });
    win.loadFile(GLOW_FILE);
    win.setBounds(bounds);
    return win;
  }

  _createGlow(display) {
    const { BrowserWindow } = this.e;
    // The full display, so the light also reaches the screen edges. On macOS the
    // window stays at `floating`: it sits above every app window but below the
    // menu bar, which is drawn by the separate strip from _barBounds().
    const b = display.bounds;
    const win = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
      focusable: false, skipTaskbar: true, resizable: false, movable: false, minimizable: false,
      maximizable: false, fullscreenable: false, roundedCorners: false, enableLargerThanScreen: true,
      // A non-activating panel on macOS: showing it must never pull CoCode forward.
      type: process.platform === 'darwin' ? 'panel' : undefined,
      // Throttle while the window is hidden or covered: a full-screen video or
      // another opaque window should not have to share the GPU with a light
      // nobody can see.
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: true }
    });
    win.setIgnoreMouseEvents(true);
    // Above ordinary windows, below the system UI. 'screen-saver' also covered the
    // menu bar on macOS, which is what made the light spill into it.
    win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver');
    // Follow the user across desktops, but stay out of full-screen spaces: a
    // full-screen video or presentation must never have the light over it, and
    // the extra compositing would compete with video playback. The preview and
    // the notice still explain what happens when the user comes back.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
    // Hiding it from screenshots happens in _protect(), once the window is shown.
    // A window still loading cannot be told anything yet; once the page is up it
    // catches up to whatever the state is by then.
    win.webContents.once('did-finish-load', () => {
      this.loaded.add(win);
      this._apply(win, { suppressTop: Boolean(this._barBounds(display)) });
    });
    win.loadFile(GLOW_FILE);
    win.setBounds(b);
    const barBounds = this._barBounds(display);
    return { main: win, bar: barBounds ? this._createBar(display, barBounds) : null };
  }

  /**
   * Keep the light out of screenshots and recordings, so the model never sees the
   * glow it is standing in. This must happen once the window is on screen:
   * measured on Windows 11, asking before the first show is silently ignored
   * (display affinity stays 0), asking after it sticks (0x11, exclude from
   * capture). The second call covers a window that was not ready on the first.
   * (COCODE_GLOW_CAPTURABLE=1 lets a developer photograph the glow.)
   */
  _protect(win) {
    if (process.env.COCODE_GLOW_CAPTURABLE === '1') return;
    win.setContentProtection(true);
    const again = setTimeout(() => { if (!win.isDestroyed()) win.setContentProtection(true); }, 400);
    if (again.unref) again.unref();
  }

  _applyAll() {
    for (const entry of this.glowWindows.values()) {
      const bar = Boolean(entry.bar && !entry.bar.isDestroyed());
      this._apply(entry.main, { suppressTop: bar });
      if (bar) this._apply(entry.bar, { bar: true });
    }
  }

  /** Bring one window's page in line with the current state. */
  _apply(win, opts = {}) {
    if (!win || win.isDestroyed() || !this.loaded.has(win)) return;
    const shown = (this.glowOn || Boolean(this.notice)) && !this.fullscreen;
    if (shown) {
      if (!win.isVisible()) win.showInactive();
      if (!opts.bar) this._protect(win);
    } else if (win.isVisible()) {
      // Let the page's own 700ms fade-out play; _maybeRetire hides the window
      // right after it. A full-screen app (or a window with nothing to fade)
      // still goes away at once.
      const fading = !this.fullscreen && this.glowOffAt > 0 && Date.now() - this.glowOffAt < GLOW_FADE_MS;
      if (!fading) win.hide();
    }
    const sc = (this.getSettings() || {}).screenControl || {};
    const style = sc.glowStyle === 'orange' ? 'orange' : 'rainbow';
    // The page matches these two by presence, so clearing one with an empty
    // dataset value would hide the edges it is not supposed to touch. Remove
    // the attribute when it does not apply.
    const menu = opts.bar ? Math.max(0, Math.round(Number(win.__menu) || 34)) : 0;
    const screenH = opts.bar ? Math.max(0, Math.round(Number(win.__screenH) || 0)) : 0;
    const role = opts.bar
      ? `h.dataset.topbar='1';delete h.dataset.suppressTop;h.style.setProperty('--menu','${menu}px');${screenH ? `h.style.setProperty('--screen-h','${screenH}px');` : ''}`
      : `${opts.suppressTop ? "h.dataset.suppressTop='1';" : 'delete h.dataset.suppressTop;'}delete h.dataset.topbar;`;
    // Every window gets the same clock and draws its frames from it (glow.js),
    // so sending it again — the notice clearing, the model pausing — never
    // moves the light. Only numbers and booleans: safe to inline as JSON.
    const motion = `if(window.setGlowClock)window.setGlowClock(${JSON.stringify(this.glowClock)});`;
    win.webContents.executeJavaScript(`(function(){var h=document.documentElement;${role}if(window.updateGlowFade)window.updateGlowFade();h.dataset.style='${style}';h.classList.toggle('on',${this.glowOn});h.classList.toggle('calm',${this.fullscreen});h.classList.toggle('idle',${Boolean(this.glowOn && this.idle)});${motion}})()`).catch(() => {});
  }

  /** Nothing to show any more: fade out, take the windows off screen, free them later. */
  _maybeRetire() {
    if (this.glowOn || this.notice) return;
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (this.glowOn || this.notice) return;
      for (const entry of this.glowWindows.values()) {
        for (const win of [entry.main, entry.bar]) if (win && !win.isDestroyed()) win.hide();
      }
    }, GLOW_FADE_MS);
    if (this.hideTimer.unref) this.hideTimer.unref();
    clearTimeout(this.destroyTimer);
    this.destroyTimer = setTimeout(() => { if (!this.glowOn && !this.notice) this._destroyGlow(); }, GLOW_KEEP_MS);
    if (this.destroyTimer.unref) this.destroyTimer.unref();
  }

  _endGlow() {
    this._lightOut();
    this.notice = null;
    this._applyAll();
    this._maybeRetire();
  }

  _destroyGlow() {
    clearTimeout(this.hideTimer);
    clearTimeout(this.destroyTimer);
    for (const entry of this.glowWindows.values()) {
      for (const win of [entry.main, entry.bar]) {
        if (!win) continue;
        try { win.destroy(); } catch (_) {}
      }
    }
    this.glowWindows.clear();
    this.glowOn = false;
    if (this.displayEvents) {
      this.displayEvents = false;
      for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) this.e.screen.removeListener(ev, this._onDisplays);
    }
  }

  // ---- preview frames -----------------------------------------------------
  //
  // The MCP relay (mcp-image-relay.cjs) is the only place that sees the driver's
  // screenshots on every engine, so it drops the latest one into PIP_DIR — but
  // only while this flag file exists, so no screenshot is written to disk unless
  // a preview is actually on screen. Everything is deleted when the work ends.

  /**
   * The preview is its own floating panel, not a corner of the chat window:
   * while the agent drives another app the user is usually looking at that
   * app, and a preview inside CoCode would be behind it.
   */
  _ensurePipWindow() {
    const { BrowserWindow } = this.e;
    if (!BrowserWindow) return null;
    if (this.pipWindow && !this.pipWindow.isDestroyed()) return this.pipWindow;
    let area = { x: 0, y: 0, width: 1470, height: 900 };
    try {
      area = this.e.screen.getPrimaryDisplay().workArea;
    } catch (_) {}
    const width = 432;
    const height = 288;
    // A desktop that cannot give us the glow may not give us this either; the
    // run goes on with the screenshots in the chat window.
    let win;
    try {
      win = new BrowserWindow({
        x: Math.round(area.x + area.width - width - 24),
        y: Math.round(area.y + area.height - height - 24),
        width, height,
        show: false, frame: false, transparent: true, backgroundColor: '#00000000',
        hasShadow: true, focusable: false, skipTaskbar: true, resizable: true,
        maximizable: false, fullscreenable: false, roundedCorners: true,
        type: process.platform === 'darwin' ? 'panel' : undefined,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
      });
    } catch (err) {
      console.error('[screen-indicator] preview:', err.message);
      return null;
    }
    win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PIP_HTML)}`);
    this.pipWindow = win;
    return win;
  }

  _showPip() {
    const win = this._ensurePipWindow();
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible()) win.showInactive();
  }

  _hidePip() {
    const win = this.pipWindow;
    if (win && !win.isDestroyed() && win.isVisible()) win.hide();
  }

  _sendPipFrame(payload) {
    const win = this.pipWindow;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    const label = [payload.app, payload.title].filter(Boolean).join(' · ');
    const script = `window.setFrame(${JSON.stringify(payload.url || '')}, ${JSON.stringify(label)})`;
    win.webContents.executeJavaScript(script, true).catch(() => {});
  }

  _startFrames() {
    if (this.previewHidden) return;
    this._showPip();
    this._resolveSource();
    try {
      fs.mkdirSync(PIP_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(PIP_FLAG, String(Date.now()));
    } catch (err) {
      console.error('[screen-indicator] preview dir:', err.message);
      return;
    }
    this.lastSeq = 0;
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(PIP_DIR, { persistent: false }, () => this._readFrame());
    } catch (err) {
      console.error('[screen-indicator] watch:', err.message);
    }
  }

  _stopFrames({ keepTarget = false } = {}) {
    this._hidePip();
    this._dropSource();
    if (!keepTarget) this.target = null;
    if (this.watcher) {
      try { this.watcher.close(); } catch (_) {}
      this.watcher = null;
    }
    clearTimeout(this._frameTimer);
    try { fs.rmSync(PIP_DIR, { recursive: true, force: true }); } catch (_) {}
  }

  _readFrame() {
    if (this.previewHidden || !this.watcher) return;
    clearTimeout(this._frameTimer);
    this._frameTimer = setTimeout(() => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(PIP_DIR, 'latest.json'), 'utf-8'));
        if (!meta || meta.seq <= this.lastSeq) return;
        const file = path.join(PIP_DIR, path.basename(String(meta.file)));
        let img = this.e.nativeImage.createFromPath(file);
        const size = img.isEmpty() ? { width: 0, height: 0 } : img.getSize();
        // An empty or tiny picture is a half-drawn window, not something to show.
        if (size.width < 16 || size.height < 16) return;
        this.lastSeq = meta.seq;
        if (size.width > 560) img = img.resize({ width: 560, quality: 'good' });
        const payload = {
          seq: meta.seq,
          app: meta.app || '',
          title: meta.title || '',
          at: meta.at,
          // The size the agent's coordinates refer to, for marking where it points.
          width: Number(meta.width) || size.width,
          height: Number(meta.height) || size.height,
          url: `data:image/jpeg;base64,${img.toJPEG(72).toString('base64')}`
        };
        this.send('screen:frame', payload);
        this._sendPipFrame(payload);
      } catch (_) {
        // The relay was mid-write; the next change will carry the frame.
      }
    }, 80);
  }

  dispose() {
    this._clearTimers();
    this._stopInputWatch();
    this._hideControl({ now: true });
    voiceHudListeners.delete(this._onVoiceHud);
    replyHudListeners.delete(this._onReplyHud);
    takeoverHudListeners.delete(this._onTakeoverHud);
    indicatorInstances.delete(this);
    clearTimeout(this.voiceTimer);
    this.voiceTimer = null;
    this.voice = { active: false, text: '', level: 0, phase: 'idle' };
    this.reply = { active: false, text: '' };
    this._destroyHud();
    if (this.guideWatched) {
      try { fs.unwatchFile(this.guideFile); } catch (_) {}
      this.guideWatched = false;
    }
    if (this.yieldWatched) {
      try { if (this.yieldWatcher) this.yieldWatcher.close(); } catch (_) {}
      try { fs.unwatchFile(this.yieldFile); } catch (_) {}
      this.yieldWatcher = null;
      this.yieldWatched = false;
      this.yieldFallbackWatched = false;
    }
    const guideLayer = this.guide;
    this.clearGuide();
    if (guideLayer && typeof guideLayer.dispose === 'function') {
      try { guideLayer.dispose(); } catch (_) {}
    }
    this.guide = null;
    this.esc.stop();
    this._unregisterShortcut();
    this._stopFullscreenWatch();
    this.tracker.dispose();
    this._destroyGlow();
    this._stopFrames();
    const control = this.control;
    this.control = null;
    if (control && !control.isDestroyed()) {
      try { control.destroy(); } catch (_) {}
    }
  }
}

module.exports = { ActivityTracker, ScreenIndicator, resolveIndicator, glowSupported, isScreenCall, screenTarget, isScreenServer, reportVoiceHud, reportReplyHud, reportTakeoverHud, refreshScreenIndicator, HUD_HTML, HUD_VERBS, PIP_DIR, PIP_FLAG, QUIET_TOOLS, isScreenCommand, SERVER, NOTICE_QUIET_MS, NOTICE_MS };

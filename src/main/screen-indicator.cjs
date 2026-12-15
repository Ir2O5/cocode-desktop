'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('./paths.cjs');
const { EscWatcher } = require('./esc-watch.cjs');
const { FullscreenWatcher } = require('./fullscreen-watch.cjs');
const GlowMotion = require('../shared/glow-motion.js');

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

const SERVER = 'cua-driver';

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

const PIP_DIR = path.join(process.env.CODEX_AGENT_HOME || CONFIG_DIR, 'screen-pip');
const PIP_FLAG = path.join(PIP_DIR, '.enabled');

// The same server reaches us under two spellings: codex reports our config name
// `cua-driver`, while the Claude engines build the item from the tool name
// (`mcp__cua_driver__click`), which cannot contain a hyphen. Compare loosely so
// neither engine can silently lose the light.
const isScreenServer = (name) => typeof name === 'string' && name.replace(/_/g, '-') === SERVER;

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
  if (!text.includes('cua-driver')) return false;
  const words = argv ? command.map(String) : shellWords(text);
  // `sh -c "cua-driver click ..."` passes its script as one quoted word, so the
  // driver is inside an argument rather than a word of its own. Read the script
  // as a command line again.
  if (depth < 3) {
    const c = words.findIndex((w) => /^-[A-Za-z]*c$/.test(w));
    if (c >= 0 && words[c + 1] && isScreenCommand(words[c + 1], depth + 1)) return true;
  }
  for (let i = 0; i < words.length; i++) {
    if (baseName(words[i]) !== 'cua-driver') continue;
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
  const app = String(args.app_name || args.app || args.name || '').slice(0, 120);
  if (!(windowId > 0) && !app) return null;
  return { windowId: windowId > 0 ? Math.trunc(windowId) : null, pid: pid > 0 ? Math.trunc(pid) : null, app };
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

// The heads-up that comes before the glow: the notice appears first, the glow
// follows a moment later, and Esc at any point (during the notice for certain,
// afterwards wherever Esc can be watched without being taken) drops the glow and
// shows the picture-in-picture instead. It is not repeated for a run that starts
// soon after the last one ended.
const NOTICE_LEAD_MS = 1500;
const NOTICE_MS = 5000;
const NOTICE_CONFIRM_MS = 1800;
const NOTICE_QUIET_MS = 5 * 60 * 1000;

/** The Electron side: glow windows, the notice, Esc, the preview feed and the renderer events. */
class ScreenIndicator {
  /**
   * @param {{
   *   electron: { screen, BrowserWindow, nativeImage, globalShortcut? },
   *   getSettings: () => object,
   *   send: (channel: string, payload: object) => void,
   *   supported?: boolean, t?: (s: string) => string, now?: () => number,
   *   createEscWatcher?: (onEsc: () => void) => { start(): boolean, stop(): void, supported: boolean },
   *   createFullscreenWatcher?: (opts: object) => { start(): boolean, stop(): void }
   * }} deps
   */
  constructor({ electron, getSettings, send, supported = glowSupported(), t = (s) => s, now = Date.now, createEscWatcher, createFullscreenWatcher, holdEsc = process.platform === 'darwin' }) {
    this.e = electron;
    // macOS: reading the key state of other apps needs Input Monitoring, which
    // the app does not have, so the quiet watcher never saw Esc and the promise
    // on screen ("Esc drops the glow") did not hold after the notice. There Esc
    // is held as a shortcut for as long as the glow is up and released by the
    // first press: one Esc while the light is visible ends the light.
    this.holdEsc = holdEsc;
    this.getSettings = getSettings;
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
    this.notice = null; // { title, hint } while the heads-up is on screen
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
    this.mode = { glow: false, pip: false };
    this.target = null; // { windowId, pid, app } the agent last acted on
    this.sourceId = null; // the capture source the preview plays
    this.previewHidden = false;
    this.esc = (createEscWatcher || ((onEsc) => new EscWatcher({ onEsc })))(() => this._onEsc());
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

  /** Is `win` one of the light windows? (They must not count as "the app has a window".) */
  owns(win) {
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
      this.mode = resolveIndicator(this.getSettings(), this.supported);
      if (this.mode.pip) this._startFrames();
      if (this.mode.glow) {
        this._startFullscreenWatch();
        this._beginGlow();
      }
    } else {
      this.lastEnd = this.now();
      this._setIdle(false);
      this._clearTimers();
      this.esc.stop();
      this._unregisterShortcut();
      this._stopFullscreenWatch();
      this._endGlow();
      this._stopFrames();
    }
    this._emit(true);
  }

  /**
   * The model is thinking between two actions: the colours glide to a stop and
   * the breath slows down; the next action eases them back.
   */
  _onIdle(idle) {
    if (idle === this.idle) return;
    this._setIdle(idle);
    if (this.tracker.active && this.mode.glow) this._applyAll();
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
    this.leadTimer = null;
    this.noticeTimer = null;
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
    this.notice = { title: this.t('AI 即将操作你的屏幕'), hint: this.t('按 Esc 退出光晕，改用 CoCode 画中画') };
    // For these few seconds Esc is also registered as a shortcut, so the promise
    // on screen holds even where it cannot be watched. It is released as soon as
    // the notice goes, so other programs get their Esc back.
    this._registerShortcut();
    this._ensureWindowsSafely();
    this._applyAll();
    this.leadTimer = setTimeout(() => { if (!this.escaped && this.tracker.active) this._glow(true); }, NOTICE_LEAD_MS);
    this.noticeTimer = setTimeout(() => this._clearNotice(), NOTICE_MS);
  }

  _onEsc() {
    if (!this.tracker.active || this.escaped || !this.mode.glow) return;
    this.escaped = true;
    this._clearTimers();
    this.esc.stop();
    this._unregisterShortcut();
    this._lightOut();
    this.mode = { glow: false, pip: true };
    this._stopFullscreenWatch();
    this._startFrames();
    // Say what happened, briefly, then leave the user alone.
    this.notice = { title: this.t('已改用画中画'), hint: this.t('光晕已关闭，不影响你的操作'), confirm: true };
    this._ensureWindowsSafely();
    this._applyAll();
    this.noticeTimer = setTimeout(() => this._clearNotice(), NOTICE_CONFIRM_MS);
    this._emit(true);
  }

  _clearNotice() {
    this.notice = null;
    const glowUp = this.tracker.active && this.mode.glow && !this.escaped;
    if (!(this.holdEsc && glowUp)) this._unregisterShortcut();
    this._applyAll();
    this._maybeRetire();
  }

  _registerShortcut() {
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

  _primaryId() {
    try {
      const p = this.e.screen.getPrimaryDisplay && this.e.screen.getPrimaryDisplay();
      if (p) return p.id;
    } catch (_) {}
    const first = this.glowWindows.keys().next();
    return first.done ? null : first.value;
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
      this._apply(win, display.id, null, { bar: true });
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
      const primary = this.e.screen.getPrimaryDisplay ? this.e.screen.getPrimaryDisplay().id : display.id;
      this._apply(win, display.id, primary, { suppressTop: Boolean(this._barBounds(display)) });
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
    const primary = this._primaryId();
    for (const [id, entry] of this.glowWindows) {
      const bar = Boolean(entry.bar && !entry.bar.isDestroyed());
      this._apply(entry.main, id, primary, { suppressTop: bar });
      if (bar) this._apply(entry.bar, id, null, { bar: true });
    }
  }

  /** Bring one window's page in line with the current state (light, notice). */
  _apply(win, id, primary = this._primaryId(), opts = {}) {
    if (!win || win.isDestroyed() || !this.loaded.has(win)) return;
    const shown = (this.glowOn || Boolean(this.notice)) && !this.fullscreen;
    if (shown) {
      if (!win.isVisible()) win.showInactive();
      if (!opts.bar) this._protect(win);
    } else if (win.isVisible()) {
      win.hide();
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
    // The notice lives on the main display only: one message is enough.
    const n = !opts.bar && this.notice && id === primary ? this.notice : null;
    const notice = n
      ? `document.getElementById('nt').textContent=${JSON.stringify(n.title)};document.getElementById('ns').textContent=${JSON.stringify(n.hint)};h.classList.toggle('confirm',${Boolean(n.confirm)});h.classList.add('notice');`
      : "h.classList.remove('notice');";
    // Every window gets the same clock and draws its frames from it (glow.js),
    // so sending it again — the notice clearing, the model pausing — never
    // moves the light. Only numbers and booleans: safe to inline as JSON.
    const motion = `if(window.setGlowClock)window.setGlowClock(${JSON.stringify(this.glowClock)});`;
    win.webContents.executeJavaScript(`(function(){var h=document.documentElement;${role}if(window.updateGlowFade)window.updateGlowFade();h.dataset.style='${style}';h.classList.toggle('on',${this.glowOn});h.classList.toggle('calm',${this.fullscreen});h.classList.toggle('idle',${Boolean(this.glowOn && this.idle)});${notice}${motion}})()`).catch(() => {});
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

  _startFrames() {
    if (this.previewHidden) return;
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
        this.send('screen:frame', {
          seq: meta.seq,
          app: meta.app || '',
          title: meta.title || '',
          at: meta.at,
          // The size the agent's coordinates refer to, for marking where it points.
          width: Number(meta.width) || size.width,
          height: Number(meta.height) || size.height,
          url: `data:image/jpeg;base64,${img.toJPEG(72).toString('base64')}`
        });
      } catch (_) {
        // The relay was mid-write; the next change will carry the frame.
      }
    }, 80);
  }

  dispose() {
    this._clearTimers();
    this.esc.stop();
    this._unregisterShortcut();
    this._stopFullscreenWatch();
    this.tracker.dispose();
    this._destroyGlow();
    this._stopFrames();
  }
}

module.exports = { ActivityTracker, ScreenIndicator, resolveIndicator, glowSupported, isScreenCall, screenTarget, isScreenServer, PIP_DIR, PIP_FLAG, QUIET_TOOLS, isScreenCommand, SERVER, NOTICE_QUIET_MS, NOTICE_LEAD_MS, NOTICE_MS };

'use strict';

/*
 * Tool-level scope gate for Cocode-cua.
 *
 * The composer's 屏幕操作 button has two states: off and window. Takeover is a
 * separate session started from the sidebar; the renderer grants it the same
 * machine-wide authority through the mode file.
 * The model is told about the state through the turn context, but a prompt is
 * not a security boundary: a model that ignores it (or a stale thread) could
 * still call get_desktop_state / desktop-scope clicks. This module is the hard
 * boundary, enforced by mcp-image-relay.cjs for every engine.
 *
 * Only takeover owns the whole screen by default. Window mode keeps the
 * window tools (get_window_state, list_windows, click on a ref, …) and refuses
 * display- or desktop-addressed calls, with one exception: an app that has no
 * usable window (window_gone, ax_tree_empty, background_unavailable,
 * app_unresponsive) opens a short whole-screen fallback for that conversation
 * so the model can see what is in the way. The fallback only reads: whole-
 * screen input would move the user's own pointer and type into their window,
 * and window mode promises to work beside them. mcp-image-relay.cjs owns that switch and passes it in as
 * `desktopFallback`; this module never opens it by itself.
 *
 * The mode is process-wide, not per thread: a relay serves one engine
 * connection that can hold several conversations, and the screen itself is a
 * single shared resource. The renderer writes the active conversation's mode
 * before every turn, so the gate follows whatever the user last authorized.
 */

const MODES = new Set(['off', 'window', 'takeover']);

// Apps the agent must never open by itself, even in takeover. The user can
// still open them; the tool refuses and tells the model to ask.
const SENSITIVE_APP = /1password|keychain|passwords|bank(?:ing)?|wallet|支付宝|微信支付|银行|密码/i;

function sensitiveApp(name, args) {
  if (name !== 'launch_app' && name !== 'bring_to_front') return false;
  const a = args && typeof args === 'object' ? args : {};
  const app = String(a.app || a.name || a.bundle_id || a.app_name || '');
  return SENSITIVE_APP.test(app);
}

// Both a spoken shortcut and a "this window" read need the same unambiguous
// target. Never skip a protected front window to reach the one behind it.
function frontWindow(windows) {
  if (!Array.isArray(windows)) return null;
  const visible = windows.filter((w) => w?.is_on_screen === true && w.kind !== 'window_sharing_indicator');
  if (!visible.length || visible.some((w) => !Number.isSafeInteger(w.z_index))) return null;
  const [top, next] = visible.sort((a, b) => b.z_index - a.z_index);
  if (top.z_index === next?.z_index || top.on_current_space === false || top.is_minimized || top.minimized ||
      !Number.isSafeInteger(top.pid) || top.pid <= 0 || !Number.isSafeInteger(top.window_id) || top.window_id <= 0 ||
      typeof top.app_name !== 'string' || !top.app_name.trim() ||
      /cua driver|cocode|terminal|iterm|终端|powershell|^(?:cmd|pwsh|wezterm|ghostty|alacritty|konsole)(?:\.exe)?$|bitwarden|keepass|lastpass/i.test(top.app_name.trim()) ||
      sensitiveApp('bring_to_front', { app: top.app_name })) return null;
  return top;
}

// Tools whose whole purpose is the desktop rather than one window.
const DESKTOP_TOOLS = new Set(['get_desktop_state']);

// Whole-screen calls that only read: a capture or a geometry query never moves
// the pointer, so they are what the window-mode fallback opens.
const DESKTOP_READ_TOOLS = new Set([
  'get_desktop_state', 'list_displays', 'get_screen_size', 'get_cursor_position'
]);

// Tools that address a display when they carry scope:"desktop" or display_id.
const SCOPED_ACTIONS = new Set([
  'click', 'double_click', 'right_click', 'drag', 'scroll', 'move_cursor',
  'type_text', 'set_value', 'select_text', 'paste', 'press_key', 'hotkey'
]);

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** The tool a run_steps step names, in either supported shape. */
function stepTool(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return '';
  if (typeof step.tool === 'string' && step.tool) return step.tool;
  for (const key of Object.keys(step)) {
    if (key === 'args' || key === 'wait_for' || key === 'expect' || key === 'timeout_ms') continue;
    if (step[key] && typeof step[key] === 'object') return key;
  }
  return '';
}

/** Extract flat steps too, including their app, pid and coordinate fields. */
function stepArgs(step, tool) {
  if (!tool) return {};
  if (step.tool && step.args == null && step.arguments == null) {
    const { tool: _, args, wait_for, expect, timeout_ms, ...flat } = step;
    return flat;
  }
  // Both `{tool:'click', args:{...}}` and `{tool:'click', arguments:{...}}`
  // existed in the wild; shorthand steps carry their args under the tool name.
  const out = { ...objectOrEmpty(step.args), ...objectOrEmpty(step.arguments), ...objectOrEmpty(step[tool]) };
  for (const key of ['scope', 'coordinate_frame', 'display_id', 'capture_id', 'target']) {
    if (step[key] !== undefined && out[key] === undefined) out[key] = step[key];
  }
  return out;
}

function hasDisplay(args) {
  return args.display_id !== undefined && args.display_id !== null && args.display_id !== '';
}

/** Whether a call addresses the desktop or a whole display. */
function isDesktopCall(name, args) {
  if (!name) return false;
  if (DESKTOP_TOOLS.has(name)) return true;
  const a = objectOrEmpty(args);
  if (a.scope === 'desktop' || a.coordinate_frame === 'desktop') return true;
  // The typed target form is normalized to scope:"desktop" by the driver, so
  // it reaches the whole screen just like the flat fields do.
  const target = a.target && typeof a.target === 'object' ? a.target : null;
  if (target) {
    const kind = String(target.kind || '').toLowerCase();
    if (kind === 'desktop' || kind === 'display' || kind === 'screen') return true;
    if (SCOPED_ACTIONS.has(name) && hasDisplay(target)) return true;
  }
  if (SCOPED_ACTIONS.has(name) && hasDisplay(a)) return true;
  if (name === 'run_steps') {
    const steps = Array.isArray(a.steps) ? a.steps : [];
    return steps.some((step) => {
      const tool = stepTool(step);
      if (!tool) return false;
      // The driver rewrites aliases (press/key/type/etc.) after our check.
      // No action in a window batch may target a display under any alias.
      return [step, step.args, step.arguments, step[tool]].some((part) => {
        const args = objectOrEmpty(part);
        return hasDisplay(args) || hasDisplay(objectOrEmpty(args.target)) || isDesktopCall(tool, args);
      });
    });
  }
  return false;
}

function normalizeMode(mode) {
  return MODES.has(mode) ? mode : 'off';
}

// The user pressed Esc twice: stop touching the screen, but keep the
// conversation (and the grant) alive. The model sees this as a normal tool
// error and can explain, ask, or continue with non-screen work.
const PAUSED_MESSAGE = [
  'Blocked by CoCode: the user paused screen control (double Esc).',
  'The conversation is still running and the screen grant is unchanged, but do not call any Cocode-cua tools in this turn.',
  'Tell the user what you were doing and ask how to continue; the next user message resumes screen control.'
].join(' ');

const MESSAGE = [
  'Blocked by CoCode: this conversation has window-level screen control, not takeover.',
  'Work on one window with get_window_state / list_windows and window-scoped actions.',
  'Whole-screen reads (get_desktop_state) open for a few minutes after a window_gone, ax_tree_empty, background_unavailable or app_unresponsive result. Whole-screen clicks and keys never do: they would use the pointer and keyboard the user is working with.',
  'run_script runs in window mode for window-scoped calls only: the driver refuses desktop-scope actions, launch_app and foreground delivery inside a script. If the task really needs the whole machine, ask the user to start 接管模式 from the sidebar.'
].join(' ');

// While the relay's read-only fallback is open after a window-level failure.
const FALLBACK_MESSAGE = [
  'Blocked by CoCode: the whole screen can be read right now (get_desktop_state), but not operated. The user keeps the pointer and keyboard in window mode.',
  'Act inside the window with an element_token, window pixels or set_value. If the app takes no background input at all, ask the user to start 接管模式 from the sidebar.'
].join(' ');

/**
 * @param {string} name  tool name
 * @param {object} args  tools/call arguments
 * @param {string} mode  'off' | 'window' | 'takeover'
 * @param {string} [state] session state ('running' | 'yielded' | 'stopped')
 * @param {{ desktopFallback?: boolean }} [opts] relay-owned whole-screen switch
 * @returns {{ allowed: boolean, reason?: string, message?: string }}
 */
const OFF_MESSAGE = 'Screen control is off for this conversation. Ask the user to switch it on with the 屏幕操作 button; do not retry.';
const STOPPED_MESSAGE = 'The screen task was stopped. The conversation continues; a new user message starts a new screen task. Do not retry the stopped action.';
const YIELDED_MESSAGE = 'The user took over the keyboard or mouse, so your screen control is disconnected. Do not click, type, scroll or otherwise write, and do not retry. Stop and wait: the user reads your reply on the on-screen HUD; their 继续 or a new message reconnects you.';

/** Reads never move the target; writes and screenshots of the desktop do. */
function isReadOnly(name) {
  return name === 'get_window_state' || name === 'verify_state' || name === 'list_windows'
    || name === 'list_apps' || name === 'get_screen_size' || name === 'list_displays'
    || name === 'get_cursor_position' || name === 'get_guide' || name === 'get_accessibility_tree'
    || name === 'check_permissions';
}

function check(name, args, mode, state, opts = {}) {
  if (sensitiveApp(name, args)) {
    return {
      allowed: false,
      reason: 'sensitive_app',
      message: 'Blocked by CoCode: password managers, wallets and banking apps must be opened by the user. Ask them to open it and continue when it is on screen.'
    };
  }
  const m = normalizeMode(mode);
  // Off and stopped are hard stops, not scope narrowing: no screen tool runs.
  if (m === 'off') return { allowed: false, reason: 'off', message: OFF_MESSAGE };
  if (state === 'stopped') return { allowed: false, reason: 'stopped', message: STOPPED_MESSAGE };
  // A takeover hands control back to the person: while yielded only reads are
  // allowed, since a write would land in the middle of their typing. Window-
  // level work runs in the background beside them and only ends on the
  // explicit double-Esc stop, so a stale yielded state must not block it.
  if (state === 'yielded' && m === 'takeover' && !isReadOnly(name)) {
    return { allowed: false, reason: 'yielded', message: YIELDED_MESSAGE };
  }
  if (m === 'takeover') return { allowed: true };
  if (!isDesktopCall(name, args)) return { allowed: true };
  // An app without a usable window: the relay has already seen the failure.
  // Looking at the screen is allowed; operating it is not.
  if (opts && opts.desktopFallback === true) {
    if (DESKTOP_READ_TOOLS.has(name)) return { allowed: true, reason: 'desktop_fallback' };
    return { allowed: false, reason: 'desktop_fallback_read_only', message: FALLBACK_MESSAGE };
  }
  return { allowed: false, reason: 'window_scope', message: MESSAGE };
}

module.exports = { check, isDesktopCall, isReadOnly, normalizeMode, stepTool, stepArgs, sensitiveApp, frontWindow, MESSAGE, FALLBACK_MESSAGE, PAUSED_MESSAGE, OFF_MESSAGE, STOPPED_MESSAGE, YIELDED_MESSAGE, DESKTOP_READ_TOOLS };

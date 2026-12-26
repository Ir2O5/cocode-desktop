'use strict';

/*
 * stdio relay between CoCode's MCP client (codex / Claude / Gemini) and a Cua
 * Driver MCP server.
 *
 * Besides forwarding JSON-RPC lines it:
 *  - enforces COCODE_MCP_ALLOWED_TOOLS for every engine (tools/list + tools/call);
 *  - removes `structuredContent` (and tools' `outputSchema`) when a result carries
 *    an image, so codex falls back to the content list instead of dropping pixels;
 *  - caps screenshot long edges, so that no picture is scaled again on its way
 *    to the model;
 *  - keeps the conversation's screen tools alive when the driver restarts
 *    (mcp/driver-link.cjs);
 *  - injects a stable session label into tools that declare `session`;
 *  - enables the native coloured agent cursor for that session (once).
 *
 *   ELECTRON_RUN_AS_NODE=1 <electron> mcp-image-relay.cjs <command> [args...]
 */

const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const path = require('path');
const screenScope = require('./mcp/screen-scope.cjs');
const screenErrors = require('./mcp/screen-errors.cjs');
const screenApps = require('./screen-apps.cjs');
const { DriverLink } = require('./mcp/driver-link.cjs');

const [command, ...args] = process.argv.slice(2);
// How to run the driver without the resident service (screen-control.cjs).
// Only then does the relay outlive its driver; any other command keeps the
// plain pass-through behavior and ends together with it.
let directArgs = null;
try {
  const parsed = JSON.parse(process.env.COCODE_CUA_DIRECT_ARGS || 'null');
  if (Array.isArray(parsed) && parsed.every((arg) => typeof arg === 'string')) directArgs = parsed;
} catch (_) {}

const SESSION = process.env.COCODE_SCREEN_SESSION || 'cocode';
const CURSOR_THEME = process.env.COCODE_SCREEN_CURSOR_THEME || 'cua.default';
const CURSOR_ENABLED = !['0', 'false', 'off', 'no']
  .includes(String(process.env.COCODE_SCREEN_CURSOR ?? '1').trim().toLowerCase());

// Setting the env var (valid JSON array, including []) turns the whitelist on.
// Leaving it unset keeps the relay's old pass-through behavior for other callers.
let allowedTools = null;
const rawAllowed = process.env.COCODE_MCP_ALLOWED_TOOLS;
if (rawAllowed !== undefined && String(rawAllowed).trim() !== '') {
  try {
    const parsed = JSON.parse(String(rawAllowed));
    if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
    allowedTools = new Set(parsed.filter((name) => typeof name === 'string' && name));
  } catch (err) {
    process.stderr.write(`[cocode-relay] invalid COCODE_MCP_ALLOWED_TOOLS: ${err.message}\n`);
    allowedTools = new Set();
  }
}

let maxImageDimension = 1280;
// The largest long edge that reaches every model as it is. Above it the account
// gateway (account/request-guard.cjs, MAX_EDGE) or the provider shrinks the
// picture after the driver has recorded its scale: the model then names points
// in a picture the driver never sent, and each click lands short of its target.
const MAX_DELIVERED_EDGE = 1568;
// AX trees are the other token sink. 160 nodes is enough for a normal window
// and half the driver's 250 default; the model can raise it explicitly.
let maxElements = 160;
const rawMaxElements = process.env.COCODE_MCP_MAX_ELEMENTS;
if (rawMaxElements !== undefined && String(rawMaxElements).trim() !== '') {
  const parsed = Number(rawMaxElements);
  if (Number.isInteger(parsed) && parsed >= 0) maxElements = parsed;
}
const rawMaxImageDimension = process.env.COCODE_MCP_MAX_IMAGE_DIMENSION;
if (rawMaxImageDimension !== undefined && String(rawMaxImageDimension).trim() !== '') {
  const parsed = Number(rawMaxImageDimension);
  if (Number.isInteger(parsed) && parsed >= 0) maxImageDimension = parsed;
}

function isAllowed(name) {
  if (name === GUIDE_TOOL_NAME) return true;
  return !allowedTools || (typeof name === 'string' && allowedTools.has(name));
}

/*
 * Screen scope. The renderer writes the active conversation's 屏幕操作 mode
 * (off / window / takeover) before each turn; this relay reads it back and
 * refuses desktop-scope calls unless the grant is takeover. A short cache keeps
 * a tool-call burst from hitting the disk every time while still applying a
 * switch within the same turn. No file (older build, manual launch) keeps the
 * old pass-through behavior.
 */
const SCREEN_MODE_FILE = String(process.env.COCODE_SCREEN_MODE_FILE || '').trim();
// Double Esc writes this; while paused every screen tool is refused, but the
// conversation and the grant stay as they were.
const SCREEN_PAUSE_FILE = String(process.env.COCODE_SCREEN_PAUSE_FILE || '').trim();
// Written here when the driver reports user_interrupted in takeover: the main
// process moves its screen session to yielded (reads stay, writes are refused).
const YIELD_FILE = String(process.env.COCODE_SCREEN_YIELD_FILE || '').trim();
// Touched right before an Escape the AI means for the app: the indicator holds
// Escape as a global shortcut, which consumes it, so it drops the shortcut for
// a moment when this file changes (see screen-indicator.cjs).
const ESC_BYPASS_FILE = String(process.env.COCODE_SCREEN_ESC_BYPASS || '').trim();
// Touched on every tools/call; the daemon sweep uses its mtime as the idle clock.
const DAEMON_USED_FILE = String(process.env.COCODE_DAEMON_USED_FILE || '').trim();
// Written by the relay when the model calls cocode_guide; the main process
// watches this file and draws arrows/text for the user (never takes input).
const GUIDE_FILE = String(process.env.COCODE_SCREEN_GUIDE_FILE || '').trim();
const GUIDE_TOOL_NAME = 'cocode_guide';
const GUIDE_TOOL = {
  name: GUIDE_TOOL_NAME,
  description: 'Point without clicking. In takeover use element_token from observe_frontmost, or pass capture_id with window screenshot pixels. Without either, x/y are global screen points.',
  inputSchema: {
    type: 'object',
    properties: {
      capture_id: { type: 'string', description: 'Takeover only. Use the latest full window screenshot and its original pixel coordinates, never a zoom or desktop image.' },
      annotations: {
        type: 'array',
        minItems: 1,
        maxItems: 5,
        items: {
          type: 'object',
          properties: {
            element_token: { type: 'string', description: 'Point at this visible control from the latest front window read. Omit x, y and capture_id.' },
            x: { type: 'number', description: 'Screenshot x with capture_id, otherwise global x in points' },
            y: { type: 'number', description: 'Screenshot y with capture_id, otherwise global y in points' },
            text: { type: 'string', description: 'Short label for the user' },
            ttl_ms: { type: 'integer', description: 'How long it stays on screen (default 6000; 0 = until cleared)' },
            color: { type: 'string' },
            arrow: { type: 'boolean' }
          },
          required: ['text'],
          anyOf: [{ required: ['x', 'y'] }, { required: ['element_token'] }]
        }
      }
    },
    required: ['annotations']
  }
};
let guideSeq = 0;
const MODE_CACHE_MS = 150;

// Window mode means one window, run beside the user. Some apps have no usable
// window at all (a window that vanished, a self-drawn surface with no AX tree,
// a toolkit that cannot take background input, a blocked main thread). Failing
// the whole task there is worse than looking at the screen, so a window-level
// failure of that kind opens a short whole-screen fallback: the model may then
// read the display until the timer runs out or the mode changes. Reading only:
// screen-coordinate input goes through the one real pointer and keyboard, and
// in window mode those stay with the user at all times. Acting on the screen,
// like every machine-wide action, is takeover-only.
const FALLBACK_TTL_MS = 3 * 60 * 1000;
const FALLBACK_FILE = String(process.env.COCODE_SCREEN_FALLBACK_FILE || '').trim();
const FALLBACK_CODES = new Set(['window_gone', 'ax_tree_empty', 'background_unavailable', 'app_unresponsive']);
let desktopFallback = { until: 0, code: null, at: 0, mode: null };

function writeFallbackFile(value) {
  if (!FALLBACK_FILE) return;
  try {
    fs.mkdirSync(path.dirname(FALLBACK_FILE), { recursive: true });
    const tmp = `${FALLBACK_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, FALLBACK_FILE);
  } catch (_) {}
}

function clearDesktopFallback() {
  const was = desktopFallback.until;
  desktopFallback = { until: 0, code: null, at: 0, mode: null };
  if (was) writeFallbackFile({ active: false, until: 0, code: null, at: Date.now() });
}

function openDesktopFallback(code) {
  desktopFallback = { until: Date.now() + FALLBACK_TTL_MS, code, at: Date.now(), mode: 'window' };
  writeFallbackFile({ active: true, until: desktopFallback.until, code, at: desktopFallback.at });
}

function desktopFallbackActive() {
  if (!desktopFallback.until || desktopFallback.until <= Date.now()) return false;
  return screenMode() === 'window';
}

let modeCache = { at: 0, mode: 'takeover', state: 'running', threadId: null, revision: undefined };
function readModeFile(fresh = false) {
  if (!SCREEN_MODE_FILE) return { mode: 'takeover', state: 'running', threadId: null, revision: undefined };
  const now = Date.now();
  if (!fresh && now - modeCache.at < MODE_CACHE_MS) return modeCache;
  let mode = 'takeover';
  let state = 'running';
  let threadId = null;
  let revision;
  try {
    const parsed = JSON.parse(fs.readFileSync(SCREEN_MODE_FILE, 'utf-8'));
    mode = screenScope.normalizeMode(parsed && parsed.mode);
    if (parsed && typeof parsed.state === 'string') state = parsed.state;
    if (parsed && typeof parsed.threadId === 'string' && parsed.threadId) threadId = parsed.threadId;
    if (parsed && Number.isFinite(parsed.revision)) revision = parsed.revision;
  } catch (_) {
    // The relay runs with a mode file: an unreadable one means the grant is
    // unknown, so nothing is allowed until the renderer writes a fresh one.
    mode = 'off';
  }
  // A fallback belongs to one grant, even between two window-mode sessions.
  if (modeCache.mode !== mode || modeCache.threadId !== threadId || modeCache.revision !== revision) {
    clearDesktopFallback();
  }
  modeCache = { at: now, mode, state, threadId, revision };
  return modeCache;
}
function screenMode() {
  return readModeFile().mode;
}

// The driver reports user_interrupted when the user physically took the
// keyboard or mouse during an action. In takeover that disconnects the agent's
// screen control: the main process is asked to mark the session yielded, and
// this relay enforces the yield immediately even before that write lands.
let pendingYield = null; // { revision } of the mode file that triggered it

function writeYieldRequest(info) {
  if (!YIELD_FILE) return;
  try {
    fs.mkdirSync(path.dirname(YIELD_FILE), { recursive: true });
    const tmp = `${YIELD_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ reason: 'user_input', at: Date.now(), threadId: info.threadId || null }), { mode: 0o600 });
    fs.renameSync(tmp, YIELD_FILE);
  } catch (_) {}
}

function noteUserInterruption(result, grant) {
  // A manual launch has neither file: there is no authority to yield and no
  // main process to tell, so keep the previous pass-through behavior.
  if (!SCREEN_MODE_FILE || !YIELD_FILE) return false;
  if (!result || typeof result !== 'object') return false;
  const sc = result.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null;
  let hit = Boolean(sc && (sc.code === 'user_interrupted' || sc.interrupted === 'user_input'));
  if (!hit) {
    const content = Array.isArray(result.content) ? result.content : [];
    hit = content.some((block) => block && typeof block.text === 'string'
      && /"?(?:code|interrupted)"?\s*[:=]\s*"?user_(?:interrupted|input)\b/i.test(block.text));
  }
  if (!hit) return false;
  const info = readModeFile(true);
  if (info.mode !== 'takeover' || !sameGrant(grant, info)) return false;
  pendingYield = { revision: info.revision, at: Date.now() };
  raised = { key: '', at: 0 };
  writeYieldRequest(info);
  return true;
}

function screenState() {
  const info = readModeFile();
  if (!pendingYield || !SCREEN_MODE_FILE || !YIELD_FILE || info.mode !== 'takeover') return info.state;
  // A newer revision means the main process (or the user resuming) wrote a
  // fresh session; only the snapshot that produced the interruption is held.
  const sameRevision = pendingYield.revision !== undefined && info.revision === pendingYield.revision;
  // A file without a revision (old build / external writer) cannot prove the
  // snapshot is still current: hold briefly, never forever.
  const unversioned = pendingYield.revision === undefined && Date.now() - pendingYield.at < 1500;
  if (info.state === 'running' && (sameRevision || unversioned)) return 'yielded';
  pendingYield = null;
  return info.state;
}


// ---------------------------------------------------------------------------
// Coordinate diagnostics. A bounded JSONL of the read that produced a
// screenshot and the action that used it, so a click offset can be tied to the
// exact capture frame, scale, target window and point. No image or text content
// is written; the file rotates at 2 MB.
// ---------------------------------------------------------------------------
const DIAG_FILE = String(process.env.COCODE_SCREEN_DIAGNOSTICS_FILE || '').trim();
const DIAG_MAX_BYTES = 2 * 1024 * 1024;
const DIAG_MAX_ENTRIES = 200;
const DIAG_ACTION_TOOLS = new Set([
  'click', 'double_click', 'right_click', 'drag', 'scroll', 'type_text', 'paste',
  'press_key', 'hotkey', 'set_value', 'select_text', 'run_steps'
]);
const DIAG_READ_TOOLS = new Set(['get_window_state', 'get_desktop_state', 'zoom', 'verify_state']);
const diagCalls = new Map();
const diagCaptures = new Map();

function diagSafeText(value, max = 48) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

function diagNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function diagArgs(tool, args, depth = 0) {
  const a = args && typeof args === 'object' ? args : {};
  const out = {};
  for (const key of ['x', 'y', 'to_x', 'to_y', 'from_x', 'from_y', 'pid', 'window_id', 'display_id', 'amount']) {
    const n = diagNumber(a[key]);
    if (n !== null) out[key] = n;
  }
  for (const key of ['capture_id', 'snapshot_id', 'scope', 'delivery_mode', 'direction', 'by']) {
    const text = diagSafeText(a[key], 40);
    if (text) out[key] = text;
  }
  for (const key of ['element_token', 'ref']) {
    const text = diagSafeText(a[key], 48);
    if (text) out[key] = text;
  }
  for (const key of ['app', 'name', 'bundle_id']) {
    const text = diagSafeText(a[key], 48);
    if (text) out[key] = text;
  }
  const key = diagSafeText(a.key, 24);
  if (key) out.key = /^[A-Za-z0-9+_.-]+$/.test(key) ? key : 'redacted';
  if (Array.isArray(a.modifiers) && a.modifiers.length) {
    out.modifiers = a.modifiers.map((m) => diagSafeText(String(m), 12)).filter(Boolean).slice(0, 8);
  }
  if (a.foreground_fallback === true) out.foreground_fallback = true;
  // Never write the typed text, pasted text, value or script itself.
  if (typeof a.text === 'string') out.text_length = a.text.length;
  if (typeof a.value === 'string') out.value_length = a.value.length;
  if (typeof a.script === 'string') out.script_length = a.script.length;
  if (tool === 'run_steps' && Array.isArray(a.steps) && depth < 2) {
    out.steps = a.steps.slice(0, 20).map((step) => {
      const name = screenScope.stepTool(step);
      return { tool: name || '?', args: diagArgs(name, screenScope.stepArgs(step, name), depth + 1) };
    });
  }
  return out;
}

function diagKeyFor(pid, windowId, displayId) {
  if (Number(pid) > 0 && Number(windowId) > 0) return `w:${pid}:${windowId}`;
  if (displayId !== undefined && displayId !== null && displayId !== '') return `d:${displayId}`;
  return '';
}

function diagTrim(map) {
  while (map.size > DIAG_MAX_ENTRIES) map.delete(map.keys().next().value);
}

function diagRememberCapture(tool, args, structured) {
  if (!DIAG_FILE || !structured || typeof structured !== 'object') return null;
  const screenshotWidth = diagNumber(structured.screenshot_width);
  const screenshotHeight = diagNumber(structured.screenshot_height);
  const windowBounds = structured.window_bounds && typeof structured.window_bounds === 'object' ? structured.window_bounds : null;
  const screenWidth = diagNumber(structured.screen_width);
  const screenHeight = diagNumber(structured.screen_height);
  const hasFrame = Boolean(screenshotWidth > 0 && (windowBounds || screenWidth > 0));
  if (!hasFrame) return null; // a tree-only read must not overwrite the last frame
  const meta = {
    at: Date.now(),
    tool,
    capture_id: diagSafeText(structured.capture_id, 64),
    snapshot_id: diagSafeText(structured.snapshot_id, 64),
    screenshot_width: screenshotWidth,
    screenshot_height: screenshotHeight,
    screenshot_scale: diagNumber(structured.screenshot_scale),
    native_screenshot_scale: diagNumber(structured.native_screenshot_scale),
    window_bounds: windowBounds ? {
      x: diagNumber(windowBounds.x), y: diagNumber(windowBounds.y),
      width: diagNumber(windowBounds.width), height: diagNumber(windowBounds.height)
    } : null,
    display_id: diagNumber(structured.display_id ?? (args && args.display_id)),
    display_origin_x: diagNumber(structured.display_origin_x),
    display_origin_y: diagNumber(structured.display_origin_y),
    scale_factor: diagNumber(structured.scale_factor),
    screen_width: screenWidth,
    screen_height: screenHeight,
    pid: diagNumber(structured.pid ?? (args && args.pid)),
    window_id: diagNumber(structured.window_id ?? (args && args.window_id)),
    app: diagSafeText(structured.app_name, 60),
    title_length: typeof structured.window_title === 'string' ? structured.window_title.length : null
  };
  const key = diagKeyFor(meta.pid, meta.window_id, meta.display_id);
  if (key) diagCaptures.set(key, meta);
  if (meta.capture_id) diagCaptures.set(`c:${meta.capture_id}`, meta);
  if (meta.snapshot_id) diagCaptures.set(`s:${meta.snapshot_id}`, meta);
  diagTrim(diagCaptures);
  return meta;
}

/** { capture, missing } — an explicit id that is unknown never falls back. */
function diagCaptureInfo(args) {
  const a = args && typeof args === 'object' ? args : {};
  if (a.capture_id) {
    const capture = diagCaptures.get(`c:${a.capture_id}`) || null;
    return { capture, missing: capture ? null : 'capture_id' };
  }
  if (a.snapshot_id) {
    const capture = diagCaptures.get(`s:${a.snapshot_id}`) || null;
    return { capture, missing: capture ? null : 'snapshot_id' };
  }
  const key = diagKeyFor(a.pid, a.window_id, a.display_id);
  return { capture: key ? diagCaptures.get(key) || null : null, missing: null };
}

/** The same point in the capture's own coordinate space, when it is derivable. */
function diagPoint(args, capture) {
  const a = args && typeof args === 'object' ? args : {};
  const x = Number(a.x);
  const y = Number(a.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const point = { raw: { x, y } };
  if (!capture) return point;
  if (capture.window_bounds) {
    const boundsWidth = diagNumber(capture.window_bounds.width);
    // Window actions use window-local screenshot pixels. The delivered image
    // may be downscaled, so screenshot_width / bounds.width is the real ratio;
    // screenshot_scale is the backing scale only.
    const pxPerPt = capture.screenshot_width > 0 && boundsWidth > 0
      ? capture.screenshot_width / boundsWidth
      : (capture.screenshot_scale > 0 ? capture.screenshot_scale : null);
    if (pxPerPt > 0) {
      const local = { x: x / pxPerPt, y: y / pxPerPt };
      point.px_per_point = Math.round(pxPerPt * 1000) / 1000;
      point.window_local_pt = { x: Math.round(local.x * 100) / 100, y: Math.round(local.y * 100) / 100 };
      point.screen_pt = {
        x: Math.round((Number(capture.window_bounds.x || 0) + local.x) * 100) / 100,
        y: Math.round((Number(capture.window_bounds.y || 0) + local.y) * 100) / 100
      };
    }
  } else if (capture.screen_width > 0) {
    // Desktop scope: x/y are pixels of the display capture; the image may be
    // capped, so screenshot_width / screen_width is the real ratio.
    const pxPerPt = capture.screenshot_width > 0
      ? capture.screenshot_width / capture.screen_width
      : (capture.scale_factor > 0 ? capture.scale_factor : null);
    if (pxPerPt > 0) {
      const local = { x: x / pxPerPt, y: y / pxPerPt };
      const originX = diagNumber(capture.display_origin_x) || 0;
      const originY = diagNumber(capture.display_origin_y) || 0;
      point.px_per_point = Math.round(pxPerPt * 1000) / 1000;
      point.display_local_pt = { x: Math.round(local.x * 100) / 100, y: Math.round(local.y * 100) / 100 };
      point.screen_pt = {
        x: Math.round((originX + local.x) * 100) / 100,
        y: Math.round((originY + local.y) * 100) / 100
      };
    }
  }
  return point;
}

function diagPxFrame(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const bounds = frame.bounds && typeof frame.bounds === 'object' ? frame.bounds : null;
  return {
    source: diagSafeText(frame.source, 12),
    bounds: bounds ? {
      x: diagNumber(bounds.x), y: diagNumber(bounds.y),
      width: diagNumber(bounds.width), height: diagNumber(bounds.height)
    } : null,
    scale: diagNumber(frame.scale),
    local_x: diagNumber(frame.local_x),
    local_y: diagNumber(frame.local_y),
    screen_x: diagNumber(frame.screen_x),
    screen_y: diagNumber(frame.screen_y)
  };
}

/** Compare the read's capture frame with the frame the action re-resolved. */
function diagFrameDiff(capture, px_frame, point) {
  if (!px_frame || typeof px_frame !== 'object') return null;
  const out = { source: px_frame.source || null, fields: [], mismatched: false };
  const fields = out.fields;
  const readBounds = capture && capture.window_bounds && typeof capture.window_bounds === 'object' ? capture.window_bounds : null;
  const actBounds = px_frame.bounds && typeof px_frame.bounds === 'object' ? px_frame.bounds : null;
  if (readBounds && actBounds) {
    const delta = {};
    let max = 0;
    for (const key of ['x', 'y', 'width', 'height']) {
      const av = actBounds[key];
      const rv = readBounds[key];
      if (av === null || av === undefined || rv === null || rv === undefined) continue;
      const d = Number(av) - Number(rv);
      if (Number.isFinite(d)) {
        delta[key] = Math.round(d * 100) / 100;
        max = Math.max(max, Math.abs(d));
      }
    }
    out.bounds_delta = delta;
    out.bounds_max_delta = Math.round(max * 100) / 100;
    if (max > 0.5) fields.push('bounds');
  }
  // get_window_state's screenshot_scale is delivered px/pt (may be downscaled);
  // px_frame.scale is the native backing factor the click measured. Compare
  // like with like, using native_screenshot_scale when the driver provides it.
  const rawScale = capture
    ? (capture.native_screenshot_scale !== null && capture.native_screenshot_scale !== undefined
      ? capture.native_screenshot_scale
      : capture.screenshot_scale)
    : null;
  const readScale = rawScale !== null && rawScale !== undefined ? Number(rawScale) : NaN;
  const actScale = Number(px_frame.scale);
  if (Number.isFinite(readScale) && readScale > 0 && Number.isFinite(actScale) && actScale > 0) {
    out.scale_delta = Math.round((actScale - readScale) * 1000) / 1000;
    if (Math.abs(out.scale_delta) > 0.01) fields.push('scale');
  }
  if (point && point.screen_pt && px_frame.screen_x !== null && px_frame.screen_x !== undefined
    && px_frame.screen_y !== null && px_frame.screen_y !== undefined) {
    const dx = Number(px_frame.screen_x) - point.screen_pt.x;
    const dy = Number(px_frame.screen_y) - point.screen_pt.y;
    const dist = Math.hypot(dx, dy);
    out.screen_delta = { x: Math.round(dx * 100) / 100, y: Math.round(dy * 100) / 100, distance: Math.round(dist * 100) / 100 };
    if (dist > 0.5) fields.push('screen_point');
  }
  if (px_frame.source === 'cg') out.source_cg = true;
  else if (px_frame.source && px_frame.source !== 'sck') fields.push('unknown_source');
  out.mismatched = fields.length > 0;
  return out;
}

let diagQueue = [];
let diagQueueBytes = 0;
let diagBusy = false;
/** Off the tool hot path: batch and append asynchronously. */
function diagAppend(entry) {
  if (!DIAG_FILE) return;
  let line;
  try { line = `${JSON.stringify(entry)}\n`; } catch (_) { return; }
  diagQueue.push(line);
  diagQueueBytes += line.length;
  while (diagQueueBytes > DIAG_MAX_BYTES && diagQueue.length > 1) {
    diagQueueBytes -= diagQueue.shift().length;
  }
  if (!diagBusy) diagFlush();
}
function diagFlush() {
  if (!diagQueue.length) { diagBusy = false; return; }
  diagBusy = true;
  const batch = diagQueue.join('');
  diagQueue = [];
  diagQueueBytes = 0;
  const write = () => fs.appendFile(DIAG_FILE, batch, { mode: 0o600 }, () => {
    try { fs.chmod(DIAG_FILE, 0o600, () => diagFlush()); } catch (_) { diagFlush(); }
  });
  fs.stat(DIAG_FILE, (err, st) => {
    if (!err && st.size + batch.length > DIAG_MAX_BYTES) {
      fs.rename(DIAG_FILE, `${DIAG_FILE}.1`, (renameErr) => {
        if (renameErr) fs.rename(DIAG_FILE, `${DIAG_FILE}.1.${process.pid}`, () => write());
        else write();
      });
    } else write();
  });
}

function diagRequest(msg) {
  if (!DIAG_FILE || !msg || msg.id === undefined) return;
  const name = msg.params && msg.params.name;
  const action = DIAG_ACTION_TOOLS.has(name);
  const read = DIAG_READ_TOOLS.has(name);
  if (!action && !read) return;
  const args = msg.params && msg.params.arguments;
  const info = readModeFile();
  const entry = {
    ts: Date.now(),
    id: String(msg.id),
    phase: action ? 'action' : 'read',
    tool: name,
    mode: info.mode,
    revision: info.revision ?? null,
    thread: info.threadId || null,
    args: diagArgs(name, args),
    capture: null,
    capture_missing: null
  };
  const captureInfo = diagCaptureInfo(args);
  entry.capture = captureInfo.capture;
  entry.capture_missing = captureInfo.missing;
  if (entry.capture) entry.point = diagPoint(args, entry.capture);
  if (name === 'run_steps' && Array.isArray(args && args.steps)) {
    entry.step_points = args.steps.slice(0, 20).map((step) => {
      const stepTool = screenScope.stepTool(step);
      const stepArgs = screenScope.stepArgs(step, stepTool);
      const infoStep = diagCaptureInfo(stepArgs);
      return {
        tool: stepTool || '?',
        capture: infoStep.capture,
        capture_missing: infoStep.missing,
        point: diagPoint(stepArgs, infoStep.capture)
      };
    });
  }
  diagAppend(entry);
  diagCalls.set(String(msg.id), { at: Date.now(), tool: name, args, mode: info.mode, thread: info.threadId || null, action });
  diagTrim(diagCalls);
}

function diagResult(msg) {
  if (!DIAG_FILE || !msg || msg.id === undefined) return;
  const result = msg.result;
  if (!result || typeof result !== 'object') return;
  const pending = diagCalls.get(String(msg.id));
  if (!pending) return;
  const sc = result.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null;
  const tool = pending.tool;
  if (DIAG_READ_TOOLS.has(tool) && sc) {
    if (result.isError) {
      diagAppend({
        ts: Date.now(), id: String(msg.id), phase: 'capture_error', tool,
        mode: pending.mode, thread: pending.thread, code: diagSafeText(sc.code, 40),
        args: diagArgs(tool, pending.args)
      });
      diagCalls.delete(String(msg.id));
      return;
    }
    const capture = diagRememberCapture(tool, pending.args, sc);
    diagAppend({
      ts: Date.now(), id: String(msg.id), phase: 'capture', tool,
      mode: pending.mode, thread: pending.thread, args: diagArgs(tool, pending.args), capture
    });
    // The batch observation is the frame the following calls will use.
    const observation = sc.observation && sc.observation.state && typeof sc.observation.state === 'object' ? sc.observation.state : null;
    if (observation) diagRememberCapture(tool, pending.args, observation);
    diagCalls.delete(String(msg.id));
    return;
  }
  if (!pending.action) {
    diagCalls.delete(String(msg.id));
    return;
  }
  const observation = sc && sc.observation && sc.observation.state && typeof sc.observation.state === 'object' ? sc.observation.state : null;
  if (observation) diagRememberCapture(tool, pending.args, observation);
  const captureInfo = diagCaptureInfo(pending.args);
  const capture = observation
    ? diagRememberCapture(tool, pending.args, observation) || captureInfo.capture
    : captureInfo.capture;
  const point = diagPoint(pending.args, capture);
  const pxFrame = sc && sc.px_frame && typeof sc.px_frame === 'object' ? diagPxFrame(sc.px_frame) : null;
  const frameDiff = diagFrameDiff(capture, pxFrame, point);
  const stepReports = Array.isArray(sc && sc.steps) ? sc.steps.slice(0, 20).map((step) => ({
    effect: diagSafeText(step && (step.effect ?? step.code), 40),
    verified: step && typeof step.verified === 'boolean' ? step.verified : null,
    px_frame: step && step.px_frame ? diagPxFrame(step.px_frame) : null,
    summary_length: step && typeof step.summary === 'string' ? step.summary.length : null,
    message_length: step && typeof step.message === 'string' ? step.message.length : null
  })) : null;
  diagAppend({
    ts: Date.now(),
    id: String(msg.id),
    phase: 'result',
    tool,
    mode: pending.mode,
    thread: pending.thread,
    args: diagArgs(tool, pending.args),
    point,
    capture,
    capture_missing: captureInfo.missing,
    frame_diff: frameDiff,
    frame_diff_unavailable: !frameDiff && Boolean(point && pxFrame === null),
    steps: stepReports,
    result: {
      effect: diagSafeText(sc && (sc.effect ?? sc.code), 40),
      route: diagSafeText(sc && sc.route, 40),
      verified: sc ? (sc.verified ?? null) : null,
      delivery: typeof (sc && sc.delivery) === 'string' ? diagSafeText(sc.delivery, 40) : null,
      px_frame: pxFrame,
      summary_length: sc && typeof sc.summary === 'string' ? sc.summary.length : null
    }
  });
  diagCalls.delete(String(msg.id));
}

let pauseCache = { at: 0, paused: false };
let lastDaemonTouch = 0;
function touchDaemon() {
  if (!DAEMON_USED_FILE) return;
  const now = Date.now();
  if (now - lastDaemonTouch < 1000) return; // one write a second is enough for the idle clock
  lastDaemonTouch = now;
  try { fs.writeFileSync(DAEMON_USED_FILE, String(now)); } catch (_) {}
}

function screenPaused() {
  if (!SCREEN_PAUSE_FILE) return false;
  // No cache: a stop the user just pressed must hold from the very next call,
  // not 150 ms later. Reading a tiny file costs microseconds.
  let paused = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(SCREEN_PAUSE_FILE, 'utf-8'));
    paused = Boolean(parsed && parsed.paused);
  } catch (_) {}
  return paused;
}

/*
 * Per-app permissions. Settings writes CONFIG_DIR/screen-apps.json; the relay
 * only reads the path passed in COCODE_SCREEN_APPS_FILE. No path, no file, an
 * unreadable file or corrupt JSON all read as the default (allow), so older
 * builds and manual launches keep the previous behavior.
 *
 * launch_app / bring_to_front name their target directly. Window tools carry
 * only pid/window_id, so the relay remembers structuredContent.app_name by pid
 * from recent results (bounded LRU) and checks the app behind that pid.
 */
const SCREEN_APPS_FILE = String(process.env.COCODE_SCREEN_APPS_FILE || '').trim();
const APP_TARGET_TOOLS = new Set(['launch_app', 'bring_to_front']);
const PID_APP_LIMIT = 64;
const pidApps = new Map();

function rememberAppForPid(pid, appName) {
  const key = Number(pid);
  const name = typeof appName === 'string' ? appName.trim() : '';
  if (!Number.isInteger(key) || key <= 0 || !name) return;
  if (pidApps.has(key)) pidApps.delete(key);
  pidApps.set(key, name);
  while (pidApps.size > PID_APP_LIMIT) pidApps.delete(pidApps.keys().next().value);
}

function rememberAppsFromResult(result) {
  const sc = result && result.structuredContent;
  if (!sc || typeof sc !== 'object') return;
  const frames = [sc];
  const state = sc.observation && typeof sc.observation === 'object' ? sc.observation.state : null;
  if (state && typeof state === 'object') frames.push(state);
  for (const frame of frames) rememberAppForPid(frame.pid, frame.app_name);
}

function appNamesFromArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const names = [];
  for (const value of [args.app, args.name, args.bundle_id, args.app_name]) {
    if (typeof value === 'string' && value.trim()) names.push(value.trim());
  }
  return names;
}

function pidFromArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const raw = args.pid !== undefined && args.pid !== null
    ? args.pid
    : (args.target && typeof args.target === 'object' ? args.target.pid : undefined);
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function collectAppTargets(name, args, inheritedPid = null) {
  const out = APP_TARGET_TOOLS.has(name) ? appNamesFromArgs(args) : [];
  // In run_steps, app identifies the application but name labels a control.
  if (!APP_TARGET_TOOLS.has(name) && typeof args?.app === 'string' && args.app.trim()) out.push(args.app.trim());
  const pid = pidFromArgs(args) ?? inheritedPid;
  if (pid && pidApps.has(pid)) out.push(pidApps.get(pid));
  if (name === 'run_steps') {
    const steps = args && Array.isArray(args.steps) ? args.steps : [];
    if (args?.observe) out.push(...collectAppTargets('get_window_state', args.observe));
    for (const step of steps) {
      const checks = Array.isArray(step?.expect) ? step.expect : [step?.expect];
      for (const check of [step?.wait_for, ...checks]) {
        if (check) out.push(...collectAppTargets('verify_state', check));
      }
      const tool = screenScope.stepTool(step);
      if (!tool) continue;
      out.push(...collectAppTargets(tool, screenScope.stepArgs(step, tool), pid));
    }
  }
  return out;
}

/** null when the call is allowed; otherwise the denial verdict to return. */
function checkAppAccess(name, args) {
  if (!SCREEN_APPS_FILE) return null;
  const targets = collectAppTargets(name, args);
  if (!targets.length) return null;
  let store;
  try { store = screenApps.readStore(SCREEN_APPS_FILE); } catch (_) { return null; }
  for (const app of targets) {
    const verdict = screenApps.check(app, store);
    if (!verdict.allowed) return verdict;
  }
  return null;
}

// inputSchema seen in tools/list, keyed by tool name. Defaults are only injected
// after discovery, so drivers that predate these options never receive them.
const toolSchemas = new Map();
const firstToolPages = new Set();

// list_windows can answer "what's in this window?" without a model round trip
// between discovery and observation. Only expose read options, never files,
// session overrides or another target. The driver sees two ordinary reads.
function frontReadSchema() {
  const list = toolSchemas.get('list_windows')?.properties;
  const state = toolSchemas.get('get_window_state')?.properties;
  if (!SCREEN_MODE_FILE || !isAllowed('list_windows') || !isAllowed('get_window_state') ||
      !list?.on_screen_only || !state?.pid || !state.window_id || !state.include_screenshot) return null;
  const properties = {};
  for (const key of ['query', 'include_screenshot', 'include_accessibility_tree', 'max_elements', 'max_depth', 'max_image_dimension']) {
    if (state[key]) properties[key] = state[key];
  }
  return {
    type: 'object', properties, additionalProperties: false,
    description: 'Takeover only. Omit app and pid. Return the front window’s pid, window_id and fresh state instead of the list. Defaults to tree only. Use include_screenshot:true for visual tasks.'
  };
}

function frontReadRefusal(grant, target) {
  const now = readModeFile(true);
  if (grant.mode !== 'takeover' || !grant.threadId || !Number.isFinite(grant.revision) ||
      !sameGrant(grant, now) || screenState() !== 'running' || screenPaused()) {
    return 'Reading the current window requires an active takeover. Stop and wait for the user.';
  }
  if (target) return checkAppAccess('get_window_state', { app: target.app_name })?.message;
}

function prepareFrontRead(msg, grant) {
  if (msg.id === undefined) return { drop: true };
  const fail = (message) => ({ reply: { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message } } });
  const args = msg.params.arguments;
  const observe = args.observe_frontmost;
  const schema = frontReadSchema();
  // A filtered list could make a background window look like the front one.
  if (!schema || !observe || typeof observe !== 'object' || Array.isArray(observe) ||
      Object.keys(args).some((key) => key !== 'observe_frontmost' && key !== 'on_screen_only') ||
      Object.keys(observe).some((key) => !Object.hasOwn(schema.properties, key)) ||
      (args.on_screen_only !== undefined && args.on_screen_only !== true) ||
      (observe.include_screenshot === false && observe.include_accessibility_tree === false)) {
    return fail('Unsupported observe_frontmost options. Use list_windows then get_window_state.');
  }
  const denied = frontReadRefusal(grant);
  if (denied) return fail(denied);
  delete args.observe_frontmost;
  args.on_screen_only = true;
  return { line: JSON.stringify(msg), grant, front: { observe } };
}

// Only change defaults that this particular driver has advertised. Older
// separately installed drivers can still be used by the same relay.
let targetedReadDefault = false;
function prepareRead(msg) {
  if (!targetedReadDefault || msg?.method !== 'tools/call' || msg.params?.name !== 'get_window_state') return false;
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  if (typeof a.query !== 'string' || !a.query.trim()) return false;
  if (['include_screenshot', 'screenshot_out_file', 'max_image_dimension', 'max_dimension', 'capture_mode',
    'display_only', 'full_output'].some((key) => Object.hasOwn(a, key)) || a.include_accessibility_tree === false) return false;
  a.include_screenshot = false;
  return true;
}

function applyImageBudget(msg) {
  const name = msg.params?.name;
  if (name === 'run_steps' && toolSchemas.get(name)?.properties?.observe) {
    // A trailing screenshot is also a coordinate source. Bound it before
    // capture, while the driver can still record the delivered pixel scale.
    const observe = msg.params.arguments?.observe;
    if (observe?.include_screenshot !== true || observe.screenshot_out_file) return false;
    return applyImageBudget({ params: { name: 'get_window_state', arguments: observe } });
  }
  if (name !== 'get_window_state' && name !== 'get_desktop_state') return false;
  if (!(maxImageDimension > 0)) return false;
  const schema = toolSchemas.get(name);
  const props = schema && schema.properties;
  if (!props || typeof props !== 'object') return false;
  const hasImageField = Object.hasOwn(props, 'max_image_dimension');
  const hasLegacyField = Object.hasOwn(props, 'max_dimension');
  if (!hasImageField && !hasLegacyField) return false;
  if (msg.params.arguments === undefined) msg.params.arguments = {};
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  const asked = hasImageField && Object.hasOwn(a, 'max_image_dimension') ? 'max_image_dimension'
    : (Object.hasOwn(a, 'max_dimension') ? 'max_dimension' : '');
  if (asked) {
    // 0 means native pixels, 2940 wide for a full window on this kind of
    // display. A picture written to a file is not shown to the model.
    const edge = Number(a[asked]);
    if (a.screenshot_out_file || !(edge === 0 || edge > MAX_DELIVERED_EDGE)) return false;
    a[asked] = MAX_DELIVERED_EDGE;
    return true;
  }
  if (Object.hasOwn(a, 'max_image_dimension')) return false;
  // Whole-screen captures are the expensive ones: a 1024 long edge keeps the
  // layout readable while cutting base64 size and model prefill. The overview is
  // navigation only (no capture_id), so 800 is enough. Window reads keep the
  // configured budget so small UI stays sharp; the driver records the scale of
  // the picture it delivers and maps every window coordinate back through it.
  const overview = name === 'get_desktop_state' && a.overview === true;
  const base = overview && maxImageDimension > 800 ? 800 : maxImageDimension;
  const wholeScreen = name === 'get_desktop_state';
  const cap = Math.min(MAX_DELIVERED_EDGE, wholeScreen && screenMode() === 'takeover' && base > 1024 ? 1024 : base);
  if (hasImageField) {
    a.max_image_dimension = cap;
    return true;
  }
  a.max_dimension = cap;
  return true;
}

function applyElementBudget(msg) {
  if (msg.params?.name !== 'get_window_state') return false;
  if (!(maxElements > 0)) return false;
  const schema = toolSchemas.get('get_window_state');
  const props = schema && schema.properties;
  if (!props || !Object.hasOwn(props, 'max_elements')) return false;
  if (msg.params.arguments === undefined) msg.params.arguments = {};
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  if (Object.hasOwn(a, 'max_elements')) return false;
  a.max_elements = maxElements;
  return true;
}

// Input tools whose focus behaviour is what separates the two modes.
// Tools that take `delivery_mode`. `set_value` and `select_text` are AX writes
// with a closed schema that rejects unknown fields, so injecting a delivery
// mode into them made every call fail validation.
const INPUT_TOOLS = new Set(['click', 'double_click', 'right_click', 'drag', 'scroll', 'type_text', 'paste', 'press_key', 'hotkey']);

/**
 * The two modes differ in who owns the input:
 *
 * - 屏幕操作 (window): the user keeps working. The agent drives its one window
 *   with background delivery, so nothing steals the keyboard or raises a
 *   window over what the user is doing.
 * - 接管 (takeover): the agent owns the machine for the duration. Input is
 *   delivered in the foreground — the real pointer moves, the target window
 *   comes forward — and the user watches it work; the first physical input on
 *   that window hands control back (Shared Control).
 *
 * An explicit delivery_mode from the caller always wins.
 */
/**
 * Window mode may only narrow delivery: a caller that asks for foreground is
 * asking to take the keyboard away from the user, which is what takeover is
 * for. Refusing here keeps the two modes honest instead of letting a model
 * quietly upgrade a background grant.
 */
// Tools that change the machine rather than one window. A batch used to slip
// these past the top-level name check, so window mode now inspects its steps.
const MACHINE_TOOLS = new Set([
  'launch_app', 'set_window_frame', 'invoke_menu', 'agent_display',
  'clipboard_write', 'bring_to_front', 'run_script',
  'move_cursor', 'hover', 'mouse_move'
]);

function machineStep(steps) {
  if (!Array.isArray(steps)) return null;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const tool = screenScope.stepTool(step);
    if (MACHINE_TOOLS.has(tool)) return tool;
    const args = screenScope.stepArgs(step, tool);
    const nested = Array.isArray(args.steps) ? args.steps : (step.steps || null);
    const hit = machineStep(nested);
    if (hit) return hit;
  }
  return null;
}

function requestsForeground(args) {
  return String(args?.delivery_mode || '').toLowerCase() === 'foreground' ||
    String(args?.dispatch || '').toLowerCase() === 'foreground' || args?.foreground_fallback === true;
}

function anyStepForeground(steps) {
  if (!Array.isArray(steps)) return false;
  return steps.some((step) => {
    if (!step || typeof step !== 'object') return false;
    const tool = screenScope.stepTool(step);
    // The driver also accepts flat steps. Inspect each shape separately:
    // merging arguments can hide the value the driver actually consumes.
    return [step, step.args, step.arguments, step[tool]].some((args) =>
      requestsForeground(args) || anyStepForeground(args?.steps));
  });
}

function refuseForegroundInWindowMode(msg) {
  if (screenMode() !== 'window') return null;
  const name = msg.params?.name;
  if (name === 'run_script' && !supportsScriptScope()) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32602, message: 'This driver cannot run a window-scoped script. Use run_steps with observe for each group of window actions, then decide from the result.' }
    };
  }
  if (name === 'run_steps') {
    const batchArgs = msg.params?.arguments;
    const machine = machineStep(batchArgs && batchArgs.steps);
    if (machine) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32602,
          message: `Window-level screen control never runs ${machine} inside a batch. Switch to 接管 for machine-wide work.`
        }
      };
    }
  }
  // Window mode must never raise or activate a window over the user.
  if (name === 'bring_to_front') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32602, message: 'Window-level screen control never raises windows. Switch to 接管 to bring a window forward.' }
    };
  }
  if (name === 'move_cursor') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code: -32602,
        message: 'Window-level screen control never moves the real pointer. Switch to 接管 to move the cursor.'
      }
    };
  }
  if (['launch_app', 'set_window_frame', 'invoke_menu', 'agent_display', 'clipboard_write'].includes(name) ||
      (name === 'browser_prepare' && msg.params.arguments?.allow_launch === true)) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code: -32602,
        message: 'Window-level screen control runs beside the user and never launches apps, moves or resizes windows, opens menus, creates displays or takes the clipboard. Switch to 接管 for machine-wide work.'
      }
    };
  }
  // Browser tools can also request activation. Keep their own background
  // defaults, but refuse foreground requests regardless of the tool family.
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  // A step may carry its own delivery_mode, which the driver lets win over
  // the batch default: check every step, not only the top level.
  if (requestsForeground(a) || (name === 'run_steps' && anyStepForeground(a.steps))) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code: -32602,
        message: 'Window-level screen control runs in the background. Switch to 接管 to take over the keyboard, or keep the call in the background.'
      }
    };
  }
  return null;
}

// Self-drawn windows sometimes drop synthetic Unicode input. A sparse window
// says nothing about other windows in the same process.
const sparseWindows = new Map();

function noteSparseSurface(result) {
  if (result.isError) return;
  const sc = result.structuredContent?.observation?.state ?? result.structuredContent;
  if (!sc?.pid || !sc.window_id) return;
  const count = sc.total_element_count ?? sc.element_count;
  if (!Number.isInteger(count) || count < 0) return;
  const key = `${sc.pid}:${sc.window_id}`;
  if (count < 20) sparseWindows.set(key, Date.now());
  else sparseWindows.delete(key);
  diagTrim(sparseWindows);
}

// Never turn a valid type_text into an unavailable tool, or lose a targeting
// or timing argument that the driver's paste schema does not understand.
function routeSelfDrawnText(msg) {
  const props = toolSchemas.get('paste')?.properties;
  if (!props?.text || !props.delivery_mode || !isAllowed('paste')) return false;
  const { name, arguments: a } = msg.params;
  const canPaste = (args, defaults) => {
    if (typeof args?.text !== 'string' || !/[^\x00-\x7F]/.test(args.text)) return false;
    if (!Object.keys(args).every(key => Object.hasOwn(props, key))) return false;
    const pid = args.pid ?? defaults?.pid;
    const windowId = args.window_id ?? defaults?.window_id;
    const seen = sparseWindows.get(`${pid}:${windowId}`);
    return seen !== undefined && Date.now() - seen < 30000;
  };
  if (name === 'type_text' && canPaste(a)) {
    msg.params.name = 'paste';
    return true;
  }
  if (name !== 'run_steps' || !Array.isArray(a?.steps)) return false;
  const tools = toolSchemas.get(name)?.properties?.steps?.items?.properties?.tool?.enum;
  if (!Array.isArray(tools) || !tools.includes('paste')) return false;
  let changed = false;
  for (const step of a.steps) {
    if (step?.tool === 'type_text' && canPaste(step.args, a)) {
      step.tool = 'paste';
    } else if (step && !step.tool && !step.paste && screenScope.stepTool(step) === 'type_text' && canPaste(step.type_text, a)) {
      step.paste = step.type_text;
      delete step.type_text;
    } else continue;
    changed = true;
  }
  return changed;
}

// Deliberate leaves all driver waits intact. The other speeds can skip the
// window report without disabling the driver's detached focus guard.
const ACTION_SPEED = ['deliberate', 'balanced', 'fast'].includes(String(process.env.COCODE_SCREEN_ACTION_SPEED || '').toLowerCase())
  ? String(process.env.COCODE_SCREEN_ACTION_SPEED).toLowerCase()
  : 'balanced';

function paceDelayMs(name) {
  if (ACTION_SPEED !== 'deliberate') return 0;
  return INPUT_TOOLS.has(name) ? 450 : 0;
}

/**
 * A left click at window pixels. The driver can never confirm its effect, so
 * the caller reads the window next in any case; a window that opens late is
 * still named on the next action's result.
 */
function isPixelClick(name, a) {
  if (name !== 'click' && name !== 'double_click') return false;
  if (a.element_token || a.ref || a.element_index != null || a.target) return false;
  if (a.button !== undefined && a.button !== null && a.button !== 'left') return false;
  return Number.isFinite(a.x) && Number.isFinite(a.y);
}

function plainPress(tool, args) {
  return tool === 'click' && (args.button == null || args.button === 'left') &&
    (args.action == null || args.action === 'press') && !args.modifiers?.length &&
    !args.target && args.x == null && args.y == null;
}

// Named buttons are located afresh. A repeat on one token still passes the
// driver's live identity and enabled checks every time. Never manufacture a
// token from a label or mix cached targets with coordinates or navigation.
function fastPressBatch(batch) {
  const sameWindow = a => !a?.app && !a?.window && !a?.target &&
    (a?.pid ?? batch.pid) === batch.pid && (a?.window_id ?? batch.window_id) === batch.window_id;
  if (!batch.pid || !batch.window_id || !sameWindow(batch) || !sameWindow(batch.observe)) return false;
  let firstToken;
  return batch.steps.every((step, index) => {
    const tool = screenScope.stepTool(step);
    const a = step?.args ?? step?.[tool] ?? step;
    if (!plainPress(tool, a) || !sameWindow(a) || a.ref || a.element_index != null || step.expect ||
        !sameWindow(step.wait_for)) return false;
    if (index === 0) firstToken = a.element_token;
    if (firstToken) return a.element_token === firstToken && !step.wait_for && !a.role && !a.name && !a.label;
    return !a.element_token && /^(ax)?button$/i.test(a.role) && typeof a.name === 'string' && a.name.trim().length > 0;
  });
}

function applyPostActionWait(msg) {
  if (ACTION_SPEED === 'deliberate') return false;
  if (msg.params?.name === 'run_steps') {
    const mode = screenMode();
    if (mode !== 'takeover' && mode !== 'window') return false;
    const batch = msg.params.arguments;
    const steps = batch?.steps;
    if (!Array.isArray(steps)) return false;
    const observed = batch.observe && typeof batch.observe === 'object' && !Array.isArray(batch.observe);
    const chain = mode === 'window' && ACTION_SPEED === 'fast' && observed && fastPressBatch(batch);
    let changed = false;
    for (const [index, step] of steps.entries()) {
      const tool = screenScope.stepTool(step);
      if (!toolSchemas.get(tool)?.properties?.post_action_wait) continue;
      const args = step.args ?? step[tool] ?? step;
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.hasOwn(args, 'post_action_wait')) continue;
      // The next step's wait_for runs before its action and aborts the batch
      // on timeout, just like an expect on the current action.
      const checks = Array.isArray(step.expect) ? step.expect.length : step.expect;
      const next = steps[index + 1];
      const lastObserved = observed && index === steps.length - 1;
      const quick = mode === 'takeover' ? ACTION_SPEED === 'fast' :
        chain || (lastObserved && (isPixelClick(tool, args) || tool === 'set_value'));
      if (!checks && !next?.wait_for && !quick) continue;
      args.post_action_wait = 'none';
      changed = true;
    }
    return changed;
  }
  const name = msg.params?.name;
  const schema = toolSchemas.get(name);
  // set_value performs its own value readback and reports untrusted AX echoes
  // as unverified. Only skip the separate window-list wait, never the readback.
  const fieldWrite = name === 'set_value' && schema?.properties?.post_action_wait;
  if (!INPUT_TOOLS.has(name) && !fieldWrite) return false;
  if (schema?.additionalProperties === false && !schema.properties?.post_action_wait) return false;
  if (msg.params.arguments === undefined) msg.params.arguments = {};
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  const fastPress = ACTION_SPEED === 'fast' && schema?.properties?.post_action_wait &&
    plainPress(name, a) && a.element_token;
  if (screenMode() !== 'takeover' && !fieldWrite && !fastPress && !isPixelClick(name, a)) return false;
  if (Object.hasOwn(a, 'post_action_wait')) return false;
  a.post_action_wait = 'none';
  return true;
}

// Stock drivers reject unknown script fields. Before discovery keep stamping
// the scope: a driver which cannot enforce it must reject a window script.
function supportsScriptScope() {
  const schema = toolSchemas.get('run_script');
  return !schema || Object.hasOwn(schema.properties || {}, 'screen_scope');
}

function applyScriptScope(msg) {
  if (msg.params?.name !== 'run_script') return false;
  if (msg.params.arguments === undefined) msg.params.arguments = {};
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  if (!supportsScriptScope()) {
    // Only takeover gets here on stock drivers. Never send a host-only field.
    if (!Object.hasOwn(a, 'screen_scope')) return false;
    delete a.screen_scope;
    return true;
  }
  const value = screenMode() === 'window' ? 'window' : 'takeover';
  if (a.screen_scope === value) return false;
  a.screen_scope = value;
  return true;
}

function applyModeDelivery(msg) {
  const name = msg.params?.name;
  const batch = name === 'run_steps';
  if (!batch && !INPUT_TOOLS.has(name)) return false;
  if (msg.params.arguments === undefined) msg.params.arguments = {};
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  // Window mode stays in the background and never takes the pointer away from
  // the user.
  const value = screenMode() === 'window' ? 'background' : 'foreground';
  let changed = false;
  // An explicit null/empty value is the driver's default (foreground for
  // physical input), not a narrowing request: normalize it to this mode.
  if (!Object.hasOwn(a, 'delivery_mode') || a.delivery_mode === null || a.delivery_mode === '') {
    a.delivery_mode = value;
    changed = true;
  }
  if (batch && Array.isArray(a.steps)) {
    const setStep = (step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return;
      const tool = screenScope.stepTool(step);
      if (!INPUT_TOOLS.has(tool)) return;
      const containers = [];
      if (step.args && typeof step.args === 'object' && !Array.isArray(step.args)) containers.push(step.args);
      if (step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)) containers.push(step.arguments);
      if (step[tool] && typeof step[tool] === 'object' && !Array.isArray(step[tool])) containers.push(step[tool]);
      containers.push(step);
      for (const obj of containers) {
        const has = Object.hasOwn(obj, 'delivery_mode');
        const empty = has && (obj.delivery_mode === null || obj.delivery_mode === '');
        if (!has) continue;
        if (empty) {
          obj.delivery_mode = value;
          changed = true;
        }
      }
    };
    for (const step of a.steps) setStep(step);
  }
  // A batch's steps inherit the batch default in the driver; the same rule
  // must reach them through the batch, not only through a single call.
  return changed;
}

// Text models sometimes put a trailing get_window_state inside run_steps (a
// read step makes the driver refuse the whole batch) or write {tool, arguments}
// instead of {tool, args}. Repair those shapes before forwarding: a trailing
// window read becomes the batch's `observe`, and `arguments` becomes `args`.
function repairBatchShape(msg) {
  if (msg.params?.name !== 'run_steps') return false;
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  if (!Array.isArray(a.steps) || a.steps.length === 0) return false;
  let changed = false;
  for (const step of a.steps) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
    if (typeof step.tool === 'string' && Object.hasOwn(step, 'arguments') && !Object.hasOwn(step, 'args')) {
      step.args = step.arguments;
      delete step.arguments;
      changed = true;
    }
  }
  if (!Object.hasOwn(a, 'observe') && a.steps.length > 1) {
    const last = a.steps[a.steps.length - 1];
    const tool = screenScope.stepTool(last);
    if (tool === 'get_window_state') {
      const merged = screenScope.stepArgs(last, tool);
      const observe = {};
      delete merged.scope;
      delete merged.display_id;
      delete merged.capture_id;
      delete merged.target;
      for (const [key, value] of Object.entries(merged)) {
        if (value !== undefined) observe[key] = value;
      }
      if (Object.keys(observe).length) {
        a.observe = observe;
        a.steps.pop();
        changed = true;
      }
    }
  }
  return changed;
}

// A batch's trailing observation is what tells the model what changed; when
// the caller omits it the batch ends silent and the model pays a second read
// round-trip. Add the driver's default latest diff only when the field is
// missing: an explicit observe (including null) is the caller's choice.
function applyBatchObservation(msg) {
  if (msg.params?.name !== 'run_steps') return false;
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  if (!Array.isArray(a.steps) || a.steps.length === 0) return false;
  if (Object.hasOwn(a, 'observe')) return false;
  a.observe = {};
  return true;
}

// Keep only the shape of the latest successful window read. Never reuse its
// pixels or element tokens. A direct action can then return a fresh observation
// in the same tool response, using the driver's stop-aware batch machinery.
let lastWindowRead = null;
let windowEpoch = 0;
const GUIDE_FRAME_MS = 30000;
const pendingWindowReads = new Map();
function trackWindowRead(msg) {
  const a = msg.params.arguments;
  const grant = readModeFile();
  if (msg.params.name !== 'get_window_state' || msg.id === undefined || grant.mode !== 'takeover' ||
      !grant.threadId || !Number.isFinite(grant.revision) || !a?.pid || !a.window_id ||
      a.display_only || a.screenshot_out_file || a.full_output || a.session !== grant.threadId) return;
  const shape = {};
  for (const key of ['query', 'max_depth', 'max_elements', 'max_image_dimension', 'max_dimension']) {
    if (Object.hasOwn(a, key)) shape[key] = a[key];
  }
  pendingWindowReads.set(msg.id, { pid: a.pid, window: a.window_id, session: a.session, revision: grant.revision,
    visual: a.include_accessibility_tree === false, shape });
  diagTrim(pendingWindowReads);
}

// Keep only screen positions from a snapshot. Never keep the control's
// label, value or image. A virtualized row only one pixel tall isn't visible.
function guideFrame(sc, top, image) {
  const bounds = sc?.window_bounds || top?.bounds;
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) ||
      bounds.width <= 0 || bounds.height <= 0) return null;
  const frame = { bounds, app: sc.app_name || top?.app_name, points: new Map() };
  if (image && sc.window_bounds && sc.screenshot_frame_valid !== false && typeof sc.capture_id === 'string' &&
      [sc.screenshot_width, sc.screenshot_height].every((n) => Number.isFinite(n) && n > 0)) {
    Object.assign(frame, { id: sc.capture_id, width: sc.screenshot_width, height: sc.screenshot_height });
  }
  if (Array.isArray(sc.elements)) {
    for (const el of sc.elements.slice(0, 500)) {
      const token = el?.element_token;
      const rect = el?.frame;
      if (typeof token !== 'string' || !token || !rect || el.visible === false || el.offscreen ||
          ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || rect.w <= 1 || rect.h <= 1) continue;
      const x = rect.x + rect.w / 2;
      const y = rect.y + rect.h / 2;
      if (x >= bounds.x && y >= bounds.y && x < bounds.x + bounds.width && y < bounds.y + bounds.height) {
        frame.points.set(token, { x, y });
      }
    }
  }
  return frame.id || frame.points.size ? frame : null;
}

function finishWindowRead(msg, top) {
  const read = pendingWindowReads.get(msg.id);
  if (!read) return;
  pendingWindowReads.delete(msg.id);
  const r = msg.result;
  if (read.epoch !== windowEpoch || !r || r.isError || r.structuredContent?.degraded_reason) return;
  const image = Array.isArray(r.content) && r.content.some((block) => block?.type === 'image');
  if (read.visual && !image) return;
  if (!read.visual && !r.structuredContent?.snapshot_id) return;
  if (image && !read.shape.query && r.structuredContent?.element_count < 20) read.visual = true;
  const sc = r.structuredContent;
  if (sc?.pid === read.pid && sc.window_id === read.window) read.guide = guideFrame(sc, top, image);
  lastWindowRead = { ...read, at: Date.now() };
}

function observeWindowAction(msg) {
  const read = lastWindowRead;
  const { name, arguments: a } = msg.params;
  if (!read || ACTION_SPEED === 'deliberate' || Date.now() - read.at > 30000 ||
      a?.session !== read.session || screenScope.isDesktopCall(name, a) ||
      !isAllowed('run_steps') || !isAllowed('get_window_state') ||
      !toolSchemas.get('run_steps')?.properties?.observe) return false;
  const grant = readModeFile();
  if (grant.mode !== 'takeover' || screenState() !== 'running' || grant.revision !== read.revision ||
      grant.threadId !== read.session || checkAppAccess('get_window_state', a)) return false;
  const observe = { ...read.shape, include_screenshot: read.visual };
  if (read.visual) {
    observe.include_accessibility_tree = false;
    observe.since = null;
  } else observe.since = 'latest';
  if (name === 'run_steps') {
    // Match the preceding query and limits: the driver's default 250 rows
    // cannot produce a diff against the relay's 160-row baseline.
    if (!Array.isArray(a.steps) || !a.steps.length || !a.observe || typeof a.observe !== 'object' ||
        Array.isArray(a.observe) || Object.keys(a.observe).length || a.app || a.window) return false;
    let pid = a.pid;
    let windowId = a.window_id;
    for (const step of a.steps) {
      const tool = screenScope.stepTool(step);
      const args = step?.args ?? step?.[tool] ?? step;
      if (!args || args.app || args.window || args.target || step.wait_for || step.expect) return false;
      pid = args.pid ?? pid;
      windowId = args.window_id ?? windowId;
      if (pid !== read.pid || windowId !== read.window) return false;
    }
    a.observe = observe;
    return true;
  }
  if (!INPUT_TOOLS.has(name) || a.pid !== read.pid || a.window_id !== read.window ||
      a.target || a.element_token || a.element_index != null || a.ref ||
      a.delivery_mode !== 'foreground' || a.post_action_wait !== 'none' ||
      !toolSchemas.get(name)?.properties?.post_action_wait) return false;
  msg.params.name = 'run_steps';
  msg.params.arguments = { session: read.session, steps: [{ tool: name, args: a }], observe };
  return true;
}

// In takeover the user wants to watch the window the agent drives, so the
// first action on a window raises it above CoCode. Later actions on the same
// window leave the stacking alone: re-raising on every call is what made the
// screen flicker.
let raised = { key: '', at: 0 };
function raiseTarget(msg, grant) {
  if (grant.mode !== 'takeover') return false;
  // Only input moves the window forward: a read must not steal the user's
  // focus, and CoCode sits in front between calls, so every write raises the
  // window it is about to drive. Two calls a moment apart target the same
  // window; raising twice only adds latency.
  if (!INPUT_TOOLS.has(msg.params?.name)) return false;
  const a = msg.params?.arguments;
  if (String(a?.delivery_mode).toLowerCase() !== 'foreground') return false;
  const pid = a && a.pid;
  const windowId = a && a.window_id;
  if (!pid || !windowId) return false;
  // The same target stays front across quick successive calls; raising it
  // again only inserts another driver round-trip into the hot path.
  const key = JSON.stringify([grant.threadId, grant.revision, pid, windowId]);
  sendInternal('tools/call', { name: 'bring_to_front', arguments: { pid, window_id: windowId } }, (request) => {
    // The raise queues independently of its input and must obey the same stop.
    if (dispatchRefusal(grant, request.params)) return true;
    const now = Date.now();
    if (raised.key === key && now - raised.at < 1500) return true;
    raised = { key, at: now };
    return false;
  });
  return true;
}

function applySession(msg) {
  const schema = toolSchemas.get(msg.params?.name);
  const props = schema && schema.properties;
  if (!props || typeof props !== 'object' || !Object.hasOwn(props, 'session')) return false;
  if (msg.params.arguments === undefined) msg.params.arguments = {};
  const a = msg.params.arguments;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  if (a.session === undefined || a.session === null || a.session === '') {
    // One agent cursor per conversation: the driver renders a cursor per
    // session key, so the thread id is what keeps two concurrent
    // conversations from sharing one pointer.
    a.session = currentCursorKey();
    ensureSessionCursor(a.session);
    return true;
  }
  return false;
}

/** A snapshot-based guide rechecks the front window without recapturing it. */
function prepareGuideCall(msg, grant) {
  const fail = (message) => (msg.id === undefined ? { drop: true } : {
    reply: { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message } }
  });
  const mode = screenMode();
  const state = screenState();
  if (mode !== 'window' && mode !== 'takeover') {
    return fail('Screen control is off for this conversation; turn it on before pointing at the screen.');
  }
  if (state === 'stopped') return fail('Screen control is stopped; ask the user to continue before pointing at the screen.');
  if (mode === 'takeover' && state !== 'running') return fail('Control has been handed back. Wait for the user before pointing.');
  if (!GUIDE_FILE) return fail('The on-screen guide is not available in this build.');
  const args = (msg.params && msg.params.arguments) || {};
  const raw = Array.isArray(args.annotations) ? args.annotations : [];
  const pixels = Object.hasOwn(args, 'capture_id');
  const tokens = raw.some((a) => a && Object.hasOwn(a, 'element_token'));
  const read = pixels || tokens ? lastWindowRead : null;
  const frame = read?.guide;
  if ((pixels || tokens) && (!frame || (pixels && (!frame.id || args.capture_id !== frame.id || tokens)) ||
      !frontReadSchema() || frontReadRefusal(grant) || read.session !== grant.threadId ||
      read.revision !== grant.revision || Date.now() - read.at > GUIDE_FRAME_MS)) {
    return fail('A guide needs a fresh front window read from this takeover. Use either element tokens or screenshot pixels.');
  }
  const annotations = [];
  for (const item of raw.slice(0, 5)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let { x, y } = item;
    if (tokens) {
      const point = frame.points.get(item.element_token);
      if (!point || x != null || y != null) return fail('Use a visible element_token from the latest front window read, without x/y.');
      ({ x, y } = point);
    } else if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (pixels) {
      if (x < 0 || x >= frame.width || y < 0 || y >= frame.height) return fail('Guide point outside the window screenshot.');
      x = frame.bounds.x + x * frame.bounds.width / frame.width;
      y = frame.bounds.y + y * frame.bounds.height / frame.height;
    }
    const text = typeof item.text === 'string' ? item.text.replace(/\s+/g, ' ').trim().slice(0, 90) : '';
    const ttlRaw = item.ttl_ms !== undefined ? item.ttl_ms : item.ttlMs;
    const ttlNum = Number(ttlRaw);
    const ttlMs = ttlRaw === undefined || ttlRaw === null || ttlRaw === '' || !Number.isFinite(ttlNum)
      ? 6000
      : Math.max(0, Math.min(60000, Math.round(ttlNum)));
    const ann = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, text, ttlMs };
    if (typeof item.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(item.color.trim())) ann.color = item.color.trim();
    if (item.arrow === false) ann.arrow = false;
    annotations.push(ann);
  }
  if (!annotations.length) return fail('cocode_guide needs at least one annotation with numeric x, y and a short text.');
  if (frame) {
    if (msg.id === undefined) return { drop: true };
    const params = { name: 'list_windows', arguments: { on_screen_only: true } };
    return { line: JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'tools/call', params }),
      grant, front: { guide: { read, annotations } } };
  }
  return publishGuide(msg.id, grant, annotations);
}

function publishGuide(id, grant, annotations, fromCapture = false) {
  const payload = { v: 1, at: Date.now(), id: `g${process.pid}-${++guideSeq}`, annotations, revision: grant.revision };
  if (fromCapture && process.platform !== 'darwin') payload.physicalPixels = true;
  try {
    fs.mkdirSync(path.dirname(GUIDE_FILE), { recursive: true });
    const tmp = `${GUIDE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, GUIDE_FILE);
  } catch (err) {
    return id === undefined ? { drop: true } : { reply: { jsonrpc: '2.0', id,
      error: { code: -32603, message: `Could not show the guide overlay: ${err.message}` } } };
  }
  if (id === undefined) return { drop: true };
  const secs = Math.max(...annotations.map((a) => a.ttlMs)) / 1000;
  return {
    reply: {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{
          type: 'text',
          text: `Guide shown: ${annotations.length} annotation(s) on screen ${secs ? `for up to ${secs}s` : 'until cleared'}. This only points; nothing was clicked.`
        }]
      }
    }
  };
}

function prepareClientMessage(line) {
  let msg;
  try { msg = JSON.parse(line); } catch (_) { return { line }; }
  if (msg?.method === 'tools/list' && msg.id !== undefined && !msg.params?.cursor) firstToolPages.add(msg.id);
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.method !== 'tools/call') return { line };
  const name = msg.params?.name;
  touchDaemon();
  // Pin one grant for the input and any internal raise. Sending the latter
  // can refresh the mode cache before the input itself reaches the queue.
  const grant = readModeFile(true);
  if (!isAllowed(name)) {
    if (msg.id === undefined) return { drop: true };
    return {
      reply: {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: `Tool '${String(name || '')}' is not allowed by CoCode` }
      }
    };
  }
  if (screenPaused()) {
    if (msg.id === undefined) return { drop: true };
    return {
      reply: {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: screenScope.PAUSED_MESSAGE }
      }
    };
  }
  if (name === GUIDE_TOOL_NAME) return prepareGuideCall(msg, grant);
  const narrowed = refuseForegroundInWindowMode(msg);
  if (narrowed) return { reply: narrowed };
  const scope = screenScope.check(
    name,
    msg.params && msg.params.arguments,
    screenMode(),
    screenState(),
    { desktopFallback: desktopFallbackActive() }
  );
  if (!scope.allowed) {
    if (msg.id === undefined) return { drop: true };
    return {
      reply: {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: scope.message }
      }
    };
  }
  // Sensitive apps are refused above (hard rule); the user's own per-app
  // decisions apply after that and before anything is forwarded to the driver.
  const appVerdict = checkAppAccess(name, msg.params && msg.params.arguments);
  if (appVerdict && !appVerdict.allowed) {
    if (msg.id === undefined) return { drop: true };
    return {
      reply: {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: appVerdict.message }
      }
    };
  }
  if (name === 'list_windows' && Object.hasOwn(msg.params.arguments || {}, 'observe_frontmost')) {
    return prepareFrontRead(msg, grant);
  }
  // An Escape meant for the app has to get past the indicator's global
  // shortcut. Touch the bypass file and hold this one call briefly so the
  // shortcut is down before the key is delivered.
  let escapeDelay = 0;
  if (ESC_BYPASS_FILE && name === 'press_key') {
    const a = msg.params && msg.params.arguments;
    const key = a && typeof a.key === 'string' ? a.key.toLowerCase() : '';
    const modified = a && Array.isArray(a.modifiers) && a.modifiers.length > 0;
    if (key === 'escape' && !modified) {
      try { fs.writeFileSync(ESC_BYPASS_FILE, String(Date.now())); } catch (_) {}
      escapeDelay = 260;
    }
  }
  if (msg.params && typeof msg.params === 'object') {
    let changed = false;
    // The query default must be evaluated before the image budget adds a max.
    if (prepareRead(msg)) changed = true;
    if (applyModeDelivery(msg)) changed = true;
    if (repairBatchShape(msg)) changed = true;
    if (routeSelfDrawnText(msg)) changed = true;
    if (applyBatchObservation(msg)) changed = true;
    if (applyPostActionWait(msg)) changed = true;
    raiseTarget(msg, grant);
    if (applyImageBudget(msg)) changed = true;
    if (applyElementBudget(msg)) changed = true;
    if (applySession(msg)) changed = true;
    trackWindowRead(msg);
    if (observeWindowAction(msg)) changed = true;
    if (applyScriptScope(msg)) changed = true;
    try { diagRequest(msg); } catch (_) {}
    const delayMs = Math.max(escapeDelay, paceDelayMs(name));
    return { line: changed ? JSON.stringify(msg) : line, delayMs, grant };
  }
  return { line, delayMs: paceDelayMs(name), grant };
}

// Internal requests (cursor setup and takeover raises) use a reserved string id; their responses are
// consumed before anything is written to the client.
const internalIds = new Set();
let internalSeq = 0;

function sendInternal(method, params, guard) {
  const id = `cocode-internal-${process.pid}-${++internalSeq}`;
  internalIds.add(id);
  link.send({ jsonrpc: '2.0', id, method, params }, {
    guard: guard && ((request) => {
      if (!guard(request)) return false;
      internalIds.delete(id);
      return true;
    })
  });
}

let cursorSetupStarted = false;
let cursorThemeTool = null;
let cursorMotionTool = null;
// A click waits for the agent cursor to arrive. At the driver's own pace
// (900 pt/s) that is most of a click: 0.9 s across a window. A fixed short
// glide still shows where the agent is going and lands with the click.
// Deliberate keeps the driver's pace; it is there to be watched.
const CURSOR_GLIDE_MS = { balanced: 160, fast: 90 }[ACTION_SPEED];
// Cursor keys this relay has already enabled + themed inside the driver.
// The driver keys cursors by `session`; setup used to configure only the
// literal 'cocode' key while every call was stamped with the conversation's
// threadId, so the cursor that moved was never the one configured here (and
// switching conversations could leave a second, differently coloured cursor
// lit on the same pointer).
const cursorPrepared = new Set();

/** The session key this relay stamps on cursors right now. */
function currentCursorKey() {
  return readModeFile().threadId || SESSION;
}

function themeAvailable(tool, result) {
  const props = tool?.inputSchema?.properties || {};
  const candidates = [];
  for (const value of [
    props.theme_id?.enum,
    tool?.themes,
    tool?._meta?.themes,
    tool?._meta?.['cua/themes'],
    tool?.inputSchema?.['x-themes'],
    result?.themes,
    result?.cursor_themes,
    result?.cursorThemes
  ]) {
    if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') candidates.push(item);
  }
  // `cua.default` is the driver's embedded theme when no explicit list is given.
  if (!candidates.length) return CURSOR_THEME === 'cua.default';
  return candidates.includes(CURSOR_THEME);
}

function scheduleCursorSetup(result) {
  if (cursorSetupStarted) return;
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  const byName = new Map(tools.filter((t) => t && typeof t.name === 'string').map((t) => [t.name, t]));
  if (!byName.has('set_agent_cursor_enabled')) return;
  cursorSetupStarted = true;
  const themeTool = byName.get('set_agent_cursor_theme');
  if (themeTool && themeAvailable(themeTool, result)) cursorThemeTool = themeTool;
  const motionTool = byName.get('set_agent_cursor_motion');
  if (motionTool?.inputSchema?.properties?.glide_duration_ms) cursorMotionTool = motionTool;
  ensureSessionCursor(currentCursorKey());
}

/**
 * Turn on the configured cursor for `key` and retire the key that was active
 * before. Called before a tool call reaches the driver, so the enable and
 * theme commands are already queued when the call that moves the cursor
 * arrives. The internal requests bypass prepareClientMessage and are answered
 * through `internalIds`.
 */
function ensureSessionCursor(key) {
  if (!cursorSetupStarted || !key || cursorPrepared.has(key)) return;
  if (!CURSOR_ENABLED) {
    // The resident driver is shared and starts with cursors on. Left alone it
    // would draw one the user switched off, and make each click wait for it.
    cursorPrepared.add(key);
    sendInternal('tools/call', {
      name: 'set_agent_cursor_enabled',
      arguments: { session: key, enabled: false }
    });
    return;
  }
  for (const old of [...cursorPrepared]) {
    if (old === key) continue;
    cursorPrepared.delete(old);
    sendInternal('tools/call', {
      name: 'set_agent_cursor_enabled',
      arguments: { session: old, enabled: false }
    });
  }
  cursorPrepared.add(key);
  sendInternal('tools/call', {
    name: 'set_agent_cursor_enabled',
    arguments: { session: key, enabled: true }
  });
  if (cursorThemeTool) {
    sendInternal('tools/call', {
      name: 'set_agent_cursor_theme',
      arguments: { session: key, theme_id: CURSOR_THEME }
    });
  }
  if (cursorMotionTool && CURSOR_GLIDE_MS) {
    sendInternal('tools/call', {
      name: 'set_agent_cursor_motion',
      arguments: { session: key, glide_duration_ms: CURSOR_GLIDE_MS }
    });
  }
}

// Process client -> driver lines.
let input = '';
const decoder = new StringDecoder('utf8');
const reply = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

function sameGrant(a, b) {
  return a && a.threadId === b.threadId && a.mode === b.mode && a.revision === b.revision;
}

// Even a validly dispatched call can finish after another conversation takes
// over. Never let its failure open desktop reads or yield the new session.
const dispatched = new Map();
function dispatchRefusal(grant, params) {
  const now = readModeFile(true);
  if (screenPaused()) return screenScope.PAUSED_MESSAGE;
  const scope = screenScope.check(params.name, params.arguments, now.mode, screenState(),
    { desktopFallback: desktopFallbackActive() });
  if (!scope.allowed) return scope.message;
  if (!sameGrant(grant, now)) {
    return 'Screen control changed before dispatch. Nothing was sent. Read the current window again.';
  }
  return checkAppAccess(params.name, params.arguments)?.message;
}

function fromClient(line, continuation) {
  const prepared = prepareClientMessage(line);
  if (prepared.drop) return;
  if (prepared.reply) { reply(prepared.reply); return; }
  const grant = continuation?.grant || prepared.grant;
  const front = continuation?.front || prepared.front;
  // A call with no delay of its own can still queue behind an earlier
  // action or a reconnect. A stop followed by a new grant is still a stop
  // for work issued under the old one.
  link.send(prepared.line, {
    delayMs: prepared.delayMs,
    guard: (msg) => {
      if (msg?.method !== 'tools/call' || !msg.params) return false;
      const { id, params } = msg;
      const message = dispatchRefusal(grant, params) || (front && frontReadRefusal(grant, front.target));
      if (!message) {
        if (!screenScope.isReadOnly(params.name) || params.name === 'get_window_state') {
          windowEpoch++;
          if (lastWindowRead) delete lastWindowRead.guide;
          const read = pendingWindowReads.get(id);
          if (read) read.epoch = windowEpoch;
        }
        if (id !== undefined) dispatched.set(id, { grant, front });
        return false;
      }
      dispatched.delete(id);
      pendingWindowReads.delete(id);
      diagCalls.delete(String(id));
      if (id !== undefined) reply({ jsonrpc: '2.0', id, error: { code: -32602, message } });
      return true;
    }
  });
}

process.stdin.on('data', (chunk) => {
  input += decoder.write(chunk);
  let end;
  while ((end = input.indexOf('\n')) !== -1) {
    const line = input.slice(0, end);
    input = input.slice(end + 1);
    fromClient(line);
  }
});
process.stdin.on('end', () => {
  const rest = input + decoder.end();
  if (rest.trim()) fromClient(rest);
  link.end();
});

// How long the driver may take before a call counts as stuck. The long ones
// have budgets of their own (a script 120 s, typing 100 s); anything else that
// is silent for a minute is not coming back, and the calls behind it wait.
const CALL_LIMIT_MS = 60000;
const LONG_CALL_LIMIT_MS = 170000;
const LONG_CALLS = new Set(['run_steps', 'run_script', 'type_text', 'launch_app']);
function callLimit(msg) {
  if (msg.method !== 'tools/call') return CALL_LIMIT_MS;
  const name = String(msg.params?.name || '');
  const asked = Number(msg.params?.arguments?.timeout_ms) || 0;
  const limit = LONG_CALLS.has(name) || name.startsWith('browser_') ? LONG_CALL_LIMIT_MS : CALL_LIMIT_MS;
  return Math.max(limit, Math.min(asked, 120000) + 15000);
}

const LOST_TEXT = {
  restarted: 'The screen driver restarted while this call was running. It may or may not have taken effect.',
  hung: 'The screen driver did not answer this call in time and was restarted. It may or may not have taken effect.',
  unavailable: 'The screen driver could not be started, so nothing was done.'
};
/** A call that will not be answered any more: say so instead of leaving the turn waiting. */
function lostCall(lostId, { name, reason }) {
  dispatched.delete(lostId);
  firstToolPages.delete(lostId);
  pendingWindowReads.delete(lostId);
  if (internalIds.delete(lostId)) return;
  const id = lostId;
  diagCalls.delete(String(id));
  if (!name) { reply({ jsonrpc: '2.0', id, error: { code: -32603, message: LOST_TEXT[reason] } }); return; }
  const result = {
    isError: true,
    content: [{ type: 'text', text: `${name}: ${LOST_TEXT[reason]}` }],
    structuredContent: { code: reason === 'unavailable' ? 'driver_unavailable' : 'driver_restarted', effect: 'unknown' }
  };
  screenErrors.annotateResult(result, { mode: screenMode() });
  reply({ jsonrpc: '2.0', id, result });
}

const link = new DriverLink({
  command,
  args,
  directArgs,
  onLine: fromDriver,
  onLost: lostCall,
  // A new driver knows no cursor, no raised window and none of the old frames.
  onRestart: () => {
    lastWindowRead = null;
    sparseWindows.clear();
    pendingWindowReads.clear();
    cursorPrepared.clear();
    raised = { key: '', at: 0 };
    if (cursorSetupStarted) ensureSessionCursor(currentCursorKey());
  },
  onExit: (code) => { process.exitCode = code === null ? 1 : code; process.stdin.destroy(); },
  isRead: (name) => screenScope.isReadOnly(name) || name === 'get_desktop_state',
  limitMs: callLimit,
  log: (text) => process.stderr.write(`[cocode-relay] ${text}\n`)
});

/*
 * Picture-in-picture feed. CoCode can show a small live preview of the app the
 * agent is operating (see screen-indicator.cjs). This relay is the one place
 * that sees every screenshot whichever engine is running, so it keeps the latest
 * in COCODE_PIP_DIR — but only while the app has put `.enabled` there, so no
 * screenshot touches the disk unless a preview is actually on screen.
 */
const PIP_DIR = process.env.COCODE_PIP_DIR || '';
let pipAt = 0;
let pipWriting = false;
let pipEnabled = false;
let pipEnabledAt = 0;
const MIN_FRAME_GAP_MS = 350;
const PIP_ENABLED_CACHE_MS = 800;

function pipOn(now) {
  if (now - pipEnabledAt < PIP_ENABLED_CACHE_MS) return pipEnabled;
  try { pipEnabled = fs.existsSync(path.join(PIP_DIR, '.enabled')); } catch (_) { pipEnabled = false; }
  pipEnabledAt = now;
  return pipEnabled;
}

async function writePipFrame(name, data, tmpDir) {
  const tmp = path.join(tmpDir, `.${name}.${process.pid}.tmp`);
  await fs.promises.writeFile(tmp, data, { mode: 0o600 });
  await fs.promises.rename(tmp, path.join(tmpDir, name));
}

function teeFrame(r) {
  if (!PIP_DIR) return;
  try {
    const img = (r.content || []).find((c) => c && c.type === 'image' && typeof c.data === 'string' && c.data);
    if (!img) return;
    const now = Date.now();
    if (now - pipAt < MIN_FRAME_GAP_MS) return;
    if (pipWriting) return; // never queue frames behind a slow disk
    if (!pipOn(now)) return;
    pipAt = now;
    const sc = r.structuredContent && typeof r.structuredContent === 'object' ? r.structuredContent : {};
    const ext = /jpe?g/i.test(img.mimeType || '') ? 'jpg' : 'png';
    const file = `frame-${process.pid}.${ext}`;
    const bytes = Buffer.from(img.data, 'base64');
    const meta = JSON.stringify({ seq: now, at: now, file, app: sc.app_name || '', title: sc.window_title || '', width: Number(sc.screenshot_width) || 0, height: Number(sc.screenshot_height) || 0 });
    pipWriting = true;
    // Off the forwarding path: the model's tool result must not wait for disk.
    Promise.resolve()
      .then(() => writePipFrame(file, bytes, PIP_DIR))
      .then(() => writePipFrame('latest.json', meta, PIP_DIR))
      .catch(() => {})
      .finally(() => { pipWriting = false; });
  } catch (_) {
    pipWriting = false;
    // A preview is a courtesy: never let it disturb the tool result.
  }
}

/** A window-level failure that means "this app has no usable window". */
function noteWindowFallback(hit, result) {
  if (!hit || !hit.code || screenMode() !== 'window') return;
  if (!FALLBACK_CODES.has(hit.code)) return;
  openDesktopFallback(hit.code);
  const content = Array.isArray(result.content) ? result.content : [];
  const block = content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
  if (!block || block.text.includes('code=desktop_fallback')) return;
  block.text = `${block.text.replace(/\s+$/, '')}\n[cocode-recovery] code=desktop_fallback retryable=yes next=the window is unusable, so get_desktop_state may be read for 3 minutes to see what is going on. Clicking or typing on the whole screen would take the pointer and keyboard from the user, so it stays blocked: try an element_token or set_value in the window, or ask the user to switch to 接管.`;
}

function rewrite(msg, grant) {
  const firstToolPage = firstToolPages.delete(msg.id);
  const r = msg && msg.result;
  if (!r || typeof r !== 'object') return msg;
  // Read structuredContent before the image branch deletes it below.
  try { noteUserInterruption(r, grant); } catch (_) {}
  try { diagResult(msg); } catch (_) {}
  // A failed screen call gets one machine-readable "what next" line so the
  // model recovers instead of retrying the same call.
  if (r.isError) {
    let hit = null;
    try {
      hit = screenErrors.annotateResult(r, { mode: screenMode(), desktopFallback: desktopFallbackActive() });
    } catch (_) {}
    if (sameGrant(grant, readModeFile(true))) {
      try { noteWindowFallback(hit, r); } catch (_) {}
    }
  }
  if (Array.isArray(r.tools)) {
    const allTools = r.tools;
    if (firstToolPage) {
      toolSchemas.clear();
      targetedReadDefault = false;
    }
    for (const t of allTools) {
      if (!t || typeof t !== 'object') continue;
      if (t.name && t.inputSchema && typeof t.inputSchema === 'object') toolSchemas.set(t.name, t.inputSchema);
      delete t.outputSchema;
      const props = t.inputSchema?.properties;
      if (t.name === 'get_window_state' && props?.query && props.include_screenshot?.type === 'boolean') {
        targetedReadDefault = true;
        const note = 'CoCode: a nonempty text query without capture options returns the tree only. Set include_screenshot:true to also see the window.';
        t.description = `${note}\n${t.description || ''}`.trim();
      }
      // Keep the driver's full schema for dispatch, hide host-only fields
      // from the client, and describe the fallback even across mode changes.
      if (t.name === 'run_script' && t.inputSchema) {
        if (supportsScriptScope()) {
          const properties = { ...props };
          delete properties.screen_scope;
          t.inputSchema = { ...t.inputSchema, properties };
        } else {
          t.description = 'CoCode: takeover only on this driver. In window mode use run_steps with observe.\n' + (t.description || '');
        }
      }
    }
    scheduleCursorSetup(r);
    if (allowedTools) r.tools = allTools.filter((t) => t && isAllowed(t.name));
    const list = r.tools.find((t) => t?.name === 'list_windows');
    const observe = list && frontReadSchema();
    if (observe) {
      list.inputSchema = { ...list.inputSchema, properties: { ...list.inputSchema.properties, observe_frontmost: observe } };
      list.description = 'CoCode: in takeover use observe_frontmost:{} to locate and read the current window in one call.\n' + (list.description || '');
    }
    if (Array.isArray(r.tools) && !r.tools.some((t) => t && t.name === GUIDE_TOOL_NAME)) r.tools = [...r.tools, GUIDE_TOOL];
  }
  noteSparseSurface(r);
  // Remember pid -> app before an image result drops structuredContent.
  rememberAppsFromResult(r);
  if (Array.isArray(r.content) && r.content.some((c) => c && c.type === 'image')) {
    teeFrame(r);
    const sc = r.structuredContent;
    // The image replaces structuredContent for clients that keep one payload,
    // but the identifiers that bind a coordinate to the picture must survive.
    // A batch keeps its observation one level down, under observation.state.
    if (sc && typeof sc === 'object') {
      const inner = sc.observation && typeof sc.observation === 'object' ? sc.observation.state : null;
      const frame = inner && typeof inner === 'object' ? { ...sc, ...inner } : sc;
      const bits = [];
      if (frame.capture_id) bits.push(`capture_id=${frame.capture_id}`);
      if (frame.snapshot_id) bits.push(`snapshot_id=${frame.snapshot_id}`);
      if (frame.screenshot_width && frame.screenshot_height) {
        bits.push(`image ${frame.screenshot_width}x${frame.screenshot_height}`);
      }
      if (frame.effect) bits.push(`effect=${frame.effect}`);
      if (bits.length) r.content.push({ type: 'text', text: `[capture] ${bits.join(' ')}` });
    }
    if (r.structuredContent) delete r.structuredContent;
  }
  return msg;
}

// Keep the original grant across both reads, including retries on reconnect.
// The list and titles of unrelated windows never go to the model.
function handleFrontRead(msg, grant, front) {
  const fail = (message) => {
    pendingWindowReads.delete(msg.id);
    diagCalls.delete(String(msg.id));
    reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message } });
    return true;
  };
  const denied = frontReadRefusal(grant, front.target);
  if (denied) return fail(denied);
  const result = msg.result;
  if (msg.error || result?.isError) return false;
  const state = result?.structuredContent;
  if (!front.target) {
    const top = screenScope.frontWindow(state?.windows);
    if (!top) return fail('No unambiguous eligible front window. Do not guess or try the window behind it. Ask which window to use.');
    const { pid, window_id, app_name } = top;
    if (front.guide) {
      const { read, annotations } = front.guide;
      const frame = read.guide;
      if (!frame || read !== lastWindowRead || Date.now() - read.at > GUIDE_FRAME_MS ||
          pid !== read.pid || window_id !== read.window || (frame.app && frame.app !== app_name) ||
          ['x', 'y', 'width', 'height'].some((key) => frame.bounds[key] !== top.bounds?.[key])) {
        return fail('The front window changed. Take a fresh window screenshot before pointing.');
      }
      const refused = frontReadRefusal(grant, top);
      if (refused) return fail(refused);
      reply(publishGuide(msg.id, grant, annotations, true).reply);
      return true;
    }
    rememberAppForPid(pid, app_name);
    const args = { ...front.observe, pid, window_id };
    if (args.include_screenshot == null) args.include_screenshot = args.include_accessibility_tree === false;
    fromClient(JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'tools/call',
      params: { name: 'get_window_state', arguments: args } }), { grant, front: { target: { pid, window_id, app_name, bounds: top.bounds } } });
    return true;
  }
  const { pid, window_id, app_name } = front.target;
  if (state?.pid !== pid || state.window_id !== window_id || (state.app_name != null && state.app_name !== app_name) ||
      state.on_current_space === false || state.is_on_screen === false || state.minimized || state.is_minimized) {
    return fail('Window identity changed. Locate the requested window again.');
  }
  result.content = [{ type: 'text', text: `[window] pid=${pid} window_id=${window_id}` },
    ...(Array.isArray(result.content) ? result.content : [])];
  return false;
}

/** One line from the driver, on its way to the client. */
function fromDriver(line, msg) {
  if (!msg) { process.stdout.write(`${line}\n`); return; }
  if (internalIds.delete(msg.id)) return;
  const { grant, front } = dispatched.get(msg.id) || {};
  dispatched.delete(msg.id);
  if (front && handleFrontRead(msg, grant, front)) return;
  finishWindowRead(msg, front?.target);
  let out = line;
  try { out = JSON.stringify(rewrite(msg, grant)); } catch (_) {}
  process.stdout.write(`${out}\n`);
}

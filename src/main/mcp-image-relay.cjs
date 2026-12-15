'use strict';

/*
 * stdio relay between CoCode's MCP client (codex / Claude / Gemini) and a Cua
 * Driver MCP server.
 *
 * Besides forwarding JSON-RPC lines it:
 *  - enforces COCODE_MCP_ALLOWED_TOOLS for every engine (tools/list + tools/call);
 *  - removes `structuredContent` (and tools' `outputSchema`) when a result carries
 *    an image, so codex falls back to the content list instead of dropping pixels;
 *  - caps screenshot long edges by default when the driver advertises the field;
 *  - injects a stable session label into tools that declare `session`;
 *  - enables the native coloured agent cursor for that session (once).
 *
 *   ELECTRON_RUN_AS_NODE=1 <electron> mcp-image-relay.cjs <command> [args...]
 */

const { spawn } = require('child_process');
const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const path = require('path');

const [command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });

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
const rawMaxImageDimension = process.env.COCODE_MCP_MAX_IMAGE_DIMENSION;
if (rawMaxImageDimension !== undefined && String(rawMaxImageDimension).trim() !== '') {
  const parsed = Number(rawMaxImageDimension);
  if (Number.isInteger(parsed) && parsed >= 0) maxImageDimension = parsed;
}

function isAllowed(name) {
  return !allowedTools || (typeof name === 'string' && allowedTools.has(name));
}

// inputSchema seen in tools/list, keyed by tool name. Defaults are only injected
// after discovery, so drivers that predate these options never receive them.
const toolSchemas = new Map();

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
  if (Object.hasOwn(a, 'max_image_dimension') || Object.hasOwn(a, 'max_dimension')) return false;
  if (hasImageField) {
    a.max_image_dimension = maxImageDimension;
    return true;
  }
  a.max_dimension = maxImageDimension;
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
    a.session = SESSION;
    return true;
  }
  return false;
}

function prepareClientMessage(line) {
  let msg;
  try { msg = JSON.parse(line); } catch (_) { return { line }; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.method !== 'tools/call') return { line };
  const name = msg.params?.name;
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
  if (msg.params && typeof msg.params === 'object') {
    let changed = false;
    // The query default must be evaluated before the image budget adds a max.
    if (prepareRead(msg)) changed = true;
    if (applyImageBudget(msg)) changed = true;
    if (applySession(msg)) changed = true;
    if (changed) return { line: JSON.stringify(msg) };
  }
  return { line };
}

// Internal requests (cursor setup) use a reserved string id; their responses are
// consumed before anything is written to the client.
const internalIds = new Set();
let internalSeq = 0;

function sendToChild(obj) {
  if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return false;
  try {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch (_) {
    return false;
  }
}

function sendInternal(method, params) {
  const id = `cocode-internal-${process.pid}-${++internalSeq}`;
  internalIds.add(id);
  const timer = setTimeout(() => internalIds.delete(id), 30000);
  timer.unref?.();
  const sent = sendToChild({ jsonrpc: '2.0', id, method, params });
  if (!sent) internalIds.delete(id);
  return sent;
}

let cursorSetupStarted = false;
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
  if (cursorSetupStarted || !CURSOR_ENABLED) return;
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  const byName = new Map(tools.filter((t) => t && typeof t.name === 'string').map((t) => [t.name, t]));
  if (!byName.has('set_agent_cursor_enabled')) return;
  cursorSetupStarted = true;
  sendInternal('tools/call', {
    name: 'set_agent_cursor_enabled',
    arguments: { session: SESSION, enabled: true }
  });
  const themeTool = byName.get('set_agent_cursor_theme');
  if (!themeTool || !themeAvailable(themeTool, result)) return;
  sendInternal('tools/call', {
    name: 'set_agent_cursor_theme',
    arguments: { session: SESSION, theme_id: CURSOR_THEME }
  });
}

// Process client -> driver lines.
let input = '';
const decoder = new StringDecoder('utf8');
process.stdin.pipe(new Transform({
  transform(chunk, _, done) {
    input += decoder.write(chunk);
    let end;
    while ((end = input.indexOf('\n')) !== -1) {
      const line = input.slice(0, end);
      input = input.slice(end + 1);
      const prepared = prepareClientMessage(line);
      if (prepared.drop) continue;
      if (prepared.reply) process.stdout.write(`${JSON.stringify(prepared.reply)}\n`);
      else this.push(`${prepared.line}\n`);
    }
    done();
  },
  flush(done) { done(null, input + decoder.end()); }
})).pipe(child.stdin);
child.on('close', (code) => { process.exitCode = code === null ? 1 : code; process.stdin.destroy(); });
child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') process.stderr.write(`${err.message}\n`); });

/*
 * Picture-in-picture feed. CoCode can show a small live preview of the app the
 * agent is operating (see screen-indicator.cjs). This relay is the one place
 * that sees every screenshot whichever engine is running, so it keeps the latest
 * in COCODE_PIP_DIR — but only while the app has put `.enabled` there, so no
 * screenshot touches the disk unless a preview is actually on screen.
 */
const PIP_DIR = process.env.COCODE_PIP_DIR || '';
let pipAt = 0;
const MIN_FRAME_GAP_MS = 350;

function teeFrame(r) {
  if (!PIP_DIR) return;
  try {
    const img = (r.content || []).find((c) => c && c.type === 'image' && typeof c.data === 'string' && c.data);
    if (!img) return;
    const now = Date.now();
    if (now - pipAt < MIN_FRAME_GAP_MS) return;
    if (!fs.existsSync(path.join(PIP_DIR, '.enabled'))) return;
    pipAt = now;
    const sc = r.structuredContent && typeof r.structuredContent === 'object' ? r.structuredContent : {};
    const ext = /jpe?g/i.test(img.mimeType || '') ? 'jpg' : 'png';
    const file = `frame-${process.pid}.${ext}`;
    const write = (name, data) => {
      const tmp = path.join(PIP_DIR, `.${name}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, path.join(PIP_DIR, name));
    };
    write(file, Buffer.from(img.data, 'base64'));
    // The clock doubles as the sequence number: several relays (one per open
    // conversation) feed the same preview and must stay comparable.
    // The pixel size of the picture: the agent's click coordinates refer to it.
    write('latest.json', JSON.stringify({ seq: now, at: now, file, app: sc.app_name || '', title: sc.window_title || '', width: Number(sc.screenshot_width) || 0, height: Number(sc.screenshot_height) || 0 }));
  } catch (_) {
    // A preview is a courtesy: never let it disturb the tool result.
  }
}

function rewrite(msg) {
  const r = msg && msg.result;
  if (!r || typeof r !== 'object') return msg;
  if (Array.isArray(r.tools)) {
    const allTools = r.tools;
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
    }
    scheduleCursorSetup(r);
    if (allowedTools) r.tools = allTools.filter((t) => t && isAllowed(t.name));
  }
  if (Array.isArray(r.content) && r.content.some((c) => c && c.type === 'image')) {
    teeFrame(r);
    if (r.structuredContent) delete r.structuredContent;
  }
  return msg;
}

let buf = '';
// One UTF-8 stream, not per-chunk decoding: a character split across chunks
// would otherwise turn into U+FFFD (window titles, OCR text).
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (_) {
      process.stdout.write(`${line}\n`);
      continue;
    }
    if (msg && typeof msg === 'object' && internalIds.has(msg.id)) {
      internalIds.delete(msg.id);
      continue;
    }
    let out = line;
    try { out = JSON.stringify(rewrite(msg)); } catch (_) {}
    process.stdout.write(`${out}\n`);
  }
});
child.stdout.on('end', () => {
  if (buf.trim()) process.stdout.write(buf);
});

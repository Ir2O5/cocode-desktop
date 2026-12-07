'use strict';

/*
 * stdio relay between codex and an MCP server whose tool results carry both an
 * image and `structuredContent` (Cua Driver's screenshots). codex forwards the
 * structured JSON as text and drops the image, so the model never sees the
 * screen. This relay removes `structuredContent` (and tools' `outputSchema`)
 * whenever a result contains an image, so codex falls back to the content list.
 *
 *   ELECTRON_RUN_AS_NODE=1 <electron> mcp-image-relay.cjs <command> [args...]
 */

const { spawn } = require('child_process');
const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');

const [command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });

// Only change defaults that this particular driver has advertised. Older
// separately installed drivers can still be used by the same relay.
let targetedReadDefault = false;
function prepareRead(msg) {
  if (!targetedReadDefault || msg?.method !== 'tools/call' || msg.params?.name !== 'get_window_state') return false;
  const a = msg.params.arguments;
  if (!a || typeof a.query !== 'string' || !a.query.trim()) return false;
  if (['include_screenshot', 'screenshot_out_file', 'max_image_dimension', 'max_dimension', 'capture_mode',
    'display_only', 'full_output'].some((key) => Object.hasOwn(a, key)) || a.include_accessibility_tree === false) return false;
  a.include_screenshot = false;
  return true;
}

// MCP stdio is newline-delimited; a chunk boundary is not a message or a
// character boundary. Keep backpressure when forwarding long action batches.
let input = '';
const decoder = new StringDecoder('utf8');
process.stdin.pipe(new Transform({
  transform(chunk, _, done) {
    input += decoder.write(chunk);
    let end;
    while ((end = input.indexOf('\n')) !== -1) {
      let line = input.slice(0, end);
      input = input.slice(end + 1);
      if (targetedReadDefault) {
        try {
          const msg = JSON.parse(line);
          if (prepareRead(msg)) line = JSON.stringify(msg);
        } catch (_) {}
      }
      this.push(`${line}\n`);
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
const fs = require('fs');
const path = require('path');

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
    for (const t of r.tools) {
      delete t.outputSchema;
      const props = t.inputSchema?.properties;
      if (t.name === 'get_window_state' && props?.query && props.include_screenshot?.type === 'boolean') {
        targetedReadDefault = true;
        const note = 'CoCode: a nonempty text query without capture options returns the tree only. Set include_screenshot:true to also see the window.';
        t.description = `${note}\n${t.description || ''}`.trim();
      }
    }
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
    let out = line;
    try {
      out = JSON.stringify(rewrite(JSON.parse(line)));
    } catch (_) {}
    process.stdout.write(`${out}\n`);
  }
});
child.stdout.on('end', () => {
  if (buf.trim()) process.stdout.write(buf);
});

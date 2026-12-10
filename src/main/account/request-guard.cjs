'use strict';

/*
 * Request hygiene for the account gateway.
 *
 * Vision tools inline every screenshot as a base64 data URL, so a long
 * screenshot-iteration turn can push a single request past 30 MB. On a
 * cross-border link that is a minute-plus upload and the upstream drops the
 * request long before the body finishes arriving — the turn then waits for a
 * reply that never comes and the UI spins forever.
 *
 * Preserve conversation history by default. Only deterministic per-image
 * resizing is automatic. Image dropping and tool-output truncation are
 * available solely to legacy callers that explicitly set keepContent:false.
 *
 * Everything here is best-effort: on any surprise we hand back the original
 * buffer so the request still goes out untouched.
 */

const HARD_LIMIT_BYTES = 9 * 1024 * 1024; // aim to get the body under this
const MAX_EDGE = 1568; // Anthropic's recommended longest edge
const JPEG_QUALITY = 82;
const KEEP_IMAGES = 6; // newest images that always survive
const RESIZE_MIN_BYTES = 96 * 1024; // smaller images are left alone
const TOOL_OUTPUT_KEEP_CHARS = 4000;
const IMAGE_STUB = '[image omitted: dropped to keep the request under the upload limit]';
const OUTPUT_STUB = '…[truncated to keep the request under the upload limit]';

let nativeImage;
try {
  ({ nativeImage } = require('electron'));
} catch (_) {}

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Re-encoding is a decode + resize + JPEG encode per image, and the same images
// ride along on every request. Cache the result by content hash so a long
// screenshot session pays for it once.
const REENCODE_CACHE = new Map();
const REENCODE_CACHE_MAX = 64;

/** Re-encode one data URL down to MAX_EDGE / JPEG. Returns null when unavailable. */
function reencode(url) {
  if (!nativeImage || typeof nativeImage.createFromDataURL !== 'function') return null;
  // Already small and already JPEG: leave the bytes alone.
  if (/^data:image\/jpe?g/i.test(url) && url.length < 300 * 1024) return null;
  const key = crypto.createHash('sha1').update(url).digest('base64');
  const cached = REENCODE_CACHE.get(key);
  if (cached) return cached;
  try {
    const img = nativeImage.createFromDataURL(url);
    if (!img || img.isEmpty()) return null;
    const { width, height } = img.getSize();
    const longest = Math.max(width, height);
    let out = img;
    if (longest > MAX_EDGE) {
      const k = MAX_EDGE / longest;
      out = img.resize({
        width: Math.max(1, Math.round(width * k)),
        height: Math.max(1, Math.round(height * k)),
        quality: 'good'
      });
    }
    const jpeg = out.toJPEG(JPEG_QUALITY);
    if (!jpeg || !jpeg.length) return null;
    const next = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    if (REENCODE_CACHE.size >= REENCODE_CACHE_MAX) REENCODE_CACHE.delete(REENCODE_CACHE.keys().next().value);
    REENCODE_CACHE.set(key, next);
    return next;
  } catch (_) {
    return null;
  }
}

const isDataImage = (v) => typeof v === 'string' && v.startsWith('data:image/');

// Images dropped from the request are kept on disk so the model can still reach
// them (`view_image <path>`) instead of losing the screenshot for good.
let cacheDir = null;
function imageCacheDir() {
  if (cacheDir) return cacheDir;
  try {
    const { app } = require('electron');
    cacheDir = path.join(app.getPath('userData'), 'image-cache');
  } catch (_) {
    cacheDir = path.join(os.tmpdir(), 'cocode-image-cache');
  }
  return cacheDir;
}

/** Persist one inline image and return its absolute path (null on failure). */
function stashImage(dataUrl) {
  const m = /^data:image\/([a-z0-9.+-]+);base64,/i.exec(dataUrl.slice(0, 64));
  if (!m) return null;
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase().replace(/[^a-z0-9]/g, '');
  try {
    const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
    if (!bytes.length) return null;
    const dir = imageCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${crypto.createHash('sha1').update(bytes).digest('hex')}.${ext}`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
    return file;
  } catch (_) {
    return null;
  }
}

/**
 * Collect every inline image in transcript order (oldest first).
 * Handles both the Responses shape ({type:'input_image', image_url:'data:…'})
 * and the Chat Completions shape ({type:'image_url', image_url:{url:'data:…'}}).
 */
function collectImages(root) {
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const el = node[i];
        if (el && typeof el === 'object' && !Array.isArray(el)) {
          const url = typeof el.image_url === 'string'
            ? el.image_url
            : (el.image_url && typeof el.image_url === 'object' ? el.image_url.url : null);
          if (isDataImage(url) && (el.type === 'input_image' || el.type === 'image_url' || el.type === 'output_image')) {
            found.push({ arr: node, idx: i, kind: el.type, get: () => url, set: (v) => {
              if (typeof el.image_url === 'string') el.image_url = v;
              else if (el.image_url && typeof el.image_url === 'object') el.image_url.url = v;
            } });
          }
          // Gemini native shapes carry bytes under parts[].inlineData.
          const inline = el.inlineData || el.inline_data;
          if (inline && typeof inline === 'object' && typeof inline.data === 'string'
              && /^image\//i.test(String(inline.mimeType || inline.mime_type || ''))) {
            const mime = () => inline.mimeType || inline.mime_type;
            found.push({ arr: node, idx: i, kind: 'inline_data',
              get: () => `data:${mime()};base64,${inline.data}`,
              set: (v) => {
                const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(v);
                if (!m) return;
                if ('mimeType' in inline) inline.mimeType = m[1]; else inline.mime_type = m[1];
                inline.data = m[2];
              } });
          }
        }
        visit(el);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'image_url') continue;
      visit(node[key]);
    }
  };
  visit(root);
  return found;
}

/** Collect oversized tool outputs in transcript order (oldest first). */
function collectToolOutputs(root) {
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const el of node) visit(el);
      return;
    }
    if (node.type === 'function_call_output' && typeof node.output === 'string' && node.output.length > TOOL_OUTPUT_KEEP_CHARS) {
      found.push(node);
      return;
    }
    if (node.role === 'tool' && typeof node.content === 'string' && node.content.length > TOOL_OUTPUT_KEEP_CHARS) {
      found.push({ type: 'tool', get content() { return node.content; }, set content(v) { node.content = v; } });
      return;
    }
    // Gemini native tool results: parts[].functionResponse.response.<field>.
    const fr = node.functionResponse || node.function_response;
    if (fr && fr.response && typeof fr.response === 'object' && !Array.isArray(fr.response)) {
      for (const key of Object.keys(fr.response)) {
        const value = fr.response[key];
        if (typeof value === 'string' && value.length > TOOL_OUTPUT_KEEP_CHARS) {
          found.push({ type: 'function_response', get output() { return fr.response[key]; }, set output(v) { fr.response[key] = v; } });
        }
      }
      return;
    }
    for (const key of Object.keys(node)) visit(node[key]);
  };
  visit(root);
  return found;
}

function sizeOf(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch (_) {
    return Infinity;
  }
}

/**
 * Shrink a JSON request body so it can actually be uploaded.
 *
 * Images are handled on every request, not only above the upload limit: a
 * 126 KB screenshot is well under any body limit but still travels as ~168k
 * base64 characters, and every turn re-sends it. Deterministic resizing reduces
 * upload size without a moving window that rewrites previously cached history.
 *
 * Content preservation is the default, even when a caller omits its options.
 * The production proxy also sets `keepContent` explicitly.
 * Legacy explicit callers can still opt into the lossy size guard.
 *
 * @param {Buffer} buffer  raw body
 * @param {string} contentType
 * @param {{keepContent?: boolean}} [opts]
 * @returns {{buffer: Buffer, stats: object|null}} stats is null when untouched
 */
function shrinkRequest(buffer, contentType, { keepContent = true } = {}) {
  if (!buffer || !buffer.length) return { buffer, stats: null };
  if (contentType && !/json/i.test(contentType)) return { buffer, stats: null };

  let body;
  try {
    body = JSON.parse(buffer.toString('utf8'));
  } catch (_) {
    return { buffer, stats: null };
  }
  if (!body || typeof body !== 'object') return { buffer, stats: null };

  const stats = { before: buffer.length, after: buffer.length, resized: 0, dropped: 0, truncated: 0, stripped: 0 };

  // Newer codex clients tag assistant messages with routing fields (`channel`
  // for commentary/final, `recipient` for agent-to-agent). The Codex
  // subscription backend rejects both on ordinary messages with an empty 400,
  // so a conversation switched from Gemini to GPT failed every turn. Strip them
  // even when keepContent is on: this is protocol compatibility, not silent
  // compaction. Agent hand-offs are the exception: `agent_message` (and any
  // item addressed to an agent path) needs author/recipient verbatim, or the
  // turn dies with "Missing required parameter: 'input[N].recipient'".
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (!item || typeof item !== 'object') continue;
    // Kimi's official API rejects the newer `developer` role (Codex uses it for
    // loop-guard directives). `system` carries the same instruction there and on
    // every other provider.
    if (item.type === 'message' && item.role === 'developer') {
      item.role = 'system';
      stats.roles = (stats.roles || 0) + 1;
    }
    if (item.type !== 'message') continue;
    const routedToAgent = item.recipient && (
      typeof item.recipient === 'object'
      || (typeof item.recipient === 'string' && item.recipient.startsWith('/'))
    );
    if (routedToAgent) continue;
    for (const key of ['channel', 'recipient']) {
      if (key in item) {
        delete item[key];
        stats.stripped += 1;
      }
    }
  }

  // 1. Re-encode oversized inline images. Deterministic per image (same bytes
  //    in, same bytes out), so the conversation prefix stays cacheable.
  for (const img of collectImages(body)) {
    const url = img.get();
    if (url.length < RESIZE_MIN_BYTES) continue;
    const next = reencode(url);
    if (next && next.length < url.length) {
      img.set(next);
      stats.resized += 1;
    }
  }

  // 2. Keep only the newest KEEP_IMAGES, oldest first. Every image rides along
  //    on every later request, so a screenshot-heavy session would otherwise
  //    carry all of them forever.
  const live = collectImages(body);
  const droppable = keepContent ? 0 : Math.max(0, live.length - KEEP_IMAGES);
  for (let i = 0; i < droppable; i++) {
    const img = live[i];
    if (!img) break;
    const saved = stashImage(img.get());
    const text = saved
      ? `[image omitted from this request to stay under the upload limit — saved at ${saved}. Call view_image on that path if you need to look again.]`
      : IMAGE_STUB;
    img.arr[img.idx] = img.kind === 'inline_data'
      ? { text }
      : img.kind === 'image_url'
        ? { type: 'text', text }
        : { type: 'input_text', text };
    stats.dropped += 1;
  }

  // 3. Only when the body is still too large for a cross-border upload does
  //    tool output get truncated. This one does lose information, so it stays
  //    behind the hard limit. `buffer.length` is an upper bound (the steps
  //    above only shrink the body), so a normal request never re-serialises.
  let current = buffer.length;
  if (!keepContent && current > HARD_LIMIT_BYTES) {
    current = sizeOf(body);
    for (const out of collectToolOutputs(body)) {
      if (current <= HARD_LIMIT_BYTES) break;
      if (typeof out.output === 'string') {
        out.output = out.output.slice(0, TOOL_OUTPUT_KEEP_CHARS) + OUTPUT_STUB;
      } else if (typeof out.content === 'string') {
        out.content = out.content.slice(0, TOOL_OUTPUT_KEEP_CHARS) + OUTPUT_STUB;
      } else {
        continue;
      }
      stats.truncated += 1;
      current = sizeOf(body);
    }
  }

  if (!stats.resized && !stats.dropped && !stats.truncated && !stats.stripped && !stats.roles) return { buffer, stats: null };

  const out = Buffer.from(JSON.stringify(body), 'utf8');
  stats.after = out.length;
  return { buffer: out, stats };
}

module.exports = { shrinkRequest, collectImages, collectToolOutputs, HARD_LIMIT_BYTES, MAX_EDGE, KEEP_IMAGES };

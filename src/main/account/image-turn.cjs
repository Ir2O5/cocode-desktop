'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { modelConfig, normalize, pixelSize } = require('../../shared/image-options.js');

// Generated pictures are written next to the app's other cached data. Inside
// Electron that is userData; a plain Node process (the unit tests) falls back
// to the OS temp directory instead of failing.
function generatedImageDir() {
  try {
    const { app } = require('electron');
    return path.join(app.getPath('userData'), 'generated-images');
  } catch (_) {
    return path.join(os.tmpdir(), 'cocode-generated-images');
  }
}

function imageExt(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') return 'avif';
  return 'png';
}

/** The same file URL shape the renderer builds for local pictures. */
function fileUrl(file) {
  const norm = String(file).replace(/\\/g, '/');
  return encodeURI(`file://${norm.startsWith('/') ? '' : '/'}${norm}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

/**
 * A generated picture used to be streamed to the window inside the message
 * text as a base64 data URL. A 4K image is 15–30 MB of characters: the reply
 * crawled out as an endless wall of base64, every chunk redrew the markdown,
 * and anything past the renderer's inline limit was replaced with "too large
 * to display". Keep the bytes on disk once and link the file instead, so the
 * message stays short and any resolution can be shown.
 */
function saveGeneratedImage(b64) {
  try {
    const bytes = Buffer.from(b64, 'base64');
    if (!bytes.length) return null;
    const dir = generatedImageDir();
    fs.mkdirSync(dir, { recursive: true });
    const hash = createHash('sha1').update(bytes).digest('hex').slice(0, 20);
    const file = path.join(dir, `cocode-${hash}.${imageExt(bytes)}`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
    return file;
  } catch (_) {
    return null;
  }
}

class ImageTurns {
  constructor() {
    this.active = new Map();
  }

  set(threadId, model, generation) {
    this.active.delete(threadId);
    const config = generation && modelConfig({ id: model, imageOptions: generation.config });
    if (!threadId || !config) return () => {};
    const turn = { model, config, options: normalize(config, generation) };
    this.active.set(threadId, turn);
    return () => { if (this.active.get(threadId) === turn) this.active.delete(threadId); };
  }

  fromHeaders(headers, model) {
    if (headers['x-codex-parent-thread-id']) return null;
    const threadId = headers.thread_id || headers['thread-id'] || headers.session_id;
    const turn = this.active.get(threadId);
    return turn?.model === model ? turn : null;
  }
}

function prepareImageTurn(body, { config, options }) {
  if (config.transport === 'responses') {
    return {
      body: {
        ...body,
        metadata: {
          ...body.metadata,
          cocode_image_resolution: options.resolution,
          cocode_image_aspect_ratio: options.aspectRatio,
          ...(options.frameCount ? { cocode_image_frame_count: String(options.frameCount) } : {})
        }
      }
    };
  }
  const user = Array.isArray(body.input) ? body.input.findLast((item) => item.role === 'user')?.content : body.input;
  const parts = Array.isArray(user) ? user : [{ type: 'input_text', text: user }];
  const prompt = parts.filter((part) => part.type === 'input_text').map((part) => part.text).filter(Boolean).join('\n').trim();
  if (!prompt || parts.some((part) => part.type === 'input_image')) {
    return { error: '此生图模型在对话中只支持文字生图，请输入描述，不要附图。' };
  }
  return {
    endpoint: '/images/generations',
    body: { model: body.model, prompt, size: pixelSize(config, options), n: 1,
      ...(options.frameCount ? { frame_count: options.frameCount } : {}) }
  };
}

function imageResponse(payload, request, options = {}) {
  const image = payload.data?.[0];
  const b64 = image?.b64_json;
  const save = typeof options.saveImage === 'function' ? options.saveImage : saveGeneratedImage;
  let url = null;
  if (typeof b64 === 'string' && /^[\w+/=]+$/.test(b64)) {
    const file = save(b64);
    // The data URL stays as a fallback for a read-only or full disk, but it is
    // the slow path: the message then carries the whole picture as characters.
    url = file ? fileUrl(file) : `data:image/png;base64,${b64}`;
  } else if (/^https:\/\//i.test(image?.url || '') && !/[\s()]/.test(image.url)) {
    url = image.url;
  }
  if (!url) return null;
  const text = `![image](${url})`;
  const base = { id: `resp_${randomUUID()}`, object: 'response', created_at: Math.floor(Date.now() / 1000), model: request.model };
  const message = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant' };
  const part = { type: 'output_text', text, annotations: [] };
  const done = { ...message, status: 'completed', content: [part] };
  const input = Number(payload.usage?.input_tokens) || 0;
  const output = Number(payload.usage?.output_tokens) || 0;
  const final = { ...base, status: 'completed', output: [done],
    usage: { input_tokens: input, input_tokens_details: { cached_tokens: 0 }, output_tokens: output,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + output } };
  if (!request.stream) return new Response(JSON.stringify(final), { headers: { 'content-type': 'application/json' } });
  let seq = 0;
  const frame = (type, value) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...value })}\n\n`;
  const at = { item_id: message.id, output_index: 0, content_index: 0 };
  const sse = [
    frame('response.created', { response: { ...base, status: 'in_progress', output: [], usage: null } }),
    frame('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } }),
    frame('response.content_part.added', { ...at, part: { ...part, text: '' } }),
    // One delta with the finished markdown. Splitting a data URL into 64 KB
    // chunks made the window paint the raw base64 while the picture streamed;
    // a file link is a few dozen bytes, so there is nothing left to throttle.
    frame('response.output_text.delta', { ...at, delta: text }),
    frame('response.content_part.done', { ...at, part }),
    frame('response.output_item.done', { output_index: 0, item: done }),
    frame('response.completed', { response: final })
  ].join('');
  return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
}

module.exports = { ImageTurns, prepareImageTurn, imageResponse };

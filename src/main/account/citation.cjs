'use strict';

const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');

/*
 * ChatGPT's web backend emits citation markers as private-use characters:
 *   U+E200 "cite" U+E202 turn<id>view<id> U+E201
 * They are routing metadata, not answer text, but they reach the model's reply
 * verbatim and users see "cite turn471145view0" in the middle of a sentence.
 * Strip a whole marker (opening to closing character) wherever it appears.
 */

const MARKER = /[\ue200][\s\S]*?[\ue201]/g;

function strip(text) {
  return String(text == null ? '' : text).replace(MARKER, '');
}

/** Clean every string inside a parsed SSE payload; return the original when untouched. */
function cleanValue(value) {
  if (typeof value === 'string') return strip(value);
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = cleanValue(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const next = cleanValue(item);
      if (next !== item) changed = true;
      out[key] = next;
    }
    return changed ? out : value;
  }
  return value;
}

/**
 * SSE transform for a Responses stream. Rewrites only the events that actually
 * contain a citation marker; every other block is passed through byte for byte.
 */
function fixStream() {
  let pending = '';
  const fix = (block) => {
    if (block.indexOf('\ue200') === -1) return block;
    const lines = block.split(/\r?\n/);
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return block;
    let event;
    try {
      event = JSON.parse(data);
    } catch (_) {
      return block;
    }
    const cleaned = cleanValue(event);
    if (cleaned === event) return block;
    return [...lines.filter((l) => !l.startsWith('data:')), `data: ${JSON.stringify(cleaned)}`].join('\n');
  };
  const decoder = new StringDecoder('utf8');
  return new Transform({
    transform(chunk, _enc, done) {
      pending += decoder.write(chunk);
      let out = '';
      for (;;) {
        const m = /\r?\n\r?\n/.exec(pending);
        if (!m) break;
        out += `${fix(pending.slice(0, m.index))}\n\n`;
        pending = pending.slice(m.index + m[0].length);
      }
      done(null, out || undefined);
    },
    flush(done) {
      pending += decoder.end();
      done(null, pending ? fix(pending) : undefined);
    }
  });
}

module.exports = { strip, cleanValue, fixStream };

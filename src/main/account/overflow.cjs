'use strict';

const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');
const { isOverflow, parseLimit } = require('../context-windows.cjs');

/*
 * "Context too long", in the one shape codex understands.
 *
 * Measured on codex 0.162 with a scripted upstream:
 *  - an HTTP 400, even with code `context_length_exceeded`, is a generic error
 *    (`codexErrorInfo: "other"`): the turn fails, and a compaction fails too;
 *  - an SSE `response.failed` with code `context_length_exceeded` is recognised:
 *    a turn fails as `contextWindowExceeded` (which ContextGuard recovers from),
 *    and a compaction drops the oldest history item and tries again — so it can
 *    compact a conversation that no longer fits at all.
 *
 * Providers spell the error a dozen ways (HTTP 400/413/422, "maximum context
 * length is 131072", "prompt is too long", Chinese messages…). The proxy turns
 * every one of them into the recognised shape, and reports the real window
 * when the message states it.
 */

const CODE = 'context_length_exceeded';

/** SSE body for a failed response that codex reads as "context window exceeded". */
function sseFailure(message) {
  const id = `resp_overflow_${Date.now().toString(36)}`;
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  return ev({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } })
    + ev({ type: 'response.failed', response: { id, object: 'response', status: 'failed', output: [], error: { code: CODE, message: String(message || 'Context window exceeded').slice(0, 2000) } } });
}

/** Pull a readable message out of an error body (JSON or plain text). */
function errorMessage(text) {
  try {
    const j = JSON.parse(text);
    const e = j && (j.error || j);
    if (typeof e === 'string') return e;
    if (e && typeof e.message === 'string') return e.message;
  } catch (_) {}
  return String(text || '').slice(0, 2000);
}

/**
 * Classify a non-2xx answer to a Responses request.
 * @returns {{ message: string, limit: number|null } | null} null when it is not an overflow
 */
function classifyError(status, text) {
  if (!(status >= 400 && status < 500)) return null;
  const message = errorMessage(text);
  if (!isOverflow(message) && !isOverflow(text)) return null;
  return { message, limit: parseLimit(message) || parseLimit(text) };
}

/**
 * SSE transform for a streamed answer: a `response.failed` / `error` event that
 * describes an overflow under another code gets the recognised code.
 * `onOverflow({ message, limit })` is called once per stream.
 */
function fixStream(onOverflow, observer) {
  let pending = '';
  let reported = false;
  const fix = (block) => {
    const mightOverflow = block.includes('failed') || block.includes('"error"');
    const observed = observer?.matches(block);
    if (!mightOverflow && !observed) return block;
    const lines = block.split(/\r?\n/);
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    let ev;
    try {
      ev = JSON.parse(data);
    } catch (_) {
      return block;
    }
    if (observed) observer.observe(ev);
    if (!mightOverflow) return block;
    const err = (ev && ev.type === 'response.failed' && ev.response && ev.response.error) || (ev && ev.type === 'error' && (ev.error || ev));
    const message = err && (err.message || '');
    if (!err || !isOverflow(message)) return block;
    if (!reported && onOverflow) {
      reported = true;
      onOverflow({ message, limit: parseLimit(message) });
    }
    if (err.code === CODE) return block;
    err.code = CODE;
    return [...lines.filter((l) => !l.startsWith('data:')), `data: ${JSON.stringify(ev)}`].join('\n');
  };
  // StringDecoder keeps a multi-byte character that straddles two chunks whole.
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

module.exports = { CODE, sseFailure, classifyError, fixStream, errorMessage };

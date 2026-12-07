'use strict';

const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');

/*
 * SSE comment lines (": keepalive") are valid SSE, but the @google/genai SDK
 * bundled in Gemini CLI does not skip them: it matches each event with
 * /^\s*data: (.*)\n\n/ against the head of its buffer, so a comment at the head
 * blocks every later event and the stream ends in "Incomplete JSON segment at
 * the end". Gemini CLI then resends the same request. Measured 2026-11-07: 7 of
 * 8 large write_file answers failed that way (the server adds a comment after
 * 15 s of silence, which is how long a long function call takes to generate).
 *
 * For Gemini routes the comments are dropped and only the blank line that ends
 * them is kept: the SDK takes leading whitespace before `data:` as harmless.
 * Lines are only released when complete, so a `data:` line split across chunks
 * passes through intact.
 */
function stripSseComments() {
  let carry = '';
  // A chunk can end inside a multi-byte character (Chinese text); decode across chunks.
  const decoder = new StringDecoder('utf8');
  const clean = (text) => text.replace(/^:[^\n]*\n/gm, '');
  return new Transform({
    transform(chunk, _enc, done) {
      const text = carry + decoder.write(chunk);
      const cut = text.lastIndexOf('\n');
      if (cut < 0) {
        carry = text;
        return done();
      }
      carry = text.slice(cut + 1);
      const out = clean(text.slice(0, cut + 1));
      done(null, out ? Buffer.from(out, 'utf8') : undefined);
    },
    flush(done) {
      carry += decoder.end();
      const rest = carry.startsWith(':') ? '' : carry;
      carry = '';
      done(null, rest ? Buffer.from(rest, 'utf8') : undefined);
    }
  });
}

/** Keep-alive that every SSE client tolerates, including the one in Gemini CLI. */
const RESPONSES_KEEPALIVE = 'event: response.in_progress\ndata: {"type":"response.in_progress"}\n\n';

/**
 * Gemini CLI only accepts a blank line. Codex ignores SSE comments, so a
 * Responses stream has to send a real event or its idle timer keeps running.
 * Other clients still get a comment.
 */
const keepaliveFor = (gemini, responses = false) => (
  gemini ? '\n' : (responses ? RESPONSES_KEEPALIVE : ': keepalive\n\n')
);

/** A complete SSE chunk that cannot reset Codex's eventsource idle timer. */
function isCommentOnlySse(chunk) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('latin1') : String(chunk);
  if (!text.endsWith('\n\n') && !text.endsWith('\r\n\r\n')) return false;
  return text.split(/\r?\n/).every((line) => line === '' || line.startsWith(':'));
}

module.exports = { stripSseComments, keepaliveFor, isCommentOnlySse, RESPONSES_KEEPALIVE };

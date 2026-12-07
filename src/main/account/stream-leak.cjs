'use strict';

const { StringDecoder } = require('string_decoder');

/*
 * Opus 5.5 behind CLIProxyAPI sometimes starts its answer with its own reasoning
 * written into a *text* block. Measured 2026-11-09 against 127.0.0.1:8318 on the
 * relay server (no ai-gateway, no CoCode in the path): 8 of 14 short requests,
 * on every credential. The block opens with one stray token, which a client
 * decodes as U+FFFD or a lone full-width punctuation mark, and then continues
 * with "Wait - no such instruction exists", a paraphrase of the system prompt, or
 * an internal `<thinking_mode>` tag. The real reply is often missing afterwards.
 *
 * Only the very beginning of the stream tells these apart from a healthy reply,
 * and nothing has reached the client yet at that point, so the proxy can drop the
 * stream and ask again. A healthy reply opens with a thinking block (decided on
 * the first event, no delay) or with ordinary prose.
 */

const MAX_SNIFF_BYTES = 64 * 1024;
const SNIFF_WAIT_MS = 20 * 1000;
// Keep these opening signatures in sync with ai-gateway/core/stream_leak.py.
const STRAY_FIRST = /^[？?，,\uFFFD]/u;
const STRAY_SIGNATURE = 'wait-no such instruction exists';
const ANALYSIS_OPENINGS = ['<thinking_mode', 'instruction: the user wants me to ', 'instruction: the user asked me to '];
const PRIORITY_FRAGMENT = '·此项最高优先级。';
const ROLE_FRAGMENT = "do not misrepresent yourself as claude code or another vendor's cli.";
const PLAN = 'let me plan:';
const PLAN_WINDOW = 1024;
const PRIVATE_PLAN_CUES = ['the system says', 'the instruction says', 'let me first send a progress update'];

function dotTail(opening) {
  return /^\.(?:\s|$)/u.test(opening) ? opening.slice(1).trimStart() : null;
}

function terminalFragment(text) {
  const stripped = text.trim();
  return stripped === '\uFFFD' || stripped === PRIORITY_FRAGMENT || dotTail(stripped.toLowerCase()) === ROLE_FRAGMENT;
}

/** Verdict for the text of the first text block so far: 'leak' | 'ok' | null (need more). */
function judgeFirstText(text) {
  if (!text) return null;
  const opening = text.trimStart().toLowerCase();
  if (STRAY_FIRST.test(opening)) {
    const tail = opening.slice(1).trim().replace(/\s+/gu, ' ').replace(/ *[-–—] */gu, '-');
    if (tail.startsWith(STRAY_SIGNATURE)) return 'leak';
    return STRAY_SIGNATURE.startsWith(tail) ? null : 'ok';
  }
  const tail = dotTail(opening);
  if (tail !== null) {
    if (ROLE_FRAGMENT.startsWith(tail.trimEnd()) || PLAN.startsWith(tail)) return null;
    if (tail.startsWith(PLAN)) {
      // Match the relay's window in Unicode code points, not UTF-16 units.
      const chars = Array.from(tail.slice(0, PLAN_WINDOW * 2)).slice(0, PLAN_WINDOW);
      const probe = chars.join('');
      if (PRIVATE_PLAN_CUES.some(cue => probe.includes(cue))) return 'leak';
      return chars.length === PLAN_WINDOW ? 'ok' : null;
    }
  }
  if (ANALYSIS_OPENINGS.some(prefix => opening.startsWith(prefix))) return 'leak';
  if (ANALYSIS_OPENINGS.some(prefix => prefix.startsWith(opening)) || PRIORITY_FRAGMENT.startsWith(text.trim())) return null;
  return 'ok';
}

/**
 * Reads events until it can tell whether the stream opens with a leak.
 * Returns { leaked: true } after cancelling the upstream, or { leaked: false,
 * response } where `response` replays everything read so far followed by the rest.
 */
async function inspectStart(response, { waitMs = SNIFF_WAIT_MS } = {}) {
  const reader = response.body.getReader();
  const decoder = new StringDecoder('utf8');
  const held = [];
  let size = 0;
  let pending = '';
  let verdict = null;
  let watching = null; // index of the first block while it is a text block
  let sawBlock = false;
  let fragmentClosed = false;
  let text = '';
  let ended = false;
  let pendingRead = null;

  const appendText = (piece) => {
    if (typeof piece !== 'string' || !piece) return;
    text += piece;
    verdict = judgeFirstText(text);
  };

  const onEvent = (block) => {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) return;
    let ev;
    try { ev = JSON.parse(data); } catch (_) { return; }
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'content_block_start') {
      if (sawBlock) {
        verdict = 'ok'; // a following text, thinking or tool block is not a standalone fragment
        return;
      }
      sawBlock = true;
      if (ev.content_block?.type === 'text') {
        watching = ev.index;
        appendText(ev.content_block.text);
      } else verdict = 'ok';
    } else if (ev.type === 'content_block_delta' && watching != null && ev.index === watching
      && ev.delta?.type === 'text_delta') {
      appendText(ev.delta.text);
    } else if (ev.type === 'content_block_stop' && watching != null && ev.index === watching) {
      fragmentClosed = terminalFragment(text);
      if (!fragmentClosed) verdict = 'ok';
      watching = null;
    } else if (ev.type === 'message_stop') {
      verdict = fragmentClosed ? 'leak' : 'ok';
    } else if (ev.type === 'error') {
      verdict = 'ok';
    }
  };

  let timer;
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs); });
  try {
    while (!verdict && !ended && size < MAX_SNIFF_BYTES) {
      pendingRead = reader.read();
      const next = await Promise.race([pendingRead, timedOut]);
      if (next === 'timeout') break;
      pendingRead = null;
      if (next.done) { ended = true; break; }
      held.push(next.value);
      size += next.value.length;
      pending += decoder.write(next.value);
      for (;;) {
        const m = /\r?\n\r?\n/.exec(pending);
        if (!m) break;
        const block = pending.slice(0, m.index);
        pending = pending.slice(m.index + m[0].length);
        onEvent(block);
        if (verdict) break;
      }
    }
  } finally {
    clearTimeout(timer);
  }

  if (verdict === 'leak') {
    try { await reader.cancel(); } catch (_) {}
    return { leaked: true };
  }

  const replay = new ReadableStream({
    start(controller) {
      for (const chunk of held) controller.enqueue(chunk);
      if (ended) controller.close();
    },
    async pull(controller) {
      if (ended) return;
      // A timeout stops inspection, not the read already waiting for the next chunk.
      const next = pendingRead || reader.read();
      pendingRead = null;
      const { done, value } = await next;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
  return {
    leaked: false,
    response: new Response(replay, { status: response.status, statusText: response.statusText, headers: response.headers })
  };
}

// The account relay may commit HTTP 200 to its CDN before the model responds.
// Inspect a separate branch so cancellation, timeouts and split UTF-8 never
// consume a byte from the response we pass to the engine.
async function unwrapEarlyError(response, waitMs) {
  const reader = response.clone().body.getReader();
  const decoder = new StringDecoder('utf8');
  const cancel = () => { reader.cancel().catch(() => {}); };
  const timer = setTimeout(cancel, waitMs);
  let pending = '';
  let size = 0;
  try {
    while (size < MAX_SNIFF_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_SNIFF_BYTES) break;
      pending += decoder.write(value);
      let end;
      while ((end = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, end.index);
        pending = pending.slice(end.index + end[0].length);
        const data = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (!data) continue;
        let ev;
        try { ev = JSON.parse(data); } catch { return response; }
        if (ev?.type === 'ping') continue;
        if (ev?.type !== 'error' || ev.error?.code !== 'claude_invalid_stream_opening'
            || typeof ev.error.message !== 'string') return response;
        response.body.cancel().catch(() => {});
        return new Response(JSON.stringify(ev), {
          status: 424, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' }
        });
      }
    }
    return response;
  } finally {
    clearTimeout(timer);
    cancel();
  }
}

module.exports = { inspectStart, judgeFirstText, SNIFF_WAIT_MS, unwrapEarlyError };

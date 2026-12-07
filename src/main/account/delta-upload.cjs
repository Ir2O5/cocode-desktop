'use strict';

/*
 * Incremental upload of agent requests (counterpart of cocode/delta.py on the server).
 *
 * Every turn re-sends the whole conversation, and the cross-border uplink is the
 * slowest hop of the chain. Consecutive requests usually differ only by the newest
 * items, so we upload just the changed span against a body the server has already
 * stored; the server rebuilds the identical full request, so everything downstream
 * (session affinity, prompt caching) sees exactly what it saw before.
 *
 * Bases are chosen by content, not by conversation: after an edit, a branch or a
 * rewind the base with the longest shared prefix/suffix wins. If the server no
 * longer has it, it answers 409 and the caller resends the full body.
 */

const crypto = require('crypto');

const MIN_BODY = 32 * 1024;
const MAX_BASES = 8;
const MAX_TOTAL = 96 * 1024 * 1024;
// Only worth it when the frame is much smaller than the body.
const MAX_RATIO = 0.5;
const MIN_SAVING = 16 * 1024;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  // Coarse 64 KiB steps first: equal chunks are compared natively.
  const STEP = 65536;
  while (i + STEP <= n && a.compare(b, i, i + STEP, i, i + STEP) === 0) i += STEP;
  while (i < n && a[i] === b[i]) i += 1;
  return i;
}

function commonSuffix(a, b, limit) {
  let i = 0;
  const n = Math.min(a.length, b.length, limit);
  while (i < n && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
  return i;
}

class DeltaBases {
  constructor() {
    this.items = []; // { sha, buf, route }, most recent last
  }

  get size() {
    return this.items.reduce((n, it) => n + it.buf.length, 0);
  }

  /** The server confirmed it stored this body: it can serve as a base. */
  remember(route, sha, buf) {
    if (!buf || buf.length < MIN_BODY || sha !== sha256(buf)) return;
    this.items = this.items.filter((it) => it.sha !== sha);
    this.items.push({ sha, buf, route });
    while (this.items.length > MAX_BASES || (this.items.length > 1 && this.size > MAX_TOTAL)) this.items.shift();
  }

  forget(sha) {
    this.items = this.items.filter((it) => it.sha !== sha);
  }

  /**
   * Best delta frame for `body`, or null when sending it whole is as good.
   * @returns {{ frame: Buffer, base: string, sha: string } | null}
   */
  plan(route, body) {
    if (!body || body.length < MIN_BODY) return null;
    let best = null;
    for (const it of this.items) {
      if (it.route !== route) continue;
      const prefix = commonPrefix(it.buf, body);
      const suffix = commonSuffix(it.buf, body, Math.min(it.buf.length, body.length) - prefix);
      const middle = body.length - prefix - suffix;
      if (!best || middle < best.middle) best = { it, prefix, suffix, middle };
    }
    if (!best) return null;
    if (best.middle > body.length * MAX_RATIO || body.length - best.middle < MIN_SAVING) return null;
    const sha = sha256(body);
    const head = Buffer.from(JSON.stringify({
      v: 1, base: best.it.sha, prefix: best.prefix, suffix: best.suffix, sha256: sha
    }) + '\n');
    const frame = Buffer.concat([head, body.subarray(best.prefix, body.length - best.suffix)]);
    // Most recently useful base stays around longest.
    this.items = this.items.filter((x) => x !== best.it).concat(best.it);
    return { frame, base: best.it.sha, sha };
  }
}

module.exports = { DeltaBases, sha256, commonPrefix, commonSuffix, MIN_BODY };

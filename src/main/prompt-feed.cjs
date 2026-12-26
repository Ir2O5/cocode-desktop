'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, ensureDir, writeFileAtomic } = require('./paths.cjs');

// One public snapshot. Never send provider URLs, model lists, credentials or local prompts.
const ENDPOINT = 'https://cocode.one/prompts/v1.json';
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEArjSgHjdix/S8AnEj0DRtv8CtAjxNbO8Vnr2XUR1zkvg=
-----END PUBLIC KEY-----`;
const INTERVAL_MS = 5 * 60_000;
const MAX_BYTES = 512 * 1024;
const CACHE = path.join(CONFIG_DIR, 'model-prompt-feed-v1.json');

function verifySnapshot(raw, publicKey = PUBLIC_KEY) {
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('prompt snapshot too large');
  const { payload, signature } = JSON.parse(raw);
  if (typeof signature !== 'string' || !payload ||
      !crypto.verify(null, Buffer.from(JSON.stringify(payload)), publicKey, Buffer.from(signature, 'base64'))) {
    throw new Error('invalid prompt signature');
  }
  const { schema, revision, models } = payload;
  if (schema !== 1 || !Number.isSafeInteger(revision) || revision < 1 ||
      !models || typeof models !== 'object' || Array.isArray(models)) throw new Error('invalid prompt snapshot');
  const notes = new Map();
  for (const [id, text] of Object.entries(models)) {
    const key = id.toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,126}[a-z0-9]$/i.test(id) || notes.has(key) ||
        typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.byteLength(text) > 16 * 1024) {
      throw new Error('invalid model prompt');
    }
    notes.set(key, text.trim());
  }
  return { revision, notes };
}

async function download(etag) {
  const response = await fetch(ENDPOINT, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(6000),
    headers: { 'Cache-Control': 'no-cache', ...(etag ? { 'If-None-Match': etag } : {}) }
  });
  if (response.status === 304 && etag) return null;
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error('prompt feed HTTP ' + response.status);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error('prompt snapshot too large');
    chunks.push(chunk);
  }
  return { raw: Buffer.concat(chunks).toString('utf8'), etag: response.headers.get('etag') };
}

function createPromptFeed({ file = CACHE, publicKey = PUBLIC_KEY, request = download, now = Date.now } = {}) {
  let snapshot = { revision: 0, notes: new Map() };
  try {
    if (fs.statSync(file).size <= MAX_BYTES) snapshot = verifySnapshot(fs.readFileSync(file, 'utf8'), publicKey);
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[prompts] ignoring unreadable or unverified cache');
  }
  let inflight = null;
  let etag = null;
  let lastCheck = -Infinity;
  let known = new Set();

  function refresh(ids = [...known], { force = false } = {}) {
    if (!ids.length) return Promise.resolve(false);
    const added = ids.some((id) => !known.has(id));
    known = new Set(ids);
    if (inflight) return inflight;
    if (!force && !added && now() - lastCheck < INTERVAL_MS) return Promise.resolve(false);
    lastCheck = now();
    inflight = Promise.resolve().then(() => request(etag)).then((result) => {
      if (!result) return false;
      const next = verifySnapshot(result.raw, publicKey);
      if (next.revision < snapshot.revision) throw new Error('stale prompt revision');
      if (next.revision === snapshot.revision) {
        etag = result.etag;
        return false;
      }
      ensureDir(path.dirname(file));
      writeFileAtomic(file, result.raw, 0o600);
      snapshot = next;
      etag = result.etag;
      return true;
    }).catch((err) => {
      console.warn('[prompts] update skipped:', err.message);
      return false;
    }).finally(() => { inflight = null; });
    return inflight;
  }

  return {
    refresh,
    note: (id) => snapshot.notes.get(id.toLowerCase())
  };
}

module.exports = { feed: createPromptFeed(), createPromptFeed, verifySnapshot, INTERVAL_MS, ENDPOINT };

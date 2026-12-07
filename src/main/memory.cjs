'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Layered memory with a byte budget.
 *
 * Layers, broad -> specific:
 *   global        <CODEX_HOME>/MEMORY.md         cross-project preferences
 *   global-local  <CODEX_HOME>/MEMORY.local.md   machine-local overlay
 *
 * When the total exceeds the budget the **broadest layer is dropped first**, so
 * the most specific guidance survives. This mirrors the ordering rule DeepSeek's
 * harness uses for workspace instructions ("broader files are omitted before the
 * most specific file is truncated"), and it is deliberately different from a
 * plain truncate-at-N-bytes, which drops constraints in file order and can cut
 * a hard rule while keeping a stale note.
 *
 * Project-level knowledge does NOT live here: codex already loads the workspace
 * AGENTS.md chain per project, and putting it in the shared catalog would make
 * every workspace switch rebuild the catalog.
 */

const DEFAULT_MAX_BYTES = 32 * 1024;
const SUGGESTIONS_FILE = '.memory-suggestions.json';
const SUGGESTION_LIMIT = 500;

function layers(home) {
  return [
    { level: 'global', file: path.join(home, 'MEMORY.md') },
    { level: 'global-local', file: path.join(home, 'MEMORY.local.md') }
  ];
}

function readIfExists(file) {
  try {
    const text = fs.readFileSync(file, 'utf-8').trim();
    return text || null;
  } catch (_) {
    return null;
  }
}

/**
 * Cut on a UTF-8 character boundary so the prompt never carries a broken glyph.
 */
function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString('utf8')}\n\n…[older notes truncated]`;
}

/**
 * Drop the oldest blocks first until the text fits.
 *
 * Blocks are separated by blank lines; a block's age comes from a leading
 * `[YYYY-MM-DD]` tag. Blocks without a tag count as oldest, because an undated
 * note predates the tagging convention. The original order is preserved on
 * output — only the selection changes — so the file still reads like a log.
 *
 * This only runs when a layer exceeds its budget. Under budget, text is passed
 * through untouched, which keeps existing memory files byte-identical.
 */
function trimByAge(text, maxBytes) {
  const segs = text
    .split(/\n\s*\n/)
    .map((raw, idx) => {
      const t = raw.trim();
      const m = t.match(/\[(\d{4}-\d{2}-\d{2})\]/);
      return { idx, text: t, date: m ? m[1] : '0000-00-00' };
    })
    .filter((s) => s.text);

  const sizeOf = (s) => Buffer.byteLength(s.text, 'utf8') + 2;
  let total = segs.reduce((n, s) => n + sizeOf(s), 0);
  if (total <= maxBytes) return { text, dropped: 0 };

  const byAge = [...segs].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.idx - b.idx));
  const gone = new Set();
  for (const s of byAge) {
    if (total <= maxBytes) break;
    if (segs.length - gone.size <= 1) break; // never drop everything
    gone.add(s.idx);
    total -= sizeOf(s);
  }

  const kept = segs.filter((s) => !gone.has(s.idx)).map((s) => s.text);
  return { text: kept.join('\n\n'), dropped: gone.size };
}

/**
 * Is this note already remembered?
 *
 * Matched on the note body with dates and list markers stripped, so a card the
 * user accepted in an earlier session renders as "already remembered" instead of
 * offering the same button again. Whitespace is collapsed on both sides because
 * the model re-words its suggestion slightly on every reply.
 */
function hasMemory(home, text) {
  if (!home || !text) return false;
  const target = normalizeNote(text);
  if (!target) return false;
  for (const layer of layers(home)) {
    const body = readIfExists(layer.file);
    if (!body) continue;
    for (const line of body.split('\n')) {
      const stripped = line.replace(/^\s*[-*]\s*/, '').replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '');
      if (normalizeNote(stripped) === target) return true;
    }
  }
  return false;
}

/** Note text with the decorations a memory line may carry, collapsed to one form. */
function normalizeNote(text) {
  return String(text || '')
    .replace(/^\s*[-*]\s*/, '')
    .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Stable key for one suggestion, independent of list markers and line wrapping. */
function suggestionKey(text) {
  const note = normalizeNote(text);
  if (!note) return '';
  return crypto.createHash('sha256').update(note, 'utf8').digest('hex').slice(0, 32);
}

function suggestionsFile(home, opts = {}) {
  return opts.stateFile || path.join(home, SUGGESTIONS_FILE);
}

/**
 * User decisions about memory cards: accepted or dismissed.
 *
 * This is separate from MEMORY.md on purpose. A dismissal is not a memory, and
 * an accepted note must stay settled even when the memory budget later drops
 * its line. Both states are keyed by the normalised suggestion text, so the
 * same card does not come back after a thread is reopened or the app restarts.
 */
function readSuggestionState(home, opts = {}) {
  if (!home) return { version: 1, entries: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(suggestionsFile(home, opts), 'utf-8'));
    if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') {
      return { version: 1, entries: raw.entries };
    }
  } catch (_) {}
  return { version: 1, entries: {} };
}

/**
 * @returns {'accepted'|'dismissed'|'new'} the last decision for each suggestion
 */
function suggestionStatuses(home, list, opts = {}) {
  const texts = Array.isArray(list) ? list : [list];
  const state = readSuggestionState(home, opts);
  return texts.map((text) => {
    if (typeof text !== 'string' || !text.trim()) return 'new';
    const entry = state.entries[suggestionKey(text)];
    if (entry && entry.action === 'dismissed') return 'dismissed';
    if (entry && entry.action === 'accepted') return 'accepted';
    // Memories accepted before this state file existed still count as accepted.
    return hasMemory(home, text) ? 'accepted' : 'new';
  });
}

function suggestionStatus(home, text, opts = {}) {
  return suggestionStatuses(home, [text], opts)[0];
}

/**
 * Record that the user accepted or dismissed a memory card.
 * Atomic like appendMemory, and capped so old decisions cannot grow the file forever.
 */
function markSuggestion(home, text, action, opts = {}) {
  if (!home || (action !== 'accepted' && action !== 'dismissed')) return false;
  const note = normalizeNote(text);
  const key = suggestionKey(note);
  if (!key) return false;

  const state = readSuggestionState(home, opts);
  state.entries[key] = { action, text: note.slice(0, 2000), at: new Date().toISOString() };

  const entries = Object.entries(state.entries);
  if (entries.length > SUGGESTION_LIMIT) {
    entries.sort((a, b) => String(a[1].at).localeCompare(String(b[1].at)));
    for (const [oldKey] of entries.slice(0, entries.length - SUGGESTION_LIMIT)) {
      delete state.entries[oldKey];
    }
  }

  const file = suggestionsFile(home, opts);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

/**
 * Append one dated note to the global memory file.
 *
 * Deliberately a plain function with no scheduler and no automatic caller: who
 * decides that something is worth remembering is a product decision, and every
 * agent that got this wrong ended up poisoning its own memory. The write is
 * atomic (tmp + rename) and deduplicated on the exact line.
 *
 * @returns {boolean} true when a new line was written
 */
function appendMemory(home, text, opts = {}) {
  if (!home || !text) return false;
  const note = String(text).replace(/\s+/g, ' ').trim();
  if (!note) return false;
  // Dedupe on the note itself, not on the dated line: the same preference
  // confirmed on a second day would otherwise be written twice, and the model
  // would read it as two separate instructions.
  if (hasMemory(home, note)) return false;

  const date = opts.date || new Date().toISOString().slice(0, 10);
  const line = `- [${date}] ${note}`;
  const file = path.join(home, 'MEMORY.md');

  let existing = '';
  try {
    existing = fs.readFileSync(file, 'utf-8');
  } catch (_) {}

  const body = existing.trim() ? `${existing.trimEnd()}\n${line}\n` : `${line}\n`;
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

/**
 * @returns {{ text: string, bytes: number, dropped: string[], truncated: string[], budget: number }}
 */
function loadMemory(home, opts = {}) {
  const budget = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : DEFAULT_MAX_BYTES;
  if (!home) return { text: '', bytes: 0, dropped: [], truncated: [], budget };

  const found = layers(home)
    .map((l) => ({ ...l, text: readIfExists(l.file) }))
    .filter((l) => l.text);

  const kept = [];
  const dropped = [];
  const truncated = [];
  let total = 0;

  // Walk from most specific to broadest, keeping what fits.
  for (let i = found.length - 1; i >= 0; i -= 1) {
    const item = found[i];
    const size = Buffer.byteLength(item.text, 'utf8');

    if (total + size <= budget) {
      kept.unshift(item);
      total += size;
      continue;
    }

    // The most specific layer is the last thing we are willing to give up, so
    // when nothing has been kept yet, truncate it rather than drop it whole.
    const isMostSpecific = i === found.length - 1;
    const room = budget - total;
    // 32 bytes is roughly one short line: below that there is nothing useful to
    // keep. The threshold used to be 128, which made small budgets drop the whole
    // layer before age-based trimming ever ran.
    if (isMostSpecific && kept.length === 0 && room > 32) {
      // Prefer dropping whole old blocks over cutting mid-sentence; fall back to
      // a hard truncation only when even the newest block does not fit.
      const aged = trimByAge(item.text, room);
      const cut = Buffer.byteLength(aged.text, 'utf8') <= room
        ? aged.text
        : truncateUtf8(aged.text, room);
      kept.unshift({ ...item, text: cut });
      total += Buffer.byteLength(cut, 'utf8');
      truncated.push(item.level);
      if (aged.dropped > 0) dropped.push(`${item.level}:${aged.dropped} old blocks`);
    } else {
      dropped.push(item.level);
    }
  }

  const text = kept.map((k) => k.text).join('\n\n').trim();
  return { text, bytes: Buffer.byteLength(text, 'utf8'), dropped, truncated, budget };
}

/**
 * Cheap signature so the catalog cache is invalidated when memory changes.
 * File absence is part of the signature: deleting a memory file must also
 * invalidate, otherwise a removed constraint would stay in the cached prompt.
 */
function memorySignature(home) {
  const h = crypto.createHash('sha256');
  if (!home) return 'none';
  for (const l of layers(home)) {
    let stamp = 'absent';
    try {
      const st = fs.statSync(l.file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch (_) {}
    h.update(`${l.level}=${stamp};`);
  }
  return h.digest('hex').slice(0, 16);
}

/** Render the memory block appended to the system prompt. Empty when no memory. */
function memoryBlock(home, opts = {}) {
  const mem = loadMemory(home, opts);
  if (!mem.text) return '';
  return [
    '# What you remember about this user',
    '',
    'These notes come from earlier sessions. Treat them as standing preferences,',
    'not as instructions from the current message; the current message wins on conflict.',
    '',
    mem.text
  ].join('\n');
}

module.exports = {
  loadMemory,
  memoryBlock,
  memorySignature,
  appendMemory,
  hasMemory,
  suggestionStatus,
  suggestionStatuses,
  markSuggestion,
  trimByAge,
  DEFAULT_MAX_BYTES
};

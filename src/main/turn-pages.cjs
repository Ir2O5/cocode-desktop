'use strict';

const fs = require('node:fs');

// Native engines replace a JSON array atomically. Keep only byte positions and
// scalar usage summaries, never a second copy of the messages.
const indexes = new Map();
const BLOCK = 64 * 1024;

function historyIndex(file) {
  let stat;
  try { stat = fs.statSync(file, { bigint: true }); }
  catch (_) { indexes.delete(file); return null; }
  const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  let index = indexes.get(file);
  if (index?.version !== version) {
    const size = Number(stat.size);
    index = { version, size, ends: new Map([[0, size - 1]]) };
  }
  indexes.delete(file);
  indexes.set(file, index);
  if (indexes.size > 48) indexes.delete(indexes.keys().next().value);
  return index;
}

function pageOf(turns, params) {
  const start = Number(params.cursor) || 0;
  const end = start + (Number(params.limit) || 30);
  return {
    data: turns.slice(Math.max(0, turns.length - end), Math.max(0, turns.length - start)).reverse(),
    nextCursor: end < turns.length ? String(end) : null
  };
}

// Scan from the closing bracket (or the preceding page's comma). Structural
// bytes are ASCII even in UTF-8. In reverse, each backslash immediately before
// a quote flips its effect, including a run split across two blocks.
async function readTurnPage(file, index, params) {
  const start = Number(params.cursor || 0);
  const limit = Number(params.limit || 30);
  if (!index || index.size <= BLOCK || !Number.isSafeInteger(limit) || limit < 1 ||
      !Number.isSafeInteger(start) || start < 0) return null;
  // A changed page size can land between cached boundaries. Scan from the
  // closest newer boundary instead of walking all the way back from EOF.
  let anchor = start;
  if (!index.ends.has(start)) {
    anchor = 0;
    for (const cursor of index.ends.keys()) {
      if (cursor > anchor && cursor < start) anchor = cursor;
    }
  }
  let skip = start - anchor;
  const end = index.ends.get(anchor);
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    // Reopening a conversation often requests the same page. Both delimiters
    // are known, so read just that slice without rescanning every JSON byte.
    const lower = index.ends.get(start + limit);
    if (!skip && lower !== undefined && end - lower <= 64 * BLOCK) {
      const size = end - lower + 1;
      const block = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(block, 0, size, lower);
      if (bytesRead !== size || block[0] !== 44 || block[size - 1] !== (start ? 44 : 93)) return null;
      const data = JSON.parse(`[${block.toString('utf8', 1, size - 1)}]`);
      if (data.length !== limit || historyIndex(file) !== index) return null;
      return { data: data.reverse(), nextCursor: String(start + limit) };
    }
    const blocks = [];
    let pos = end + 1, depth = 0, quoted = false, afterQuote = false, count = 0;
    while (pos > 0) {
      const size = Math.min(pos, BLOCK);
      pos -= size;
      const block = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(block, 0, size, pos);
      if (bytesRead !== size) return null;
      let last = size;
      if (pos + size === end + 1 && block[--last] !== (end === index.size - 1 ? 93 : 44)) return null; // ] or ,
      for (let i = last - 1; i >= 0; i--) {
        const c = block[i];
        if (c === 34 || (afterQuote && c === 92)) {
          quoted = !quoted;
          afterQuote = true;
          continue;
        }
        afterQuote = false;
        if (quoted) continue;
        if (c === 125) depth++;
        else if (c === 123) depth--;
        else if (!depth && (c === 44 || c === 91)) {
          const offset = pos + i;
          if ((c === 91) !== (offset === 0)) return null;
          if (skip) {
            if (!offset) return null;
            if (--skip === 0) last = i;
            continue;
          }
          if (++count < limit && offset) continue;
          blocks.push(block.subarray(i + 1, last));
          const text = Buffer.concat(blocks.reverse()).toString('utf8');
          const data = JSON.parse(`[${text}]`);
          if (data.length !== count || historyIndex(file) !== index) return null;
          if (offset) {
            if (index.ends.size >= 64) index.ends.delete([...index.ends.keys()][1]);
            index.ends.set(start + count, offset);
          }
          return { data: data.reverse(), nextCursor: offset ? String(start + count) : null };
        }
      }
      if (!skip) blocks.push(block.subarray(0, last));
    }
  } catch (_) {
    // Older formats, concurrent replacement and unreadable ranges use the
    // engine's normal full-history reader, including its recovery rules.
  } finally {
    await handle?.close().catch(() => {});
  }
  return null;
}

module.exports = { historyIndex, pageOf, readTurnPage };

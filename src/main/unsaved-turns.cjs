'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir, writeFileAtomic } = require('./paths.cjs');

const pendingFile = (dir, id) => path.join(dir, `${String(id).replace(/[^\w-]/g, '')}.pending.json`);
const marksFile = (dir) => path.join(dir, 'history-written.json');

/** Merge persisted turns with unsaved ones without ever duplicating a turn id. */
function mergeTurns(saved, pending) {
  const out = [];
  const pos = new Map();
  for (const turn of saved || []) {
    if (!turn) continue;
    const id = typeof turn.id === 'string' ? turn.id : '';
    if (id && pos.has(id)) { out[pos.get(id)] = turn; continue; }
    if (id) pos.set(id, out.length);
    out.push(turn);
  }
  for (const turn of pending || []) {
    if (!turn) continue;
    const id = typeof turn.id === 'string' ? turn.id : '';
    if (id && pos.has(id)) continue;
    if (id) pos.set(id, out.length);
    out.push(turn);
  }
  return out;
}

function loadPending(dir) {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  for (const name of names) {
    if (!name.endsWith('.pending.json')) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const id = typeof doc?.threadId === 'string' ? doc.threadId : null;
      const turns = Array.isArray(doc?.turns) ? doc.turns.filter((t) => t && typeof t.id === 'string') : [];
      if (id && turns.length) out.set(id, mergeTurns([], turns));
    } catch (_) {}
  }
  return out;
}

function persistPending(dir, id, turns) {
  try {
    if (!turns.length) {
      try { fs.rmSync(pendingFile(dir, id), { force: true }); } catch (_) {}
      return true;
    }
    ensureDir(dir);
    writeFileAtomic(pendingFile(dir, id), JSON.stringify({ version: 1, threadId: id, turns }));
    return true;
  } catch (_) {
    return false;
  }
}

function rememberPending(dir, map, id, turn) {
  if (!turn || typeof turn.id !== 'string' || !turn.id) return false;
  const pending = mergeTurns([], map.get(id) || []);
  const at = pending.findIndex((t) => t.id === turn.id);
  if (at < 0) pending.push(turn); else pending[at] = turn;
  map.set(id, pending);
  return persistPending(dir, id, pending);
}

function forgetPending(dir, map, id, ids = null) {
  const pending = map.get(id) || [];
  const drop = ids ? new Set(ids) : null;
  const kept = drop ? pending.filter((t) => !drop.has(t.id)) : [];
  if (kept.length) map.set(id, kept); else map.delete(id);
  return persistPending(dir, id, kept);
}

function loadWritten(dir) {
  try {
    const list = JSON.parse(fs.readFileSync(marksFile(dir), 'utf8'));
    return new Set(Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
  } catch (_) {
    return new Set();
  }
}

function saveWritten(dir, set) {
  try {
    ensureDir(dir);
    writeFileAtomic(marksFile(dir), JSON.stringify([...set].sort()));
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { pendingFile, marksFile, mergeTurns, loadPending, persistPending, rememberPending, forgetPending, loadWritten, saveWritten };

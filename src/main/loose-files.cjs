'use strict';

const fs = require('node:fs/promises');
const path = require('path');
const { sameName } = require('../shared/file-paths.js');

/*
 * Last-resort lookup for a file a conversation linked but the app cannot open
 * at the written path: the agent wrote a bare name for a file in a subfolder,
 * or the shell wrote a Windows path differently from the app. Only an
 * unambiguous match may be used; two same-named files are never guessed
 * between.
 */

// Directories that never contain the file a link was pointing at, and are big
// enough that walking them would make a click feel like a hang.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', '.cache', 'Library', 'Pods', 'AppData', 'Application Data']);
const MAX_DEPTH = 6;
const MAX_ENTRIES = 20000;

/** Files named `base` under `dir`; stops after two hits (the answer is ambiguous). */
async function findByBasename(dir, base, depth = 0, hits = [], budget = { left: MAX_ENTRIES }) {
  if (hits.length > 1 || depth > MAX_DEPTH || budget.left <= 0) return hits;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (_) { return hits; }
  for (const entry of entries) {
    if (hits.length > 1 || budget.left-- <= 0) break;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      await findByBasename(path.join(dir, entry.name), base, depth + 1, hits, budget);
    } else if (entry.isFile() && sameName(entry.name, base, process.platform)) {
      hits.push(path.join(dir, entry.name));
    }
  }
  return hits;
}

/**
 * Every distinct file under `roots` with the requested name. Stops at the
 * second distinct hit: the caller only accepts a single answer.
 */
async function findAll(target, roots, { platform = process.platform } = {}) {
  const base = path.basename(String(target == null ? '' : target));
  if (!base) return [];
  const all = [];
  const seen = new Set();
  const key = (p) => {
    const abs = path.resolve(p);
    return platform === 'win32' ? abs.toLowerCase() : abs;
  };
  for (const root of new Set(roots)) {
    if (!root) continue;
    for (const hit of await findByBasename(root, base)) {
      // A project inside the home folder is scanned twice; the same file must
      // not count as two candidates.
      const id = key(hit);
      if (seen.has(id)) continue;
      seen.add(id);
      all.push(hit);
      if (all.length > 1) return all;
    }
  }
  return all;
}

/** The one real file named like `target`, or '' when absent or ambiguous. */
async function findOne(target, roots) {
  const hits = await findAll(target, roots);
  return hits.length === 1 ? hits[0] : '';
}

module.exports = { findAll, findOne, findByBasename, SKIP_DIRS, MAX_DEPTH, MAX_ENTRIES };

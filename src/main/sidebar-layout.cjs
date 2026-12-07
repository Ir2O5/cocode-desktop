'use strict';

/*
 * Persisted sidebar arrangement (pins, project nesting, manual order).
 *
 * Kept apart from projects.json and config.json on purpose: this is presentation
 * state, it changes on every drag, and losing it must never affect the folders
 * or conversations themselves. Unknown ids are kept as-is and filtered by the
 * renderer, so a project removed from projects.json leaves no broken entries.
 */

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, ensureAppDirs, writeFileAtomic } = require('./paths.cjs');
const { normalizeLayout } = require('../shared/sidebar-layout.js');

const LAYOUT_FILE = path.join(CONFIG_DIR, 'sidebar-layout.json');
const MAX_BYTES = 512 * 1024;

function readLayout() {
  try {
    if (!fs.existsSync(LAYOUT_FILE)) return normalizeLayout(null);
    const stat = fs.statSync(LAYOUT_FILE);
    if (stat.size > MAX_BYTES) {
      console.error('[sidebar-layout] file too large, ignoring it');
      return normalizeLayout(null);
    }
    return normalizeLayout(JSON.parse(fs.readFileSync(LAYOUT_FILE, 'utf-8')));
  } catch (err) {
    console.error('[sidebar-layout] unreadable file:', err.message);
    return normalizeLayout(null);
  }
}

function getLayout() {
  return readLayout();
}

/** Merge a partial layout and write it atomically. Returns the stored shape. */
function saveLayout(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('invalid sidebar layout');
  }
  const next = normalizeLayout({ ...readLayout(), ...patch });
  const body = JSON.stringify(next, null, 2);
  if (Buffer.byteLength(body, 'utf-8') > MAX_BYTES) throw new Error('sidebar layout is too large');
  ensureAppDirs();
  writeFileAtomic(LAYOUT_FILE, body);
  return next;
}

module.exports = { getLayout, saveLayout, LAYOUT_FILE };

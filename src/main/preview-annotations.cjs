'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, ensureDir } = require('./paths.cjs');
const { fileName } = require('../shared/preview-annotation.js');

/*
 * Screenshots taken from the file-preview overlay.
 *
 * The renderer sends a viewport rectangle; main captures it through
 * `webContents.capturePage` (no screen-recording permission needed: it reads the
 * app's own compositor), then writes the PNG somewhere the agent can read.
 * Keeping the geometry and naming here makes the IPC handler thin and testable.
 */

const DIR = path.join(CONFIG_DIR, 'annotations');
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Clamp a renderer rectangle to the window's content area; throws on nonsense.
 *
 * `pad` grows the crop on every side without moving the box the user drew. The
 * model gets a little surrounding context — the paragraph above, the heading on
 * the left — which is what lets it locate the marked region in the document.
 */
function clampRect(rect, bounds, pad = 0) {
  const maxW = Math.max(1, Math.floor(Number(bounds && bounds.width) || 0));
  const maxH = Math.max(1, Math.floor(Number(bounds && bounds.height) || 0));
  const grow = Math.max(0, Math.min(200, Math.floor(Number(pad) || 0)));
  const x = Math.round(Number(rect && rect.x) || 0) - grow;
  const y = Math.round(Number(rect && rect.y) || 0) - grow;
  const width = Math.round(Number(rect && rect.width) || 0) + grow * 2;
  const height = Math.round(Number(rect && rect.height) || 0) + grow * 2;
  if (!(width > 0) || !(height > 0)) throw new Error('框选区域无效');
  const left = Math.min(Math.max(0, x), maxW - 1);
  const top = Math.min(Math.max(0, y), maxH - 1);
  return {
    x: left,
    y: top,
    width: Math.min(width, maxW - left),
    height: Math.min(height, maxH - top)
  };
}

/**
 * Persist a PNG. `threadId` only names the file; the agent receives the path in
 * the message text, so even an untitled draft works.
 */
function saveCapture(png, { threadId, at = Date.now(), width = 0, height = 0, rect = null, file = '' } = {}) {
  if (!Buffer.isBuffer(png) || !png.length) throw new Error('截图为空');
  ensureDir(DIR);
  const target = path.join(DIR, fileName(threadId, at));
  fs.writeFileSync(target, png, { mode: 0o600 });
  prune();
  return { path: target, bytes: png.length, width, height, rect, file };
}

/** Old annotations are disposable; keep the folder from growing forever. */
function prune(now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(DIR); } catch (_) { return; }
  for (const name of names) {
    if (!/^ann-.*\.png$/.test(name)) continue;
    const p = path.join(DIR, name);
    try {
      if (now - fs.statSync(p).mtimeMs > MAX_AGE_MS) fs.unlinkSync(p);
    } catch (_) {}
  }
}

module.exports = { DIR, clampRect, saveCapture, prune };

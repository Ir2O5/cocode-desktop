'use strict';

/*
 * Remove files the office runtime never loads (source maps, type declarations,
 * browser bundles, docs) after `npm install`. Cuts node_modules to roughly a third.
 *
 *   npm install --omit=optional --ignore-scripts && node prune.cjs
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, 'node_modules');

// Whole directories that are only needed for browsers or type checking.
const DIRS = [
  '@types',
  'exceljs/dist',
  'pdf-lib/dist', 'pdf-lib/es', 'pdf-lib/src', 'pdf-lib/ts3.4',
  'pdfjs-dist/build', 'pdfjs-dist/web', 'pdfjs-dist/image_decoders', 'pdfjs-dist/types',
  'pdfjs-dist/legacy/web', 'pdfjs-dist/legacy/image_decoders'
];

// Individual files inside packages that keep a single runtime entry.
const KEEP_ONLY = {
  'pdfjs-dist/legacy/build': ['pdf.mjs', 'pdf.worker.mjs'],
  'pptxgenjs/dist': ['pptxgen.cjs.js']
};

const FILE_PATTERNS = [
  /\.map$/,
  /\.d\.[cm]?ts$/,
  // Some dependencies put their only copyright or license notice in README.
  /(^|\/)(CHANGELOG|HISTORY|CONTRIBUTING)[^/]*$/i,
  /\.(iife|umd)\.c?js$/,
  /(^|\/)docx\/dist\/.*\.mjs$/
];

let removed = 0;
const rm = (p) => {
  if (!fs.existsSync(p)) return;
  fs.rmSync(p, { recursive: true, force: true });
  removed++;
};

for (const d of DIRS) rm(path.join(ROOT, d));

for (const [dir, keep] of Object.entries(KEEP_ONLY)) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) continue;
  for (const f of fs.readdirSync(abs)) {
    if (!keep.includes(f) && !/licen[cs]e|notice|copying|copyright|readme/i.test(f)) rm(path.join(abs, f));
  }
}

(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    const rel = path.relative(ROOT, p).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (/^(test|tests|__tests__|example|examples)$/i.test(entry.name)) rm(p);
      else walk(p);
    } else if (FILE_PATTERNS.some((re) => re.test(rel))) {
      rm(p);
    }
  }
})(ROOT);

console.log(`pruned ${removed} entries`);

'use strict';

/*
 * The renderer controller is app.js plus the feature modules it wires up
 * (src/renderer/features/*.js). Source-level tests read all of it, so moving a
 * function from app.js into a feature module does not silently disable a test.
 */

const fs = require('fs');
const path = require('path');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');

function appSource() {
  const dir = path.join(RENDERER, 'features');
  const features = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf-8'))
    : [];
  return [fs.readFileSync(path.join(RENDERER, 'app.js'), 'utf-8'), ...features].join('\n');
}

/**
 * The source of `function name(` up to its closing brace, whatever its indent
 * (two spaces in app.js, four inside a feature module).
 */
function fnBody(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) return '';
  const lineStart = src.lastIndexOf('\n', at) + 1;
  const indent = /^\s*/.exec(src.slice(lineStart, at))[0];
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

module.exports = { appSource, fnBody };

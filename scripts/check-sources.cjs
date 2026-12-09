'use strict';

/*
 * Source gate: syntax-check every source file and refuse to ship when a
 * renderer or main-process translation key has no English entry.
 *
 * Zero dependencies on purpose: this runs before npm install is trusted, and
 * in CI on a clean checkout.
 *
 * --syntax-only skips the i18n requirement. The public snapshot uses it until
 * the next release carries the full English catalog; the private release gate
 * always runs the full check.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const syntaxOnly = process.argv.includes('--syntax-only');
const SKIP = new Set(['node_modules', '.git', '.tmp', 'dist', 'native-tools', 'office-runtime', 'vendor']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(cjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'scripts'))];
const syntax = [];
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) syntax.push({ file: path.relative(ROOT, file), error: (res.stderr || '').trim().split('\n').slice(-3).join(' ') });
}

global.window = {};
require(path.join(ROOT, 'src/renderer/i18n-en.js'));
const mainCatalog = require(path.join(ROOT, 'src/main/i18n.cjs')).EN;
const rendererKeys = new Set(Object.keys(window.I18N_EN));
const mainKeys = new Set(Object.keys(mainCatalog));
const variables = (s) => [...new Set(s.match(/\{\w+\}/g) || [])].sort().join(',');
const invalidTranslations = [window.I18N_EN, mainCatalog].flatMap((catalog) =>
  Object.entries(catalog).filter(([key, value]) =>
    typeof value !== 'string' || !value.trim() || variables(key) !== variables(value)).map(([key]) => key));
const literal = (quote, body) => vm.runInNewContext('(' + quote + body + quote + ')');

function scan(dir, keys, re, skip) {
  const missing = [];
  for (const file of walk(dir)) {
    if (skip(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(re)) {
      let key;
      try { key = literal(match[1], match[2]); } catch { continue; }
      if (!keys.has(key) && !missing.some((m) => m.key === key)) missing.push({ file: path.relative(ROOT, file), key });
    }
  }
  return missing;
}

const rendererMissing = scan(
  path.join(ROOT, 'src/renderer'), rendererKeys,
  /\b(?:tr|window\.I18N\.t|I18N\.t)\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gs,
  (file) => file.includes('i18n')
);
const mainMissing = scan(
  path.join(ROOT, 'src/main'), mainKeys,
  /(?:\b|\.)t\(\s*(['"])((?:\\.|(?!\1).)*)\1/gs,
  (file) => file.endsWith('i18n.cjs')
);

console.log(`source files checked: ${files.length}`);
console.log(`syntax errors: ${syntax.length}`);
for (const item of syntax.slice(0, 20)) console.log(`  ${item.file}: ${item.error}`);
console.log(`i18n missing: renderer ${rendererMissing.length}, main ${mainMissing.length}${syntaxOnly ? ' (not enforced with --syntax-only)' : ''}`);
for (const item of [...rendererMissing, ...mainMissing].slice(0, 30)) console.log(`  ${item.file}: ${JSON.stringify(item.key).slice(0, 120)}`);

console.log(`English entries: renderer ${rendererKeys.size}, main ${mainKeys.size}; invalid strings/placeholders: ${invalidTranslations.length}`);
for (const key of invalidTranslations.slice(0, 20)) console.log(`  ${JSON.stringify(key)}`);
if (syntax.length || (!syntaxOnly && (rendererMissing.length || mainMissing.length || invalidTranslations.length))) process.exit(1);
console.log('sources ok');

'use strict';

/*
 * Gemini CLI reports edits as whole before/after file text. The transcript must
 * not turn a one-line edit into a whole-file rewrite: build a real line diff.
 *
 * Run: node test/gemini-diff.test.cjs
 */

const assert = require('assert');
const { unifiedDiff } = require('../src/main/gemini-engine/unified-diff.cjs');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
}

function stats(diff) {
  const lines = String(diff || '').split('\n');
  return {
    add: lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length,
    del: lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length,
    hunks: lines.filter((l) => l.startsWith('@@')).length
  };
}

test('one changed line in a 100-line file is one add and one delete', () => {
  const oldLines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  const newLines = oldLines.slice();
  newLines[49] = 'line 50 changed';
  const diff = unifiedDiff('big.cjs', `${oldLines.join('\n')}\n`, `${newLines.join('\n')}\n`);
  assert.deepStrictEqual(stats(diff), { add: 1, del: 1, hunks: 1 });
  assert.match(diff, /^@@ -47,7 \+47,7 @@/m);
  assert.match(diff, /^-line 50$/m);
  assert.match(diff, /^\+line 50 changed$/m);
});

test('new file is all additions with a zero old range', () => {
  const diff = unifiedDiff('new.txt', null, 'a\nb\n');
  assert.strictEqual(diff.split('\n')[0], '--- /dev/null');
  assert.match(diff, /^@@ -0,0 \+1,2 @@/m);
  assert.deepStrictEqual(stats(diff), { add: 2, del: 0, hunks: 1 });
});

test('deleted file is all deletions with a zero new range', () => {
  const diff = unifiedDiff('old.txt', 'a\nb\n', null);
  assert.strictEqual(diff.split('\n')[1], '+++ /dev/null');
  assert.match(diff, /^@@ -1,2 \+0,0 @@/m);
  assert.deepStrictEqual(stats(diff), { add: 0, del: 2, hunks: 1 });
});

test('identical text produces no diff', () => {
  assert.strictEqual(unifiedDiff('same.txt', 'a\nb\n', 'a\nb\n'), '');
  assert.strictEqual(unifiedDiff('empty.txt', null, null), '');
});

test('CRLF and LF versions of the same text produce no diff', () => {
  assert.strictEqual(unifiedDiff('eol.txt', 'a\nb\n', 'a\r\nb\r\n'), '');
});

test('distant changes become separate hunks', () => {
  const oldText = Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n');
  const newText = oldText.split('\n').map((l, i) => (i === 2 || i === 30 ? `${l}x` : l)).join('\n');
  const diff = unifiedDiff('two.txt', oldText, newText);
  assert.deepStrictEqual(stats(diff), { add: 2, del: 2, hunks: 2 });
});

test('large file with a small edit stays small', () => {
  const oldLines = Array.from({ length: 2252 }, (_, i) => `row ${i}`);
  const newLines = oldLines.slice();
  newLines.splice(1200, 0, 'inserted');
  const diff = unifiedDiff('service.py', `${oldLines.join('\n')}\n`, `${newLines.join('\n')}\n`);
  assert.deepStrictEqual(stats(diff), { add: 1, del: 0, hunks: 1 });
  assert.match(diff, /^@@ -1198,6 \+1198,7 @@/m);
});

test('indentation-only change on one line is not a whole-file rewrite', () => {
  const oldLines = Array.from({ length: 300 }, (_, i) => `  x${i}`);
  const newLines = oldLines.slice();
  newLines[10] = `    x10`;
  const diff = unifiedDiff('indent.js', `${oldLines.join('\n')}\n`, `${newLines.join('\n')}\n`);
  assert.deepStrictEqual(stats(diff), { add: 1, del: 1, hunks: 1 });
});

process.stdout.write(`\n${passed}/${passed + failures.length} passed\n`);
if (failures.length) process.exit(1);

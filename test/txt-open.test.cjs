'use strict';

/*
 * A .txt the user drags in has to open. Two failures (2026-11-07):
 * 1. Non-image attachment chips had no click handler at all, so a txt/pdf chip
 *    in the composer did nothing when clicked.
 * 2. Text was always decoded as UTF-8. A UTF-16 file (Notepad "Unicode") looked
 *    binary because of its NUL bytes and a GBK file ("ANSI") turned into
 *    replacement characters, so the preview said 无法预览.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const outputs = require('../src/main/outputs.cjs');

const ROOT = path.join(__dirname, '..');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-txt-'));
const RUNTIME = path.join(ROOT, 'office-runtime');
const write = (name, buf) => {
  const file = path.join(DIR, name);
  fs.writeFileSync(file, buf);
  return file;
};
const preview = (file) => outputs.preview(file, [DIR], RUNTIME);
const utf16be = (s) => {
  const body = Buffer.from(s, 'utf16le').swap16();
  return Buffer.concat([Buffer.from([0xfe, 0xff]), body]);
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('a plain UTF-8 txt previews as text', async () => {
  const data = await preview(write('utf8.txt', Buffer.from('你好，世界\nhello\n', 'utf8')));
  assert.strictEqual(data.kind, 'text');
  assert.strictEqual(data.text, '你好，世界\nhello\n');
});

test('a UTF-8 BOM does not become a stray character', async () => {
  const data = await preview(write('bom.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('第一行', 'utf8')])));
  assert.strictEqual(data.kind, 'text');
  assert.strictEqual(data.text, '第一行');
});

test('UTF-16 LE with a BOM (Notepad Unicode) opens', async () => {
  const data = await preview(write('le.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好 world', 'utf16le')])));
  assert.strictEqual(data.kind, 'text');
  assert.strictEqual(data.text, '你好 world');
});

test('UTF-16 BE with a BOM opens', async () => {
  const data = await preview(write('be.txt', utf16be('你好 world')));
  assert.strictEqual(data.kind, 'text');
  assert.strictEqual(data.text, '你好 world');
});

test('UTF-16 LE without a BOM is recognised by its NUL pattern', async () => {
  const data = await preview(write('le-nobom.txt', Buffer.from('plain notes\nsecond line\n', 'utf16le')));
  assert.strictEqual(data.kind, 'text');
  assert.strictEqual(data.text, 'plain notes\nsecond line\n');
});

test('GBK (Chinese Windows ANSI) opens without replacement characters', async () => {
  // 你好，世界 in GBK
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0x0a]);
  const data = await preview(write('gbk.txt', gbk));
  assert.strictEqual(data.kind, 'text');
  assert.strictEqual(data.text, '你好，世界\n');
  assert.ok(!data.text.includes('\uFFFD'));
});

test('an empty txt is a valid empty preview', async () => {
  const data = await preview(write('empty.txt', Buffer.alloc(0)));
  assert.strictEqual(data.kind, 'text');
  assert.strictEqual(data.text, '');
});

test('real binary data is still refused', async () => {
  const data = await preview(write('binary.txt', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03])));
  assert.strictEqual(data.kind, 'unsupported');
});

test('a non-image attachment chip opens the file', () => {
  const app = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
  const fn = app.slice(app.indexOf('function renderAttachments('), app.indexOf('/** Images go to the model'));
  assert.ok(/div\.attachment\.file',\s*\{[\s\S]*?onclick:/.test(fn), 'the file chip needs a click handler');
  assert.ok(/window\.App\.openFile\(p/.test(fn), 'and must use the configured file-open mode');
  assert.ok(/api\.showInFolder\(p\)/.test(fn), 'a folder reveals instead of previewing');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.stack || err.message}`);
    }
  }
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

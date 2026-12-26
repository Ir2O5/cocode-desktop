'use strict';

/*
 * Last-resort file lookup: a bare link may name a file the agent wrote into a
 * subfolder, but two files with the same name must never be guessed between.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const loose = require('../src/main/loose-files.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-loose-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const project = path.join(root, 'project');
fs.mkdirSync(path.join(project, '作业', '第一题'), { recursive: true });
fs.mkdirSync(path.join(project, '作业', '第二题'), { recursive: true });
fs.mkdirSync(path.join(project, 'node_modules', 'pkg'), { recursive: true });
fs.writeFileSync(path.join(project, '作业', '第一题', '答案.docx'), '1');
fs.writeFileSync(path.join(project, '作业', '第二题', '答案.docx'), '2');
fs.writeFileSync(path.join(project, '单题.docx'), '3');
fs.writeFileSync(path.join(project, 'node_modules', 'pkg', '依赖.docx'), '4');

test('a unique name in a subfolder is found without synchronous directory reads', async (t) => {
  const reads = t.mock.method(fs, 'readdirSync');
  assert.strictEqual(await loose.findOne(path.join(project, '单题.docx'), [project]), path.join(project, '单题.docx'));
  assert.strictEqual(reads.mock.callCount(), 0);
});

test('two same-named files elsewhere are ambiguous and refused', async () => {
  assert.strictEqual(await loose.findOne(path.join(project, '答案.docx'), [project]), '');
});

test('a narrower root resolves the same name', async () => {
  assert.strictEqual(
    await loose.findOne(path.join(project, '答案.docx'), [path.join(project, '作业', '第一题')]),
    path.join(project, '作业', '第一题', '答案.docx')
  );
});

test('a project inside the home root is not counted twice', async () => {
  assert.strictEqual(await loose.findOne(path.join(project, '单题.docx'), [project, root]), path.join(project, '单题.docx'));
});

test('dependency folders are not searched', async () => {
  assert.strictEqual(await loose.findOne(path.join(project, '依赖.docx'), [project]), '');
});

test('missing roots and links do not become candidates', async () => {
  const outside = path.join(root, 'other');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'x');
  fs.symlinkSync(outside, path.join(project, 'link'), 'junction');
  assert.strictEqual(await loose.findOne('outside.txt', [path.join(root, 'absent'), project]), '');
});

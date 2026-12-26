'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { isInside } = require('../src/main/outputs.cjs');
const { readPreviewPdf } = require('../src/main/pdf-preview.cjs');

async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-preview-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'allowed');
  await fs.mkdir(root);
  const file = path.join(root, 'sample.pdf');
  await fs.writeFile(file, '%PDF-test');
  return { temp, root, file, read: (target) => readPreviewPdf(target, [root], isInside) };
}

test('reads binary bytes asynchronously across multiple chunks and tolerates missing roots', async (t) => {
  const { temp, root, file } = await fixture(t);
  const bytes = Buffer.alloc(1024 * 1024 + 1, 0xff);
  bytes.write('%PDF-test');
  await fs.writeFile(file, bytes);
  const open = t.mock.method(fs, 'open');
  const result = await readPreviewPdf(file, [path.join(temp, 'missing'), root], isInside);
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(result, bytes);
});

test('rejects invalid paths, files outside the roots, directories and oversized files', async (t) => {
  const { temp, file, root, read } = await fixture(t);
  await assert.rejects(read(null), /无效的 PDF 路径/);
  await assert.rejects(read('relative.pdf'), /无效的 PDF 路径/);
  await assert.rejects(read(path.join(temp, 'missing.pdf')), /只能预览/);
  await assert.rejects(read(path.join(root, 'missing.pdf')), { code: 'ENOENT' });
  const dir = path.join(root, 'folder.pdf');
  await fs.mkdir(dir);
  await assert.rejects(read(dir), /不是文件|EISDIR/);
  await fs.truncate(file, 200 * 1024 * 1024 + 1);
  await assert.rejects(read(file), /PDF 文件过大（超过 200 MB）/);
});

test('resolves root aliases but rejects links to outside directories', async (t) => {
  const { temp, root, read } = await fixture(t);
  const alias = path.join(temp, 'alias');
  await fs.symlink(root, alias, 'junction');
  const bytes = await readPreviewPdf(path.join(alias, 'sample.pdf'), [alias], isInside);
  assert.equal(bytes.toString(), '%PDF-test');
  const outside = path.join(temp, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.pdf'), 'outside');
  await fs.symlink(outside, path.join(root, 'link'), 'junction');
  await assert.rejects(read(path.join(root, 'link', 'secret.pdf')), /只能预览/);
});

test('bounds short reads to the original size and closes on success and early EOF', async (t) => {
  const { file, read } = await fixture(t);
  const open = fs.open;
  let truncate = false;
  let closed = 0;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    return {
      stat: () => handle.stat(),
      async read(buffer, offset, length, position) {
        if (!offset) {
          if (truncate) await fs.truncate(file, 1);
          else await fs.appendFile(file, 'extra');
        }
        return handle.read(buffer, offset, Math.min(length, 2), position);
      },
      async close() { await handle.close(); closed++; }
    };
  });
  assert.equal((await read(file)).toString(), '%PDF-test');
  assert.equal(closed, 1);
  truncate = true;
  await assert.rejects(read(file), /读取不完整/);
  assert.equal(closed, 2);
});

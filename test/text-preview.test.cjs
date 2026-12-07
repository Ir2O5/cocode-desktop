'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTextPreview, descriptor } = require('../src/main/text-preview.cjs');

(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-text-'));
  try {
    const root = path.join(base, 'root');
    await fs.mkdir(root);
    const preview = createTextPreview(() => [root]);
    for (const name of ['page.html', 'note.txt', 'script.py', 'main.c', 'Main.java', 'data.json', 'Dockerfile']) {
      const file = path.join(root, name);
      await fs.writeFile(file, '\uFEFFold\r\nsecond\r\n', { mode: 0o640 });
      const opened = await preview.read(file);
      assert.equal(opened.text, 'old\nsecond\n');
      const saved = await preview.save(file, { revision: opened.revision, text: 'new\nsecond\n' });
      assert.notEqual(saved.revision, opened.revision);
      assert.equal(await fs.readFile(file, 'utf8'), '\uFEFFnew\r\nsecond\r\n');
      if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
      await assert.rejects(preview.save(file, { revision: opened.revision, text: 'stale' }), /文件已被其他程序修改|changed elsewhere/);
    }
    const outside = path.join(base, 'outside.txt');
    await fs.writeFile(outside, 'outside');
    await assert.rejects(preview.read(outside));
    const link = path.join(root, 'link.txt');
    if (process.platform !== 'win32') {
      await fs.symlink(outside, link);
      await assert.rejects(preview.read(link));
    }
    assert.equal(descriptor(Buffer.from([0, 0x82])), null);
    assert.equal(descriptor(Buffer.from('one\r\ntwo\n')), null);
    assert.equal((await fs.readdir(root)).some((n) => n.startsWith('.cocode-edit-')), false);
    console.log('ok: source types, BOM and CRLF, save conflicts, path boundaries and temporary cleanup');
  } finally { await fs.rm(base, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exitCode = 1; });

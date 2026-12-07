'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { install } = require('../src/renderer/features/paste-attachments.js');
const { savePastedFile, MAX_BYTES } = require('../src/main/pasted-files.cjs');

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-paste-test-'));
  try {
    const saved = savePastedFile(dir, '../../example.png', Buffer.from('image'));
    assert.strictEqual(path.dirname(saved), dir);
    assert.strictEqual(fs.readFileSync(saved, 'utf8'), 'image');
    assert.throws(() => savePastedFile(dir, 'empty', Buffer.alloc(0)));
    assert.throws(() => savePastedFile(dir, 'big', Buffer.alloc(MAX_BYTES + 1)));

    let listener;
    const attached = [];
    const errors = [];
    install({
      input: { addEventListener: (_, cb) => { listener = cb; } },
      api: {
        pathForFile: (file) => file.path || '',
        savePastedFile: async (name, bytes) => {
          assert.strictEqual(name, 'image.png');
          assert.strictEqual(bytes.byteLength, 3);
          return '/saved/image.png';
        }
      },
      attachPaths: async (paths) => attached.push(paths),
      onError: (err) => errors.push(err)
    });
    let prevented = false;
    listener({ clipboardData: { files: [] }, preventDefault: () => { prevented = true; } });
    assert.strictEqual(prevented, false);
    listener({
      clipboardData: { files: [
        { path: '/existing/file.pdf' },
        { name: 'image.png', type: 'image/png', size: 3, arrayBuffer: async () => new ArrayBuffer(3) },
        { size: MAX_BYTES + 1 }
      ] },
      preventDefault: () => { prevented = true; }
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(prevented, true);
    assert.deepStrictEqual(attached, [['/existing/file.pdf', '/saved/image.png']]);
    assert.strictEqual(errors.length, 1);
    console.log('paste attachments: passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

run().catch((err) => { console.error(err); process.exitCode = 1; });

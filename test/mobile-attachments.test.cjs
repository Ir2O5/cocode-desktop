'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildInputs } = require('../src/main/mobile-attachments.cjs');

test('desktop stages attachments under its own directory, never a supplied path', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-attachment-test-'));
  try {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const input = await buildInputs('', [{ name: '../../photo.png', type: 'image', mime: 'image/png', content: png.toString('base64') }], dir);
    assert.equal(input[1].type, 'localImage');
    assert.equal(path.dirname(input[1].path), dir);
    assert.match(path.basename(input[1].path), /^[a-f0-9-]+\.png$/);
    assert.deepEqual(await fs.readFile(input[1].path), png);
    const text = await buildInputs('Review', [{ name: 'notes.txt', type: 'text', content: 'Sample' }], dir);
    assert.match(text[1].text, /Sample/);
  } finally {
    await fs.rm(dir, { recursive: true });
  }
});

test('invalid binary types, mismatched signatures, and oversized files are rejected', async () => {
  const input = { name: 'photo.png', type: 'image', mime: 'image/png', content: Buffer.from('invalid').toString('base64') };
  await assert.rejects(buildInputs('', [input]), /不匹配/);
  await assert.rejects(buildInputs('', [{ ...input, mime: '__proto__' }]), /不受支持/);
  await assert.rejects(buildInputs('', [{ type: 'text', content: 'x'.repeat(98305) }]), /96 KB/);
});

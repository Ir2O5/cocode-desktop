'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { GeminiEngine, imagePartFromPath } = require('../src/main/gemini-engine/index.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-image-'));
try {
  const tiny = path.join(dir, 'tiny.png');
  fs.writeFileSync(tiny, Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    + '0000000a49444154789c6360000002000154a24f6d0000000049454e44ae426082', 'hex'));
  const part = imagePartFromPath(tiny);
  assert.ok(part && part.type === 'image', 'small image is inlined');
  assert.strictEqual(part.mimeType, 'image/png');
  assert.ok(part.data.length > 0);

  const huge = path.join(dir, 'huge.png');
  fs.writeFileSync(huge, Buffer.alloc(21 * 1024 * 1024, 1));
  assert.strictEqual(imagePartFromPath(huge), null, 'oversized image is skipped without a resizer');

  const parts = GeminiEngine.prototype._promptFrom([
    { type: 'text', text: 'look' },
    { type: 'localImage', path: huge }
  ]);
  assert.strictEqual(parts[0].text, 'look');
  assert.ok(parts[1].type === 'text' && parts[1].text.includes('skipped'), 'skipped image leaves a text note');
  console.log('ok');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

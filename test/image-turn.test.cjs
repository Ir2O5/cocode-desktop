'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { modelConfig, normalize, pixelSize } = require('../src/shared/image-options.js');
const { ImageTurns, prepareImageTurn, imageResponse } = require('../src/main/account/image-turn.cjs');

test('image options preserve supported ratios and bound frames independently of image quantity', () => {
  const config = modelConfig({ id: 'animation', imageOptions: { frameCount: { min: 2, max: 24, default: 8 } } });
  assert.deepEqual(normalize(config, { resolution: '4K', aspectRatio: '7：5', frameCount: 32 }),
    { resolution: '4K', aspectRatio: '7:5', frameCount: 24 });
  const still = modelConfig({ id: 'gemini-3.1-flash-image' });
  assert.deepEqual(normalize(still, { aspectRatio: '10:1', frameCount: 16 }), { resolution: '1K', aspectRatio: '1:1' });
  assert.equal(modelConfig({ id: 'grok-imagine-video-1.5' }), null);
});

test('isolates image turn options to the selected thread and model', () => {
  const turns = new ImageTurns();
  const clear = turns.set('thread', 'gemini-3.1-flash-image', { resolution: '4K', aspectRatio: '9:16' });
  const turn = turns.fromHeaders({ thread_id: 'thread' }, 'gemini-3.1-flash-image');
  const body = prepareImageTurn({ metadata: { custom: 'preserved' } }, turn).body;
  assert.deepEqual(body.metadata, { custom: 'preserved', cocode_image_resolution: '4K', cocode_image_aspect_ratio: '9:16' });
  assert.equal(turns.fromHeaders({ thread_id: 'other' }, turn.model), null);
  assert.equal(turns.fromHeaders({ thread_id: 'thread', 'x-codex-parent-thread-id': 'parent' }, turn.model), null);
  clear();
  assert.equal(turns.fromHeaders({ thread_id: 'thread' }, turn.model), null);
});

test('native Images API dimensions stay inside provider limits and distinct billing tiers', () => {
  const config = modelConfig({ id: 'gpt-image-2' });
  for (const [resolution, minimum, maximum] of [['1K', 0, 1536], ['2K', 1536, 2048], ['4K', 2048, 3840]]) {
    for (const aspectRatio of ['1:1', '3:4', '4:3', '9:16', '3:1', '1:3', '7:5']) {
      const [w, h] = pixelSize(config, { resolution, aspectRatio }).split('x').map(Number);
      assert.ok(w % 16 === 0 && h % 16 === 0 && w * h >= 655360 && w * h <= 8294400);
      assert.ok(Math.max(w, h) / Math.min(w, h) <= 3);
      assert.ok(Math.max(w, h) > minimum && Math.max(w, h) <= maximum);
    }
  }
  const { endpoint, body } = prepareImageTurn({ model: 'gpt-image-2', input: [
    { role: 'user', content: [{ type: 'input_text', text: 'old' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'new' }] }
  ] }, { config, options: { resolution: '4K', aspectRatio: '9:16' } });
  assert.equal(endpoint, '/images/generations');
  assert.deepEqual(body, { model: 'gpt-image-2', prompt: 'new', size: '2160x3840', n: 1 });
});

test('bridges a native image into Responses SSE as a file link, not base64 text', async () => {
  const request = { model: 'gpt-image-2', stream: true };
  assert.equal(imageResponse({ data: [] }, request), null);
  const saved = [];
  const res = imageResponse({ data: [{ b64_json: 'aW1hZ2U=' }] }, request, {
    saveImage: (b64) => { saved.push(b64); return '/tmp/cocode-test/image.png'; }
  });
  const stream = await res.text();
  assert.deepEqual(saved, ['aW1hZ2U=']);
  assert.match(stream, /event: response\.completed/);
  assert.match(stream, /!\[image\]\(file:\/\/\/tmp\/cocode-test\/image\.png\)/);
  // The whole picture travels once, as a short path — never as streamed base64.
  assert.equal((stream.match(/event: response\.output_text\.delta/g) || []).length, 1);
  assert.doesNotMatch(stream, /base64,aW1hZ2U=/);
});

test('falls back to an inline data URL only when the picture cannot be saved', async () => {
  const request = { model: 'gpt-image-2', stream: true };
  const res = imageResponse({ data: [{ b64_json: 'aW1hZ2U=' }] }, request, { saveImage: () => null });
  const stream = await res.text();
  assert.match(stream, /!\[image\]\(data:image\/png;base64,aW1hZ2U=\)/);
});

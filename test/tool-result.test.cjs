'use strict';

/*
 * Screen tools return an image block plus a short text summary. Codex wraps the
 * whole content list in a JSON string, so the transcript showed a page of
 * base64 under "结果" instead of the screenshot. The parser must find the image
 * at any nesting level and keep the summary as text.
 *
 * Run: node test/tool-result.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('../src/renderer/tool-result.js');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');

const B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lwH1GQAAAABJRU5ErkJggg==';

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

test('codex JSON-string result yields an image and the summary, not base64 text', () => {
  const inner = JSON.stringify({
    content: [
      { type: 'image', data: B64, mimeType: 'image/png' },
      { type: 'text', text: 'window_id=1 pid=2 size=800x600' }
    ]
  });
  const r = T.fromResult({ content: [{ type: 'text', text: inner }] });
  assert.strictEqual(r.images.length, 1);
  assert.strictEqual(r.images[0].src, `data:image/png;base64,${B64}`);
  assert.strictEqual(r.text, 'window_id=1 pid=2 size=800x600');
  assert.ok(!r.text.includes(B64));
});

test('direct image blocks and ACP content wrappers work', () => {
  const r = T.fromResult({
    content: [
      { type: 'image', data: B64, mimeType: 'image/jpeg' },
      { type: 'content', content: { type: 'text', text: 'done' } }
    ]
  });
  assert.strictEqual(r.images.length, 1);
  assert.ok(r.images[0].src.startsWith('data:image/jpeg;base64,'));
  assert.strictEqual(r.text, 'done');
});

test('structuredContent images are found and deduplicated', () => {
  const r = T.fromResult({
    content: [{ type: 'image', data: B64, mimeType: 'image/png' }],
    structuredContent: { screenshot: { data: B64, mimeType: 'image/png' }, width: 800 }
  });
  assert.strictEqual(r.images.length, 1, 'the same picture is not shown twice');
});

test('plain text results keep their text and gain no image', () => {
  const r = T.fromResult({ content: [{ type: 'text', text: 'no window here' }] });
  assert.strictEqual(r.images.length, 0);
  assert.strictEqual(r.text, 'no window here');
});

test('the renderer uses the parser and the viewer selector', () => {
  const thread = read('src/renderer/thread.js');
  assert.ok(/window\.ToolResult\.fromResult\(item\.result\)/.test(thread));
  assert.ok(/class="tool-images"/.test(thread));
  assert.ok(/<img class="md-image"/.test(thread));
  assert.ok(/src="tool-result\.js"/.test(read('src/renderer/index.html')));
  const engine = read('src/main/claude-engine/index.cjs');
  assert.ok(/item\.result = \{ content: parts \}/.test(engine));
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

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

test('command previews match the last three lines without splitting a full log', () => {
  for (const text of ['', '  ', 'a', '\nb', 'a\r\nb\nc\n\n', 'a\nb\nc\nd   \n', 'a\n\nb\n\nc', '行\n  二\n    三']) {
    assert.strictEqual(T.commandPreview(text), text.trimEnd().split('\n').slice(-3).join('\n'));
  }
  assert.equal(T.commandPreview('x'.repeat(100000)).length, T.COMMAND_CHARS);
});

test('window IPC trims only long command data and never changes the engine snapshot', () => {
  const text = '日志'.repeat(20000) + 'last line\n';
  const command = Object.freeze({ id: 'cmd', type: 'commandExecution', aggregatedOutput: text, command: 'build' });
  const short = { ...command, aggregatedOutput: 'short' };
  const other = { type: 'agentMessage', text, aggregatedOutput: text };
  const turn = Object.freeze({ id: 't', items: Object.freeze([other, short, command]) });
  const page = Object.freeze({ data: Object.freeze([turn]), nextCursor: 'older' });
  const tail = '…\n' + text.slice(-T.COMMAND_CHARS);
  const projected = T.windowHistory(page);
  assert.equal(projected.nextCursor, 'older');
  assert.strictEqual(projected.data[0].items[0], other);
  assert.strictEqual(projected.data[0].items[1], short);
  assert.equal(projected.data[0].items[2].aggregatedOutput, tail);
  const small = { data: [{ items: [short, other] }] };
  assert.strictEqual(T.windowHistory(small), small);
  const notify = (method, params) => T.windowNotification({ method, params }).params;
  assert.equal(notify('turn/completed', { turn }).turn.items[2].aggregatedOutput, tail);
  assert.equal(notify('item/completed', { item: command }).item.aggregatedOutput, tail);
  assert.equal(notify('item/commandExecution/outputDelta', { delta: text }).delta, tail);
  assert.equal(notify('item/agentMessage/delta', { delta: text }).delta, text);
  assert.strictEqual(page.data[0].items[2].aggregatedOutput, text);
});

test('command history and rolling deltas retain the full expanded tail, including after a same-size replacement', () => {
  let original = 'a'.repeat(100000) + '\n第一行\n第二行\n第三行';
  const item = { aggregatedOutput: original, _bodySig: 'cached' };
  T.limitCommandOutput(item);
  assert.strictEqual(item.aggregatedOutput, '…\n' + original.slice(-20000));
  assert.equal(item._bodySig, undefined);
  for (let i = 0; i < 100; i++) {
    const delta = `line ${i}\n`.repeat(130);
    original += delta;
    item.aggregatedOutput += delta;
    T.limitCommandOutput(item, true);
    assert.ok(item.aggregatedOutput.length <= 40000);
    assert.strictEqual(item.aggregatedOutput.slice(-20000), original.slice(-20000));
  }
  item.aggregatedOutput = 'b'.repeat(100000);
  item._bodySig = 'cached';
  T.limitCommandOutput(item);
  assert.equal(item._bodySig, undefined);
  assert.strictEqual(item.aggregatedOutput, '…\n' + 'b'.repeat(20000));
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

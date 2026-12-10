'use strict';

/*
 * Request hygiene for the account gateway.
 *
 * Default requests preserve historical content. Explicit legacy callers can
 * still opt into the lossy size guard. Native resizing needs Electron; these
 * tests cover image-count boundaries, tool outputs and protocol normalization.
 */

const assert = require('assert');
const { shrinkRequest, collectImages, KEEP_IMAGES, HARD_LIMIT_BYTES } = require('../src/main/account/request-guard.cjs');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

const IMAGE = (tag) => `data:image/png;base64,${tag}${'A'.repeat(100 * 1024)}`;

function body(images) {
  return {
    model: 'm',
    input: [{
      role: 'user',
      content: images.flatMap((url, i) => ([
        { type: 'input_text', text: `shot ${i}` },
        { type: 'input_image', image_url: url }
      ]))
    }]
  };
}

const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');

test('explicit legacy mode caps image count below the old upload threshold', () => {
  const images = Array.from({ length: 9 }, (_, i) => IMAGE(`i${i}-`));
  const raw = encode(body(images));
  assert.ok(raw.length < 2 * 1024 * 1024, `fixture should stay small, got ${raw.length}`);
  const { buffer, stats } = shrinkRequest(raw, 'application/json', { keepContent: false });
  assert.ok(stats, 'body should have been rewritten');
  assert.strictEqual(stats.dropped, 9 - KEEP_IMAGES);
  const kept = collectImages(JSON.parse(buffer.toString('utf8')));
  assert.strictEqual(kept.length, KEEP_IMAGES);
  // newest survive, oldest are stubbed
  assert.ok(kept[kept.length - 1].get().includes('i8-'));
});

test('a body with fewer images than the cap is returned untouched', () => {
  const raw = encode(body([IMAGE('a-'), IMAGE('b-')]));
  const { buffer, stats } = shrinkRequest(raw, 'application/json');
  assert.strictEqual(stats, null);
  assert.strictEqual(buffer, raw, 'same buffer identity, no re-serialisation');
});

test('text-only bodies are never re-serialised', () => {
  const raw = encode({ model: 'm', input: [{ role: 'user', content: 'hello' }] });
  const { buffer, stats } = shrinkRequest(raw, 'application/json');
  assert.strictEqual(stats, null);
  assert.strictEqual(buffer, raw);
});

test('non-JSON bodies pass through', () => {
  const raw = Buffer.from('not json at all');
  const { buffer, stats } = shrinkRequest(raw, 'text/plain');
  assert.strictEqual(stats, null);
  assert.strictEqual(buffer, raw);
});

test('codex routing fields the GPT backend rejects are stripped', () => {
  const raw = encode({
    model: 'codex/gpt-6-astra',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }], channel: 'commentary', recipient: 'user' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'again' }] }
    ]
  });
  const { buffer, stats } = shrinkRequest(raw, 'application/json', { keepContent: true });
  assert.strictEqual(stats.stripped, 2);
  const out = JSON.parse(buffer.toString('utf8'));
  assert.ok(!('channel' in out.input[1]) && !('recipient' in out.input[1]));
  assert.strictEqual(out.input[1].content[0].text, 'hello', 'other fields survive');
});

test('the developer role is demoted to system for Kimi and friends', () => {
  const raw = encode({
    model: 'kimi-k3.1-pro',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'be terse' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }
    ]
  });
  const { buffer } = shrinkRequest(raw, 'application/json', { keepContent: true });
  const out = JSON.parse(buffer.toString('utf8'));
  assert.strictEqual(out.input[0].role, 'system');
  assert.strictEqual(out.input[1].role, 'user');
});

test('agent hand-offs keep author/recipient verbatim', () => {
  const raw = encode({
    model: 'codex/gpt-6-astra',
    input: [{
      type: 'agent_message',
      author: '/root',
      recipient: '/root/worker',
      content: [{ type: 'input_text', text: 'Message Type: NEW_TASK' }]
    }]
  });
  const { buffer } = shrinkRequest(raw, 'application/json', { keepContent: true });
  const out = JSON.parse(buffer.toString('utf8'));
  assert.strictEqual(out.input[0].author, '/root');
  assert.strictEqual(out.input[0].recipient, '/root/worker',
    'stripping an agent recipient makes the backend answer Missing required parameter');
});

test('a message addressed to an agent path keeps its recipient', () => {
  const raw = encode({
    model: 'codex/gpt-6-astra',
    input: [{
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'done' }],
      channel: 'commentary',
      recipient: '/root/worker'
    }]
  });
  const { buffer } = shrinkRequest(raw, 'application/json', { keepContent: true });
  const out = JSON.parse(buffer.toString('utf8'));
  assert.strictEqual(out.input[0].recipient, '/root/worker');
});

test('tool output is left alone when the body is small', () => {
  const big = 'x'.repeat(20000);
  const raw = encode({
    model: 'm',
    input: [
      { type: 'function_call_output', call_id: 'c1', output: big }
    ]
  });
  const { buffer, stats } = shrinkRequest(raw, 'application/json');
  assert.strictEqual(stats, null);
  assert.strictEqual(buffer, raw);
});

test('preserve-content mode keeps the cached prefix when crossing the legacy image cap', () => {
  const images = Array.from({ length: KEEP_IMAGES + 1 }, (_, i) => IMAGE(`stable-${i}-`));
  const before = body(images.slice(0, KEEP_IMAGES));
  const after = body(images);
  before.model = after.model = 'codex/gpt-6-astra';
  const run = (value) => JSON.parse(shrinkRequest(
    encode(value), 'application/json', { keepContent: true }
  ).buffer.toString('utf8'));
  const oldRequest = run(before);
  const newRequest = run(after);
  assert.strictEqual(collectImages(newRequest).length, KEEP_IMAGES + 1);
  const hash = (value) => require('crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.strictEqual(
    hash(newRequest.input[0].content.slice(0, oldRequest.input[0].content.length)),
    hash(oldRequest.input[0].content),
    'adding a screenshot must not replace an earlier cached image with text'
  );
});

test('default mode preserves every model family across the legacy image cap', () => {
  for (const model of ['codex/gpt-6-astra', 'deepseek-v4.1-flash', 'gemini-3.8-pro',
    'claude-opus-5-5', 'glm-5.3', 'kimi-k3']) {
    const value = body(Array.from({ length: KEEP_IMAGES + 1 }, (_, i) => IMAGE(`default-${i}-`)));
    value.model = model;
    const raw = encode(value);
    for (const options of [undefined, {}]) {
      const { buffer, stats } = shrinkRequest(raw, 'application/json', options);
      assert.strictEqual(stats, null, model);
      assert.strictEqual(buffer, raw, `${model}: missing options must not silently rewrite history`);
    }
  }
});

test('preserve-content mode never truncates historical tool output above the legacy limit', () => {
  const raw = encode({
    model: 'codex/gpt-6-astra',
    input: [{ type: 'function_call_output', call_id: 'historical-call',
      output: 'x'.repeat(HARD_LIMIT_BYTES + 8192) }]
  });
  for (const options of [undefined, {}, { keepContent: true }]) {
    const { buffer, stats } = shrinkRequest(raw, 'application/json', options);
    assert.strictEqual(stats, null);
    assert.strictEqual(buffer, raw, 'only the agent may compact its conversation history');
  }
});

test('Gemini inline images are collected and trimmed by the lossy guard', () => {
  const gemini = {
    contents: [{
      role: 'user',
      parts: Array.from({ length: KEEP_IMAGES + 2 }, (_, i) => ({
        inlineData: { mimeType: 'image/png', data: `${Buffer.from(`img-${i}-`).toString('base64')}${'A'.repeat(2000)}` }
      }))
    }]
  };
  const raw = encode(gemini);
  assert.strictEqual(collectImages(gemini).length, KEEP_IMAGES + 2);
  const { buffer, stats } = shrinkRequest(raw, 'application/json', { keepContent: false });
  assert.ok(stats && stats.dropped === 2, `expected two dropped, got ${stats && stats.dropped}`);
  const parsed = JSON.parse(buffer.toString('utf8'));
  assert.strictEqual(collectImages(parsed).length, KEEP_IMAGES);
  const parts = parsed.contents[0].parts;
  assert.ok(parts[0].text && parts[0].text.includes('image omitted'), 'oldest parts become text stubs');
  assert.ok(parts[parts.length - 1].inlineData, 'newest image survives');
});

test('Gemini function responses are truncated only in lossy mode', () => {
  const value = {
    contents: [{ role: 'user', parts: [{ functionResponse: {
      name: 'read_file', response: { output: 'x'.repeat(HARD_LIMIT_BYTES + 8192) } } }] }]
  };
  const raw = encode(value);
  const keep = shrinkRequest(raw, 'application/json', { keepContent: true });
  assert.strictEqual(keep.stats, null, 'preserve mode must not rewrite history');
  const lossy = shrinkRequest(raw, 'application/json', { keepContent: false });
  assert.ok(lossy.stats && lossy.stats.truncated === 1, `truncated=${lossy.stats && lossy.stats.truncated}`);
  const out = JSON.parse(lossy.buffer.toString('utf8')).contents[0].parts[0].functionResponse.response.output;
  assert.ok(out.length < HARD_LIMIT_BYTES && out.includes('truncated'));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

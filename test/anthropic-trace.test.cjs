'use strict';

const assert = require('assert');
const { createHash } = require('crypto');
const { AnthropicTrace } = require('../src/main/account/anthropic-trace.cjs');
const { OUTPUT_CHANNEL_RULES } = require('../src/main/claude-engine/reasoning-policy.cjs');
const fs = require('fs');
const path = require('path');
const frame = (e) => `data: ${JSON.stringify(e)}\r\n\r\n`;
const hash = (s) => createHash('sha256').update(s).digest('hex');
const events = [
  { type: 'message_start' },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '请扫描二维码😺' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque-narration-secret' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '正文' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '结果' } },
  { type: 'content_block_stop', index: 1 }
];
const wire = Buffer.from(events.map(frame).join(''));
for (const stride of [1, 2, 7, wire.length]) {
  const trace = new AnthropicTrace();
  for (let i = 0; i < wire.length; i += stride) trace.write(wire.subarray(i, i + stride));
  const out = trace.finish();
  assert.strictEqual(out.blocks[0].type, 'thinking', 'user-facing wording or opaque signature must not reclassify thinking');
  assert.strictEqual(out.blocks[0].sha256, hash('请扫描二维码😺'));
  assert.strictEqual(out.blocks[1].type, 'text');
  assert.strictEqual(out.blocks[1].sha256, hash('正文结果'));
  assert.strictEqual(out.parseErrors, 0);
  assert.strictEqual(out.incomplete, false);
  assert.strictEqual(trace.finish(), out, 'finish is idempotent');
  assert.ok(!JSON.stringify(out).includes('请扫描'));
  assert.ok(!JSON.stringify(out).includes('secret'));
}

const oversized = new AnthropicTrace();
const big = Buffer.from(frame({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: 'x'.repeat(100000) } }));
for (let i = 0; i < big.length; i += 137) oversized.write(big.subarray(i, i + 137));
oversized.write(Buffer.from(frame(events[1])));
assert.strictEqual(oversized.finish().droppedEvents, 1);
assert.strictEqual(oversized.finish().blocks.length, 1, 'oversized event cannot swallow the next block');
assert.strictEqual(oversized.finish().incomplete, false);

const malformed = new AnthropicTrace();
malformed.write(Buffer.from('data: {bad}\n\n'));
malformed.write(Buffer.from(frame(events[1])));
malformed.write(Buffer.from(frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'wrong channel' } })));
assert.strictEqual(malformed.finish().parseErrors, 1);
assert.strictEqual(malformed.finish().blocks[0].mismatches, 1);
assert.strictEqual(malformed.finish().blocks[0].type, 'thinking');
assert.deepStrictEqual(malformed.finish().first, { thinkingMs: null, textMs: null, toolMs: null });

let time = 100;
const timed = new AnthropicTrace({ startedAt: 25, now: () => time });
const write = (event) => timed.write(Buffer.from(frame(event)));
write(events[0]); // Message start and empty blocks aren't output.
time = 120;
write({ type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } });
write({ type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '\uFFFD' } });
write({ type: 'content_block_stop', index: 3 });
write(events[1]);
time = 150;
write(events[2]);
time = 160;
write(events[3]); // Signatures aren't output either.
write({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: ' ' } });
time = 175;
write(events[6]);
time = 185;
write({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', name: 'read' } });
time = 200;
write(events[6]);
assert.deepStrictEqual(timed.finish().first, { thinkingMs: 125, textMs: 150, toolMs: 160 });
assert.strictEqual(timed.finish().blocks[0].sha256, hash('\uFFFD'), 'the trace retains the fingerprint, not the raw artifact');

const incomplete = new AnthropicTrace();
incomplete.write(Buffer.from('data: {"type":'));
assert.strictEqual(incomplete.finish().incomplete, true);

const bounded = new AnthropicTrace();
for (let i = 0; i < 140; i++) bounded.write(Buffer.from(frame({ ...events[1], index: i })));
assert.strictEqual(bounded.finish().blocks.length, 128);
assert.strictEqual(bounded.finish().droppedBlocks, 12);

assert.match(OUTPUT_CHANNEL_RULES, /ordinary assistant text/);
assert.match(OUTPUT_CHANNEL_RULES, /scan or authorize/);
assert.match(OUTPUT_CHANNEL_RULES, /before calling the tool/);
assert.match(OUTPUT_CHANNEL_RULES, /first progress update.*resumed turn/);
assert.match(OUTPUT_CHANNEL_RULES, /do not copy internal reasoning/);
const opencode = fs.readFileSync(path.join(__dirname, '../src/main/claude-engine/index.cjs'), 'utf8');
assert.ok(opencode.includes('OUTPUT_CHANNEL_RULES'));
console.log('Anthropic channel tracing: fragmented UTF-8, opaque signatures, privacy, bounds, malformed events and the channel prompt path passed');

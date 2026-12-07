'use strict';

/*
 * Anthropic binds every thinking block to the prompt prefix that produced it.
 * opencode 1.19 sends thinking.block_binding={prefix_mismatch_behavior:"drop_block"},
 * which lets the API drop stale blocks instead of rejecting the turn.
 *
 * The gateway must forward that field untouched. Removing it (the previous
 * workaround) made long Claude turns fail with "thinking or redacted_thinking
 * blocks ... cannot be modified" (2026-11-04).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { withoutThinking } = require('../src/main/account/gateway-proxy.cjs');

const body = (thinking, messages) => Buffer.from(JSON.stringify({ model: 'Claude-Opus-5.5', thinking, messages }));

const source = fs.readFileSync(path.join(__dirname, '..', 'src/main/account/gateway-proxy.cjs'), 'utf8');
assert.ok(!source.includes('withoutBlockBinding'), 'the request path must keep thinking.block_binding');

const messages = [
  { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'plan', signature: 'sig-1' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: 'done' },
      { type: 'tool_use', id: 't1', name: 'bash', input: {} }
    ]
  },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
];
const stripped = JSON.parse(withoutThinking(body({ type: 'enabled', budget_tokens: 2048 }, messages)).toString('utf8'));
assert.deepStrictEqual(stripped.messages[1].content.map((b) => b.type), ['text', 'tool_use'], 'thinking is dropped, the reply and tool call survive');
assert.strictEqual(stripped.messages[0].content[0].text, 'hi', 'user messages are untouched');
assert.strictEqual(stripped.messages[2].content[0].type, 'tool_result', 'tool results are untouched');
assert.strictEqual(stripped.thinking.budget_tokens, 2048, 'the thinking mode itself is kept');

assert.strictEqual(withoutThinking(body({ type: 'adaptive' }, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])), null, 'nothing to drop');
assert.strictEqual(withoutThinking(Buffer.from('not json')), null, 'a body that cannot be parsed is left alone');

console.log('claude-thinking-binding: ok');

'use strict';

/*
 * opencode treats a prompt whose first character is "/" as a slash command and
 * returns an empty turn without calling the model. CoCode has no slash-command
 * surface, so every such prompt must reach the model as text.
 *
 * Run: node test/claude-leading-slash.test.cjs
 */

const assert = require('assert');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

const engine = Object.create(ClaudeEngine.prototype);
const prompt = (text) => engine._promptFrom([{ type: 'text', text }])[0].text;

assert.strictEqual(prompt('/Users/me/a.md 看一下'), '\u200B/Users/me/a.md 看一下');
assert.strictEqual(prompt('/tmp/x'), '\u200B/tmp/x');
assert.strictEqual(prompt('/随便'), '\u200B/随便');
assert.strictEqual(prompt('/compact'), '\u200B/compact');
assert.strictEqual(prompt('看一下 /Users/me/a.md'), '看一下 /Users/me/a.md');
assert.strictEqual(prompt('普通消息'), '普通消息');

console.log('  ok   every leading-slash prompt is sent as text');
console.log('\n1 passed, 0 failed');

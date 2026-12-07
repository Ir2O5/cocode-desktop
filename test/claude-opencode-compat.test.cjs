'use strict';

/*
 * The opencode channel must present Claude Code's snake_case tool arguments.
 * The rename itself lives in the patched opencode binary
 * (packages/opencode/src/tool/claude-compat.ts); this test guards the wiring
 * that switches it on and the prompt that tells the model which spelling to use.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const runtime = require('../src/main/claude-engine/runtime.cjs');

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('the Claude channel switches the opencode adapter on', () => {
  const config = runtime.buildConfig({ mode: 'default', models: ['claude-test'], baseURL: 'http://x', apiKey: 'k', prompt: '' });
  const env = runtime.processEnv(config, {});
  assert.strictEqual(env.CODECODE_CLAUDE_COMPAT, undefined);
  assert.strictEqual(env.COCODE_CLAUDE_COMPAT, '1');
});

test('the official SDK channel is gone', () => {
  assert.strictEqual(runtime.engineSupports, undefined);
  assert.strictEqual(fs.existsSync(path.join(__dirname, '../src/main/claude-engine/sdk-backend.cjs')), false);
});

test('the prompt uses snake_case tool arguments', () => {
  const text = fs.readFileSync(path.join(__dirname, '../src/main/claude-engine/compat/prompt.md'), 'utf-8');
  assert.match(text, /\| `read` \| `file_path`, `offset`, `limit` \|/);
  assert.match(text, /\| `edit` \| `file_path`, `old_string`, `new_string`, `replace_all` \|/);
  assert.match(text, /Parameter names are snake_case here/);
  assert.match(text, /no `apply_patch` and no `view_image`/);
  assert.doesNotMatch(text, /`filePath`/);
});

test('the prompt identifies CoCode and its actual modified OpenCode engine', () => {
  const text = fs.readFileSync(path.join(__dirname, '../src/main/claude-engine/compat/prompt.md'), 'utf-8');
  assert.match(text, /You are CoCode/);
  assert.match(text, /modified OpenCode engine/);
  assert.doesNotMatch(text, /You are Claude Code, Anthropic's official CLI/);
});

let passed = 0;
cases.forEach(({ name, fn }) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`  FAIL ${name}: ${err.stack}`); }
})
console.log(`\n${passed} passed, ${cases.length - passed} failed`);
process.exitCode = passed === cases.length ? 0 : 1;

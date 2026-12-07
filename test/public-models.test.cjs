'use strict';

/*
 * The client only knows public model names. Internal ids name the provider route
 * (amd/…, global:…, codex/…, -tiered) and must never be asked for, stored anew or
 * shown; ids saved by older versions are moved over to the public name.
 *
 * Run: node test/public-models.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const P = require('../src/renderer/public-text.js');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');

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

// The public list the server returned on 2026-11-02 (ids = display names).
const LIST = ['Gemini-3.8-flash', 'Claude-Opus-5', 'Claude-Opus-5.5', 'Claude-Sonnet-5.5', 'Deepseek-v4.1-flash',
  'gemini-3.6-flash', 'GLM-5.3-flash', 'GPT-6-Sol', 'Tencent-Hunyuan3', 'Qwen3.8-27B'].map((id) => ({ id, displayName: id }));

process.stdout.write('\npublic model names: migration\n');

test('ids saved by older versions move to the public name of the same model', () => {
  const cases = {
    'gemini-3.8-flash-tiered': 'Gemini-3.8-flash',
    'claude-opus-5-5': 'Claude-Opus-5.5',
    'claude-opus-5': 'Claude-Opus-5',
    'codex/gpt-6-sol': 'GPT-6-Sol',
    'gemini-3.6-flash-high': 'gemini-3.6-flash',
    'amd/DeepSeek-V4.1-Flash': 'Deepseek-v4.1-flash',
    'deepseek-ai/DeepSeek-V4.1-Flash-1017': 'Deepseek-v4.1-flash',
    'global:glm-5.3-flash': 'GLM-5.3-flash',
    'amd/Qwen3.8-27B': 'Qwen3.8-27B',
    'Claude-Sonnet-5.5': 'Claude-Sonnet-5.5'
  };
  for (const [from, to] of Object.entries(cases)) assert.strictEqual(P.matchModelId(from, LIST), to, from);
});

test('a different model is never guessed', () => {
  assert.strictEqual(P.matchModelId('claude-opus-5-1', LIST), 'claude-opus-5-1', 'not Claude-Opus-5');
  assert.strictEqual(P.matchModelId('hy3', LIST), 'hy3', 'unknown stays; the gateway still accepts it');
  assert.strictEqual(P.matchModelId('', LIST), '');
  assert.strictEqual(P.matchModelId('x', []), 'x');
});

test('the same model under two spellings compares equal, a tier does not', () => {
  assert.strictEqual(P.sameModelId('claude-opus-5-5', 'Claude-Opus-5.5'), true);
  assert.strictEqual(P.sameModelId('codex/gpt-6-sol', 'GPT-6-Sol'), true);
  assert.strictEqual(P.sameModelId('claude-opus-5-5-high', 'Claude-Opus-5.5'), false);
  assert.strictEqual(P.sameModelId('', 'Claude-Opus-5.5'), false);
});

process.stdout.write('\npublic model names: what reaches the screen\n');

test('model errors become one plain sentence', () => {
  for (const m of ['Invalid params: model not found: anthropic/gemini-3.8-flash-tiered', 'The model `x` does not exist']) {
    assert.strictEqual(P.scrub(m, LIST), '所选模型暂时不可用，请换一个模型或稍后再试。');
  }
});

test('engine prefixes go and known ids show their display name', () => {
  const list = [{ id: 'gemini-3.8-flash-tiered', displayName: 'Gemini-3.8-flash' }];
  const out = P.scrub('max_tokens too large for anthropic/gemini-3.8-flash-tiered', list);
  assert.ok(!/anthropic\/|tiered/.test(out), out);
  assert.ok(/Gemini-3\.8-flash/.test(out));
});

test('an old id is scrubbed even when only the public id is in the catalog', () => {
  const out = P.scrub('the selected model claude-opus-5-5 failed', [{ id: 'Claude-Opus-5.5', displayName: 'Claude-Opus-5.5' }]);
  assert.ok(!/claude-opus-5-5/.test(out), out);
  assert.ok(/Claude-Opus-5\.5/.test(out), out);
});

test('wired: public names are requested, stored ids migrated, errors and notices scrubbed', () => {
  assert.ok(/'X-CoCode-Model-Names': 'public'/.test(read('src/main/account/http-provider.cjs')));
  assert.ok(/'X-CoCode-Model-Sections': 'mainstream'/.test(read('src/main/account/http-provider.cjs')));
  assert.ok(/'X-CoCode-Model-Names': 'public'/.test(read('src/main/auth.cjs')));
  const app = require('./renderer-source.cjs').appSource();
  assert.ok(/const migrated = knownModelId\(S\.settings\.model\)/.test(app));
  assert.ok(/const wantModel = knownModelId\(/.test(app));
  assert.ok(/window\.PublicText\.scrub\(message, S\.models\)/.test(app));
  assert.ok(/window\.PublicText\.scrub\(text,/.test(read('src/renderer/thread.js')));
  assert.ok(/src="public-text\.js"/.test(read('src/renderer/index.html')));
  assert.ok(/sameModelId\(x, m\)/.test(read('src/main/claude-engine/index.cjs')));
  assert.ok(/for \(const m of \[extraModel, s\.model/.test(read('src/main/claude-engine/index.cjs')));
  assert.ok(!/window\.PublicText\.scrub\(pub, models\) : pub/.test(read('src/renderer/thread.js')));
});

test('the Claude engine never puts a model id or engine error in a notice', () => {
  const src = read('src/main/claude-engine/index.cjs');
  assert.ok(!/emit\('notice', \{ message: `[^`]*\$\{(value|err\.message)\}/.test(src));
  assert.ok(!/没能切换到模型「\$\{model\}」/.test(src));
  assert.ok(!/要换成「\{0\}」/.test(read('src/main.cjs')));
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

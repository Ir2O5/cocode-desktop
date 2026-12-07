'use strict';

/*
 * Attached images must reach Claude through the opencode channel.
 *
 * opencode 1.19.3 decides whether a model accepts images from
 * `model.capabilities.input.image`, which it derives from the configured
 * `modalities` (or from models.dev metadata keyed by the model id). CoCode
 * uses the public ids ("Claude-Opus-5.5"), which are not in models.dev, so
 * without an explicit declaration the model is treated as text-only and the
 * read tool refuses the attached screenshot.
 */

const assert = require('assert');
const runtime = require('../src/main/claude-engine/runtime.cjs');

let passed = 0;
const tests = [
  ['a public Claude model declares image input', () => {
    const config = runtime.buildConfig({ mode: 'default', models: ['Claude-Opus-5.5'], baseURL: 'http://x', apiKey: 'k', prompt: '' });
    const model = config.provider.anthropic.models['Claude-Opus-5.5'];
    assert.deepStrictEqual(model.modalities.input, ['text', 'image']);
    assert.deepStrictEqual(model.modalities.output, ['text']);
    assert.strictEqual(model.attachment, true);
  }],
  ['every configured alias keeps the same capabilities', () => {
    const config = runtime.buildConfig({ mode: 'default', models: ['Claude-Opus-5.5', 'claude-haiku-5-5', 'Claude-Sonnet-5'], baseURL: 'http://x', apiKey: 'k', prompt: '' });
    for (const [id, model] of Object.entries(config.provider.anthropic.models)) {
      assert.deepStrictEqual(model.modalities.input, ['text', 'image'], id);
    }
  }]
];
for (const [name, fn] of tests) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`  FAIL ${name}: ${err.stack}`); }
}
console.log(`\n${passed} passed, ${tests.length - passed} failed`);
process.exitCode = passed === tests.length ? 0 : 1;

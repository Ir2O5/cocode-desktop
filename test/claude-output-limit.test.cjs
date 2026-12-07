'use strict';

const assert = require('assert');
const runtime = require('../src/main/claude-engine/runtime.cjs');
let passed = 0;
const tests = [
  ['the configured 64K cap reaches the global opencode flag', () => {
    const config = runtime.buildConfig({ mode: 'fullAccess', models: ['claude-test'], baseURL: 'http://localhost', apiKey: 'test', prompt: '' });
    const env = runtime.processEnv(config, {});
    assert.strictEqual(env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX, '64000');
    assert.strictEqual(config.provider.anthropic.models['claude-test'].limit.output, 64000);
  }],
  ['an explicit operator cap is preserved', () => {
    const config = runtime.buildConfig({ mode: 'fullAccess', models: ['claude-test'], prompt: '' });
    const env = runtime.processEnv(config, { OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: '16000' });
    assert.strictEqual(env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX, '16000');
  }],
  ['the global cap covers all configured models without changing their caps', () => {
    const config = { provider: { anthropic: { models: { small: { limit: { output: 8000 } }, large: { limit: { output: 64000 } } } } } };
    const env = runtime.processEnv(config, {});
    assert.strictEqual(env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX, '64000');
    assert.strictEqual(config.provider.anthropic.models.small.limit.output, 8000);
  }],
  ['missing or invalid model limits do not produce NaN or Infinity flags', () => {
    const config = { provider: { anthropic: { models: { bad: { limit: { output: Infinity } } } } } };
    assert.strictEqual(runtime.processEnv(config, {}).OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX, undefined);
  }]
];
for (const [name, fn] of tests) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`  FAIL ${name}: ${err.stack}`); }
}
console.log(`\n${passed} passed, ${tests.length - passed} failed`);
process.exitCode = passed === tests.length ? 0 : 1;

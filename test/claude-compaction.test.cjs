'use strict';

const assert = require('assert');
const runtime = require('../src/main/claude-engine/runtime.cjs');

let passed = 0;
const base = { mode: 'fullAccess', models: ['claude-test'], baseURL: 'http://localhost', apiKey: 'k', prompt: '' };
const tests = [
  ['80% of a 1M window compacts at 760K, not at the 936K opencode would pick', () => {
    const cfg = runtime.buildConfig({ ...base, contextWindow: 1000000, autoCompactPercent: 80 });
    const limit = cfg.provider.anthropic.models['claude-test'].limit;
    assert.strictEqual(limit.input - cfg.compaction.reserved, 760000);
    assert.strictEqual(limit.context, 1000000);
  }],
  ['the percentage setting moves the trigger', () => {
    assert.strictEqual(runtime.compactTrigger(1000000, 50), 475000);
    assert.strictEqual(runtime.compactTrigger(200000, 95), 180500);
  }],
  ['out-of-range or missing values fall back to sane defaults', () => {
    assert.strictEqual(runtime.compactTrigger(1000000, 5), 95000);
    assert.strictEqual(runtime.compactTrigger(1000000, undefined), 760000);
    assert.strictEqual(runtime.compactTrigger(undefined, 80), 152000);
  }],
  ['auto compaction is explicitly on', () => {
    const cfg = runtime.buildConfig({ ...base });
    assert.strictEqual(cfg.compaction.auto, true);
  }]
];
for (const [name, fn] of tests) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`  FAIL ${name}: ${err.stack}`); }
}
console.log(`\n${passed} passed, ${tests.length - passed} failed`);
process.exitCode = passed === tests.length ? 0 : 1;

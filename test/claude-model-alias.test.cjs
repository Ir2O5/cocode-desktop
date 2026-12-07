'use strict';

/*
 * A model saved under an old routing id and its public display id are the same
 * model. Renaming it must not abort the turn, and a failed config write must be
 * retried once rather than surfaced as "could not switch model".
 *
 * Run: node test/claude-model-alias.test.cjs
 */

const assert = require('assert');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

function build({ appliedModel = 'claude-opus-5-5', request } = {}) {
  const engine = new ClaudeEngine({
    app: {},
    resolveBinary: () => '/bin/true',
    endpoint: async () => ({ baseURL: 'http://127.0.0.1:1', apiKey: 'test' }),
    baseEnv: async () => ({}),
    settings: () => ({ model: 'Claude-Opus-5.5' })
  });
  const thread = { id: 's1', cwd: '/tmp', model: 'Claude-Opus-5.5', appliedModel, appliedEffort: 'medium' };
  engine.threads = [thread];
  engine._saveStore = () => {};
  const calls = [];
  const notices = [];
  const conn = {
    alive: true,
    request: async (method, params) => {
      calls.push({ method, params });
      return request(method, params, calls);
    }
  };
  engine.on('notice', (n) => notices.push(n));
  return { engine, thread, calls, notices, entry: { conn } };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('a rename retries once, then keeps the turn on the same model', async () => {
  let modelCalls = 0;
  const b = build({
    request: async (method, params) => {
      if (params.configId === 'model') {
        modelCalls++;
        if (modelCalls === 1) throw new Error('session/set_config_option 超时');
      }
      return {};
    }
  });
  await b.engine._setOptions(b.entry, 's1', 'Claude-Opus-5.5', 'medium');
  assert.strictEqual(modelCalls, 2, 'one transient failure is retried');
  assert.strictEqual(b.calls.filter((c) => c.params.configId === 'effort').length, 1, 'effort is re-applied after the rename');
  assert.strictEqual(b.thread.appliedModel, 'Claude-Opus-5.5');
  assert.strictEqual(b.thread.appliedEffort, 'medium', 'effort is re-applied after the rename');
  assert.strictEqual(b.notices.length, 0, 'a rename is not a user-visible switch');
});

test('a failed rename does not abort the turn', async () => {
  let modelCalls = 0;
  const b = build({
    request: async (method, params) => {
      if (params.configId === 'model') modelCalls++;
      throw new Error('session/set_config_option 超时');
    }
  });
  await b.engine._setOptions(b.entry, 's1', 'Claude-Opus-5.5', 'medium');
  assert.strictEqual(modelCalls, 2);
  assert.strictEqual(b.thread.appliedModel, 'Claude-Opus-5.5');
  assert.strictEqual(b.thread.appliedEffort, 'medium', 'the engine keeps its working effort');
  assert.strictEqual(b.notices.length, 0);
});

test('after a restart the previous model makes a failed rename harmless', async () => {
  const b = build({
    appliedModel: null,
    request: async () => { throw new Error('session/set_config_option 超时'); }
  });
  b.thread.model = 'claude-opus-5-5';
  await b.engine._setOptions(b.entry, 's1', 'Claude-Opus-5.5', 'medium', { fallbackModel: 'claude-opus-5-5' });
  assert.strictEqual(b.thread.appliedModel, 'Claude-Opus-5.5');
  assert.strictEqual(b.thread.appliedEffort, 'medium');
  assert.strictEqual(b.notices.length, 0);
});

test('a real model switch still fails visibly and never names the model', async () => {
  const warnings = [];
  const oldWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const b = build({
      appliedModel: 'claude-sonnet-5-5',
      request: async () => { throw new Error('unknown model anthropic/Claude-Opus-5.5'); }
    });
    await assert.rejects(
      b.engine._setOptions(b.entry, 's1', 'Claude-Opus-5.5', 'medium'),
      (err) => /没能切换到所选模型/.test(err.message) && !/claude|anthropic/i.test(err.message)
    );
    assert.strictEqual(b.calls.filter((c) => c.params.configId === 'model').length, 1, 'a rejected model is not retried');
    assert.strictEqual(b.notices.length, 1);
    assert.ok(!/claude-opus|anthropic\//i.test(b.notices[0].message));
    assert.ok(warnings.every((w) => !/claude-opus|anthropic\//i.test(w)), warnings.join('\n'));
  } finally {
    console.warn = oldWarn;
  }
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      process.stdout.write(`  ok   ${t.name}\n`);
    } catch (err) {
      failed++;
      process.stdout.write(`  FAIL ${t.name}\n         ${err.stack}\n`);
    }
  }
  process.stdout.write(`\n${tests.length - failed} passed, ${failed} failed\n\n`);
  process.exit(failed ? 1 : 0);
})();

'use strict';

/*
 * `llm.resolveModelInfo` — what CoCode tells a DSH plug-in about a model.
 *
 * Fields come from the tables the effort picker already uses; image input is
 * reported only for families whose engine declares it (Claude, Gemini). A model
 * the account does not offer is echoed back without capabilities: plug-ins treat
 * a missing `inputModalities` as "unknown", and a guessed `false` would turn
 * their image path off for good.
 */

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-modelinfo-'));
process.env.CODEX_AGENT_HOME = HOME;

const { modelInfoFor } = require('../src/main/model-profiles.cjs');
const { PluginLlm } = require('../src/main/plugin-llm.cjs');

test('a Claude model reports its native reasoning levels and image input', () => {
  const info = modelInfoFor('Claude-Sonnet-5.5');
  assert.deepStrictEqual(info.inputModalities, ['text', 'image']);
  assert.deepStrictEqual(info.reasoning.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.strictEqual(info.reasoning.defaultEffort, 'medium');
});

test('Gemini reports image input; a model without evidence does not', () => {
  const gemini = modelInfoFor('Gemini-3.8-flash');
  assert.deepStrictEqual(gemini.inputModalities, ['text', 'image']);
  assert.ok(Array.isArray(gemini.reasoning.efforts) && gemini.reasoning.efforts.length);

  const deepseek = modelInfoFor('Deepseek-v4.1-flash');
  assert.ok(!('inputModalities' in deepseek), 'image input is not guessed');
});

test('an unknown id yields no capability at all', () => {
  assert.deepStrictEqual(modelInfoFor(''), {});
  assert.deepStrictEqual(modelInfoFor('some-local-model'), {});
});

test('the app echoes a model it does not offer, without capabilities', async () => {
  const llm = new PluginLlm({
    settings: () => ({ model: 'Deepseek-v4.1-flash' }),
    listModels: async () => [{ id: 'Deepseek-v4.1-flash' }, { id: 'Claude-Sonnet-5.5' }],
    endpoint: async () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'x' }),
    usageFile: path.join(HOME, 'usage.json')
  });
  try {
    const known = await llm.modelInfo('cocode', 'Claude-Sonnet-5.5');
    assert.strictEqual(known.provider, 'cocode');
    assert.strictEqual(known.model, 'Claude-Sonnet-5.5');
    assert.deepStrictEqual(known.inputModalities, ['text', 'image']);

    assert.deepStrictEqual(await llm.modelInfo('cocode', 'deepseek-chat'), { provider: 'cocode', model: 'deepseek-chat' });

    const current = await llm.modelInfo('', '');
    assert.strictEqual(current.model, 'Deepseek-v4.1-flash');
    assert.ok(!('inputModalities' in current));
  } finally {
    llm.close();
  }
});

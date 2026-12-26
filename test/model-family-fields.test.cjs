'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-family-fields-'));
process.env.CODEX_AGENT_HOME = home;
const { FAMILIES, familyOf, nativeLevelsFor, nativeDefaultFor, catalogFor, modelInfoFor, allowsSilentCompaction } = require('../src/main/model-profiles.cjs');
const { promptSignature } = require('../src/main/model-catalog.cjs');
const { updateSettings } = require('../src/main/settings.cjs');
const { AuthService } = require('../src/main/auth.cjs');

const groups = [
  ['openai', ['gpt-future', 'custom-GPT-model', 'ＧＰＴ-未来', 'chatgpt-next'], ['low', 'medium', 'high', 'xhigh', 'max']],
  ['claude', ['Claude-Opus-5.5', '克劳德-新版', 'anthropic-next'], ['low', 'medium', 'high', 'xhigh', 'max']],
  ['gemini', ['GEMINI-new', 'gemma-new', '双子-新版'], ['low', 'medium', 'high']],
  ['deepseek', ['DeepSeek-new', '深度求索-新版'], ['minimal', 'low', 'high', 'xhigh']],
  ['qwen', ['QWEN-new', 'qwq-new', 'tongyi-new', '通义千问-新版'], ['low', 'high']],
  ['glm', ['GLM-new', 'ChatGLM-new', 'zhipu-new', '智谱-新版'], ['low', 'high']],
  ['kimi', ['Kimi-new', 'Moonshot-new', '月之暗面-新版'], ['low', 'high']],
  ['hunyuan', ['HUNYUAN-new', 'hy9-new', '混元-新版'], null],
  ['mimo', ['MiMo-new', '小米-新版'], null],
  ['minimax', ['MINIMAX-new', '稀宇-新版'], null],
  ['grok', ['GROK-new', 'xAI-next'], ['low', 'medium', 'high', 'xhigh']],
  ['meta', ['muse-spark-1.3', 'Muse Wonder Full', 'wonderful', 'wonder-full', 'spark', 'muse-glimmer', 'Llama-4-Maverick', 'meta-next', '缪斯-新版'], null]
];

async function main() {
  let checked = 0;
  for (const [family, names, efforts] of groups) {
    for (const name of names) {
      for (const id of [name, `vendor/${name}`, `gateway:provider/${name}`, `vendor：${name}`]) {
        assert.strictEqual(familyOf(id).id, family, id);
        const levels = nativeLevelsFor(id);
        assert.deepStrictEqual(levels ? levels.map((l) => l.effort) : null, efforts, id);
        assert.deepStrictEqual(catalogFor(id).supported_reasoning_levels || null, levels, id);
        checked++;
      }
    }
  }
  assert.strictEqual(familyOf('anthropic/qwen-new').id, 'qwen', 'model field wins over provider');
  assert.strictEqual(familyOf('gpt-provider/claude-new').id, 'claude');
  assert.strictEqual(familyOf('unknown-model').id, 'other');
  // Spark is also an OpenAI codex variant; that one stays OpenAI.
  assert.strictEqual(familyOf('gpt-5.3-codex-spark').id, 'openai');
  assert.strictEqual(familyOf('sparkle-model').id, 'other');
  assert.strictEqual(familyOf('metaso-search').id, 'other');
  // Gemini and DeepSeek are compacted only where the user set it.
  for (const id of ['gemini-3.8-flash', 'global:deepseek-v4.1-flash']) assert.strictEqual(allowsSilentCompaction(id), false, id);
  for (const id of ['gpt-6', 'claude-opus-5.5', 'grok-4.7', 'muse-spark']) assert.strictEqual(allowsSilentCompaction(id), true, id);
  assert.strictEqual(nativeLevelsFor('unknown-model'), null);
  const gpt6 = {
    'GPT-6-Astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'GPT-6.1-Sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'GPT-6-Sol': ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'GPT-6.1-Terra': ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'GPT-6-Luna': ['none', 'low', 'medium', 'high', 'xhigh', 'max']
  };
  for (const [id, efforts] of Object.entries(gpt6)) {
    assert.deepStrictEqual(nativeLevelsFor(id).map((l) => l.effort), efforts, id);
    assert.deepStrictEqual(nativeLevelsFor(`vendor:${id}`).map((l) => l.effort), efforts, `vendor:${id}`);
  }
  // Routing prefixes and dated snapshots must not depend on the exact id.
  assert.deepStrictEqual(nativeLevelsFor('codex/GPT-6-Astra-2026-10-01').map((l) => l.effort), gpt6['GPT-6-Astra']);
  assert.deepStrictEqual(nativeLevelsFor('gateway:provider/gpt-6.1-terra-2026-11-01').map((l) => l.effort), gpt6['GPT-6.1-Terra']);
  const gpt62 = ['GPT-6.2-Astra', 'GPT-6.2-Sol'];
  const gpt62Efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  for (const name of gpt62) {
    for (const id of [name, `codex/${name}`, `gateway:codex/${name}-2026-11-17`]) {
      assert.deepStrictEqual(nativeLevelsFor(id).map((l) => l.effort), gpt62Efforts, id);
      const catalog = catalogFor(id);
      assert.deepStrictEqual(catalog.supported_reasoning_levels.map((l) => l.effort), gpt62Efforts, id);
      assert.strictEqual(catalog.default_reasoning_level, 'low', id);
      assert.deepStrictEqual(modelInfoFor(id).reasoning, { efforts: gpt62Efforts, defaultEffort: 'low' }, id);
    }
  }
  // None of the current GPT-5.x/6.x models accept `minimal`; only older
  // generic GPT entries keep it.
  assert.ok(!gpt6['GPT-6.1-Terra'].includes('minimal'));
  assert.deepStrictEqual(nativeLevelsFor('gpt-5.6-sol').map((l) => l.effort), ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepStrictEqual(nativeLevelsFor('gpt-5.6-luna').map((l) => l.effort), ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepStrictEqual(nativeLevelsFor('gpt-5.5').map((l) => l.effort), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepStrictEqual(nativeLevelsFor('gpt-5.4-mini').map((l) => l.effort), ['none', 'low', 'medium', 'high', 'xhigh']);

  const grok = {
    'grok-4.5': ['low', 'medium', 'high'],
    'GROK-4.6': ['low', 'medium', 'high', 'xhigh'],
    'grok-4.7': ['low', 'medium', 'high', 'xhigh'],
    'grok-4.7-build-fast': ['low', 'medium', 'high', 'xhigh'],
    'grok-4.5-high': ['low', 'medium', 'high'],
    'grok-4.3': ['none', 'low', 'medium', 'high'],
    'grok-4.20-multi-agent-0309': ['low', 'medium', 'high', 'xhigh'],
    'grok-3-mini': ['low', 'medium', 'high'],
    'grok-build-0.1': ['none'],
    'grok-imagine-video-1.5': ['none']
  };
  for (const [id, efforts] of Object.entries(grok)) {
    assert.deepStrictEqual(nativeLevelsFor(id).map((l) => l.effort), efforts, id);
  }
  assert.strictEqual(nativeDefaultFor('grok-4.5'), 'high');
  assert.strictEqual(nativeDefaultFor('Grok-4.7-build-fast'), 'high');

  updateSettings({ authMode: 'account' });
  const auth = new AuthService({
    engine: {}, gatewayProxy: {},
    accountManager: {
      on: () => {},
      listModels: async () => [
        ...groups.map(([, names]) => ({ id: `vendor:${names[0]}` })),
        ...gpt62.map((id) => ({ id, reasoningEfforts: ['none', 'minimal'], defaultReasoningEffort: 'none' }))
      ]
    }
  });
  const models = await auth._listModels();
  for (const model of models) {
    const native = nativeLevelsFor(model.id);
    assert.deepStrictEqual(model.efforts, native ? native.map((l) => l.effort) : ['low', 'medium', 'high', 'xhigh']);
    if (familyOf(model.id).id === 'grok') assert.strictEqual(model.defaultEffort, 'high');
  }
  for (const id of gpt62) {
    const model = models.find((m) => m.id === id);
    assert.deepStrictEqual(model.efforts, gpt62Efforts, id);
    assert.strictEqual(model.defaultEffort, 'low', id);
  }

  const family = FAMILIES.find((f) => f.id === 'openai');
  for (const key of ['match', 'reasoningMatch']) {
    const before = promptSignature({});
    const saved = family[key];
    try {
      family[key] = /different-test-field/i;
      assert.notStrictEqual(promptSignature({}), before, `${key} must invalidate catalog`);
    } finally {
      family[key] = saved;
    }
  }
  console.log(`ok: ${checked} family/name/prefix combinations, metadata, restrictions and cache signatures`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(home, { recursive: true, force: true }));

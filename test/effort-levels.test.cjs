'use strict';

/*
 * Native reasoning levels.
 *
 * Before this change every family except Gemini and DeepSeek fell back to a
 * hardcoded ['low','medium','high','xhigh']: Claude's own `max` and `default`
 * were unreachable, and families whose only control is a think/no-think switch
 * advertised four levels that the provider silently ignored.
 *
 * Two rules are worth locking down:
 *   1. the picker gets the model's *native* list (`nativeLevelsFor`);
 *   2. codex's catalog and outgoing requests preserve native effort levels.
 *
 * Run: node test/effort-levels.test.cjs
 */

const assert = require('assert');
const { FAMILIES, familyOf, catalogFor, nativeLevelsFor, nativeDefaultFor } = require('../src/main/model-profiles.cjs');
const { CODEX_EFFORTS, OPENCODE_EFFORTS, forCodex, forOpencode } = require('../src/main/effort.cjs');

let pass = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('原生档位');

check('Claude 五档：low..max，不再提供 default（网关会把它当成 high）', () => {
  const levels = nativeLevelsFor('claude-sonnet-5-5').map((l) => l.effort);
  assert.deepStrictEqual(levels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepStrictEqual(nativeLevelsFor('anthropic/claude-opus-5-5').map((l) => l.effort), levels);
});

check('Claude 进 codex 目录时保留完整五档', () => {
  const cat = catalogFor('claude-sonnet-5-5');
  const levels = cat.supported_reasoning_levels.map((l) => l.effort);
  assert.deepStrictEqual(levels, ['low', 'medium', 'high', 'xhigh', 'max']);
  for (const e of levels) assert.ok(CODEX_EFFORTS.includes(e), `${e} 不在 codex 枚举里`);
});

check('DeepSeek 四档：官方 none/low/high/max，codex 侧以 minimal/xhigh 承载', () => {
  const levels = nativeLevelsFor('global:deepseek-v4.1-flash');
  assert.deepStrictEqual(levels.map((l) => l.effort), ['minimal', 'low', 'high', 'xhigh']);
  assert.deepStrictEqual(levels.map((l) => l.label), ['不思考', '低', '高', '最高']);
  const cat = catalogFor('global:deepseek-v4.1-flash');
  for (const l of cat.supported_reasoning_levels) assert.ok(CODEX_EFFORTS.includes(l.effort), `${l.effort} 不在 codex 枚举里`);
});

check('Gemini 三档（反重力把 high 与 xhigh 都映射成动态预算 -1，xhigh 是重复项）', () => {
  assert.deepStrictEqual(nativeLevelsFor('gemini-3.8-flash').map((l) => l.effort), ['low', 'medium', 'high']);
});

check('旧设置迁移：档位收窄时用实际可发送的值', () => {
  const src = require('./renderer-source.cjs').appSource();
  const body = src.slice(src.indexOf('function clampEffort('), src.indexOf('function effortForSend('));
  const clampEffort = new Function(`${body}; return clampEffort;`)();
  assert.strictEqual(clampEffort(['low', 'medium', 'high', 'xhigh', 'max'], 'default', 'medium'), 'high');
  assert.strictEqual(clampEffort(['low', 'medium', 'high'], 'xhigh', 'medium'), 'high');
  assert.strictEqual(clampEffort(['low', 'medium', 'high'], 'medium', 'low'), 'medium');
  for (const id of ['GPT-6.2-Astra', 'GPT-6.2-Sol']) {
    const catalog = catalogFor(id);
    const levels = catalog.supported_reasoning_levels.map((l) => l.effort);
    for (const old of ['none', 'minimal']) {
      assert.strictEqual(clampEffort(levels, old, catalog.default_reasoning_level), 'low', `${id}/${old}`);
    }
    assert.strictEqual(clampEffort(levels, 'max', catalog.default_reasoning_level), 'max', id);
  }
});

check('开关型家族只有两档，且带中文标签', () => {
  for (const id of ['amd/Qwen3.8-27B', 'kimi-k2']) {
    const levels = nativeLevelsFor(id);
    assert.deepStrictEqual(levels.map((l) => l.effort), ['low', 'high'], id);
    assert.strictEqual(levels[0].label, '不思考', id);
    assert.strictEqual(levels[1].label, '思考', id);
  }
});

check('GLM-5.3 / Kimi K3 三档 low/high/max，默认 max', () => {
  for (const id of ['global:glm-5.3-flash', 'glm-5.3', 'kimi-k3.1-pro', 'global:kimi-k3.1-pro-highspeed', 'oc/kimi-k3']) {
    const levels = nativeLevelsFor(id);
    assert.deepStrictEqual(levels.map((l) => l.effort), ['low', 'high', 'max'], id);
    assert.deepStrictEqual(levels.map((l) => l.label), ['轻量思考', '增强思考', '深度思考'], id);
    assert.strictEqual(catalogFor(id).default_reasoning_level, 'max', id);
  }
  // GLM-5.2 can still stop thinking. low/medium fold into high and xhigh folds
  // into max, so only the three distinct outcomes are offered.
  const glm52 = nativeLevelsFor('GLM-5.2');
  assert.deepStrictEqual(glm52.map((l) => l.effort), ['minimal', 'high', 'max']);
  assert.strictEqual(glm52[0].label, '不思考');
  assert.strictEqual(catalogFor('GLM-5.2').default_reasoning_level, 'max');
  // K2.7-code always thinks and has no effort dial: one honest entry.
  const k27 = nativeLevelsFor('oc/kimi-k2.7-code');
  assert.deepStrictEqual(k27.map((l) => l.effort), ['high']);
  assert.strictEqual(k27[0].label, '思考（常开）');
  assert.strictEqual(catalogFor('oc/kimi-k2.7-code').default_reasoning_level, 'high');
});

check('未知 GPT 模型不再声明后端不接受的 none/minimal，也不猜测 ultra', () => {
  const levels = nativeLevelsFor('custom-GPT-future').map((l) => l.effort);
  assert.deepStrictEqual(levels, ['low', 'medium', 'high', 'xhigh', 'max']);
});

check('GPT-6.3 Astra 七档：六常规等级加 persistent；6.2 系列六档', () => {
  assert.deepStrictEqual(
    nativeLevelsFor('GPT-6.3-Astra').map((l) => l.effort),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  );
  for (const id of ['GPT-6.2-Astra', 'GPT-6.2-Sol', 'GPT-6.1-Sol', 'GPT-6-Astra']) {
    assert.deepStrictEqual(
      nativeLevelsFor(id).map((l) => l.effort),
      ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], id
    );
  }
});

check('图像模型只声明 none，默认 none', () => {
  for (const id of ['gpt-image-2', 'gpt-image-2.6-flare']) {
    assert.deepStrictEqual(nativeLevelsFor(id).map((l) => l.effort), ['none'], id);
    assert.strictEqual(nativeDefaultFor(id), 'none', id);
  }
});

check('未上线 GPT 模型按官方文档声明 none，且不声明 minimal', () => {
  for (const id of ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-6']) {
    assert.deepStrictEqual(
      nativeLevelsFor(id).map((l) => l.effort),
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'], id
    );
  }
  for (const id of ['gpt-6-sol', 'gpt-6.1-terra', 'gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra']) {
    assert.deepStrictEqual(
      nativeLevelsFor(id).map((l) => l.effort),
      ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], id
    );
  }
  for (const id of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra']) {
    assert.ok(!nativeLevelsFor(id).some((l) => l.effort === 'none' || l.effort === 'minimal'), id);
  }
});

check('未测过思考控制的家族保持默认（不瞎猜）', () => {
  assert.strictEqual(nativeLevelsFor('hy3'), null);
  assert.strictEqual(nativeLevelsFor('amd/MiMo-V2.6-Flash'), null);
});

check('每个家族的档位不重复，且目录档位是原生档位的子集', () => {
  for (const fam of FAMILIES) {
    if (!fam.levels) continue;
    const ids = fam.levels.map((l) => l.effort);
    assert.strictEqual(new Set(ids).size, ids.length, `${fam.id} 档位重复`);
    const cat = catalogFor(`x-${fam.id}-x`);
    for (const l of cat.supported_reasoning_levels || []) {
      assert.ok(ids.includes(l.effort), `${fam.id} 目录里出现了原生档位以外的 ${l.effort}`);
    }
  }
});

console.log('\n档位翻译');

check('codex：认识的原样透传', () => {
  for (const e of CODEX_EFFORTS) assert.strictEqual(forCodex(e), e);
});

check('codex：max/ultra 不降档，default 不发', () => {
  assert.strictEqual(forCodex('max'), 'max');
  assert.strictEqual(forCodex('ultra'), 'ultra');
  assert.strictEqual(forCodex('default'), null);
  assert.strictEqual(forCodex(null), null);
});

check('codex：none 保留原义，不转换成 minimal', () => {
  assert.strictEqual(forCodex('none'), 'none');
  assert.strictEqual(forCodex('off'), 'none');
});

check('opencode：六档原样透传（xhigh 不再被改写成 max）', () => {
  for (const e of OPENCODE_EFFORTS) assert.strictEqual(forOpencode(e), e);
  assert.strictEqual(forOpencode('xhigh'), 'xhigh');
  assert.strictEqual(forOpencode('max'), 'max');
});

check('opencode：minimal/none 降到 low，ultra 升到 max', () => {
  assert.strictEqual(forOpencode('minimal'), 'low');
  assert.strictEqual(forOpencode('none'), 'low');
  assert.strictEqual(forOpencode('ultra'), 'max');
  assert.strictEqual(forOpencode(undefined), null);
});

console.log(`\n${pass} 条通过${process.exitCode ? '，有失败' : ''}`);

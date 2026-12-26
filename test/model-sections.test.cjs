'use strict';

/*
 * Model-picker contents: recents, filters (旗舰 / 主力 / 性价比 / 折扣), families,
 * search, prices and tags.
 *
 * Contract (docs/模型分区-服务端接口.md): the server tags models in /v1/models
 * with `section`; the client offers a filter per section in a fixed order, skips
 * empty ones, and keeps every model available under 全部模型.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { APP, loadPicker, listOf } = require('./model-picker-harness.cjs');
const AUTH = fs.readFileSync(path.join(__dirname, '../src/main/auth.cjs'), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push(name); console.log(`  FAIL ${name}\n       ${err.message}`); }
}

const M = (id, section) => ({ id, displayName: id, section });

test('the default list is recents, then every model by family', () => {
  const models = [M('gpt-6.2-sol', 'mainstream'), M('claude-opus-5.6', 'flagship'), M('glm-5.3', null)];
  const r = listOf(models, { recent: ['glm-5.3', 'gone-model', 'gpt-6.2-sol', 'glm-5.3'] });
  assert.deepStrictEqual(r.titles, ['最近使用', '全部模型']);
  assert.deepStrictEqual(r.rows, ['glm-5.3', 'gpt-6.2-sol'], 'removed models and repeats are dropped');
  assert.deepStrictEqual(r.families, { Claude: ['claude-opus-5.6'], GLM: ['glm-5.3'], GPT: ['gpt-6.2-sol'] });
  assert.deepStrictEqual(listOf(models).titles, ['全部模型'], 'no empty recents group');
  assert.deepStrictEqual(listOf([]).titles, [], 'nothing without models');
});

test('at most four recents are shown', () => {
  const ids = ['gpt-1', 'gpt-2', 'gpt-3', 'gpt-4', 'gpt-5'];
  assert.deepStrictEqual(listOf(ids.map((id) => M(id)), { recent: ids }).rows, ids.slice(0, 4));
});

test('recents hold only models that really sent messages, newest first', () => {
  const storage = new Map();
  // Conversation prefs (what the picker shows) and the old pick-time list are
  // not proof that a message was sent, so neither seeds the recent list.
  storage.set('cocode:recent-models', JSON.stringify(['only-picked']));
  const picker = loadPicker({ storage, threadPrefs: { a: { model: 'picked-not-sent' }, b: { model: 'old' } } });
  assert.deepStrictEqual(picker.loadRecentModels(), [], 'nothing is recent until a message goes out');
  picker.rememberRecentModel('mid');
  assert.deepStrictEqual(loadPicker({ storage }).loadRecentModels(), ['mid']);
  picker.rememberRecentModel('new');
  picker.rememberRecentModel('mid');
  assert.deepStrictEqual(loadPicker({ storage }).loadRecentModels(), ['mid', 'new']);
  picker.rememberRecentModel('');
  assert.deepStrictEqual(loadPicker({ storage }).loadRecentModels(), ['mid', 'new'], 'an empty id is ignored');
  storage.set('cocode:recent-models-v2', '{broken');
  assert.deepStrictEqual(loadPicker({ storage }).loadRecentModels(), []);
});

test('a filter lists only its own models, under its caption', () => {
  const ids = ['GPT-6.1-Sol', 'GPT-6.2-Sol', 'Claude-Sonnet-5.5', 'Gemini-4-hydrogen'];
  const r = listOf([...ids.map((id) => M(id, 'mainstream')), M('glm-5.3', 'discount')], { filter: 'mainstream', recent: ['glm-5.3'] });
  assert.deepStrictEqual(r.titles, ['能力与价格的平衡']);
  assert.deepStrictEqual(r.rows, ['GPT-6.2-Sol', 'GPT-6.1-Sol', 'Gemini-4-hydrogen', 'Claude-Sonnet-5.5']);
});

test('families are alphabetical, 其他 last, empty ones hidden', () => {
  const r = listOf(['qwen3-max', 'claude-opus-5', 'weird-x', 'gpt-6', 'deepseek-v4.1-flash', 'hy-2.0', 'mimo-v2', 'minimax-m3', 'kimi-k3', 'glm-5', 'grok-5', 'muse-spark', 'wonder-full', 'gpt-5.3-codex-spark', 'gemini-3.8-pro'].map((id) => M(id)));
  assert.deepStrictEqual(r.familyNames, ['Claude', 'DeepSeek', 'Gemini', 'GLM', 'GPT', 'Grok', 'Hunyuan', 'Kimi', 'MiMo', 'MiniMax', 'Muse', 'Qwen', '其他']);
});

test('search covers every model whatever the filter, without duplicates', () => {
  const models = [M('opus', 'flagship'), M('sonnet', 'value'), M('opus-mini', null)];
  const r = listOf(models, { query: 'opus', filter: 'value', recent: ['opus'] });
  assert.deepStrictEqual(r.rows, ['opus', 'opus-mini']);
  assert.deepStrictEqual(r.titles, ['2 个结果']);
  assert.deepStrictEqual(listOf(models, { query: 'nothing' }).titles, []);
});

test('the discount tag comes from the multiplier', () => {
  const { discountLabel, modelTags } = loadPicker();
  const labels = [[0.85, '85 折'], [0.6, '6 折'], [0.7, '7 折'], [0.05, '0.5 折'], [0.1, '1 折'], [0.99, '99 折']];
  for (const [multiplier, label] of labels) assert.strictEqual(discountLabel(multiplier), label);
  for (const none of [1, 1.2, 0.999, 0, -1, null, undefined, 'x']) assert.strictEqual(discountLabel(none), null, String(none));
  assert.strictEqual(loadPicker({ lang: 'en' }).discountLabel(0.85), '15% off');
  assert.deepStrictEqual(modelTags({ multiplier: 1, sectionNote: '官方限时 5 折至 2026-12-31' }), [], 'notes never invent a discount');
});

test('notes that affect the bill or privacy become tags', () => {
  const { modelTags } = loadPicker();
  const texts = (m) => modelTags(m).map((t) => t.text);
  assert.deepStrictEqual(texts({ multiplier: 0.7, description: 'Deepseek低价限速版，适合养鱼和自动化' }), ['7 折', '限速']);
  assert.deepStrictEqual(texts({ sectionNote: 'GPT 全系 272K 以上按长上下文价（2 倍）' }), ['长文加价']);
  assert.deepStrictEqual(texts({ description: '厂商会保留数据以供训练，敏感数据处理勿用' }), ['留存数据']);
  assert.deepStrictEqual(texts({ description: '数据不会用于训练' }), []);
  assert.deepStrictEqual(texts({ id: 'plain' }), []);
});

test('a missing price is left out instead of reading ¥0', () => {
  const { priceColumns, shortPrice } = loadPicker();
  const m = { price: { input: 2.25, output: 16.75, cache: 0.1125, cacheWrite: null, cacheWrite1h: null }, multiplier: 0.6 };
  assert.deepStrictEqual(priceColumns(m), [['输入', '¥2.25'], ['输出', '¥17'], ['缓存', '¥0.113'], ['倍率', '0.6×']]);
  assert.strictEqual(shortPrice(m), '¥2.25 / ¥17');
  m.price.cacheWrite = 2.8;
  assert.deepStrictEqual(priceColumns(m).slice(2, 4), [['缓存读', '¥0.113'], ['缓存写', '¥2.8']]);
  assert.deepStrictEqual([shortPrice({}), priceColumns({ price: null })], ['', []]);
});

test('image models show per-image prices and a note without the repeated price list', () => {
  const { priceColumns, shortPrice, modelNote } = loadPicker();
  const m = { imagePrices: { '1K': 0.16, '2K': 0.2, '4K': 0.24 }, description: 'OpenAI 官方生图模型 · 1K ¥0.16/张 · 2K ¥0.20/张 · 4K ¥0.24/张' };
  assert.strictEqual(shortPrice(m), '¥0.16 / 张起');
  const columns = [['1K 每张', '¥0.16'], ['2K 每张', '¥0.20'], ['4K 每张', '¥0.24']];
  assert.deepStrictEqual(priceColumns(m), columns);
  const textOnly = { ...m, imagePrices: null, price: null };
  assert.deepStrictEqual(priceColumns(textOnly), columns, 'prices sent only in the description are kept');
  assert.strictEqual(shortPrice(textOnly), '¥0.16 / 张起');
  assert.strictEqual(modelNote(m), 'OpenAI 官方生图模型');
  assert.strictEqual(shortPrice({ imagePrices: { '1K': 0.1, '2K': 0.1 } }), '¥0.10 / 张');
  assert.strictEqual(shortPrice({ imagePrices: { '1K': 0.0336 } }), '¥0.0336 / 张');
});

test('family detection by model name', () => {
  const { modelFamily } = loadPicker();
  const fam = (id) => modelFamily({ id }).id;
  assert.strictEqual(fam('Claude-Opus-4.6'), 'claude');
  assert.strictEqual(fam('Deepseek-v4.1-flash'), 'deepseek');
  assert.strictEqual(fam('o4-mini'), 'gpt');
  assert.strictEqual(fam('Hy-2.0-think'), 'hy');
  assert.strictEqual(fam('tencent/hunyuan-t2'), 'hy');
  assert.strictEqual(fam('MiniMax-M3'), 'minimax');
  assert.strictEqual(fam('MiMo-V2'), 'mimo');
  assert.strictEqual(fam('qwq-32b'), 'qwen');
  assert.strictEqual(fam('moonshot-v1'), 'kimi');
  assert.strictEqual(fam('phyton-1'), 'other');
});

test('Kiro in the ID or display name takes precedence over Claude', () => {
  const models = [
    M('claude-opus-4.6'),
    M('Claude-KIRO-Opus-4.6'),
    { id: 'claude-sonnet-4.6-alt', displayName: 'Claude Sonnet 4.6 (Kiro)' }
  ];
  assert.deepStrictEqual(listOf(models).familyNames, ['Claude', 'Claude-Kiro']);
  assert.deepStrictEqual(listOf(models, { query: 'KiRo' }).rows, [models[1].id, models[2].id]);
  const { modelFamily } = loadPicker();
  assert.strictEqual(modelFamily(M('kiro-service')).icon, 'kiro');
  const icons = fs.readFileSync(path.join(__dirname, '../src/renderer/assets/model-icons.js'), 'utf8');
  const { MODEL_ICONS } = new Function('window', `${icons}\nreturn window;`)({});
  assert.strictEqual(Buffer.from(MODEL_ICONS.kiro.split(',')[1], 'base64').toString(),
    fs.readFileSync(path.join(__dirname, '../src/renderer/assets/models/kiro.svg'), 'utf8'));
});

test('search matches aliases, Chinese names and loose spelling', () => {
  const { modelMatchesQuery } = loadPicker();
  const hy = { id: 'hy-2.0-think' };
  for (const q of ['混元', '腾讯混元', 'hunyuan', 'Tencenthunyuan', 'Tencent Hunyuan', 'tencent-hunyuan', '混元2', 'hy2']) {
    assert.ok(modelMatchesQuery(hy, q), q);
  }
  const opus = { id: 'claude-opus-4.6', displayName: 'Claude-Opus-4.6' };
  for (const q of ['克劳德', 'opus 4.6', 'opus46', 'anthropic', '克劳德opus']) assert.ok(modelMatchesQuery(opus, q), q);
  assert.ok(modelMatchesQuery({ id: 'qwen3-max' }, '通义千问'));
  assert.ok(modelMatchesQuery({ id: 'glm-5' }, '智谱'));
  assert.ok(modelMatchesQuery({ id: 'kimi-k3' }, '月之暗面'));
  assert.ok(!modelMatchesQuery(opus, '混元'));
});

test('the 性价比推荐 section carries the same kind of caption as 旗舰模型', () => {
  const start = APP.indexOf('const MODEL_SECTIONS = [');
  const block = APP.slice(start, APP.indexOf('];', start));
  assert.ok(/id: 'value', title: tr\('性价比推荐'\), chip: tr\('性价比'\), hint: tr\('强大，经济，应对日常的任务'\)/.test(block), 'value caption');
  assert.ok(/id: 'flagship', title: tr\('旗舰模型'\), chip: tr\('旗舰'\), hint: tr\('适合最艰巨的任务'\)/.test(block), 'flagship title + caption');
});

test('the main process only passes known section ids', () => {
  assert.ok(/MODEL_SECTIONS = \['value', 'mainstream', 'flagship', 'discount'\]/.test(AUTH));
  assert.ok(/MODEL_SECTION_ORDER = \['flagship', 'mainstream', 'value', 'discount'\]/.test(AUTH));
  assert.ok(/const sections = MODEL_SECTION_ORDER\.filter\(\(id\) => rawSections\.includes\(id\)\)/.test(AUTH));
  assert.ok(/section: sections\[0\] \|\| null/.test(AUTH));
  assert.ok(/\n    sections,/.test(AUTH), 'main process passes the sections array to the renderer');
});

test('renderer and main process agree on the ids', () => {
  const ids = loadPicker().MODEL_SECTIONS.map(({ id }) => id);
  assert.deepStrictEqual(ids, ['flagship', 'mainstream', 'value', 'discount']);
});

test('a model can show up under every section it carries', () => {
  const models = [
    { id: 'claude-opus-5.6', displayName: 'claude-opus-5.6', sections: ['flagship', 'discount'] },
    { id: 'claude-sonnet-5.6', displayName: 'claude-sonnet-5.6', sections: ['mainstream', 'discount'] },
    { id: 'glm-5.3', displayName: 'glm-5.3', section: 'discount' }
  ];
  assert.deepStrictEqual(listOf(models, { filter: 'flagship' }).rows, ['claude-opus-5.6']);
  assert.deepStrictEqual(listOf(models, { filter: 'mainstream' }).rows, ['claude-sonnet-5.6']);
  assert.deepStrictEqual(listOf(models, { filter: 'discount' }).rows, ['claude-opus-5.6', 'claude-sonnet-5.6', 'glm-5.3']);
  assert.deepStrictEqual(listOf(models, { filter: 'value' }).rows, []);
});

test('legacy single section still feeds the picker; multiple sections keep priority order', () => {
  const { modelSections } = loadPicker();
  assert.deepStrictEqual(modelSections({ section: 'value' }), ['value']);
  assert.deepStrictEqual(modelSections({ sections: ['discount', 'flagship'] }), ['flagship', 'discount']);
  assert.deepStrictEqual(modelSections({ sections: ['value', 'flagship', 'value'] }), ['flagship', 'value']);
  assert.deepStrictEqual(modelSections({ sections: ['made-up', 'discount'] }), ['discount']);
  assert.deepStrictEqual(modelSections({ sections: [], section: 'value' }), [], 'an explicit empty list wins');
  assert.deepStrictEqual(modelSections({}), []);
});

test('unified multi-section rows are still searchable and shown in the full list', () => {
  const models = [
    { id: 'claude-opus-5.6', displayName: 'claude-opus-5.6', sections: ['flagship', 'discount'] },
    { id: 'claude-sonnet-5.6', displayName: 'claude-sonnet-5.6', sections: ['mainstream', 'discount'] }
  ];
  assert.deepStrictEqual(listOf(models).families.Claude, ['claude-opus-5.6', 'claude-sonnet-5.6']);
  assert.deepStrictEqual(listOf(models, { query: 'opus' }).rows, ['claude-opus-5.6']);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

'use strict';

/*
 * Model-picker sections (性价比推荐 / 主力模型 / 旗舰模型 / 限时折扣).
 *
 * Contract (docs/模型分区-服务端接口.md): the server tags models in /v1/models
 * with `section`; the client shows the sections in a fixed order, skips empty
 * ones, and keeps every model available under 全部模型.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP = require('./renderer-source.cjs').appSource();
const AUTH = fs.readFileSync(path.join(__dirname, '../src/main/auth.cjs'), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push(name); console.log(`  FAIL ${name}\n       ${err.message}`); }
}

// Pull the real renderList logic out of app.js and run it against fake DOM.
function familySource() {
  const start = APP.indexOf('  /* model-families:start */');
  const secStart = APP.indexOf('const MODEL_SECTIONS = [', start);
  const end = APP.indexOf('];', secStart) + 2;
  return APP.slice(start, end);
}

function buildRenderer(models, query = '', current = null, botSelection = false, localStorage = new Map()) {
  const fnStart = APP.indexOf('    function renderList() {');
  const fnEnd = APP.indexOf('\n    // Rows inside a folded family', fnStart);
  const fnSrc = APP.slice(fnStart, fnEnd);
  const prefs = APP.slice(APP.indexOf('  const CLOSED_SECTIONS_KEY ='), APP.indexOf('  function modelMenu('));
  const out = [];
  const h = (tag, attrs, ...kids) => {
    const node = { tag, attrs: attrs || {}, kids: kids.filter(Boolean), inert: attrs?.inert };
    const classes = new Set((attrs?.class || '').split(/\s+/));
    node.classList = {
      contains: (c) => classes.has(c),
      toggle: (c, on) => on ? classes.add(c) : classes.delete(c)
    };
    node.setAttribute = (key, value) => { node.attrs[key] = value; };
    return node;
  };
  const list = { innerHTML: '', appendChild: (n) => out.push(n), querySelector: () => null };
  const search = { value: query };
  const run = new Function('tr', 'h', 'list', 'search', 'models', 'selectedId', 'selection', 'esc', 'icon', 'priceText', 'selectModel', 'localStorage',
    `${familySource()}\n${prefs}\nconst closedModelSections = loadClosedModelSections();\nlet rows = []; let highlighted = 0;\n${fnSrc}\nrenderList(); return rows;`);
  const storage = { getItem: (key) => localStorage.get(key) ?? null, setItem: (key, value) => localStorage.set(key, value) };
  const rows = run((s) => s, h, list, search, () => models, () => current, botSelection, (s) => s, () => '', () => '', () => {}, storage);
  const all = [];
  const walk = (n) => { all.push(n); (n.kids || []).forEach(walk); };
  out.forEach(walk);
  const groupHead = (n) => n.kids.find((k) => k.tag === 'button.model-family-head');
  const groupName = (n) => groupHead(n).kids.find((k) => k.tag.startsWith('span.model-family-name'));
  const sections = out.filter((n) => n.tag === 'div.model-family' && groupName(n).kids.length);
  const titles = [...sections.map((n) => groupName(n).kids[0].attrs.text),
    ...out.filter((n) => n.tag === 'div.model-section-title').map((n) => n.attrs.text)];
  const hints = all.filter((n) => n.tag === 'span.model-section-hint').map((n) => n.attrs.text);
  const items = all.filter((n) => n.tag === 'button.menu-item');
  const families = out.filter((n) => n.tag === 'div.model-family' && !groupName(n).kids.length)
    .map((n) => groupName(n).attrs.text);
  return { titles, hints, sections, rows, items, families };
}

function loadHelpers() {
  return new Function('tr', `${familySource()}\nreturn { modelFamily, modelMatchesQuery };`)((s) => s);
}

const M = (id, section) => ({ id, displayName: id, section });

test('CoBot uses the same model rows but cannot enter an unlisted model', () => {
  const r = buildRenderer([M('gpt-test', 'value')], 'gpt', 'gpt-test', true);
  assert.deepStrictEqual(r.rows.map(({ id }) => id), ['gpt-test']);
  assert.ok(r.items[0].attrs.class.includes('checked'));
});

test('sections appear in the fixed order, before 全部模型', () => {
  const r = buildRenderer([M('a', 'discount'), M('b', 'flagship'), M('c', 'value'), M('d', null), M('e', 'mainstream')]);
  assert.deepStrictEqual(r.titles, ['性价比推荐', '主力模型', '旗舰模型', '限时折扣', '全部模型']);
  assert.deepStrictEqual(r.rows.filter((x) => !x.family).map((x) => x.id), ['c', 'e', 'b', 'a']);
});

test('主力模型 displays its gray caption and the server-tagged models', () => {
  const ids = ['GPT-6.1-Sol', 'GPT-6.2-Sol', 'Claude-Sonnet-5.5', 'Gemini-4-hydrogen'];
  const r = buildRenderer(ids.map((id) => M(id, 'mainstream')));
  assert.deepStrictEqual(r.titles, ['主力模型', '全部模型']);
  assert.deepStrictEqual(r.hints, ['能力与价格的平衡']);
  assert.deepStrictEqual(r.rows.filter((x) => !x.family).map((x) => x.id), ids);
});

test('a section caption wraps instead of ending in an ellipsis', () => {
  const r = buildRenderer([M('a', 'value')]);
  const name = r.sections[0].kids[0].kids.find((k) => k.tag.startsWith('span.model-family-name'));
  assert.ok(name.tag.includes('model-section-name'), 'section headers opt into wrapping');
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/style.css'), 'utf-8');
  assert.ok(/\.model-family-name\.model-section-name\s*\{[^}]*white-space:\s*normal/.test(css), 'caption may wrap');
});

test('shortcut groups fold independently, remember their state, and do not hide search matches', () => {
  const models = [M('gpt-6.1-sol', 'mainstream'), M('deepseek-v4.1-flash', 'value')];
  const storage = new Map();
  const [value, main] = buildRenderer(models, '', 'gpt-6.1-sol', false, storage).sections;
  const [head, body] = main.kids;
  assert.strictEqual(head.attrs['aria-expanded'], 'true');
  assert.strictEqual(body.inert, false);
  assert.ok(main.classList.contains('has-current'));
  head.attrs.onclick();
  assert.strictEqual(head.attrs['aria-expanded'], 'false');
  assert.strictEqual(body.inert, true);
  assert.ok(!main.classList.contains('open'));
  assert.ok(value.classList.contains('open'));
  const reopened = buildRenderer(models, '', null, false, storage);
  const [savedHead, savedBody] = reopened.sections[1].kids;
  assert.strictEqual(savedHead.attrs['aria-expanded'], 'false');
  assert.strictEqual(savedBody.inert, true);
  const searched = buildRenderer(models, 'gpt', null, false, storage);
  assert.deepStrictEqual(searched.titles, ['全部模型']);
  assert.deepStrictEqual(searched.rows.filter((r) => r.family).map((r) => r.id), ['gpt-6.1-sol']);
  savedHead.attrs.onclick();
  assert.strictEqual(savedBody.inert, false);
  assert.strictEqual(buildRenderer(models, '', null, false, storage).sections[1].kids[0].attrs['aria-expanded'], 'true');
});

test('an empty section is not shown', () => {
  const r = buildRenderer([M('b', 'flagship'), M('d', null)]);
  assert.deepStrictEqual(r.titles, ['旗舰模型', '全部模型']);
});

test('全部模型 lists every model, sectioned ones included', () => {
  const r = buildRenderer([M('b', 'flagship'), M('c', 'value'), M('d', null)]);
  const familyRows = r.rows.filter((x) => x.family).map((x) => x.id).sort();
  assert.deepStrictEqual(familyRows, ['b', 'c', 'd']);
});

test('families are sorted by name, 其他 last, empty ones hidden', () => {
  const r = buildRenderer([M('qwen3-max'), M('claude-opus-5'), M('weird-x'), M('gpt-6'), M('deepseek-v4.1-flash'), M('hy-2.0'), M('mimo-v2'), M('minimax-m3'), M('kimi-k3'), M('glm-5'), M('grok-5'), M('muse-spark'), M('wonder-full'), M('gpt-5.3-codex-spark'), M('gemini-3.8-pro')]);
  assert.deepStrictEqual(r.families, ['Claude', 'DeepSeek', 'Gemini', 'GLM', 'GPT', 'Grok', 'Hunyuan', 'Kimi', 'MiMo', 'MiniMax', 'Muse', 'Qwen', '其他']);
  const r2 = buildRenderer([M('claude-opus-5'), M('gpt-6')]);
  assert.deepStrictEqual(r2.families, ['Claude', 'GPT']);
});

test('search shows only the family list, without duplicates', () => {
  const r = buildRenderer([M('opus', 'flagship'), M('sonnet', 'value'), M('opus-mini', null)], 'opus');
  assert.deepStrictEqual(r.rows.filter((x) => !x.custom).map((x) => x.id), ['opus', 'opus-mini']);
  assert.deepStrictEqual(r.titles, ['全部模型']);
});

test('family detection by model name', () => {
  const { modelFamily } = loadHelpers();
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
  assert.deepStrictEqual(buildRenderer(models).families, ['Claude', 'Claude-Kiro']);
  const r = buildRenderer(models, 'KiRo');
  assert.deepStrictEqual(r.families, ['Claude-Kiro']);
  assert.deepStrictEqual(r.rows.filter((x) => !x.custom).map(({ id, family }) => [id, family]),
    [[models[1].id, 'kiro'], [models[2].id, 'kiro']]);
  const { modelFamily } = loadHelpers();
  assert.strictEqual(modelFamily(M('kiro-service')).icon, 'kiro');
  const icons = fs.readFileSync(path.join(__dirname, '../src/renderer/assets/model-icons.js'), 'utf8');
  const { MODEL_ICONS } = new Function('window', `${icons}\nreturn window;`)({});
  assert.strictEqual(Buffer.from(MODEL_ICONS.kiro.split(',')[1], 'base64').toString(),
    fs.readFileSync(path.join(__dirname, '../src/renderer/assets/models/kiro.svg'), 'utf8'));
});

test('search matches aliases, Chinese names and loose spelling', () => {
  const { modelMatchesQuery } = loadHelpers();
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
  assert.ok(/id: 'value', title: tr\('性价比推荐'\), hint: tr\('强大，经济，应对日常的任务'\)/.test(block), 'value caption');
  assert.ok(/id: 'flagship', title: tr\('旗舰模型'\), hint: tr\('适合最艰巨的任务'\)/.test(block), 'flagship title + caption');
});

test('the main process only passes known section ids', () => {
  assert.ok(/MODEL_SECTIONS = \['value', 'mainstream', 'flagship', 'discount'\]/.test(AUTH));
  assert.ok(/section: MODEL_SECTIONS\.includes\(m\.section\) \? m\.section : null/.test(AUTH));
});

test('renderer and main process agree on the ids', () => {
  const ids = [...APP.matchAll(/\{ id: '(\w+)', title: tr\(/g)].map((m) => m[1]);
  assert.deepStrictEqual(ids, ['value', 'mainstream', 'flagship', 'discount']);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

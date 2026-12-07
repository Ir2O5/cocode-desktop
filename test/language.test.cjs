'use strict';

/*
 * Reasoning language.
 *
 * CoCode's prompts are English, so a Chinese interface still produced an English
 * chain of thought: the model reasons in the language of its system prompt.
 * Measured on deepseek-v4.1-flash — English prompt + Chinese question gave
 * English reasoning, a Chinese prompt gave Chinese reasoning, and a code task
 * pulled even the Chinese prompt back to English until an explicit instruction
 * held it. So the interface language is bound to one directive at the end of
 * every system prompt, with an override for people who want something else.
 *
 * Run: node test/language.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { resolveThinkingLang, languageDirective } = require(path.join(ROOT, 'src/main/thinking-language.cjs'));
const { instructionsFor } = require(path.join(ROOT, 'src/main/model-profiles.cjs'));
const { promptSignature } = require(path.join(ROOT, 'src/main/model-catalog.cjs'));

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

process.stdout.write('\nlanguage: resolution\n');

test('auto follows a Chinese interface', () => {
  assert.strictEqual(resolveThinkingLang({ language: 'zh', thinkingLang: 'auto' }), 'zh');
});

test('auto follows an English interface', () => {
  assert.strictEqual(resolveThinkingLang({ language: 'en', thinkingLang: 'auto' }), 'en');
});

test('a leftover explicit choice is ignored: the interface language always decides', () => {
  assert.strictEqual(resolveThinkingLang({ language: 'zh', thinkingLang: 'en' }), 'zh');
  assert.strictEqual(resolveThinkingLang({ language: 'en', thinkingLang: 'zh' }), 'en');
});

test('a missing or unknown value falls back to auto', () => {
  assert.strictEqual(resolveThinkingLang({ language: 'en' }), 'en');
  assert.strictEqual(resolveThinkingLang({ language: 'zh', thinkingLang: 'klingon' }), 'zh');
  assert.strictEqual(resolveThinkingLang({}), 'zh');
  assert.strictEqual(resolveThinkingLang(null), 'zh');
});

process.stdout.write('\nlanguage: directive\n');

test('the Chinese directive is written in Chinese and names the language', () => {
  const text = languageDirective({ language: 'zh' });
  assert.ok(/思考语言/.test(text), 'needs a heading');
  assert.ok(/简体中文/.test(text), 'must name the target language');
  assert.ok(/优先于/.test(text), 'must claim precedence over the English prompt');
  assert.ok(/代码、标识符、文件路径/.test(text), 'must keep code and paths verbatim');
});

test('the English directive is written in English', () => {
  const text = languageDirective({ language: 'en' });
  assert.ok(/Reasoning language/.test(text));
  assert.ok(/Think in English/.test(text));
  assert.ok(/outranks/.test(text));
});

test('neither directive leaks the other language as the target', () => {
  assert.ok(!/Think in English/.test(languageDirective({ language: 'zh' })));
  assert.ok(!/用简体中文思考/.test(languageDirective({ language: 'en' })));
});

process.stdout.write('\nlanguage: system prompt\n');

const BASE = '# Working\n\nReply in the language the user writes in.';

test('the directive is the last block of the system prompt', () => {
  const prompt = instructionsFor(BASE, 'deepseek-v4.1-flash', { language: 'zh' });
  const trimmed = prompt.trimEnd();
  assert.ok(trimmed.endsWith('回复用用户书写的语言；不确定时用简体中文。'), 'directive must close the prompt');
});

test('family notes stay ahead of the directive', () => {
  const prompt = instructionsFor(BASE, 'deepseek-v4.1-flash', { language: 'zh' });
  assert.ok(prompt.startsWith(BASE), 'shared rules lead every family');
  assert.ok(prompt.indexOf('## 不为过关而作弊') > prompt.indexOf(BASE), 'direct notes supplement shared rules');
  assert.ok(prompt.indexOf('websearch') < prompt.indexOf('思考语言'), 'family notes come before the directive');
  // A family without its own base still gets the shared instructions first.
  const gpt = instructionsFor(BASE, 'gpt-5.6', { language: 'zh' });
  assert.ok(gpt.indexOf(BASE) === 0, 'shared instructions come first when no family base exists');
});

test('every Chinese coding family retains the shared base and direct notes', () => {
  for (const slug of ['deepseek-v4.1', 'hy3', 'mimo-v2', 'glm-5', 'qwen3', 'kimi-k2']) {
    const out = instructionsFor(BASE, slug, { language: 'zh' });
    assert.ok(out.startsWith(BASE), `${slug} must retain the shared base`);
    assert.ok(out.includes('## 不为过关而作弊'), `${slug} must carry direct working notes`);
    assert.ok(!out.includes('最终答复不超过 5 行'), `${slug} must not force short answers`);
  }
});

test('switching the interface language switches the directive', () => {
  const zh = instructionsFor(BASE, 'deepseek-v4.1-flash', { language: 'zh' });
  const en = instructionsFor(BASE, 'deepseek-v4.1-flash', { language: 'en' });
  assert.ok(zh.includes('用简体中文思考'));
  assert.ok(en.includes('Think in English'));
  assert.ok(!en.includes('用简体中文思考'));
});

// 2026-11-05: with the reasoning-language directive, GPT-6.1 returned empty
// reasoning summaries (0 of 9 turns); with a reply-language line only, 3 of 3
// had summaries, in Chinese.
test('GPT models get the reply language only, never a reasoning-language rule', () => {
  for (const id of ['GPT-6.1-Sol', 'codex/gpt-6.1-terra', 'gpt-5.6']) {
    const zh = instructionsFor(BASE, id, { language: 'zh' });
    const en = instructionsFor(BASE, id, { language: 'en' });
    assert.ok(!zh.includes('用简体中文思考') && !zh.includes('思考语言'), id);
    assert.ok(zh.trimEnd().endsWith('回复用用户书写的语言；不确定时用简体中文。'), id);
    assert.ok(!en.includes('Think in English') && en.includes('# Reply language'), id);
  }
  for (const id of ['Grok-4.7', 'Kimi-K2.7-code', 'GLM-5.3-flash', 'Claude-Opus-5.5']) {
    assert.ok(instructionsFor(BASE, id, { language: 'zh' }).includes('用简体中文思考'), `${id} keeps it`);
  }
});

test('the directive is part of the catalog signature', () => {
  const zh = promptSignature({ language: 'zh', thinkingLang: 'auto' });
  const en = promptSignature({ language: 'en', thinkingLang: 'auto' });
  assert.notStrictEqual(zh, en, 'a UI language change must invalidate the catalog');
  const leftover = promptSignature({ language: 'en', thinkingLang: 'zh' });
  assert.strictEqual(leftover, en, 'a leftover explicit value must not change what the UI language decides');
});

process.stdout.write('\nlanguage: wiring\n');

test('settings always normalise the reasoning language to auto', () => {
  const settings = fs.readFileSync(path.join(ROOT, 'src/main/settings.cjs'), 'utf-8');
  assert.ok(/thinkingLang: 'auto'/.test(settings), 'default must be auto');
  assert.ok(/s\.thinkingLang = 'auto'/.test(settings), 'an old zh/en value in config.json must be reset');
});

test('the renderer can no longer change it, and the settings page does not show it', () => {
  const main = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf-8');
  const allowed = /const allowed = \[([^\]]*)\]/.exec(main)[1];
  assert.ok(!/thinkingLang/.test(allowed), 'not in the settings whitelist');
  const ui = fs.readFileSync(path.join(ROOT, 'src/renderer/settings.js'), 'utf-8');
  assert.ok(!/tr\('思考语言'\)/.test(ui) && !/thinkingLang/.test(ui), 'no row, no control');
});

test('the Claude channel appends the directive', () => {
  const acp = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/index.cjs'), 'utf-8');
  assert.ok(/languageDirective\(s\)/.test(acp), 'opencode channel');
});

test('the English UI has every new string', () => {
  const dict = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n-en.js'), 'utf-8');
  for (const key of ['思考语言', '跟随界面', '模型内部推理使用的语言']) {
    assert.ok(dict.includes(`"${key}`), `missing translation for ${key}`);
  }
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

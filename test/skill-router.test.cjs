'use strict';

/*
 * Bundled skills stay off; a message that clearly asks for one carries it in
 * that conversation only, hidden in the window, on every engine.
 *
 * Run: node test/skill-router.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { SkillRouter, triggersOf } = require('../src/main/skill-router.cjs');

let passed = 0;
const failures = [];
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const BUNDLED = path.join(ROOT, 'skills');
const ALL = fs.readdirSync(BUNDLED);
const router = (off = ALL) => new SkillRouter({
  bundledDir: BUNDLED,
  disabledNames: () => off,
  storeFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-skill-router-')), 'store.json')
});
const names = (r, text) => r.match(text).map((s) => s.name);

test('triggers come from the "Use when the user mentions" clause', () => {
  assert.deepStrictEqual(
    triggersOf('Read PPT. Use when the user mentions PPT, 幻灯片, 演示文稿, 答辩, 汇报, or courseware.'),
    ['PPT', '幻灯片', '演示文稿', '答辩', '汇报', 'courseware']
  );
  assert.deepStrictEqual(triggersOf('No trigger clause here.'), []);
});

test('clear requests pick the matching switched-off skill', () => {
  const r = router();
  assert.deepStrictEqual(names(r, '帮我做一份 3 页左右的汇报 PPT，用于职业生涯规划大赛报名'), ['office-ppt']);
  assert.deepStrictEqual(names(r, '帮我把这几张发票整理成报销表'), ['invoice-extractor']);
  assert.deepStrictEqual(names(r, '把 report.pdf 的第 3-5 页提取出来'), ['office-pdf']);
  assert.deepStrictEqual(names(r, '把这个表格里的成绩统计一下'), ['office-excel'], 'two common triggers of one skill decide together');
});

test('common words alone attach nothing', () => {
  const r = router();
  for (const text of ['到时候通知我一下', '统计一下这个文件夹有多少文件', '帮我写个 python 函数', '帮我查一下宝洁销售岗的薪资']) {
    assert.deepStrictEqual(names(r, text), [], text);
  }
});

test('only switched-off skills are carried; an enabled one is already visible', () => {
  const off = ALL.filter((n) => n !== 'office-ppt');
  assert.deepStrictEqual(names(router(off), '做个答辩 PPT'), []);
});

test('the skill rides once per conversation, before what the user typed', () => {
  const r = router();
  const input = [{ type: 'text', text: '做个答辩 PPT' }];
  const first = r.withSkills({ threadId: 't1', input });
  assert.strictEqual(first.input.length, 2);
  assert.ok(first.input[0].text.startsWith('<skill_context>'));
  assert.ok(first.input[0].text.includes('## 技能：office-ppt'));
  assert.ok(first.input[0].text.includes('office ppt from-md'), 'the SKILL.md body is carried');
  assert.ok(!first.input[0].text.includes('description:'), 'front matter is dropped');
  assert.strictEqual(first.input[1], input[0]);
  assert.strictEqual(r.withSkills({ threadId: 't1', input }).input.length, 1, 'not carried twice');
  assert.strictEqual(r.withSkills({ threadId: 't2', input }).input.length, 2, 'another conversation gets its own');
});

test('injected context and the off switch are respected', () => {
  const r = router();
  const plugin = { type: 'text', text: '<plugin_context>\n记忆：用户喜欢 PPT\n</plugin_context>\n' };
  assert.strictEqual(r.withSkills({ threadId: 't3', input: [plugin, { type: 'text', text: '你好' }] }).input.length, 2, 'text inside other blocks does not match');
  const off = new SkillRouter({ bundledDir: BUNDLED, disabledNames: () => ALL, enabled: () => false, storeFile: path.join(os.tmpdir(), 'unused.json') });
  assert.strictEqual(off.withSkills({ threadId: 't4', input: [{ type: 'text', text: '做个 PPT' }] }).input.length, 1);
});

test('the app routes every turn through it and hides the block like plugin context', () => {
  assert.ok(/skillRouter\.withSkills\(params\)/.test(read('src/main.cjs')));
  assert.ok(/skillAutoAttach: true/.test(read('src/main/settings.cjs')));
  for (const file of ['src/renderer/thread.js', 'src/renderer/features/share.js', 'src/shared/dsh-events.js', 'src/main/thread-search.cjs', 'src/main/gemini-engine/index.cjs', 'src/main/plugin-bridge.cjs', 'src/renderer/app.js', 'src/main/claude-engine/index.cjs']) {
    assert.ok(read(file).includes('skill_context'), `${file} hides <skill_context>`);
  }
});

test('codex models on Windows get the PowerShell and web notes', () => {
  const { instructionsFor } = require('../src/main/model-profiles.cjs');
  const win = instructionsFor('BASE', 'deepseek-v4-flash', {}, 'win32');
  assert.ok(/Windows PowerShell 5\.1/.test(win) && /`webfetch URL` to read a page/.test(win) && /-UseBasicParsing/.test(win));
  assert.ok(!/Windows PowerShell 5\.1/.test(instructionsFor('BASE', 'deepseek-v4-flash', {}, 'darwin')));
});

(async () => {
  for (const { name, fn } of tests) {
    try { await fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
    catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
  }
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

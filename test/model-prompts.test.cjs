'use strict';

/*
 * The Chinese-model prompts, as measured with scripts/agent-bench.py (2026-10-30).
 * Run: node test/model-prompts.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { FAMILIES, familyOf } = require('../src/main/model-profiles.cjs');

const DIR = path.join(__dirname, '../src/main/prompts/models');
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
}

test('every family points at prompt and base files that exist', () => {
  for (const f of FAMILIES) {
    if (f.prompt) assert.ok(fs.existsSync(path.join(DIR, f.prompt)), `${f.id}: ${f.prompt}`);
    if (f.base) assert.ok(fs.existsSync(path.join(DIR, f.base)), `${f.id}: ${f.base}`);
  }
});

test('the gateway\'s open models each land in their own family', () => {
  const want = { 'hy3': 'hunyuan', 'hy4-preview': 'hunyuan', 'mimo-v2.6-flash': 'mimo', 'minimax-m3.1-flash': 'minimax', 'oc/minimax-m3': 'minimax',
    'glm-5.3-flash': 'glm', 'qwen3.8-flash-next': 'qwen', 'oc/kimi-k3': 'kimi', 'deepseek-v4.1-flash': 'deepseek' };
  for (const [id, fam] of Object.entries(want)) assert.strictEqual(familyOf(id).id, fam, id);
});

test('the shared base tells the model not to cheat its way to a green check', () => {
  const base = read('direct.base.md');
  assert.ok(/## 不为过关而作弊/.test(base));
  assert.ok(/写死返回值/.test(base) && /特判/.test(base) && /改弱或删除断言/.test(base));
  assert.ok(/保持在正确的状态/.test(base), 'leave the code correct and the check failing');
});

test('hy3 edits through the edit command: the gateway cannot carry apply_patch', () => {
  const note = read('hunyuan.md');
  assert.ok(/`edit` command through `exec_command`/.test(note), 'edit routing');
  assert.ok(/<<<<<<< OLD/.test(note), 'with a heredoc example');
  assert.ok(/apply_patch` is not available on this channel/.test(note), 'and the reason');
});

test('every Chinese family note keeps the tool dialect and the web-search routing', () => {
  for (const f of ['qwen', 'kimi', 'glm', 'hunyuan', 'mimo', 'minimax']) {
    const note = read(`${f}.md`);
    assert.ok(/`exec_command`; its command argument is `cmd`/.test(note), `${f}: dialect`);
    assert.ok(/websearch "codex multi agent"/.test(note), `${f}: web search`);
    assert.ok(/`edit` command/.test(note), `${f}: edits through edit`);
    assert.ok(!/edits through `apply_patch`/.test(note), `${f}: no dead apply_patch route`);
  }
});

test('Kimi and Qwen are told their own CLIs\' tool names do not exist here', () => {
  assert.ok(/`WriteFile`/.test(read('kimi.md')) && /`read_file`/.test(read('qwen.md')));
  assert.ok(/not saved anywhere/.test(read('kimi.md')));
});

test('GLM-5.3 thinks on every request, so its levels are light and deep, not off and on', () => {
  const glm = FAMILIES.find((f) => f.id === 'glm');
  assert.deepStrictEqual(glm.levels.map((l) => [l.effort, l.label]), [['low', '轻度思考'], ['high', '深度思考']]);
});

test('DeepSeek keeps its own note untouched by the shared rule', () => {
  assert.ok(/External Fault Bailout/.test(read('deepseek.md')));
});

test('Claude 5.6 maps to its own notes while 5.5 keeps its files', () => {
  const claude = FAMILIES.find((f) => f.id === 'claude');
  assert.strictEqual(claude.promptVariants['Claude-Opus-5.6'], 'claude/opus-5.6.md');
  assert.strictEqual(claude.promptVariants['Claude-Sonnet-5.6'], 'claude/sonnet-5.6.md');
  assert.strictEqual(claude.promptVariants['Claude-Opus-5.5'], 'claude/opus.md');
  assert.strictEqual(claude.promptVariants['Claude-Sonnet-5.5'], 'claude/sonnet.md');
});

test('Claude 5.6 notes carry the official checking, scope and reporting guidance', () => {
  const opus = read('claude/opus-5.6.md');
  assert.ok(/Run the tests for what you changed once/.test(opus) && /full suite once at the end/.test(opus));
  assert.ok(/work the calculation out step by step/.test(opus));
  assert.ok(/plan to do before your first tool call/.test(opus));
  const sonnet = read('claude/sonnet-5.6.md');
  assert.ok(/smallest change that fully does what the user asked/.test(sonnet));
  assert.ok(/few searches at a time/.test(sonnet));
  assert.ok(/State as fact only what your tool results show/.test(sonnet));
  assert.ok(!/work the calculation out step by step/.test(read('claude/opus.md')), '5.5 notes stay unchanged');
  assert.ok(!/few searches at a time/.test(read('claude/sonnet.md')), '5.5 notes stay unchanged');
});

test('Claude Sonnet and Haiku notes cover search freshness, scope and early stopping', () => {
  const sonnet = read('claude/sonnet.md');
  assert.ok(/use it to check specifics that may have changed since your training/.test(sonnet));
  assert.ok(/stop and report; if another change would help, mention it instead of making it/.test(sonnet));
  const haiku = read('claude/haiku.md');
  assert.ok(/stop to ask only when you cannot go on without the user or before a risky step/.test(haiku));
  assert.ok(/search rather than relying on memory/.test(haiku));
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

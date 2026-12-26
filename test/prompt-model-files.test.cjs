'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test, after } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-model-files-'));
process.env.CODEX_AGENT_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const store = require('../src/main/prompt-store.cjs');
const { FAMILIES, instructionsFor, familyOf, MODEL_EFFORT_LEVELS } = require('../src/main/model-profiles.cjs');
const { promptSignature } = require('../src/main/model-catalog.cjs');
const family = familyOf('GPT-6.3-Astra');
const prompt = (id, settings = {}) => instructionsFor('SHARED', id, settings, 'darwin');
const idDir = path.join(store.USER_MODELS, 'openai');
const file = (id) => path.join(idDir, `${id}.md`);
const edited = 'USER EDIT FOR ONE MODEL';
const marker = path.join(home, 'prompt-model-files-v1.json');

test('model-specific copies contain complete defaults; route aliases share only their own override', () => {
  const before = promptSignature({});
  const offered = Object.keys(MODEL_EFFORT_LEVELS).filter((k) => k.startsWith('gpt-'));
  const dir = store.materialize('openai', FAMILIES, [...offered, 'codex/GPT-7-preview', 'not-gpt/claude-test', 'GPT-7?invalid']);
  assert.equal(dir, idDir);
  const names = fs.readdirSync(dir);
  const expected = new Set([...Object.keys(family.promptVariants), ...offered].map((id) => id.toLowerCase()));
  assert.equal(names.length, expected.size + 1);
  assert.ok(names.includes('GPT-7-preview.md'));
  for (const id of offered) {
    const name = store.promptModelId(family, id);
    const text = fs.readFileSync(file(name), 'utf8');
    assert.match(text, /# Notes for this model/);
    assert.match(text, /webfetch URL/);
    assert.ok(prompt(id).includes(text.trim()), id);
  }
  assert.equal(promptSignature({}), before);
  assert.equal(store.list(FAMILIES, {}).find((e) => e.perModel).customized, false);
  const astra = 'GPT-6.2-Astra';
  const sol = 'GPT-6.2-Sol';
  const nativeSol = prompt(sol);
  assert.notEqual(prompt(astra), nativeSol);
  assert.notEqual(prompt(astra), prompt('GPT-6.3-Astra'));
  fs.writeFileSync(file(astra), edited);
  store.materializeAll(FAMILIES);
  assert.notEqual(promptSignature({}), before);
  for (const id of [astra, 'gpt-6.2-astra', 'gateway:codex/GPT-6.2-Astra-2026-11-17', 'gpt-6.2-astra-high']) {
    assert.ok(prompt(id).includes(edited));
    assert.ok(!prompt(id).includes('# Notes for this model'));
  }
  assert.equal(prompt(sol), nativeSol);
  assert.ok(!prompt('GPT-6.2-Astra-new').includes(edited));
  assert.ok(!prompt('GPT-6.3-Astra').includes(edited));
  const disabled = prompt(astra, { promptMounts: { models: { openai: false } }, developerInstructions: 'VOICE' });
  assert.ok(disabled.includes('SHARED') && disabled.includes('VOICE') && !disabled.includes(edited));
  fs.unlinkSync(file(astra));
  assert.equal(promptSignature({}), before);
  assert.ok(prompt(astra).includes('# Notes for this model'));
  fs.writeFileSync(file('GPT-7-preview'), edited);
  assert.ok(prompt('provider/GPT-7-preview').includes(edited));
  assert.ok(!prompt('GPT-7-other').includes(edited));
  assert.throws(() => store.materialize('../outside', FAMILIES), /unknown prompt/);
});

test('settings: split row opens a directory, preserves mount and leaves other edit/reset controls intact', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings.js'), 'utf8');
  const block = source.match(/  async function prompts\(root\) \{[\s\S]*?\n  \}/)[0];
  const rows = new Map();
  const opened = [];
  const node = (tag, props) => ({
    tag, ...props, children: [],
    append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); }
  });
  const render = vm.runInNewContext(`(${block})`, {
    tr: (s) => s, h: node, section: node, icon: (name) => name,
    settingRow: (label, _, actions) => rows.set(label, actions),
    toggle: (mounted) => ({ mounted }),
    api: {
      getSettings: () => ({}),
      prompts: {
        list: () => store.list(FAMILIES, {}),
        showInFolder: async (id) => opened.push(id)
      }
    }
  });
  await render(node('root'));
  for (const label of ['OpenAI', 'Claude', 'Gemini']) {
    const actions = rows.get(label).children;
    assert.deepEqual(actions.map((a) => a.html ?? a.mounted), ['folderOpen', true]);
    await actions[0].onclick();
  }
  assert.deepEqual(opened, ['openai', 'claude', 'gemini']);
  for (const name of ['deepseek', 'grok', 'kimi', 'qwen']) {
    const actions = rows.get(familyOf(name).label).children;
    assert.deepEqual(actions.map((a) => a.html ?? a.mounted), ['pencil', 'cornerUpLeft', 'folderOpen', true]);
    assert.equal(actions[1]['aria-label'], '恢复默认');
  }
});

test('native Claude follows the thread over the picker; Gemini notes never import Codex tools', () => {
  const claude = require('../src/main/claude-engine/runtime.cjs');
  const gemini = require('../src/main/gemini-engine/runtime.cjs');
  const picker = { model: 'Claude-Opus-5.5', multiAgent: false };
  const claudeDir = store.materialize('claude', FAMILIES);
  const geminiDir = store.materialize('gemini', FAMILIES);
  assert.match(claude.basePrompt(picker), /Investigations and unattended work/);
  assert.match(claude.basePrompt(picker, 'anthropic/claude-haiku-5-5'), /Reliable completion/);
  fs.writeFileSync(path.join(claudeDir, 'Claude-Sonnet-5.5.md'), 'EDITED SONNET');
  assert.match(claude.basePrompt(picker, 'claude-sonnet-5-5-20261201'), /EDITED SONNET/);
  assert.doesNotMatch(claude.basePrompt(picker), /EDITED SONNET/);
  assert.doesNotMatch(claude.basePrompt({ promptMounts: { models: { claude: false } } }, 'Claude-Sonnet-5.5'), /EDITED SONNET/);
  assert.doesNotMatch(prompt('Claude-Sonnet-5.5'), /EDITED SONNET|bash_background/);
  const native = gemini.modelNotes('Gemini-4-Carbon', {});
  assert.ok(native.length > 0 && !native.includes('exec_command'));
  assert.ok(prompt('Gemini-4-carbon').includes(native));
  assert.match(prompt('Gemini-4-carbon'), /exec_command/);
  fs.writeFileSync(path.join(geminiDir, 'Official-Gemini-4-hydrogen.md'), 'EDITED OFFICIAL');
  assert.equal(gemini.modelNotes('official/gemini-4-hydrogen--cocode-effort-xhigh', {}), 'EDITED OFFICIAL');
  assert.notEqual(gemini.modelNotes('gemini-4-hydrogen', {}), 'EDITED OFFICIAL');
  assert.equal(gemini.modelNotes('Gemini-4-carbon', { promptMounts: { models: { gemini: false } } }), '');
});

test('Claude 5.6 loads its own notes and keeps 5.5 and per-model edits separate', () => {
  const claude = require('../src/main/claude-engine/runtime.cjs');
  const dir = store.materialize('claude', FAMILIES);
  const opus56 = claude.basePrompt({}, 'Claude-Opus-5.6');
  const opus55 = claude.basePrompt({}, 'Claude-Opus-5.5');
  assert.match(opus56, /Investigations, checking and updates/);
  assert.match(opus56, /work the calculation out step by step/);
  assert.doesNotMatch(opus56, /Investigations and unattended work/);
  assert.doesNotMatch(opus55, /work the calculation out step by step/);
  const sonnet56 = claude.basePrompt({}, 'anthropic/claude-sonnet-5-6');
  assert.match(sonnet56, /Scope, progress and reports/);
  assert.match(sonnet56, /State as fact only what your tool results show/);
  assert.match(claude.basePrompt({}, 'claude-sonnet-4-6'), /use it to check specifics that may have changed since your training/);
  assert.match(claude.basePrompt({}, 'claude-haiku-5-5'), /search rather than relying on memory/);
  assert.doesNotMatch(claude.basePrompt({}, 'Claude-Haiku-5.5'), /Scope, progress and reports/);
  fs.writeFileSync(path.join(dir, 'Claude-Opus-5.6.md'), 'EDITED OPUS 5.6');
  assert.match(claude.basePrompt({}, 'Claude-Opus-5.6'), /EDITED OPUS 5.6/);
  assert.match(claude.basePrompt({}, 'claude-opus-5-6-20261201'), /EDITED OPUS 5.6/);
  assert.doesNotMatch(claude.basePrompt({}, 'Claude-Opus-5.5'), /EDITED OPUS 5.6/);
  assert.match(claude.basePrompt({}, 'Claude-Opus-5.5'), /Investigations and unattended work/);
  fs.unlinkSync(path.join(dir, 'Claude-Opus-5.6.md'));
  assert.match(claude.basePrompt({}, 'Claude-Opus-5.6'), /work the calculation out step by step/);
});

test('Claude channel prompt drops duplicates, fixes subagent wording and requires a real check', () => {
  const text = fs.readFileSync(path.join(__dirname, '../src/main/claude-engine/compat/prompt.md'), 'utf8');
  assert.match(text, /run a real check that exercises the change/);
  assert.match(text, /syntax-only check/);
  assert.match(text, /It inherits permissions but never more than yours/);
  assert.doesNotMatch(text, /full tool access/);
  assert.doesNotMatch(text, /The user's other CoCode conversations can be reached/);
  const assembled = require('../src/main/claude-engine/runtime.cjs').basePrompt({}, 'Claude-Opus-5.5');
  assert.equal(assembled.split("The user's other CoCode conversations can be reached").length - 1, 1);
  const claude = FAMILIES.find((f) => f.id === 'claude');
  assert.equal(claude.prompt, undefined);
  assert.ok(!fs.existsSync(path.join(__dirname, '../src/main/prompts/models/claude.md')));
});

test('DeepSeek Flash shares one editable 1214 prompt across current and saved routes', () => {
  const ids = ['deepseek-flash', 'Deepseek-v4.1-flash', 'vendor:DeepSeek-V4.1-Flash-1214',
    'deepseek-v4.1-flash-1017', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'global:deepseek-v4.1-flash'];
  const shared = store.materialize('deepseek', FAMILIES, ids);
  assert.equal(shared, path.join(store.USER_MODELS, 'deepseek.md'));
  assert.ok(!fs.existsSync(path.join(store.USER_MODELS, 'deepseek')));
  const bundled = prompt(ids[0]);
  assert.equal(bundled.match(/## Parallel work and long tasks/g)?.length, 1);
  assert.doesNotMatch(bundled, /send 3-6/);
  for (const id of ids) assert.equal(prompt(id), bundled, id);
  const before = promptSignature({});
  fs.writeFileSync(shared, 'EDITED FLASH');
  assert.notEqual(promptSignature({}), before);
  for (const id of ids) {
    assert.match(prompt(id), /EDITED FLASH/);
    assert.doesNotMatch(prompt(id, { promptMounts: { models: { deepseek: false } } }), /EDITED FLASH/);
  }
  assert.doesNotMatch(prompt('GPT-6.3-Astra'), /EDITED FLASH/);
  store.reset('deepseek');
  for (const id of ids) assert.equal(prompt(id), bundled, id);
  assert.equal(promptSignature({}), before);
});

test('the packaged migration archives managed files once and preserves unrelated data and later edits', () => {
  fs.mkdirSync(path.join(store.USER_MODELS, 'deepseek'), { recursive: true });
  const originals = ['system.md', 'cobot.md', 'models/openai.md', 'models/gemini.base.md',
    'models/gemini.md', 'models/claude.md', 'models/qwen.base.md', 'models/deepseek.md', 'models/openai/GPT-6.3-Astra.md',
    'models/claude/Claude-Sonnet-5.5.md', 'models/gemini/Official-Gemini-4-hydrogen.md', 'models/deepseek/Deepseek-v4.1-flash.md'];
  for (const name of originals) fs.writeFileSync(path.join(store.USER_DIR, name), `OLD ${name}`);
  const unrelated = path.join(store.USER_DIR, 'my-own-notes.md');
  fs.writeFileSync(unrelated, 'private');
  const settings = path.join(home, 'config.json');
  const prefs = JSON.stringify({ developerInstructions: 'MY VOICE', promptMounts: { system: false } });
  fs.writeFileSync(settings, prefs);
  // Fail after writing the first default and check rollback before a successful retry.
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (from.endsWith('.tmp') && to === store.USER_COBOT) throw new Error('injected failure');
      return rename(from, to);
    };
    assert.throws(() => store.refreshBundledPrompts(FAMILIES), /injected failure/);
  } finally { fs.renameSync = rename; }
  assert.equal(fs.existsSync(marker), false);
  for (const name of originals) assert.equal(fs.readFileSync(path.join(store.USER_DIR, name), 'utf8'), `OLD ${name}`);
  const backup = store.refreshBundledPrompts(FAMILIES, ['GPT-7-preview']);
  assert.equal(JSON.parse(fs.readFileSync(marker)).backup, backup);
  assert.ok(!backup.startsWith(store.USER_DIR));
  for (const name of originals) assert.equal(fs.readFileSync(path.join(backup, name), 'utf8'), `OLD ${name}`);
  assert.equal(fs.existsSync(path.join(store.USER_MODELS, 'openai.md')), false);
  for (const id of ['claude', 'gemini']) assert.equal(fs.existsSync(path.join(store.USER_MODELS, `${id}.md`)), false);
  assert.match(fs.readFileSync(path.join(store.USER_MODELS, 'deepseek.md'), 'utf8'), /Parallel work and long tasks/);
  assert.deepEqual(fs.readdirSync(path.join(store.USER_MODELS, 'deepseek')), []);
  assert.equal(fs.readFileSync(settings, 'utf8'), prefs);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'private');
  assert.equal(store.modelPrompt(null, 'gemini', {}), '');
  assert.ok(store.list(FAMILIES, {}).every((row) => !row.customized));
  assert.match(store.systemPrompt({}), /You are an agent/);
  assert.match(store.claudePrompt({}), /modified OpenCode engine/);
  assert.match(store.cobotPrompt(), /结构化询问工具/);
  assert.ok(!prompt('GPT-7-preview').includes(edited));
  fs.writeFileSync(file('GPT-6.3-Astra'), edited);
  fs.unlinkSync(path.join(store.USER_DIR, '.generated.json'));
  assert.equal(store.refreshBundledPrompts(FAMILIES), undefined);
  assert.ok(prompt('GPT-6.3-Astra').includes(edited));
});

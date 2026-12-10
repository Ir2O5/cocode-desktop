'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-prompts-'));
process.env.CODEX_AGENT_HOME = home;

const store = require('../src/main/prompt-store.cjs');
const { FAMILIES, familyOf, instructionsFor } = require('../src/main/model-profiles.cjs');
const { promptSignature } = require('../src/main/model-catalog.cjs');
const runtime = require('../src/main/claude-engine/runtime.cjs');

const cases = [];
const test = (name, fn) => cases.push({ name, fn });
const userDir = path.join(home, 'prompts');
const userModels = path.join(userDir, 'models');

test('system prompt falls back to the bundled default', () => {
  assert.ok(store.systemPrompt({}).includes('You are an agent that works directly'));
});

test('subagent guidance bounds cold-start cost without forcing delegation', () => {
  assert.strictEqual(store.subagentPrompt({ multiAgent: false }), '');
  const text = store.subagentPrompt({ multiAgent: true });
  assert(text.includes('fork_turns: "none"'));
  assert(text.includes('fork_turns: "all"'));
  assert(text.includes("Do not assume a fork is free"));
  assert(text.includes('reuse an existing child'));
});

test('a user system prompt replaces the default, reset restores it', () => {
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'system.md'), 'USER SYSTEM');
  assert.strictEqual(store.systemPrompt({}), 'USER SYSTEM');
  store.reset('system');
  assert.ok(store.systemPrompt({}).includes('You are an agent that works directly'));
});

test('mount switch hides a layer without deleting the file', () => {
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'system.md'), 'USER SYSTEM');
  assert.strictEqual(store.systemPrompt({ promptMounts: { system: false } }), '');
  assert.ok(fs.existsSync(path.join(userDir, 'system.md')));
  store.reset('system');
});

test('CoBot prompt is editable and restorable without changing Agent instructions', () => {
  const { instructionsFor: cobotInstructionsFor, botMemory } = require('../src/main/cobot.cjs');
  const bot = { name: 'QA Bot', persona: 'BOT PERSONA', memory: 'BOT MEMORY' };
  const bundled = store.cobotPrompt();
  const catalog = promptSignature({});
  const agent = store.systemPrompt({});
  assert.match(bundled, /结构化询问工具/);
  assert.match(bundled, /定时运行时没有人在场答复/);
  assert.equal(store.list(FAMILIES, {}).find((entry) => entry.kind === 'cobot').exists, false);
  assert.throws(() => store.saveCobotPrompt('  '), /between 1 and 16000/);
  assert.throws(() => store.saveCobotPrompt('x'.repeat(16001)), /between 1 and 16000/);
  store.saveCobotPrompt('CUSTOM COBOT\nSECOND LINE');
  assert.equal(store.list(FAMILIES, {}).find((entry) => entry.kind === 'cobot').exists, true);
  assert.equal(store.readPrompt('cobot', FAMILIES, { promptMounts: { system: false } }), 'CUSTOM COBOT\nSECOND LINE');
  const applied = cobotInstructionsFor(bot);
  for (const marker of ['CUSTOM COBOT\nSECOND LINE', 'BOT PERSONA']) assert.ok(applied.includes(marker));
  assert.ok(!applied.includes('BOT MEMORY'));
  assert.match(botMemory(bot), /BOT MEMORY/);
  assert.ok(!applied.includes(bundled));
  assert.equal(store.systemPrompt({}), agent);
  assert.equal(promptSignature({}), catalog);
  store.reset('cobot');
  assert.equal(store.cobotPrompt(), bundled);
});

test('model notes are matched by the family field', () => {
  assert.strictEqual(familyOf('anthropic/claude-sonnet-4-5').id, 'claude');
  assert.strictEqual(familyOf('gpt-6').id, 'openai');
  assert.ok(instructionsFor('BASE', 'claude-sonnet-4-5', {}).startsWith('BASE'));
});

test('a user model prompt replaces that family only', () => {
  fs.mkdirSync(userModels, { recursive: true });
  fs.writeFileSync(path.join(userModels, 'claude.md'), 'USER CLAUDE');
  assert.strictEqual(store.modelPrompt('claude.md', 'claude', {}), 'USER CLAUDE');
  assert.ok(store.modelPrompt('gpt.md', 'openai', {}).includes('Notes for this model'));
  store.reset('claude');
});

test('the Claude channel combines the system prompt with its own prompt', () => {
  const base = runtime.basePrompt({});
  assert.ok(base.includes('You are an agent that works directly'));
  assert.ok(base.includes("CoCode's modified OpenCode engine"));
  fs.mkdirSync(userModels, { recursive: true });
  fs.writeFileSync(path.join(userModels, 'claude.md'), 'USER CHANNEL');
  assert.ok(runtime.basePrompt({}).includes('USER CHANNEL'));
  assert.strictEqual(store.claudePrompt({ promptMounts: { models: { claude: false } } }), null);
  assert.ok(!runtime.basePrompt({ promptMounts: { models: { claude: false } } }).includes('USER CHANNEL'));
  store.reset('claude');
});

test('list exposes the system prompt and every family with a path', () => {
  const list = store.list(FAMILIES, {});
  assert.strictEqual(list[0].id, 'system');
  assert.ok(list.some((e) => e.id === 'claude' && e.builtin.endsWith('compat/prompt.md')));
  assert.ok(list.every((e) => e.path.startsWith(home)));
});

test('editing a user prompt changes the catalog signature', () => {
  const before = promptSignature({});
  fs.mkdirSync(userModels, { recursive: true });
  fs.writeFileSync(path.join(userModels, 'claude.md'), 'NEW');
  assert.notStrictEqual(promptSignature({}), before);
  store.reset('claude');
});

test('the settings page and preload expose the prompt manager', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../src/preload.cjs'), 'utf-8');
  assert.match(preload, /prompts:\s*\{/);
  const settings = fs.readFileSync(path.join(__dirname, '../src/renderer/settings.js'), 'utf-8');
  assert.match(settings, /section\(tr\('提示词'\)[,)]/);
  assert.match(settings, /\['prompts', tr\('提示词'\)\]/, 'prompts have their own settings tab');
  assert.match(preload, /openFolder: \(\) => call\('prompts:openFolder'\)/);
  assert.match(settings, /api\.prompts\.list/);
  assert.match(settings, /promptMounts/);
  const main = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf-8');
  assert.match(main, /prompts:list/);
  assert.match(main, /'promptMounts'/);
  assert.match(main, /prompts:showInFolder/);
  assert.match(preload, /showInFolder: \(id\) => call\('prompts:showInFolder', id\)/);
  assert.match(settings, /iconAction\('refresh', '恢复默认'/);
  assert.match(settings, /iconAction\('folderOpen', '在文件夹中显示'/);
});

test('opening the prompt folder fills every prompt copy without freezing defaults', () => {
  const before = promptSignature({});
  store.materializeAll(FAMILIES);
  const list = store.list(FAMILIES, {});
  assert.ok(list.length > 2);
  for (const entry of list) assert.ok(fs.existsSync(entry.path), `${entry.id} copy exists`);
  assert.ok(list.every((entry) => entry.customized === false));
  store.materialize('grok', FAMILIES);
  assert.strictEqual(promptSignature({}), before, 'untouched copies do not change the catalog');
  const grok = path.join(userModels, 'grok.md');
  fs.writeFileSync(grok, 'USER GROK');
  const edited = store.list(FAMILIES, {}).find((entry) => entry.id === 'grok');
  assert.strictEqual(edited.customized, true);
  assert.strictEqual(store.modelPrompt('grok.md', 'grok', {}), 'USER GROK');
  store.reset('grok');
});

test('an untouched copy is refreshed after the bundled prompt changes', () => {
  store.materializeAll(FAMILIES);
  const grok = path.join(userModels, 'grok.md');
  const stateFile = path.join(userDir, '.generated.json');
  fs.writeFileSync(grok, 'OLD BUNDLED TEXT');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
  state.files['models/grok.md'] = crypto.createHash('sha256').update('OLD BUNDLED TEXT').digest('hex');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  store.materializeAll(FAMILIES);
  assert.strictEqual(fs.readFileSync(grok, 'utf-8'), fs.readFileSync(path.join(__dirname, '../src/main/prompts/models/grok.md'), 'utf-8'));
  assert.strictEqual(store.list(FAMILIES, {}).find((entry) => entry.id === 'grok').customized, false);
});

test('prompt mount switches are persisted through settings normalization', () => {
  const settings = require('../src/main/settings.cjs');
  settings.updateSettings({ promptMounts: { system: false, models: { claude: false } } });
  const saved = settings.loadSettings();
  assert.strictEqual(saved.promptMounts.system, false);
  assert.strictEqual(saved.promptMounts.models.claude, false);
  settings.updateSettings({ promptMounts: { system: true, models: { claude: true } } });
});

test('the Gemini prompt copies are force-refreshed exactly once', () => {
  fs.mkdirSync(userModels, { recursive: true });
  const gemini = path.join(userModels, 'gemini.md');
  const base = path.join(userModels, 'gemini.base.md');
  fs.writeFileSync(gemini, 'OLD CUSTOM GEMINI');
  fs.writeFileSync(base, 'OLD CUSTOM BASE');
  assert.strictEqual(store.forceRefreshGeminiCopies(), true);
  const builtinGemini = fs.readFileSync(path.join(__dirname, '../src/main/prompts/models/gemini.md'), 'utf-8');
  const builtinBase = fs.readFileSync(path.join(__dirname, '../src/main/prompts/models/gemini.core.md'), 'utf-8');
  assert.strictEqual(fs.readFileSync(gemini, 'utf-8'), builtinGemini);
  assert.strictEqual(fs.readFileSync(base, 'utf-8'), builtinBase);
  assert.strictEqual(fs.readFileSync(gemini + '.bak-forced-1', 'utf-8'), 'OLD CUSTOM GEMINI');
  assert.strictEqual(fs.readFileSync(base + '.bak-forced-1', 'utf-8'), 'OLD CUSTOM BASE');
  // The marker makes this a one-release migration: later launches keep edits.
  fs.writeFileSync(gemini, 'NEW CUSTOM GEMINI');
  assert.strictEqual(store.forceRefreshGeminiCopies(), false);
  assert.strictEqual(fs.readFileSync(gemini, 'utf-8'), 'NEW CUSTOM GEMINI');
});

let passed = 0;
cases.forEach(({ name, fn }) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`  FAIL ${name}: ${err.stack}`); }
});
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${passed} passed, ${cases.length - passed} failed`);
process.exitCode = passed === cases.length ? 0 : 1;

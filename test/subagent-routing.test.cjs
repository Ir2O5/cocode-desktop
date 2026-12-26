'use strict';

/*
 * Sub-agent routing: a strong parent model plans and reviews, the configured
 * cheaper child model executes bounded work.
 *
 * The three pieces that must agree:
 *   - settings normalize a child model / effort / concurrency;
 *   - config.toml carries `[agents] default_subagent_model` and the v2 switch
 *     that exposes per-spawn model overrides;
 *   - the catalog prompt tells the parent when to delegate and which model to use.
 *
 * Run: node test/subagents.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-subagents-'));
process.env.CODEX_AGENT_HOME = HOME;

const ROOT = path.join(__dirname, '..');
const settingsMod = require(path.join(ROOT, 'src/main/settings.cjs'));
const { renderCodexConfig } = require(path.join(ROOT, 'src/main/codex-config.cjs'));
const toolShape = require(path.join(ROOT, 'src/main/account/tool-shape.cjs'));
const promptStore = require(path.join(ROOT, 'src/main/prompt-store.cjs'));
const catalog = require(path.join(ROOT, 'src/main/model-catalog.cjs'));
const claudeRuntime = require(path.join(ROOT, 'src/main/claude-engine/runtime.cjs'));
const geminiRuntime = require(path.join(ROOT, 'src/main/gemini-engine/runtime.cjs'));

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

const base = settingsMod.loadSettings();
const runtime = { accountGatewayUrl: 'http://127.0.0.1:9/v1', platform: 'darwin' };
const config = (patch) => renderCodexConfig({ ...base, authMode: 'account', ...patch }, runtime);

process.stdout.write('\nsettings\n');

test('子代理模型、强度和并发被归一化', () => {
  settingsMod.updateSettings({ multiAgent: true, subagentModel: '  cheap-model  ', subagentEffort: 'low', subagentConcurrency: 99 });
  const s = settingsMod.loadSettings();
  assert.strictEqual(s.subagentModel, 'cheap-model');
  assert.strictEqual(s.subagentEffort, 'low');
  assert.strictEqual(s.subagentConcurrency, 99);
  assert.strictEqual(s.subagentLimitEnabled, false);
});

test('选成主模型时按“继承”保存，不留重复配置', () => {
  settingsMod.updateSettings({ model: 'main-model', subagentModel: 'main-model' });
  assert.strictEqual(settingsMod.loadSettings().subagentModel, '');
});

test('并发下限是 2，非数字回落到 4，限制默认关闭', () => {
  settingsMod.updateSettings({ subagentConcurrency: 1 });
  assert.strictEqual(settingsMod.loadSettings().subagentConcurrency, 2);
  settingsMod.updateSettings({ subagentConcurrency: 'nonsense' });
  assert.strictEqual(settingsMod.loadSettings().subagentConcurrency, 4);
  assert.strictEqual(settingsMod.loadSettings().subagentLimitEnabled, false);
  settingsMod.updateSettings({ subagentLimitEnabled: true, subagentConcurrency: 123 });
  assert.strictEqual(settingsMod.loadSettings().subagentLimitEnabled, true);
  assert.strictEqual(settingsMod.loadSettings().subagentConcurrency, 123);
});

test('指定的子代理模型不在服务端列表时回退到跟随当前模型', () => {
  assert.strictEqual(settingsMod.resolveSubagentModel({ subagentModel: 'retired' }, ['a', 'b']), '');
  assert.strictEqual(settingsMod.resolveSubagentModel({ subagentModel: 'b' }, ['a', 'b']), 'b');
  assert.strictEqual(settingsMod.resolveSubagentModel({ subagentModel: 'b' }, []), 'b', '列表未知时保留，离线启动不能清空设置');
  assert.strictEqual(settingsMod.resolveSubagentModel({ subagentModel: '' }, ['a']), '');
});

process.stdout.write('\nconfig.toml\n');

test('写入默认子代理模型、强度、并发和 v2 模型覆盖开关', () => {
  const toml = config({ multiAgent: true, subagentModel: 'cheap-model', subagentEffort: 'medium', subagentLimitEnabled: true, subagentConcurrency: 5 });
  assert.ok(/\[agents\]/.test(toml));
  assert.ok(/max_concurrent_threads_per_session = 4/.test(toml));
  assert.ok(!/max_threads/.test(toml), 'max_threads is not a 0.162 field; as an unknown key under [agents] it breaks custom roles');
  assert.ok(/default_subagent_model = "cheap-model"/.test(toml));
  assert.ok(/default_subagent_reasoning_effort = "medium"/.test(toml));
  assert.ok(/\[features\.multi_agent_v2\]/.test(toml));
  assert.match(toml, /\[features\]\n[^\[]*wake_on_agent_messages = true/);
  assert.ok(/expose_spawn_agent_model_overrides = true/.test(toml));
  assert.ok(!/default_subagent_model = ""/.test(toml), 'empty model must be omitted, not written empty');
});

test('继承主模型时不写模型键，但仍写并发', () => {
  const toml = config({ multiAgent: true, subagentModel: '', subagentEffort: '', subagentLimitEnabled: true, subagentConcurrency: 3 });
  assert.ok(!/default_subagent_model/.test(toml));
  assert.ok(!/default_subagent_reasoning_effort/.test(toml));
  assert.ok(/max_concurrent_threads_per_session = 2/.test(toml));
});

test('默认不限并发，不恢复 Codex 内置的小额度，也不保留 v1 的 6 线程上限', () => {
  const toml = config({ multiAgent: true, subagentLimitEnabled: false, subagentConcurrency: 4 });
  assert.ok(!toml.includes('max_threads'));
  assert.ok(toml.includes(`max_concurrent_threads_per_session = ${Number.MAX_SAFE_INTEGER}`));
});

test('关闭子智能体时不写 [agents]，也不暴露模型覆盖', () => {
  const toml = config({ multiAgent: false, subagentModel: 'cheap-model', subagentConcurrency: 5 });
  assert.ok(!/\[agents\]/.test(toml));
  assert.ok(!/default_subagent_model/.test(toml));
  assert.ok(!/multi_agent_v2/.test(toml));
  assert.doesNotMatch(toml, /wake_on_agent_messages/);
});

process.stdout.write('\nprompt\n');

test('派活规则写明便宜模型、并发和验收责任', () => {
  const p = promptStore.subagentPrompt({ multiAgent: true, subagentModel: 'cheap-model', subagentEffort: 'low', subagentLimitEnabled: true, subagentConcurrency: 4 });
  assert.ok(p.includes('cheap-model'));
  assert.ok(/reasoning effort `low`/.test(p));
  assert.ok(/up to 4 agent threads/.test(p));
  assert.ok(/\*\*Verify the result yourself\.\*\*/.test(p));
  assert.ok(/Do not nest delegation more than one level/.test(p));
});

test('旧配置未开启限制时不再向模型宣告 4 线程上限', () => {
  const p = promptStore.subagentPrompt({ multiAgent: true, subagentConcurrency: 4 });
  assert.ok(p.includes('without a configured concurrency limit'));
  assert.ok(!/up to \d+ agent threads/.test(p));
});

test('提示词要求子模型不可用时用当前模型重试', () => {
  const p = promptStore.subagentPrompt({ multiAgent: true, subagentModel: 'cheap-model', subagentConcurrency: 4 });
  assert.ok(/retry that same task once without a model override/.test(p));
  assert.ok(/child then inherits your model/.test(p));
});

test('Codex 通道派活提示语列出全部目录模型，避免把 16 个示例当成白名单', () => {
  const offered = ['GPT-6.3-Astra', 'Deepseek-v4.1-flash', 'Kimi-k3', 'Qwen3.7-plus'];
  const p = promptStore.subagentPrompt({ multiAgent: true, model: 'Deepseek-v4.1-flash' }, offered);
  assert.ok(p.includes('not only the up-to-16 names'));
  for (const id of offered) assert.ok(p.includes(`\`${id}\``), id);
  const claude = promptStore.subagentPrompt({ multiAgent: true, model: 'Claude-Opus-5.5' }, ['Claude-Opus-5.5', 'Kimi-k3']);
  assert.ok(!claude.includes('Available sub-agent model slugs'));
});

test('继承主模型时提示词不编造模型名', () => {
  const p = promptStore.subagentPrompt({ multiAgent: true, subagentModel: '', subagentConcurrency: 4 });
  assert.ok(/inherit your model unless the spawn call names another one/.test(p));
  assert.ok(!/The default sub-agent model is `/.test(p));
});

test('关闭子智能体时没有派活段落，节省 token', () => {
  assert.strictEqual(promptStore.subagentPrompt({ multiAgent: false }), '');
});

test('目录提示词签名随子代理设置变化（改完会重建并重启引擎）', () => {
  const a = catalog.promptSignature({ ...base, multiAgent: true, subagentModel: 'cheap-a', subagentLimitEnabled: true, subagentConcurrency: 4 });
  const b = catalog.promptSignature({ ...base, multiAgent: true, subagentModel: 'cheap-b', subagentConcurrency: 4 });
  const c = catalog.promptSignature({ ...base, multiAgent: true, subagentModel: 'cheap-a', subagentLimitEnabled: true, subagentConcurrency: 6 });
  assert.notStrictEqual(a, b);
  assert.notStrictEqual(a, c);
  assert.strictEqual(a, catalog.promptSignature({ ...base, multiAgent: true, subagentModel: 'cheap-a', subagentLimitEnabled: true, subagentConcurrency: 4 }));
  assert.notStrictEqual(a, catalog.promptSignature({ ...base, multiAgent: true, subagentModel: 'cheap-a', subagentLimitEnabled: false, subagentConcurrency: 4 }));
});

process.stdout.write('\nCodex catalog\n');

test('子代理型号简写只在唯一匹配时转换，精确 ID 优先', () => {
  const offered = ['GPT-6.2-Sol', 'GPT-6.2-Astra', 'Deepseek-v4.1-flash'];
  assert.strictEqual(catalog.resolveCatalogSlug(' GPT6.2sol ', offered), 'GPT-6.2-Sol');
  assert.strictEqual(catalog.resolveCatalogSlug('deepseek_v4_1_flash', offered), 'Deepseek-v4.1-flash');
  assert.strictEqual(catalog.resolveCatalogSlug('GPT6.2', offered), null);
  assert.strictEqual(catalog.resolveCatalogSlug('GPT6.1Sol', offered), null);
  const ambiguous = [...offered, 'gpt6.2-sol'];
  assert.strictEqual(catalog.resolveCatalogSlug('GPT6.2sol', ambiguous), null);
  assert.strictEqual(catalog.resolveCatalogSlug('GPT-6.2-Sol', ambiguous), 'GPT-6.2-Sol');
});

test('spawn 模型名额优先覆盖 GPT、DeepSeek、Gemini 和 Claude', () => {
  const ordered = catalog.prioritizeSpawnModels([
    'Deepseek-v4.1-flash', 'Gemini-3.5-flash-lite', 'Gemini-3.8-flash',
    'Gemini-4-argon', 'Gemini-4-carbon', 'GPT-6.2-Astra', 'GPT-6.2-Sol', 'GPT-6.3-Astra',
    'Claude-Sonnet-5.5', 'Claude-Opus-5.5'
  ]);
  assert.deepStrictEqual(ordered.slice(0, 7), [
    'GPT-6.3-Astra', 'GPT-6.2-Astra', 'GPT-6.2-Sol', 'Deepseek-v4.1-flash', 'Gemini-4-carbon',
    'Claude-Sonnet-5.5', 'Claude-Opus-5.5'
  ]);
  assert.strictEqual(ordered.length, 10, 'every model stays in the catalog');
  const many = [...ordered, ...Array.from({ length: 20 }, (_, i) => `Filler-${i}`)];
  assert.ok(catalog.prioritizeSpawnModels(many).indexOf('Gemini-3.8-flash') >= 16,
    'the retiring Gemini does not take one of the 16 spawn slots');
  assert.strictEqual(ordered[ordered.length - 1], 'Gemini-3.8-flash', 'it stays available as the main model at the end');
});

test('完整的 provider 列表里 GPT-6.3-Astra 仍在前 16 个 spawn 模型名额内', () => {
  // Same order the provider returns today: newest GPT models sort after the
  // rest of the alphabetical list, so only the shortlist keeps 6.3 visible to
  // spawn_agent (MAX_SPAWN_AGENT_MODEL_OVERRIDES = 16 in codex 0.177.4).
  const offered = [
    'Deepseek-v4.1-flash', 'Gemini-3.5-flash-lite', 'Gemini-3.8-flash', 'Gemini-4-carbon',
    'Gemini-4-hydrogen', 'Gemini-4-neon', 'Gemini-4-Helium', 'Beam-Free',
    'Claude-Haiku-5.5', 'Claude-Opus-4.6', 'Claude-Opus-4.7', 'Claude-Opus-4.8',
    'Claude-Opus-5', 'Claude-Opus-5.5', 'Claude-Sonnet-4.6', 'Claude-Sonnet-5',
    'Claude-Sonnet-5.5', 'Deepseek-v3.2', 'Deepseek-v4-flash', 'Deepseek-v4-pro',
    'Deepseek-v4.1-flash-eco', 'GLM-5.2', 'GLM-5.3', 'GLM-5.3-flash',
    'GPT-5.6-Sol', 'GPT-5.6-Terra', 'GPT-6-Astra', 'GPT-6-Luna',
    'GPT-6-Sol', 'GPT-6.1-Sol', 'GPT-6.1-Terra', 'GPT-6.2-Astra',
    'GPT-6.2-Sol', 'GPT-6.3-Astra', 'Kimi-k3', 'Kimi-k3.1-pro',
    'Qwen3.7-plus', 'Step-5'
  ];
  const ordered = catalog.prioritizeSpawnModels(offered);
  const index = ordered.indexOf('GPT-6.3-Astra');
  assert.ok(index >= 0 && index < 16, `GPT-6.3-Astra must be among the 16 spawn_agent model overrides, got ${index}`);
  assert.ok(ordered.indexOf('GPT-6.2-Astra') < 16, 'GPT-6.2-Astra stays inside the 16 slots');
  assert.ok(ordered.indexOf('Claude-Opus-5.5') < 16, 'Claude-Opus-5.5 stays inside the 16 slots');
  assert.deepStrictEqual(ordered.slice(0, 7), [
    'GPT-6.3-Astra', 'GPT-6.2-Astra', 'GPT-6.2-Sol', 'Deepseek-v4.1-flash', 'Gemini-4-carbon',
    'Claude-Sonnet-5.5', 'Claude-Opus-5.5'
  ]);
});

test('兼容请求保留子代理任务正文，不展开模型的加密推理', () => {
  const handoff = (payload) => ({
    type: 'agent_message', author: '/root', recipient: '/root/worker',
    content: [
      { type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
      { type: 'encrypted_content', encrypted_content: payload }
    ]
  });
  const reasoning = { type: 'reasoning', encrypted_content: 'opaque-model-state' };
  const initial = handoff('检查文件 A，报告结果。');
  const followup = handoff('补查文件 B。\n不要改文件。');
  const invalid = handoff(null);
  const raw = Buffer.from(JSON.stringify({ input: [initial, reasoning, followup, invalid] }));
  const { buffer, map } = toolShape.shapeRequest(raw);
  assert.strictEqual(map, null, 'task delivery does not require any namespaced tools');
  const out = JSON.parse(buffer).input;
  const readable = (item) => ({
    ...item,
    content: [item.content[0], { type: 'input_text', text: item.content[1].encrypted_content }]
  });
  assert.deepStrictEqual(out, [readable(initial), reasoning, readable(followup), invalid]);
  assert.strictEqual(toolShape.shapeRequest(buffer).buffer, buffer, 'adapted history is not reserialized');
});

test('非流式只修正 collaboration.spawn_agent，未知模型和继承参数原样保留', () => {
  const args = '{"model":"GPT6.2sol","message":"保留 GPT6.2sol","fork_turns":"none"}';
  const call = (namespace, argumentsJson) => ({ type: 'function_call', namespace, name: 'spawn_agent', arguments: argumentsJson });
  const output = [
    call('collaboration', args),
    call('mcp__other', args),
    call('collaboration', '{"model":"GPT6.2"}'),
    call('collaboration', '{"message":"inherit"}'),
    call('collaboration', 'not JSON')
  ];
  const resolve = (model) => catalog.resolveCatalogSlug(model, ['GPT-6.2-Sol']);
  const fixed = JSON.parse(toolShape.restoreJson(Buffer.from(JSON.stringify({ output })), null, resolve)).output;
  assert.deepStrictEqual(JSON.parse(fixed[0].arguments), {
    model: 'GPT-6.2-Sol', message: '保留 GPT6.2sol', fork_turns: 'none'
  });
  assert.deepStrictEqual(fixed.slice(1), output.slice(1));
});

test('流式参数完成事件只改同一 spawn_agent 的 model', () => {
  const args = '{"model":"GPT6.2sol"}';
  const map = new toolShape.ToolMap();
  const name = map.add('collaboration', 'spawn_agent');
  const resolve = (model) => catalog.resolveCatalogSlug(model, ['GPT-6.2-Sol']);
  const items = new Set();
  const rewrite = (event) => JSON.parse(toolShape.restoreEvent(`data: ${JSON.stringify(event)}`, map, resolve, items).slice(6));
  const item = { type: 'function_call', id: 'spawn', name, arguments: '' };
  assert.strictEqual(rewrite({ type: 'response.output_item.added', item }).item.namespace, 'collaboration');
  const done = { type: 'response.function_call_arguments.done', item_id: 'spawn', arguments: args };
  assert.strictEqual(JSON.parse(rewrite(done).arguments).model, 'GPT-6.2-Sol');
  assert.strictEqual(rewrite({ ...done, item_id: 'other' }).arguments, args);
  assert.strictEqual(JSON.parse(rewrite({ type: 'response.output_item.done', item: { ...item, arguments: args } }).item.arguments).model, 'GPT-6.2-Sol');
});

test('关闭子智能体时 catalog 不再声明 v2', () => {
  const binary = ['mac-arm64/codex', 'mac-x64/codex', 'win-x64/codex.exe', 'linux-x64/codex']
    .map((rel) => path.join(ROOT, 'bin', rel))
    .find((file) => fs.existsSync(file));
  if (!binary) return;
  const off = catalog.writeCatalog(binary, ['gpt-6.1-sol'], { multiAgent: false, contextWindow: 1000000 });
  assert.ok(off, 'catalog 必须能生成');
  assert.strictEqual(JSON.parse(fs.readFileSync(off, 'utf-8')).models[0].multi_agent_version, undefined);
  const on = catalog.writeCatalog(binary, ['gpt-6.1-sol'], { multiAgent: true, contextWindow: 1000000 });
  assert.strictEqual(JSON.parse(fs.readFileSync(on, 'utf-8')).models[0].multi_agent_version, 'v2');
});

test('catalog 的派活提示语列出写进 catalog 的每个模型，不依赖另一份 offered 列表', () => {
  const fixture = {
    entry: {
      slug: 'gpt-5.5', comp_hash: 'fixture', max_context_window: 500000,
      input_modalities: ['text'], model_messages: { instructions_template: 'template' }
    },
    entries: {}, persistent: {}, multiAgent: {}
  };
  const ids = ['GPT-6.3-Astra', 'Deepseek-v4.1-flash', 'Kimi-k3.1-pro'];
  const settings = { multiAgent: true, model: 'Deepseek-v4.1-flash', contextWindow: 500000 };
  const built = catalog.buildCatalog(fixture, ids, settings);
  const text = built.models[0].model_messages.instructions_template || built.models[0].model_messages.instructions;
  assert.ok(text.includes('Available sub-agent model slugs'));
  for (const id of ids) assert.ok(text.includes(`\`${id}\``), id);
  assert.strictEqual(built.signature, catalog.promptSignature(settings, ids));
});

process.stdout.write('\nClaude channel\n');

test('Claude 子代理使用指定模型，并在 provider 表里注册', () => {
  const cfg = claudeRuntime.buildConfig({
    mode: 'default', baseURL: 'http://x', apiKey: 'k', models: ['Claude-Opus-5.5'],
    prompt: 'p', multiAgent: true, subagentModel: 'Claude-Haiku-5.5', subagentEffort: 'low'
  });
  assert.strictEqual(cfg.agent.explore.model, 'anthropic/Claude-Haiku-5.5');
  assert.strictEqual(cfg.agent.general.model, 'anthropic/Claude-Haiku-5.5');
  assert.strictEqual(cfg.agent.plan.model, undefined, '规划子代理仍跟随主模型');
  assert.ok(cfg.provider.anthropic.models['Claude-Haiku-5.5'], '子模型必须出现在 provider 模型表里');
});

test('Claude 通道忽略非 Claude 子模型，回退继承', () => {
  const cfg = claudeRuntime.buildConfig({
    mode: 'default', baseURL: 'http://x', apiKey: 'k', models: ['Claude-Opus-5.5'],
    prompt: 'p', multiAgent: true, subagentModel: 'Deepseek-v4.1-flash'
  });
  assert.strictEqual(cfg.agent.explore.model, undefined);
  assert.ok(!cfg.provider.anthropic.models['Deepseek-v4.1-flash']);
});

test('关闭子智能体时 Claude 通道禁用内置子代理', () => {
  const cfg = claudeRuntime.buildConfig({
    mode: 'default', baseURL: 'http://x', apiKey: 'k', models: ['Claude-Opus-5.5'],
    prompt: 'p', multiAgent: false, subagentModel: 'Claude-Haiku-5.5'
  });
  assert.deepStrictEqual(cfg.agent.general, { disable: true });
  assert.deepStrictEqual(cfg.agent.explore, { disable: true });
});

process.stdout.write('\nGemini channel\n');

const geminiSettings = () => JSON.parse(fs.readFileSync(path.join(HOME, 'engines/gemini/home/.gemini/settings.json'), 'utf-8'));

test('Gemini 子代理使用指定模型并注册别名', () => {
  geminiRuntime.prepareHome({ model: 'Gemini-3.5-Pro', subagentModel: 'Gemini-3.5-Flash', multiAgent: true });
  const j = geminiSettings();
  assert.strictEqual(j.agents.overrides.codebase_investigator.modelConfig.model, 'Gemini-3.5-Flash');
  assert.strictEqual(j.agents.overrides.generalist.modelConfig.model, 'Gemini-3.5-Flash');
  assert.ok(j.modelConfigs.aliases['Gemini-3.5-Flash']);
});

test('Gemini 跟随当前模型时清掉子代理模型覆盖', () => {
  geminiRuntime.prepareHome({ model: 'Gemini-3.5-Pro', subagentModel: '', multiAgent: true });
  const j = geminiSettings();
  assert.strictEqual(j.agents, undefined);
});

test('关闭子智能体时 Gemini 禁用内置子代理', () => {
  geminiRuntime.prepareHome({ model: 'Gemini-3.5-Pro', subagentModel: 'Gemini-3.5-Flash', multiAgent: false });
  const j = geminiSettings();
  assert.strictEqual(j.agents.overrides.codebase_investigator.enabled, false);
  assert.strictEqual(j.agents.overrides.generalist.enabled, false);
  assert.strictEqual(j.agents.overrides.codebase_investigator.modelConfig, undefined);
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
fs.rmSync(HOME, { recursive: true, force: true });
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

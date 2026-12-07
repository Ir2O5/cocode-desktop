'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-custom-agents-'));
process.env.CODEX_AGENT_HOME = home;
const custom = require('../src/main/custom-agents.cjs');
const runtime = require('../src/main/claude-engine/runtime.cjs');
const { renderCodexConfig, writeCodexConfig } = require('../src/main/codex-config.cjs');
const { modelConfigsFor, prepareHome, HOME_DIR } = require('../src/main/gemini-engine/runtime.cjs');
const { restrictChildTools, isChildRequest } = require('../src/main/subagent-depth.cjs');
const { CONTRACT_MARK, CHILD_INSTRUCTIONS } = require('../src/main/subagent-contract.cjs');
after(() => fs.rmSync(home, { recursive: true, force: true }));

const fresh = () => fs.mkdtempSync(path.join(home, 'dir-'));
const sample = (patch = {}) => ({
  name: 'code-reviewer',
  description: 'Reviews a diff for correctness risks.',
  prompt: 'Review the change.\nCite files and lines.',
  access: 'readonly',
  model: '',
  ...patch
});

test('validation: names, reserved roles, required fields, limits', () => {
  assert.equal(custom.normalizeAgent(sample()).agent.name, 'code-reviewer');
  for (const name of ['A', 'a', '1abc', 'has space', 'ünï', 'x'.repeat(41), '']) {
    assert.match(custom.normalizeAgent(sample({ name })).error, /名称/, JSON.stringify(name));
  }
  for (const name of ['explore', 'plan', 'general', 'worker', 'explorer', 'default', 'generalist', 'codebase_investigator']) {
    assert.match(custom.normalizeAgent(sample({ name })).error, /内置/, name);
  }
  assert.match(custom.normalizeAgent(sample({ description: '  ' })).error, /用途/);
  assert.match(custom.normalizeAgent(sample({ prompt: '' })).error, /角色说明/);
  assert.match(custom.normalizeAgent(sample({ prompt: 'a\n---\nb' })).error, /---/);
  assert.match(custom.normalizeAgent(sample({ access: 'full' })).error, /权限/);
  assert.match(custom.normalizeAgent(sample({ description: 'x'.repeat(401) })).error, /400/);
  assert.match(custom.normalizeAgent(sample({ prompt: 'x'.repeat(16001) })).error, /16000/);
  // Defaults are the safe ones: read-only, enabled, follow the conversation model.
  const { agent } = custom.normalizeAgent({ name: 'helper', description: 'd', prompt: 'p' });
  assert.deepEqual([agent.access, agent.enabled, agent.model], ['readonly', true, '']);
  // Aliases from other tools mean "inherit", not a model id.
  assert.equal(custom.normalizeAgent(sample({ model: 'sonnet' })).agent.model, '');
  assert.equal(custom.normalizeAgent(sample({ model: 'inherit' })).agent.model, '');
});

test('file format round-trips awkward text and hand-written files parse', () => {
  const awkward = sample({
    description: 'Use for: "quotes", colons, # hashes and 中文。',
    prompt: '第一行\n\n- 列表: 带冒号\n```js\nconst a = { b: 1 };\n```\n# 标题',
    model: 'Claude-Sonnet-5.5'
  });
  const { agent } = custom.normalizeAgent(awkward);
  const parsed = custom.parseAgentFile(custom.serializeAgent(agent));
  assert.deepEqual(parsed.agent, agent);

  const hand = custom.parseAgentFile('---\nname: scribe\ndescription: >\n  Polishes prose.\n  Keeps the meaning.\naccess: inherit\nenabled: false\n---\nEdit the text.\n');
  assert.equal(hand.agent.description, 'Polishes prose. Keeps the meaning.');
  assert.equal(hand.agent.access, 'inherit');
  assert.equal(hand.agent.enabled, false);
  // A file without an access line is read-only, never silently wider.
  assert.equal(custom.parseAgentFile('---\nname: scribe\ndescription: d\n---\np').agent.access, 'readonly');
  assert.match(custom.parseAgentFile('no header').error, /头部/);
  // CRLF files (Windows editors) parse the same.
  assert.equal(custom.parseAgentFile('---\r\nname: scribe\r\ndescription: d\r\n---\r\nbody\r\n').agent.prompt, 'body');
});

test('storage: create, edit, rename, duplicate, disable, remove to trash', () => {
  const dir = fresh();
  custom.saveAgent(sample(), { dir });
  assert.throws(() => custom.saveAgent(sample(), { dir }), /已经有一个/);
  custom.saveAgent(sample({ description: 'Changed.' }), { dir, original: 'code-reviewer' });
  assert.equal(custom.listAgents(dir).agents[0].description, 'Changed.');

  custom.saveAgent(sample({ name: 'pr-reviewer' }), { dir, original: 'code-reviewer' });
  const names = custom.listAgents(dir).agents.map((a) => a.name);
  assert.deepEqual(names, ['pr-reviewer']);
  assert.ok(!fs.existsSync(path.join(dir, 'code-reviewer.md')), 'rename must not leave the old file behind');
  assert.equal(fs.readdirSync(path.join(dir, '.trash')).length, 1, 'the old file is recoverable');

  custom.setEnabled('pr-reviewer', false, { dir });
  assert.equal(custom.enabledAgents(dir).length, 0);
  assert.equal(custom.listAgents(dir).agents.length, 1);
  assert.throws(() => custom.setEnabled('ghost', true, { dir }), /找不到/);

  assert.equal(custom.removeAgent('pr-reviewer', { dir }), true);
  assert.equal(custom.removeAgent('pr-reviewer', { dir }), false);
  assert.equal(custom.listAgents(dir).agents.length, 0);
  assert.equal(fs.readdirSync(path.join(dir, '.trash')).length, 2, 'removal moves to the trash, nothing is deleted');
});

test('storage: broken and duplicate files are reported, the rest still load', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, 'a-good.md'), custom.serializeAgent(custom.normalizeAgent(sample({ name: 'good-one' })).agent));
  fs.writeFileSync(path.join(dir, 'bad.md'), 'no header here');
  fs.writeFileSync(path.join(dir, 'dup.md'), custom.serializeAgent(custom.normalizeAgent(sample({ name: 'good-one' })).agent));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
  const { agents, errors } = custom.listAgents(dir);
  assert.deepEqual(agents.map((a) => a.name), ['good-one']);
  assert.deepEqual(errors.map((e) => e.file).sort(), ['bad.md', 'dup.md']);
  // A name that is held by an unreadable file is not overwritten.
  fs.writeFileSync(path.join(dir, 'taken.md'), 'garbage');
  fs.writeFileSync(path.join(dir, 'taken-too.md'), 'garbage');
  assert.throws(() => custom.saveAgent(sample({ name: 'taken' }), { dir }), /无法识别/);
  assert.equal(fs.readFileSync(path.join(dir, 'taken.md'), 'utf8'), 'garbage');
});

test('import: Claude Code, Gemini CLI and Codex files convert; conflicts are skipped, not overwritten', () => {
  const user = fresh();
  const target = fresh();
  fs.mkdirSync(path.join(user, '.claude', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(user, '.gemini', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(user, '.codex', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(user, '.claude', 'agents', 'Doc Writer.md'),
    '---\nname: Doc Writer\ndescription: Writes docs\ntools: Read, Grep, Glob\nmodel: sonnet\n---\nWrite clear docs.\n');
  fs.writeFileSync(path.join(user, '.claude', 'agents', 'fixer.md'),
    '---\nname: fixer\ndescription: Fixes bugs\ntools: Read, Edit, Bash\n---\nFix it.\n');
  fs.writeFileSync(path.join(user, '.gemini', 'agents', 'auditor.md'),
    '---\nname: auditor\ndescription: Audits\nkind: local\ntools:\n  - read_file\n  - grep_search\nmodel: gemini-3-flash-preview\n---\nAudit it.\n');
  fs.writeFileSync(path.join(user, '.codex', 'agents', 'tester.toml'),
    'name = "tester"\ndescription = "Runs tests"\nmodel = "gpt-x"\ndeveloper_instructions = """\nRun the tests.\nReport failures.\n"""\n');
  fs.writeFileSync(path.join(user, '.claude', 'agents', 'broken.md'), 'nothing');

  const found = custom.scanImportable({ home: user, dir: target });
  const by = Object.fromEntries(found.map((f) => [f.id, f]));
  assert.equal(by['claude:Doc Writer.md'].name, 'doc-writer');
  assert.equal(by['claude:Doc Writer.md'].access, 'readonly', 'read-only tool lists import as read-only');
  assert.equal(by['claude:Doc Writer.md'].model, '', 'model aliases are dropped');
  assert.equal(by['claude:fixer.md'].access, 'inherit', 'a tool list with write/shell tools is not read-only');
  assert.deepEqual([by['gemini:auditor.md'].access, by['gemini:auditor.md'].model], ['readonly', 'gemini-3-flash-preview'], 'a real model id from the file is kept');
  assert.equal(by['codex:tester.toml'].prompt, 'Run the tests.\nReport failures.');
  assert.equal(by['codex:tester.toml'].model, 'gpt-x');
  assert.match(by['claude:broken.md'].error, /文件头/);

  custom.saveAgent(sample({ name: 'fixer' }), { dir: target });
  const result = custom.importAgents(found.map((f) => f.id), { home: user, dir: target });
  assert.deepEqual(result.imported.sort(), ['auditor', 'doc-writer', 'tester']);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped.map((s) => s.reason).join('|'), /已有同名/);
  assert.equal(custom.listAgents(target).agents.find((a) => a.name === 'fixer').description, sample().description, 'the existing agent is untouched');
  assert.deepEqual(custom.importAgents(['claude:nope.md'], { home: user, dir: target }), { imported: [], skipped: [] });
});

test('Claude: read-only roles deny everything but inspection, inherit roles cannot spawn, models are declared', () => {
  const permission = { '*': 'allow', external_directory: 'ask' };
  const agents = [
    custom.normalizeAgent(sample()).agent,
    custom.normalizeAgent(sample({ name: 'builder', access: 'inherit', model: 'Claude-Haiku-5' })).agent,
    custom.normalizeAgent(sample({ name: 'off', enabled: false })).agent
  ];
  const out = custom.renderClaude(agents, { permission, mode: 'default' });
  assert.deepEqual(Object.keys(out), ['code-reviewer', 'builder']);
  assert.equal(out['code-reviewer'].mode, 'subagent');
  assert.equal(out['code-reviewer'].permission['*'], 'deny');
  for (const tool of ['edit', 'write', 'apply_patch', 'task', 'question']) assert.equal(out['code-reviewer'].permission[tool], 'deny', tool);
  assert.equal(out['code-reviewer'].permission.read, 'allow');
  assert.equal(out['code-reviewer'].permission.external_directory, 'ask');
  assert.equal(out['code-reviewer'].model, undefined);
  assert.match(out['code-reviewer'].prompt, /read-only/);
  assert.ok(out['code-reviewer'].prompt.includes(CONTRACT_MARK), 'the identity contract is part of the role prompt');
  assert.equal(out.builder.permission.task, 'deny');
  assert.equal(out.builder.permission['*'], 'allow');
  assert.equal(out.builder.model, 'anthropic/Claude-Haiku-5');
  // A non-Claude model is left to inheritance: this provider only speaks Anthropic.
  const other = custom.renderClaude([custom.normalizeAgent(sample({ model: 'gpt-x' })).agent], { permission });
  assert.equal(other['code-reviewer'].model, undefined);

  const config = runtime.buildConfig({ mode: 'default', models: ['Claude-Opus-5.5'], baseURL: 'http://x', apiKey: 'k', prompt: '', customAgents: agents });
  assert.ok(config.agent.builder && config.agent['code-reviewer']);
  assert.ok(config.agent.explore && config.agent.general, 'built-in roles stay');
  assert.ok(config.provider.anthropic.models['Claude-Haiku-5'], 'the role model is declared in the provider table');
  assert.equal(config.agent.general.permission.task, 'deny', 'general children cannot start more children');
  assert.equal(config.agent.explore.permission.task, 'deny');
  const off = runtime.buildConfig({ mode: 'default', models: ['Claude-Opus-5.5'], baseURL: 'http://x', apiKey: 'k', prompt: '', customAgents: agents, multiAgent: false });
  assert.equal(off.agent.builder, undefined, 'switching sub-agents off hides custom roles too');
});

test('Gemini: agent files carry a tool whitelist for read-only roles, a model alias, and stale files are pruned', () => {
  const dir = fresh();
  const agents = [
    custom.normalizeAgent(sample()).agent,
    custom.normalizeAgent(sample({ name: 'builder', access: 'inherit', model: 'gemini-x-pro' })).agent
  ];
  const files = Object.fromEntries(custom.renderGemini(agents).map((f) => [f.file, f.text]));
  const reviewer = custom.splitFrontmatter(files['cocode-code-reviewer.md']);
  assert.equal(reviewer.meta.name, 'code-reviewer');
  assert.equal(reviewer.meta.kind, 'local');
  assert.deepEqual(reviewer.meta.tools, ['read_file', 'list_directory', 'glob', 'grep_search', 'read_many_files']);
  assert.equal(reviewer.meta.model, undefined);
  assert.ok(!files['cocode-code-reviewer.md'].includes(CONTRACT_MARK), 'the engine patch injects the contract; it is not duplicated');
  const builder = custom.splitFrontmatter(files['cocode-builder.md']);
  assert.equal(builder.meta.tools, undefined, 'no tools line = inherit the parent tools (agent tools are always removed by the CLI)');
  assert.equal(builder.meta.model, 'gemini-x-pro');
  // Gemini CLI 0.65 validates the frontmatter strictly; only these keys exist.
  for (const key of Object.keys(builder.meta)) assert.ok(['name', 'description', 'kind', 'tools', 'model'].includes(key), key);

  fs.writeFileSync(path.join(dir, 'mine.md'), 'user file');
  fs.writeFileSync(path.join(dir, 'cocode-gone.md'), 'stale');
  custom.syncGeminiAgents(dir, agents);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['cocode-builder.md', 'cocode-code-reviewer.md', 'mine.md']);
  custom.syncGeminiAgents(dir, []);
  assert.deepEqual(fs.readdirSync(dir), ['mine.md'], 'only CoCode-owned files are removed');

  const aliases = modelConfigsFor('gemini-main', '', ['gemini-x-pro']).aliases;
  assert.equal(aliases['gemini-x-pro'].modelConfig.model, 'gemini-x-pro');
  assert.equal(aliases['gemini-x-pro'].extends, 'chat-base');
});

test('Gemini home: prepareHome writes the roster into the isolated agents folder and follows the switch', () => {
  const agentsHome = path.join(HOME_DIR, '.gemini', 'agents');
  custom.saveAgent(sample({ name: 'home-check' }));
  prepareHome({ model: 'gemini-main', multiAgent: true });
  assert.ok(fs.existsSync(path.join(agentsHome, 'cocode-home-check.md')));
  prepareHome({ model: 'gemini-main', multiAgent: false });
  assert.ok(!fs.existsSync(path.join(agentsHome, 'cocode-home-check.md')), 'sub-agents off removes them');
  custom.removeAgent('home-check');
});

test('Codex: role tables and files embed the contract, use a catalog model only when offered', () => {
  const dir = path.join(fresh(), 'roles');
  const agents = [
    custom.normalizeAgent(sample({ model: 'Deepseek-v4.1-flash' })).agent,
    custom.normalizeAgent(sample({ name: 'builder', access: 'inherit', model: 'not-in-catalog' })).agent,
    custom.normalizeAgent(sample({ name: 'quiet', enabled: false })).agent
  ];
  const catalog = [{ slug: 'Deepseek-v4.1-flash', effort: 'high' }];
  const out = custom.renderCodex(agents, { rolesDir: dir, catalog });
  assert.equal(out.tables.length, 2);
  assert.match(out.tables[0], /^\[agents\.code-reviewer\]\ndescription = "Reviews a diff/);
  assert.ok(out.tables[0].includes(JSON.stringify(path.join(dir, 'code-reviewer.toml'))));
  const reviewer = out.files.find((f) => f.file === 'code-reviewer.toml').text;
  assert.match(reviewer, /^developer_instructions = "/);
  assert.ok(reviewer.includes(CONTRACT_MARK), 'a role replaces subagent_developer_instructions, so the contract must be inside it');
  assert.match(reviewer, /model = "Deepseek-v4.1-flash"\nmodel_reasoning_effort = "high"/);
  const builder = out.files.find((f) => f.file === 'builder.toml').text;
  assert.doesNotMatch(builder, /^model =/m, 'a model the catalog does not offer falls back to inheritance');
  // The role file is valid TOML for a node-free check: one basic string that round-trips.
  const line = reviewer.split('\n')[0].replace(/^developer_instructions = /, '');
  assert.ok(JSON.parse(line).includes('Cite files and lines.'));

  custom.syncCodexRoles(out);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['builder.toml', 'code-reviewer.toml']);
  custom.syncCodexRoles({ dir, files: [] });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('Codex config: custom roles appear only while sub-agents are on, and role files follow writeCodexConfig', () => {
  const agents = [custom.normalizeAgent(sample()).agent];
  const base = { authMode: 'apiKey', api: { baseUrl: 'http://x' }, model: 'm', retry: {} };
  const on = renderCodexConfig({ ...base, multiAgent: true }, { customAgents: agents });
  assert.match(on, /\[agents\.code-reviewer\]/);
  assert.ok(on.indexOf('[agents]') < on.indexOf('[agents.code-reviewer]'));
  assert.doesNotMatch(renderCodexConfig({ ...base, multiAgent: false }, { customAgents: agents }), /\[agents\./);
  assert.doesNotMatch(renderCodexConfig({ ...base, multiAgent: true }, { customAgents: [] }), /\[agents\.code/);

  custom.saveAgent(sample({ name: 'disk-role' }));
  writeCodexConfig({ ...base, multiAgent: true }, {});
  const rolesDir = custom.codexRolesDir();
  assert.ok(fs.existsSync(path.join(rolesDir, 'disk-role.toml')));
  assert.match(fs.readFileSync(path.join(home, 'codex_home', 'config.toml'), 'utf8'), /\[agents\.disk-role\]/);
  custom.removeAgent('disk-role');
  writeCodexConfig({ ...base, multiAgent: true }, {});
  assert.ok(!fs.existsSync(path.join(rolesDir, 'disk-role.toml')), 'a removed agent leaves no role file behind');
});

test('errors follow the interface language, with parameters filled in', () => {
  const { updateSettings } = require('../src/main/settings.cjs');
  try {
    updateSettings({ language: 'en' });
    assert.match(custom.normalizeAgent(sample({ name: 'worker' })).error, /^“worker” is the name of a built-in role/);
    assert.match(custom.normalizeAgent(sample({ name: 'X' })).error, /lowercase letter/);
    assert.match(custom.normalizeAgent(sample({ description: 'x'.repeat(401) })).error, /at most 400 characters/);
    assert.match(custom.parseAgentFile('plain').error, /header wrapped in ---/);
    const dir = fresh();
    custom.saveAgent(sample(), { dir });
    assert.throws(() => custom.saveAgent(sample(), { dir }), /“code-reviewer” already exists/);
    updateSettings({ language: 'zh' });
    assert.match(custom.normalizeAgent(sample({ name: 'worker' })).error, /^「worker」是内置角色/);
  } finally {
    updateSettings({ language: 'zh' });
  }
});

test('depth guard: children lose spawn_agent, parents and look-alikes keep it', () => {
  const child = (extra = {}) => ({
    model: 'm',
    input: [
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: CHILD_INSTRUCTIONS }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'task' }] }
    ],
    tools: [
      { type: 'function', name: 'exec_command' },
      { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent' }, { type: 'function', name: 'wait_agent' }] }
    ],
    ...extra
  });
  const run = (body) => restrictChildTools(Buffer.from(JSON.stringify(body)));
  const names = (r) => JSON.stringify(JSON.parse(r.buffer.toString()).tools);

  const stripped = run(child());
  assert.equal(stripped.stripped, true);
  assert.doesNotMatch(names(stripped), /spawn_agent/);
  assert.match(names(stripped), /wait_agent/, 'only spawn_agent goes; the child can still be waited on and messaged');
  assert.match(names(stripped), /exec_command/);

  // Flattened shape (what third-party adapters see) and a developer-role contract.
  const flat = run(child({ tools: [{ type: 'function', name: 'collaboration__spawn_agent' }, { type: 'function', name: 'shell' }] }));
  assert.equal(names(flat), JSON.stringify([{ type: 'function', name: 'shell' }]));
  const dev = child();
  dev.input[0].role = 'developer';
  assert.equal(run(dev).stripped, true);
  // The only tool in a namespace goes with its namespace.
  const lone = run(child({ tools: [{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent' }] }] }));
  assert.equal(names(lone), '[]');

  // The parent's own request: no contract in a system/developer message.
  const parent = { model: 'm', input: [{ type: 'message', role: 'user', content: 'hello' }], tools: child().tools };
  assert.equal(run(parent).stripped, false);
  // A tool result or user message that merely quotes the contract must not demote the parent.
  const quoting = { ...parent, input: [
    { type: 'function_call_output', call_id: 'c', output: CHILD_INSTRUCTIONS },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: CHILD_INSTRUCTIONS }] }
  ] };
  assert.equal(run(quoting).stripped, false);
  assert.equal(isChildRequest(quoting), false);
  // Garbage and empty bodies pass through untouched.
  const junk = Buffer.from(`not json ${CONTRACT_MARK} spawn_agent`);
  assert.equal(restrictChildTools(junk).buffer, junk);
  assert.equal(restrictChildTools(undefined).stripped, false);
});

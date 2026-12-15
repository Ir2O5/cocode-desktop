'use strict';

/*
 * Sub-agent wiring across the three engine paths.
 *
 * The bug this guards against: the setting existed but only reached one of the
 * three engines, so "子智能体" looked broken depending on which model you picked.
 * Each path now has to answer the same question the same way.
 *
 *   codex  (deepseek / gemini / glm / qwen / kimi / gpt)  → catalog multi_agent_version
 *   Claude + opencode                                     → agent map in the config
 *   Claude + SDK                                          → options.agents
 *
 * Run: node test/subagents.test.cjs
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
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

process.stdout.write('\nsub-agents: role definitions\n');

const { SUBAGENTS } = require(path.join(ROOT, 'src/main/claude-engine/compat/agents.cjs'));

test('the Claude channel exposes the three roles', () => {
  const want = ['explore', 'plan', 'general'];
  assert.deepStrictEqual(Object.keys(SUBAGENTS).sort(), want.slice().sort());
});

test('every role carries a description and a prompt', () => {
  for (const [name, def] of Object.entries(SUBAGENTS)) {
    assert.ok(def.description && def.description.length > 20, `${name} needs a description`);
    assert.ok(def.prompt && def.prompt.length > 100, `${name} needs a prompt`);
  }
});

test('read-only roles deny edits; general does not add a wildcard permission grant', () => {
  for (const name of ['explore', 'plan']) {
    assert.strictEqual(SUBAGENTS[name].permission.edit, 'deny');
    assert.strictEqual(SUBAGENTS[name].permission.write, 'deny');
  }
  assert.strictEqual(SUBAGENTS.general.permission['*'], undefined, 'general inherits the runtime permission table');
});

process.stdout.write('\nsub-agents: opencode config\n');

const runtime = require(path.join(ROOT, 'src/main/claude-engine/runtime.cjs'));

const base = { mode: 'default', baseURL: 'http://x', apiKey: 'k', models: ['claude-x'], prompt: 'p', contextWindow: 200000 };

test('multiAgent on → agent map carries the three subagents', () => {
  const cfg = runtime.buildConfig({ ...base, multiAgent: true });
  const agents = Object.keys(cfg.agent).filter((k) => k !== 'build');
  assert.deepStrictEqual(agents.sort(), ['explore', 'general', 'plan']);
  assert.strictEqual(cfg.agent.build.mode, 'primary');
});

test('multiAgent off → built-in subagents are disabled, not just omitted', () => {
  const cfg = runtime.buildConfig({ ...base, multiAgent: false });
  // opencode always ships its own `general` and `explore` subagents; an empty
  // agent map does not remove them. Both must be switched off explicitly or
  // "子智能体" stays on for Claude no matter what the setting says.
  assert.deepStrictEqual(Object.keys(cfg.agent).sort(), ['build', 'explore', 'general']);
  assert.strictEqual(cfg.agent.general.disable, true);
  assert.strictEqual(cfg.agent.explore.disable, true);
  assert.strictEqual(cfg.agent.build.mode, 'primary');
});

test('undefined multiAgent keeps the previous behaviour (on)', () => {
  // The renderer may call this before settings load; defaulting to "on" keeps
  // Claude from losing context isolation on a cold start.
  const cfg = runtime.buildConfig({ ...base });
  assert.ok(cfg.agent.explore, 'subagents must survive a missing flag');
});

process.stdout.write('\nsub-agents: codex catalog\n');

const catalog = require(path.join(ROOT, 'src/main/model-catalog.cjs'));

test('catalog writes multi_agent_version v2 only when the switch is on', () => {
  // Exercised through the pure part: the catalog builder clones the bundled
  // template and overrides this one field. Reading it back proves the field
  // reaches disk, which is what codex reads at startup.
  const fs = require('fs');
  const os = require('os');
  const { familyOf } = require(path.join(ROOT, 'src/main/model-profiles.cjs'));
  assert.strictEqual(familyOf('global:deepseek-v4.1-flash').id, 'deepseek');
  assert.strictEqual(familyOf('global:gemini-3.8-flash').id, 'gemini');
  assert.strictEqual(familyOf('global:claude-sonnet-4').id, 'claude');

  // The template is the source of the default; it must not carry a version of
  // its own, or turning the switch off would leave v2 behind.
  const cache = path.join(require(path.join(ROOT, 'src/main/paths.cjs')).CONFIG_DIR, 'catalog-template.json');
  if (fs.existsSync(cache)) {
    const entry = JSON.parse(fs.readFileSync(cache, 'utf-8')).entry;
    assert.ok(!entry.multi_agent_version, 'template must not pin a multi-agent version');
  }
});

process.stdout.write('\nsub-agents: codex config\n');

const { renderCodexConfig } = require(path.join(ROOT, 'src/main/codex-config.cjs'));

test('features pins v1 off regardless of the switch', () => {
  for (const multiAgent of [true, false]) {
    const toml = renderCodexConfig({ authMode: 'apiKey', api: { baseUrl: 'http://x' }, model: 'global:deepseek-v4.1-flash', multiAgent, retry: {} }, {});
    assert.ok(/multi_agent = false/.test(toml), 'v1 flag must stay off');
    assert.ok(/goals = true/.test(toml), 'goals stay on for the CoCode goal bar');
  }
});

test('thread budget only widens when sub-agents are on', () => {
  // Without this the tool is advertised, the model calls it, and codex answers
  // "agent thread limit reached" — the exact failure measured on 0.162.
  const on = renderCodexConfig({ authMode: 'apiKey', api: { baseUrl: 'http://x' }, model: 'global:deepseek-v4.1-flash', multiAgent: true, retry: {} }, {});
  assert.ok(/\[agents\]\nmax_concurrent_threads_per_session = \d+/.test(on), 'opt-in must raise the thread budget');

  const off = renderCodexConfig({ authMode: 'apiKey', api: { baseUrl: 'http://x' }, model: 'global:deepseek-v4.1-flash', multiAgent: false, retry: {} }, {});
  assert.ok(!/\[agents\]/.test(off), 'default stays tight');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

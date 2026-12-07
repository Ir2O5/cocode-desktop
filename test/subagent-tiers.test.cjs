'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-tiers-'));
process.env.CODEX_AGENT_HOME = home;
const custom = require('../src/main/custom-agents.cjs');
const tiers = require('../src/main/subagent-tiers.cjs');
const promptStore = require('../src/main/prompt-store.cjs');
const settingsMod = require('../src/main/settings.cjs');
after(() => fs.rmSync(home, { recursive: true, force: true }));

const offered = [
  'Deepseek-v4.1-flash',
  'Gemini-3.5-flash-lite',
  'Gemini-3.8-flash',
  'Gemini-4-argon',
  'Gemini-4-carbon',
  'Claude-Haiku-5.5',
  'Claude-Sonnet-5.5',
  'Claude-Opus-5.5'
];
const base = {
  model: 'Deepseek-v4.1-flash',
  multiAgent: true,
  subagentTiers: { enabled: true, quick: {}, standard: {}, deep: {} }
};

test('per-channel models round-trip; a legacy model stays in its own channel', () => {
  const mixed = custom.normalizeAgent({
    name: 'mixed', description: 'd', prompt: 'p',
    models: {
      codex: 'Deepseek-v4.1-flash',
      claude: 'Claude-Haiku-5.5',
      gemini: 'Gemini-3.5-flash-lite'
    }
  }).agent;
  const parsed = custom.parseAgentFile(custom.serializeAgent(mixed)).agent;
  assert.deepEqual(parsed.models, mixed.models);

  const legacy = custom.normalizeAgent({ name: 'legacy', description: 'd', prompt: 'p', model: 'Claude-Haiku-5.5' }).agent;
  assert.deepEqual(legacy.models, { codex: '', claude: 'Claude-Haiku-5.5', gemini: '' });
  const g = custom.normalizeAgent({ name: 'legacy-g', description: 'd', prompt: 'p', model: 'Gemini-3.8-flash' }).agent;
  assert.deepEqual(g.models, { codex: '', claude: '', gemini: 'Gemini-3.8-flash' });
});

test('each channel renders only its own model and respects the offered list', () => {
  const agent = custom.normalizeAgent({
    name: 'mixed', description: 'd', prompt: 'p',
    models: {
      codex: 'Deepseek-v4.1-flash',
      claude: 'Claude-Haiku-5.5',
      gemini: 'Gemini-3.5-flash-lite'
    }
  }).agent;

  const claude = custom.renderClaude([agent], { allowed: offered.filter((m) => /claude/i.test(m)) })['mixed'];
  assert.equal(claude.model, 'anthropic/Claude-Haiku-5.5');

  const gemini = custom.splitFrontmatter(custom.renderGemini([agent], {
    allowed: offered.filter((m) => /gemini/i.test(m))
  })[0].text).meta;
  assert.equal(gemini.model, 'Gemini-3.5-flash-lite');

  const codex = custom.renderCodex([agent], { catalog: offered.map((slug) => ({ slug, effort: 'medium' })) });
  const role = codex.files.find((f) => f.file === 'mixed.toml');
  assert.match(role.text, /model = "Deepseek-v4\.1-flash"/);
  assert.ok(!role.text.includes('Claude-Haiku-5.5'));
  assert.ok(!role.text.includes('Gemini-3.5-flash-lite'));

  // An id the current provider list does not contain is omitted, not guessed.
  const staleClaude = custom.renderClaude([agent], { allowed: ['Claude-Available-Only'] })['mixed'];
  assert.equal(staleClaude.model, undefined);
  const staleGemini = custom.splitFrontmatter(custom.renderGemini([agent], { allowed: ['Gemini-Other'] })[0].text).meta;
  assert.equal(staleGemini.model, undefined);
});

test('tiers resolve per channel and never invent an unavailable id', () => {
  const resolved = tiers.resolveTierModels(base, offered);
  assert.equal(resolved.quick.claude, 'Claude-Haiku-5.5');
  assert.equal(resolved.quick.gemini, 'Gemini-3.5-flash-lite');
  assert.equal(resolved.standard.gemini, 'Gemini-4-carbon');
  assert.equal(resolved.standard.claude, 'Claude-Sonnet-5.5');
  assert.equal(resolved.deep.claude, 'Claude-Opus-5.5');
  assert.ok(offered.includes(resolved.quick.codex));

  const retired = tiers.resolveTierModels(base, ['Gemini-3.8-flash', 'Gemini-4-carbon']);
  assert.ok(Object.values(retired.quick).every((id) => id !== 'Gemini-3.8-flash'));
  assert.ok(Object.values(retired.standard).every((id) => id !== 'Gemini-3.8-flash'));

  const withMiniMax = tiers.resolveTierModels(base, [...offered, 'Minimax-m3.1-flash']);
  assert.notEqual(withMiniMax.deep.codex, 'Minimax-m3.1-flash', 'a cheap MiniMax flash is not a deep tier');

  const thirdParty = ['acme-small', 'acme-large'];
  const third = tiers.resolveTierModels({
    model: 'acme-small',
    subagentTiers: { enabled: true, quick: { claude: 'Claude-Gone' }, standard: {}, deep: {} }
  }, thirdParty);
  assert.deepEqual(third.quick, { codex: 'acme-small', claude: '', gemini: '' });
  assert.deepEqual(third.standard.claude, '');
  assert.deepEqual(third.deep.gemini, '');
  for (const tier of ['quick', 'standard', 'deep']) {
    for (const id of Object.values(third[tier])) assert.ok(!id || thirdParty.includes(id), id);
  }
});

test('the built-in tiers are roles, and a user role with the same name wins', () => {
  const agents = custom.allAgents(base, offered);
  assert.deepEqual(agents.map((a) => a.name), ['quick', 'standard', 'deep']);
  assert.equal(agents[0].builtin, true);
  assert.equal(agents[0].access, 'inherit');

  const userQuick = custom.normalizeAgent({ name: 'quick', description: 'mine', prompt: 'p', access: 'readonly' }).agent;
  const merged = custom.mergeTierAgents([userQuick], base, offered);
  assert.equal(merged.filter((a) => a.name === 'quick').length, 1);
  assert.equal(merged.find((a) => a.name === 'quick').description, 'mine');

  assert.deepEqual(custom.mergeTierAgents([], { ...base, subagentTiers: { enabled: false } }, offered), []);
});

test('the prompt only names models from the active channel', () => {
  const claude = promptStore.subagentPrompt({ ...base, model: 'Claude-Opus-5.5' }, offered);
  assert.ok(claude.includes('Claude-Haiku-5.5'));
  assert.ok(!claude.includes('Gemini-3.5-flash-lite'));
  assert.ok(!claude.includes('Deepseek-v4.1-flash'));

  const gemini = promptStore.subagentPrompt({ ...base, model: 'Gemini-4-carbon' }, offered);
  assert.ok(gemini.includes('Gemini-3.5-flash-lite'));
  assert.ok(!gemini.includes('Claude-Haiku-5.5'));

  const disabled = promptStore.subagentPrompt({ ...base, model: 'Claude-Opus-5.5', subagentTiers: { enabled: false } }, offered);
  assert.ok(!disabled.includes('Sub-agent model tiers'));
});

test('settings keep all three channel mappings and the switch', () => {
  const s = settingsMod.updateSettings({
    multiAgent: true,
    subagentTiers: {
      enabled: false,
      quick: { codex: 'a', claude: 'Claude-Haiku-5.5', gemini: 'Gemini-3.5-flash-lite' },
      standard: { codex: 'b', claude: '', gemini: '' },
      deep: { codex: 'c', claude: '', gemini: '' }
    }
  });
  assert.equal(s.subagentTiers.enabled, false);
  assert.deepEqual(s.subagentTiers.quick, {
    codex: 'a', claude: 'Claude-Haiku-5.5', gemini: 'Gemini-3.5-flash-lite'
  });
  assert.equal(s.subagentTiers.standard.codex, 'b');
  assert.equal(s.subagentTiers.deep.codex, 'c');
});

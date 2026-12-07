'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-prompt-contract-'));
process.env.CODEX_AGENT_HOME = home;
const store = require('../src/main/prompt-store.cjs');
const { FAMILIES, instructionsFor } = require('../src/main/model-profiles.cjs');
const runtime = require('../src/main/claude-engine/runtime.cjs');
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok ${name}`); }
  catch (error) { failed++; console.error(`  FAIL ${name}\n${error.stack}`); }
}

try {
  test('every family retains shared safety, skills, office and file protection', () => {
    const base = store.systemPrompt({});
    for (const family of FAMILIES) {
      const prompt = instructionsFor(base, family.id === 'openai' ? 'gpt-test' : `${family.id}-test`, {});
      for (const rule of ['# Safety', '# Skills and live capabilities', '# Office documents',
        'Never print, log, commit or upload secrets', 'never overwrite the user\'s originals']) {
        assert.ok(prompt.includes(rule), `${family.id} dropped ${rule}`);
      }
    }
  });

  test('every execution channel explains autonomous discovery and immediate skill loading', () => {
    const gemini = require('../src/main/gemini-engine/runtime.cjs');
    gemini.writeContext({ multiAgent: false });
    const prompts = [
      ...FAMILIES.map((family) => [
        family.id,
        instructionsFor(store.systemPrompt({}), family.id === 'openai' ? 'gpt-test' : `${family.id}-test`, {})
      ]),
      ['other', instructionsFor(store.systemPrompt({}), 'unknown-model', {})],
      ['claude-native', runtime.basePrompt({ multiAgent: false })],
      ['gemini-native', fs.readFileSync(gemini.PROMPT_FILE, 'utf8')]
    ];
    for (const [channel, prompt] of prompts) {
      assert.ok(prompt.includes('auto-skill-activator'), `${channel}: missing coordinator discovery`);
      assert.ok(prompt.includes('Activation is not the same as loading its body'),
        `${channel}: activating a skill must not substitute for reading it`);
    }
    const native = prompts.at(-1)[1];
    assert.ok(native.includes('`activate_skill`'), 'Gemini must use its native activation tool');
    assert.ok(native.includes('exact path returned by the manager'), 'new skills need a same-turn fallback');
  });

  test('shared user overrides survive every family and layer order is stable', () => {
    for (const model of ['qwen-test', 'deepseek-test', 'glm-test', 'kimi-test', 'hy3', 'mimo-test', 'minimax-test']) {
      const prompt = instructionsFor('SHARED-OVERRIDE', model, { developerInstructions: 'CUSTOM-VOICE', thinkingLang: 'zh' });
      assert.ok(prompt.startsWith('SHARED-OVERRIDE'), model);
      assert.ok(prompt.indexOf('CUSTOM-VOICE') > prompt.indexOf('# Notes for this model'), model);
      assert.ok(prompt.indexOf('# 思考语言') > prompt.indexOf('CUSTOM-VOICE'), model);
    }
  });

  test('materializing the only Claude contract cannot leak it into the Codex catalog', () => {
    store.materialize('claude', FAMILIES);
    assert.ok(store.claudePrompt({}).includes('`bash_background`'));
    const prompt = instructionsFor('SHARED', 'claude-test', {});
    assert.ok(!prompt.includes('`bash_background`'));
    assert.ok(!prompt.includes('no `apply_patch` and no `view_image`'));
    store.reset('claude');
  });

  test('Claude uses native edits and live optional tools, not a Codex-only patch rule', () => {
    const prompt = runtime.basePrompt({ multiAgent: false });
    assert.ok(prompt.includes('CoCode\'s modified OpenCode engine'));
    assert.ok(prompt.includes('live tool list and schemas are authoritative'));
    assert.ok(prompt.includes('When subagents are enabled and `task` is available'));
    assert.ok(!prompt.includes("Edit files with the harness's patch tool"));
  });

  test('disabling shared rules is explicit, not a side effect of a family choice', () => {
    assert.strictEqual(store.systemPrompt({ promptMounts: { system: false } }), '');
    assert.ok(instructionsFor('SHARED', 'qwen-test', {}).startsWith('SHARED'));
    const prompt = instructionsFor('SHARED', 'qwen-test', { promptMounts: { models: { qwen: false, 'qwen.base': false } } });
    assert.ok(prompt.startsWith('SHARED'));
    assert.ok(!prompt.includes('# Notes for this model'));
  });

  test('creation guidance permits skill loading and answers scale to the task', () => {
    const dir = path.join(__dirname, '../src/main/prompts/models');
    const direct = fs.readFileSync(path.join(dir, 'direct.base.md'), 'utf8');
    const gemini = fs.readFileSync(path.join(dir, 'gemini.md'), 'utf8');
    assert.ok(!direct.includes('最终答复不超过 5 行'));
    assert.ok(!gemini.includes('first tool call should produce the deliverable'));
    assert.ok(!gemini.includes('You get five tools'));
    assert.ok(gemini.includes('matching skills'));
  });

  test('legacy settings cannot route Claude through the general engine', () => {
    const main = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');
    const { familyOf } = require('../src/main/model-profiles.cjs');
    const scope = {
      loadSettings: () => ({ model: 'claude-test', claudeNative: false }),
      familyOf,
      claudeRuntime: { supports: (mode) => mode === 'fullAccess' },
      claude: { owns: () => false }
    };
    const load = (name) => {
      const block = new RegExp(`^function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm').exec(main);
      assert.ok(block, name);
      return vm.runInNewContext(`(${block[0]})`, scope);
    };
    assert.strictEqual(load('wantsClaude')({ model: 'claude-test', sandbox: 'danger-full-access' }), true);
    assert.strictEqual(load('wantsClaude')({ model: 'claude-test', sandbox: 'read-only' }), false);
    assert.strictEqual(load('claudeNeedsEngine')('thread/start', { model: 'claude-test' }), true);
    assert.strictEqual(load('claudeNeedsEngine')('thread/start', { model: 'gpt-test' }), false);
  });
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;

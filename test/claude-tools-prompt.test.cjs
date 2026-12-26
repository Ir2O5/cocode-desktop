'use strict';

/*
 * The Claude channel's prompt must describe the tools the model really has.
 *
 * 2026-10-27: the shipped prompt told Claude to call `shell` and `todo` and to
 * use `run_in_background`, while opencode exposed `bash` / `todowrite` and no
 * background mode. With nothing to background a long job on, the model fell
 * back to fixed sleeps: in one Windows test session, 67 of 74 tool minutes were
 * spent waiting and 9 calls hit the timeout.
 *
 * What this checks, without launching opencode:
 *   - every tool in prompt.md's table is a real opencode 1.19.3 builtin or one
 *     of the tools our plugin registers;
 *   - the background-shell plugin registers exactly those tools, and they are
 *     installed by runtime.installCompatPlugin();
 *   - the prompt routes long work to the background tools and forbids fixed sleeps.
 * The live check (a real opencode advertising bash_background to the model and
 * running the cycle) is in the 1.7.3 release notes; it needs the network-free
 * fake-model harness and the opencode binary, so it is not part of this suite.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const COMPAT = path.join(__dirname, '../src/main/claude-engine/compat');
const PROMPT = fs.readFileSync(path.join(COMPAT, 'prompt.md'), 'utf-8');
const BG = fs.readFileSync(path.join(COMPAT, 'background.mjs'), 'utf-8');
const RUNTIME = fs.readFileSync(path.join(__dirname, '../src/main/claude-engine/runtime.cjs'), 'utf-8');

// opencode 1.19.3 builtin tool ids (from its ToolRegistry), as the model sees them.
const OPENCODE_BUILTINS = ['bash', 'read', 'glob', 'grep', 'edit', 'write', 'task', 'webfetch', 'todowrite', 'websearch', 'skill', 'apply_patch', 'question', 'lsp'];

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push(name); console.log(`  FAIL ${name}\n       ${err.message}`); }
}

const tableTools = () => {
  const start = PROMPT.indexOf('# 0. Tool dialect');
  const end = PROMPT.indexOf('\n# 1.', start);
  return [...PROMPT.slice(start, end).matchAll(/^\|[^|]*\|\s*`([a-z_]+)`\s*\|/gm)].map((m) => m[1]);
};
const pluginTools = () => [...BG.matchAll(/^ {4}([a-z_]+): \{\n +description:/gm)].map((m) => m[1]);

test('every tool in the prompt table exists', () => {
  const known = new Set([...OPENCODE_BUILTINS, ...pluginTools()]);
  const missing = tableTools().filter((t) => !known.has(t));
  assert.deepStrictEqual(missing, [], `prompt names tools that do not exist: ${missing.join(', ')}`);
});

test('the prompt never names the old, wrong tool ids', () => {
  for (const wrong of ['shell', 'todo']) {
    assert.ok(!new RegExp('`' + wrong + '`').test(PROMPT), `prompt still says \`${wrong}\``);
  }
  assert.ok(!/`bash`[^\n]*run_in_background\b(?! ; use)/.test(PROMPT.replace('`bash` has no `run_in_background`', '')), 'bash must not be described as having run_in_background');
});

test('the plugin registers the three background tools', () => {
  assert.deepStrictEqual(pluginTools().sort(), ['bash_background', 'bash_kill', 'bash_output']);
  for (const t of pluginTools()) assert.ok(tableTools().includes(t), `${t} missing from the prompt table`);
});

test('runtime installs the background plugin and hands it the sandboxed shell', () => {
  assert.ok(/\['background\.mjs', 'cocode-background\.js'\]/.test(RUNTIME));
  assert.ok(/env\.COCODE_SHELL = config\.shell/.test(RUNTIME));
});

test('background commands keep the fatal-command guard', () => {
  assert.ok(/git\\s\+reset\\s\+--hard/.test(BG) && /FATAL\.some/.test(BG));
});

test('bash_output waits with an upper bound, never unbounded', () => {
  assert.ok(/MAX_WAIT_MS = 10 \* 60 \* 1000/.test(BG));
  assert.ok(/Math\.min\(MAX_WAIT_MS/.test(BG));
});

test('the prompt routes long work to the background and forbids fixed sleeps', () => {
  assert.ok(/goes through `bash_background`/.test(PROMPT));
  assert.ok(/Never wait with a fixed `sleep`/.test(PROMPT));
  assert.match(PROMPT, /Check the same shell id before retrying/);
  assert.ok(/fails or times out twice, stop and change approach/.test(PROMPT));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

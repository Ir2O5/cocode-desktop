'use strict';

/*
 * Prompt contracts for the two high-volume models, DeepSeek and Gemini 3.8 Flash.
 *
 * Gemini: measured runs (2026-11-03, a game localisation in ~/Desktop/VM)
 * claimed "全部完成 / 100%" on partial work, never opened the result, broke the
 * game's audio unnoticed and re-pasted one diagnostic 21 times. The working
 * contract lives in gemini.core.md and must reach BOTH Gemini channels: the
 * codex catalog (family `base`) and the Gemini CLI engine's GEMINI.md, which
 * otherwise loads no CoCode prompt at all.
 *
 * DeepSeek: sentence-level repeat loops above ~370K context and 30-44K
 * character reasoning blocks that drafted code before the first edit.
 *
 * Run: node test/cheap-model-prompts.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-prompts-'));
process.env.CODEX_AGENT_HOME = HOME;

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'src/main/prompts/models');
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');
const { FAMILIES, instructionsFor } = require(path.join(ROOT, 'src/main/model-profiles.cjs'));
const runtime = require(path.join(ROOT, 'src/main/gemini-engine/runtime.cjs'));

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

process.stdout.write('\ngemini contract\n');

const core = read('gemini.core.md');

test('the contract covers what failed: inventory, batches, measured claims, regression, state over chat', () => {
  assert.ok(/\*\*inventory\*\*/.test(core), 'inventory as the denominator');
  assert.ok(/Keep the original/.test(core), 'backup before modifying');
  assert.ok(/script file in the workspace/.test(core) && /re-paste the same `python -c`/.test(core), 'no re-pasted diagnostics');
  assert.ok(/done X \/ Y, remaining Z/.test(core), 'partial work reported with numbers');
  assert.ok(/全部, 所有, 100%, 彻底, 完美/.test(core) && /抽查了 N 处/.test(core), 'superlatives need a full-scope check');
  assert.ok(/launch it and look/.test(core) && /`ocr`/.test(core), 'look at the result');
  assert.ok(/\*\*Regression check\.\*\*/.test(core));
  assert.ok(/\*\*State over chat\.\*\*/.test(core) && /never resend the previous success report/.test(core));
  assert.ok(/Thinking is for decisions/.test(core));
});

test('the persona is kept: tone never replaces evidence, but it is not banned', () => {
  assert.ok(/persona and tone stay exactly as they asked/.test(core));
});

test('the codex channel loads the contract before the Gemini tool notes', () => {
  const gemini = FAMILIES.find((f) => f.id === 'gemini');
  assert.strictEqual(gemini.base, 'gemini.core.md');
  assert.ok(/never render an SVG preview with `qlmanage`/.test(core), 'SVG previews must not use qlmanage');
  const p = instructionsFor('SHARED', 'gemini-3.8-flash', {});
  const at = p.indexOf('# Working contract for this model');
  assert.ok(at > 0 && at < p.indexOf('# Notes for this model'), 'contract, then notes');
  assert.ok(!instructionsFor('SHARED', 'deepseek-v4.1-flash', {}).includes('# Working contract for this model'), 'Gemini only');
});

test('the Gemini CLI engine writes the same contract into its GEMINI.md', () => {
  runtime.writeContext({ developerInstructions: 'PERSONA-MARKER' });
  const text = fs.readFileSync(runtime.PROMPT_FILE, 'utf8');
  assert.ok(text.includes('# Working contract for this model'));
  assert.ok(text.includes('**State over chat.**'));
  assert.ok(text.includes('Never make a check pass by gaming it'), 'the anti-gaming rule survives');
  assert.ok(text.includes('**A proxy is not proof.**') && text.includes('**Never swap in a fake silently.**'), 'the honest-reporting rules survive');
  assert.ok(text.includes('prlctl exec <vm> --current-user'), 'the VM session note survives');
  assert.ok(text.includes('websearch'), 'web rules survive');
  assert.ok(text.indexOf('# Working contract') < text.indexOf('PERSONA-MARKER'), 'user instructions stay after the contract');
});

test('switching the gemini.base mount off removes the contract from both channels', () => {
  const settings = { promptMounts: { models: { 'gemini.base': false } } };
  assert.ok(!instructionsFor('SHARED', 'gemini-3.8-flash', settings).includes('# Working contract'));
  runtime.writeContext(settings);
  assert.ok(!fs.readFileSync(runtime.PROMPT_FILE, 'utf8').includes('# Working contract'));
});

test('gemini.md keeps only the codex tool surface (no duplicated contract)', () => {
  const notes = read('gemini.md');
  assert.ok(!/## Completion contract/.test(notes) && !/## Errors and persistence/.test(notes));
  assert.ok(/Process exited with code N/.test(notes), 'exit status check');
});

process.stdout.write('\ndeepseek\n');

const ds = read('deepseek.md');

test('DeepSeek is told the loop it fell into and what to do instead', () => {
  assert.ok(/### 5\. No Repetition/.test(ds));
  assert.ok(/Saying is not doing/.test(ds));
  assert.ok(/Persona fillers .* do not make a sentence new/.test(ds));
  assert.ok(/wait with `bgjob output ID --until-exit` or `--wait-for`, never with text/.test(ds), 'waits with a tool, not with text');
});

test('DeepSeek thinks to decide, not to draft, and checks exit codes once', () => {
  assert.ok(/### 6\. Think to decide, not to draft/.test(ds));
  assert.strictEqual(ds.match(/Process exited with code N/g).length, 1, 'stated once, not duplicated');
  assert.strictEqual(ds.match(/^### 5\./gm).length, 1, 'no duplicated section');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
fs.rmSync(HOME, { recursive: true, force: true });
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

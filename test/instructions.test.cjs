'use strict';

/*
 * The user's standing instructions must reach every conversation, on every
 * engine, ahead of the app's own tone defaults.
 *
 * Run: node test/instructions.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { userInstructionBlock, cleanInstructions } = require(path.join(ROOT, 'src/main/user-instructions.cjs'));
const { instructionsFor } = require(path.join(ROOT, 'src/main/model-profiles.cjs'));
const { promptSignature } = require(path.join(ROOT, 'src/main/model-catalog.cjs'));
const CLAUDE = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/index.cjs'), 'utf-8');
const APP = require('./renderer-source.cjs').appSource();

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

process.stdout.write('\ninstructions: block\n');

test('no instructions means no block, byte-identical prompt', () => {
  assert.strictEqual(userInstructionBlock(''), '');
  assert.strictEqual(userInstructionBlock('   \n '), '');
});

test('the block states that it outranks tone defaults', () => {
  const block = userInstructionBlock('叫我基米酱，说话活泼一点');
  assert.ok(/outrank every default about tone, style, persona/.test(block), 'precedence must be explicit');
  assert.ok(/<user_instructions>[\s\S]*叫我基米酱[\s\S]*<\/user_instructions>/.test(block), 'the text is carried verbatim');
});

test('only legal/safety and correctness may override it', () => {
  const block = userInstructionBlock('x');
  assert.ok(/legal or safety risk/.test(block));
  assert.ok(/inventing data, faking a citation, ignoring an error/.test(block));
});

test('a project file cannot overrule a persona', () => {
  assert.ok(/never\s+override this block on voice or persona/.test(userInstructionBlock('x')));
});

test('an absurdly long instruction is cut, not rejected', () => {
  const block = cleanInstructions('a'.repeat(20000));
  assert.ok(block.length < 9000, 'truncated');
  assert.ok(block.endsWith('[truncated]'));
});

process.stdout.write('\ninstructions: prompt assembly\n');

test('custom instructions land in the system prompt of every model', () => {
  const prompt = instructionsFor('BASE', 'gpt-5.5', { developerInstructions: '叫我基米酱' });
  assert.ok(prompt.includes('叫我基米酱'), 'must be present');
  assert.ok(prompt.indexOf('BASE') < prompt.indexOf('叫我基米酱'), 'after the base prompt');
});

test('the reasoning-language directive stays last', () => {
  const prompt = instructionsFor('BASE', 'deepseek-v4.1-flash', { developerInstructions: '叫我基米酱', thinkingLang: 'zh' });
  assert.ok(prompt.indexOf('叫我基米酱') < prompt.indexOf('# 思考语言'), 'language rule closes the prompt');
});

test('editing them invalidates the catalog cache', () => {
  const a = promptSignature({ developerInstructions: 'one' });
  const b = promptSignature({ developerInstructions: 'two' });
  assert.notStrictEqual(a, b, 'otherwise the change needs a manual restart');
});

test('they are not sent twice through developerInstructions', () => {
  const line = APP.split('\n').find((l) => l.includes('developerInstructions:'));
  assert.ok(line, 'thread/start still sends per-thread context');
  assert.ok(!line.includes('S.settings.developerInstructions'), 'the catalog owns that text now');
});

test('the modified OpenCode engine carries them', () => {
  assert.ok(/userInstructionBlock\(s\.developerInstructions\)/.test(CLAUDE), 'opencode path');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

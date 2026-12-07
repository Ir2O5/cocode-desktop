'use strict';

/*
 * The Claude engine's per-turn exploration budget.
 *
 * Regression: haiku spent 8.5 minutes and 85 model requests reading and
 * searching without producing anything; the turn looked healthy in the UI and
 * only failed much later. The budget must nudge once, then stop a turn that
 * keeps exploring, while never penalising real output.
 *
 * Run: node test/claude-tool-budget.test.cjs
 */

const assert = require('assert');
const path = require('path');

const { ToolBudget, classify, describe, DEFAULTS } = require(path.join(__dirname, '..', 'src/main/claude-engine/tool-budget.cjs'));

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

const read = (file) => ({ kind: 'read', title: 'read', input: { filePath: file } });
const search = (query) => ({ kind: 'search', title: 'websearch', input: { query } });
const write = () => ({ kind: 'edit', title: 'edit', input: { filePath: 'out.md' } });
const task = (type) => ({ kind: 'task', title: 'task', input: { subagent_type: type, description: 'survey' } });

process.stdout.write('\nclaude-tool-budget: classification\n');

test('reads, searches and inspection commands are exploration', () => {
  assert.strictEqual(classify(read('a.md')), 'explore');
  assert.strictEqual(classify(search('apa student paper')), 'explore');
  assert.strictEqual(classify({ kind: 'execute', input: { command: 'ls -la' } }), 'explore');
  assert.strictEqual(classify({ kind: 'execute', input: { command: 'cd x && grep -n foo y' } }), 'explore');
});

test('edits, writes and real commands are output', () => {
  assert.strictEqual(classify(write()), 'produce');
  assert.strictEqual(classify({ kind: 'execute', input: { command: 'npm test' } }), 'produce');
  assert.strictEqual(classify({ kind: 'execute', input: { command: 'node build.js' } }), 'produce');
});

test('explore and plan subagents are exploration, not output', () => {
  assert.strictEqual(classify(task('explore')), 'explore');
  assert.strictEqual(classify(task('plan')), 'explore');
  assert.strictEqual(classify(task('general')), 'produce');
  // An unknown/absent type must not secretly count as progress.
  assert.strictEqual(classify(task('')), 'other');
});

process.stdout.write('\nclaude-tool-budget: nudge then stop\n');

test('23 exploration calls are allowed, the 24th asks the model to stop exploring', () => {
  const b = new ToolBudget();
  for (let i = 0; i < 23; i++) assert.strictEqual(b.note(read(`f${i}.md`)).action, 'ok');
  const v = b.note(read('f23.md'));
  assert.strictEqual(v.action, 'steer');
  assert.strictEqual(v.reason, 'explore');
  assert.strictEqual(v.count, 24);
});

test('twelve more exploration calls after the nudge stop the turn', () => {
  const b = new ToolBudget();
  for (let i = 0; i < 24; i++) b.note(read(`f${i}.md`));
  for (let i = 0; i < 11; i++) assert.strictEqual(b.note(read(`g${i}.md`)).action, 'ok');
  const v = b.note(read('g11.md'));
  assert.strictEqual(v.action, 'stop');
  assert.strictEqual(v.reason, 'explore_after_nudge');
});

test('producing a file resets the streak', () => {
  const b = new ToolBudget();
  for (let i = 0; i < 20; i++) b.note(read(`f${i}.md`));
  assert.strictEqual(b.note(write()).action, 'ok');
  for (let i = 0; i < 20; i++) assert.strictEqual(b.note(read(`g${i}.md`)).action, 'ok');
});

test('an explore subagent does not reset the exploration streak', () => {
  const b = new ToolBudget();
  for (let i = 0; i < 20; i++) b.note(read(`f${i}.md`));
  assert.strictEqual(b.note(task('explore')).action, 'ok');
  assert.strictEqual(b.streak, 21);
  assert.strictEqual(b.note(task('plan')).action, 'ok');
  assert.strictEqual(b.streak, 22);
  // A general-purpose subagent does real implementation work.
  assert.strictEqual(b.note(task('general')).action, 'ok');
  assert.strictEqual(b.streak, 0);
});

test('the same file read twice in a short window triggers the nudge early', () => {
  const b = new ToolBudget();
  assert.strictEqual(b.note(read('notes.md')).action, 'ok');
  const v = b.note(read('notes.md'));
  assert.strictEqual(v.action, 'steer');
  assert.strictEqual(v.reason, 'repeat');
});

test('different files do not look like a repeat', () => {
  const b = new ToolBudget();
  assert.strictEqual(b.note(read('a.md')).action, 'ok');
  assert.strictEqual(b.note(read('b.md')).action, 'ok');
  assert.strictEqual(b.note(search('one')).action, 'ok');
  assert.strictEqual(b.note(search('two')).action, 'ok');
});

test('chunked reads of the same file at different lines/offsets do not look like a repeat', () => {
  const { PROFILES } = require('../src/main/tool-budget.cjs');
  const b = new ToolBudget(PROFILES.gemini);
  for (const line of [1, 200, 400, 600, 800]) {
    assert.strictEqual(b.note({ kind: 'read', title: 'service.py', input: { path: 'service.py', line } }).action, 'ok');
  }
  const c = new ToolBudget(PROFILES.claude);
  assert.strictEqual(c.note({ kind: 'read', title: 'read', input: { file_path: 'big.js', offset: 1, limit: 200 } }).action, 'ok');
  assert.strictEqual(c.note({ kind: 'read', title: 'read', input: { file_path: 'big.js', offset: 201, limit: 200 } }).action, 'ok');
  // Reading the exact same range twice still triggers repeat for Claude.
  assert.strictEqual(c.note({ kind: 'read', title: 'read', input: { file_path: 'big.js', offset: 201, limit: 200 } }).action, 'steer');
});

test('a productive step resets the nudge flag so the next exploration phase gets a full budget', () => {
  const { PROFILES } = require('../src/main/tool-budget.cjs');
  const b = new ToolBudget(PROFILES.gemini);
  // Trigger a repeat steer early.
  assert.strictEqual(b.note(read('same.py')).action, 'ok');
  assert.strictEqual(b.note(read('same.py')).action, 'ok');
  assert.strictEqual(b.note(read('same.py')).action, 'steer');
  // Real work (edit or non-inspection command) resets the streak and nudge flag.
  assert.strictEqual(b.note(write()).action, 'ok');
  // Regression (FB-1124-7629A0): 16 distinct reads after produce must not silently stop the turn.
  for (let i = 0; i < 31; i++) {
    assert.strictEqual(b.note(read(`next_${i}.py`)).action, 'ok', `read ${i} should be allowed`);
  }
  const second = b.note(read('next_31.py'));
  assert.strictEqual(second.action, 'steer');
  assert.strictEqual(second.reason, 'explore');
});

test('a long turn that keeps producing is never stopped by its call count', () => {
  const { PROFILES } = require('../src/main/tool-budget.cjs');
  for (const limits of [undefined, PROFILES.claude, PROFILES.codex, PROFILES.gemini]) {
    const b = new ToolBudget(limits);
    for (let i = 0; i < 2000; i++) {
      assert.strictEqual(b.note(i % 3 ? write() : read(`f${i}.md`)).action, 'ok', `call ${i}`);
    }
  }
});

test('non-exploration calls neither reset nor extend the streak', () => {
  const b = new ToolBudget();
  for (let i = 0; i < 10; i++) b.note(read(`f${i}.md`));
  assert.strictEqual(b.note({ kind: 'other', title: 'cua_driver_screenshot', input: {} }).action, 'ok');
  for (let i = 0; i < 13; i++) assert.strictEqual(b.note(read(`g${i}.md`)).action, 'ok');
  assert.strictEqual(b.note(read('g13.md')).action, 'steer');
});

process.stdout.write('\nclaude-tool-budget: stop diagnostics\n');

test('calls are described by the file, pattern or command they used', () => {
  assert.strictEqual(describe({ kind: 'read', input: { filePath: '/repo/src/main/app.js' } }), 'read …/main/app.js');
  assert.strictEqual(describe({ kind: 'search', input: { pattern: 'TODO', path: 'src' } }), 'search "TODO" in src');
  assert.strictEqual(describe({ kind: 'execute', input: { command: 'ls -la' } }), 'execute ls -la');
  assert.ok(describe({ kind: 'execute', input: { command: 'x'.repeat(200) } }).length <= 70, 'long commands are clipped');
});

test('the last calls are kept for the stop message, repeats folded', () => {
  const b = new ToolBudget();
  for (let i = 0; i < 10; i++) b.note(read(`f${i}.md`));
  b.note(read('same.md'));
  b.note(read('same.md'));
  const recent = b.recentCalls();
  assert.ok(recent.length <= DEFAULTS.recentWindow);
  assert.strictEqual(recent[recent.length - 1], 'read same.md ×2');
  assert.ok(!recent.some((r) => r.includes('f0.md')), 'older calls fall out of the window');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

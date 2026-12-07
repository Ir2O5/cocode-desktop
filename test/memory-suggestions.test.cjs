'use strict';

/*
 * Memory-card decisions.
 *
 * "不用" used to be a DOM-only removal, so reopening the thread rebuilt the
 * card from the message text and asked the same question again. These tests
 * pin the durable record: a decision is normalised, survives a restart, and
 * does not depend on MEMORY.md still containing the accepted line.
 *
 * Run: node test/memory-suggestions.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  appendMemory,
  hasMemory,
  markSuggestion,
  suggestionStatus,
  suggestionStatuses
} = require('../src/main/memory.cjs');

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

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-memory-'));
}

const NOTE = 'DeepSeek-v4.1-flash 在约 38 万 token 以上的长上下文中会出现整句轮换式复读。';

process.stdout.write('\nmemory suggestions: decisions\n');

test('a fresh suggestion is new', () => {
  assert.strictEqual(suggestionStatus(tempHome(), NOTE), 'new');
});

test('dismissing is persisted, not just hidden for one render', () => {
  const home = tempHome();
  assert.strictEqual(markSuggestion(home, NOTE, 'dismissed'), true);
  assert.strictEqual(suggestionStatus(home, NOTE), 'dismissed');
  // A new read of the same file, i.e. what reopening a thread does.
  const state = JSON.parse(fs.readFileSync(path.join(home, '.memory-suggestions.json'), 'utf-8'));
  assert.strictEqual(Object.keys(state.entries).length, 1);
});

test('accepting is persisted too', () => {
  const home = tempHome();
  assert.strictEqual(markSuggestion(home, NOTE, 'accepted'), true);
  assert.strictEqual(suggestionStatus(home, NOTE), 'accepted');
});

test('line wrapping and list markers do not create a second card', () => {
  const home = tempHome();
  markSuggestion(home, NOTE, 'dismissed');
  assert.strictEqual(suggestionStatus(home, `- ${NOTE}`), 'dismissed');
  assert.strictEqual(suggestionStatus(home, `  ${NOTE.replace('，', '，\n')}  `), 'dismissed');
  assert.strictEqual(suggestionStatuses(home, [NOTE, 'another note']).join(','), 'dismissed,new');
});

test('a decision can be changed (last answer wins)', () => {
  const home = tempHome();
  markSuggestion(home, NOTE, 'dismissed');
  markSuggestion(home, NOTE, 'accepted');
  assert.strictEqual(suggestionStatus(home, NOTE), 'accepted');
});

test('an invalid action is rejected instead of corrupting the file', () => {
  const home = tempHome();
  assert.strictEqual(markSuggestion(home, NOTE, 'maybe'), false);
  assert.strictEqual(suggestionStatus(home, NOTE), 'new');
});

process.stdout.write('\nmemory suggestions: MEMORY.md fallback\n');

test('a note already in MEMORY.md counts as accepted', () => {
  const home = tempHome();
  assert.strictEqual(appendMemory(home, 'prefers concise answers', { date: '2026-11-04' }), true);
  assert.strictEqual(hasMemory(home, 'prefers concise answers'), true);
  assert.strictEqual(suggestionStatus(home, 'prefers concise answers'), 'accepted');
});

test('an accepted card stays settled after the memory line is gone', () => {
  const home = tempHome();
  appendMemory(home, 'prefers concise answers', { date: '2026-11-04' });
  markSuggestion(home, 'prefers concise answers', 'accepted');
  fs.unlinkSync(path.join(home, 'MEMORY.md'));
  assert.strictEqual(hasMemory(home, 'prefers concise answers'), false);
  assert.strictEqual(suggestionStatus(home, 'prefers concise answers'), 'accepted');
});

process.stdout.write('\nmemory suggestions: storage\n');

test('the state file is private and valid JSON', () => {
  const home = tempHome();
  markSuggestion(home, NOTE, 'dismissed');
  const file = path.join(home, '.memory-suggestions.json');
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf-8')).version, 1);
});

test('old decisions are capped so the file cannot grow forever', () => {
  const home = tempHome();
  for (let i = 0; i < 505; i += 1) markSuggestion(home, `note ${i}`, 'dismissed');
  const state = JSON.parse(fs.readFileSync(path.join(home, '.memory-suggestions.json'), 'utf-8'));
  assert.strictEqual(Object.keys(state.entries).length, 500);
  assert.strictEqual(suggestionStatus(home, 'note 504'), 'dismissed');
  assert.strictEqual(suggestionStatus(home, 'note 0'), 'new');
});

test('a corrupt state file fails open to new cards instead of throwing', () => {
  const home = tempHome();
  fs.writeFileSync(path.join(home, '.memory-suggestions.json'), '{not json');
  assert.strictEqual(suggestionStatus(home, NOTE), 'new');
  assert.strictEqual(markSuggestion(home, NOTE, 'dismissed'), true);
  assert.strictEqual(suggestionStatus(home, NOTE), 'dismissed');
});

if (failures.length) {
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
  process.exit(1);
}
process.stdout.write(`\n${passed} passed\n`);

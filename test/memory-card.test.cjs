'use strict';

/*
 * Memory card rendering, kept at source level like the other renderer tests.
 *
 * The card is rebuilt from the message text every time a thread is opened. The
 * decision therefore has to be part of the synchronous render path: building a
 * live card and settling it later let morph() replace it with the unsettled
 * twin on the next update, and "不用" only removed the node.
 *
 * Run: node test/memory-card.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const THREAD = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'thread.js'), 'utf-8');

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

function body(name) {
  const at = THREAD.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name} missing`);
  const lineStart = THREAD.lastIndexOf('\n', at) + 1;
  const indent = /^\s*/.exec(THREAD.slice(lineStart, at))[0];
  const end = THREAD.indexOf(`\n${indent}}`, at);
  assert.ok(end > at, `${name} body not found`);
  return THREAD.slice(at, end);
}

process.stdout.write('\nmemory card: render state\n');

test('a dismissed card is never appended', () => {
  const fn = body('appendMemoryCard');
  assert.ok(/memoryStatus\.get\(cardKey\(suggest, project\)\)/.test(fn), 'reads the decision in this project');
  assert.ok(/known === 'dismissed'/.test(fn), 'dismissed branch');
  assert.ok(fn.indexOf("known === 'dismissed'") < fn.indexOf('appendChild'), 'dismissed returns before any child is added');
});

test('an accepted card is built settled instead of being fixed asynchronously', () => {
  const fn = body('memoryCard');
  assert.ok(/function memoryCard\(suggest, status, project, replaces\)/.test(fn), 'takes a status, scope and optional replacement');
  assert.ok(/status === 'accepted'/.test(fn) && /settleCard\(card, true\)/.test(fn), 'settles at construction');
  assert.ok(!/memory\.check/.test(fn), 'no post-render check that morph can undo');
});

test('status is cached and in-flight requests are shared', () => {
  const fn = body('memoryStatusOf');
  assert.ok(/memoryStatus\.has\(key\)/.test(fn) && fn.includes('cardKey(suggest, project)'), 'scoped cache hit');
  assert.ok(/memoryStatusPending\.get\(key\)/.test(fn), 'shared request');
  assert.ok(/api\.status\(\[suggest\], project\)/.test(fn), 'uses the scoped persisted status API');
});

test('the render path uses the state-aware append', () => {
  assert.ok(/appendMemoryCard\(node, parsed\.suggest, parsed\.replaces\)/.test(THREAD), 'agentMessage uses appendMemoryCard');
  assert.ok(!/node\.appendChild\(memoryCard\(parsed\.suggest\)\)/.test(THREAD), 'old direct append removed');
});

process.stdout.write('\nmemory card: tag parsing\n');

function splitter() {
  const from = THREAD.indexOf('const MEMORY_TAG');
  assert.ok(from >= 0, 'tag definitions missing');
  const at = THREAD.indexOf('function splitMemorySuggest(', from);
  assert.ok(at >= from, 'splitMemorySuggest must follow the tag definitions');
  const close = '\n  }';
  const end = THREAD.indexOf(close, at);
  assert.ok(end > at, 'splitMemorySuggest body not found');
  return new Function(`${THREAD.slice(from, end + close.length)}; return splitMemorySuggest;`)();
}

test('a translated Chinese tag becomes a card instead of leaking into the reply', () => {
  const note = '用户要求 CoCode 性能优化不能以牺牲动画体验为代价，必须保留现有动画效果、流畅度和交互节奏。';
  const parsed = splitter()(`正文\n\n<记忆>${note}</记忆>`);
  assert.equal(parsed.suggest, note);
  assert.equal(parsed.replaces, '');
  assert.equal(parsed.text, '正文');
});

test('the canonical tag keeps working next to the Chinese one', () => {
  const parsed = splitter()('前文 <memory-suggest replaces="abc123">记住这件事</memory-suggest> 后文');
  assert.equal(parsed.suggest, '记住这件事');
  assert.equal(parsed.replaces, 'abc123');
  assert.equal(parsed.text, '前文  后文');
});

test('an unfinished Chinese tag never shows up in the streaming body', () => {
  const parsed = splitter()('正文\n<记忆>正在写的一条记忆');
  assert.equal(parsed.suggest, '');
  assert.equal(parsed.text, '正文\n正在写的一条记忆');
});

test('a stray space inside the tag still yields the card instead of raw text', () => {
  const parsed = splitter()('正文\n\n< memory-suggest>记住我喜欢简洁的回答</memory-suggest>');
  assert.equal(parsed.suggest, '记住我喜欢简洁的回答');
  assert.equal(parsed.replaces, '');
  assert.equal(parsed.text, '正文');
});

test('underscore and padded closing spellings are recognised too', () => {
  const parsed = splitter()('<memory_suggest>记住这件事</memory_suggest >');
  assert.equal(parsed.suggest, '记住这件事');
  assert.equal(parsed.text, '');
});

test('an empty tag is removed entirely rather than leaking into the prose', () => {
  const parsed = splitter()('正文\n\n< memory-suggest> </memory-suggest>');
  assert.equal(parsed.suggest, '');
  assert.equal(parsed.text, '正文');
});

test('plain prose mentioning memory stays untouched', () => {
  const text = '这条记忆不需要尖括号。';
  assert.deepEqual(splitter()(text), { text, suggest: '', replaces: '' });
});

process.stdout.write('\nmemory card: user actions\n');

test('“不用” persists the dismissal before hiding the card', () => {
  assert.ok(/api\.dismiss\(text\)/.test(THREAD), 'calls the main process');
  assert.ok(/memoryStatus\.set\(cardKey\(text, [^\n]+, 'dismissed'\)/.test(THREAD), 'updates the scoped render cache');
  assert.ok(!/if \(card\) card\.remove\(\);/.test(THREAD), 'DOM-only removal is gone');
});

test('“记住” records the accepted state for future renders', () => {
  assert.ok(/memoryStatus\.set\(cardKey\(text, project\), 'accepted'\)/.test(THREAD), 'updates the scoped render cache');
  assert.ok(/result === 'failed'/.test(THREAD), 'a failed write keeps the buttons');
});

if (failures.length) {
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
  process.exit(1);
}
process.stdout.write(`\n${passed} passed\n`);

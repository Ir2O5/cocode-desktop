'use strict';

/*
 * The "ask the user" card.
 *
 * codex ships `request_user_input` and the app already answers
 * `item/tool/requestUserInput` (see RENDERER_SERVER_REQUESTS in main.cjs), but
 * the card only offered radio buttons and the DeepSeek prompt never mentioned
 * the tool — so a model with a real question listed options in prose instead.
 * These checks keep the three pieces wired together.
 *
 * Run: node test/user-input.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

const thread = read('src/renderer/thread.js');
const app = read('src/renderer/app.js');
const css = read('src/renderer/style.css');
const i18n = read('src/renderer/i18n-en.js');
const prompt = read('src/main/prompts/models/deepseek.md');
const main = read('src/main.cjs');

test('the renderer still answers requestUserInput', () => {
  assert.ok(main.includes("'item/tool/requestUserInput'"), 'not in the server-request allowlist');
  assert.ok(thread.includes("req.method === 'item/tool/requestUserInput'"), 'no dispatch in thread.js');
  assert.ok(thread.includes('function userInputCard('), 'card builder missing');
});

test('multi-select renders checkboxes, single-select stays radio', () => {
  assert.ok(/multi-?select/i.test(thread), 'no multi-select detection');
  assert.ok(thread.includes("type: multi ? 'checkbox' : 'radio'"), 'type is not switched');
  // The hint must not repeat wording the card already carries.
  assert.ok(thread.includes('multi && !textMulti'), 'hint is not suppressed when the wording says 多选');
});

test('the first option is marked as the recommendation', () => {
  assert.ok(thread.includes('ask-badge'), 'no badge element');
  assert.ok(thread.includes("tr('推荐')"), 'badge text missing');
  // A model that writes "（推荐）" into the label must not show it twice.
  assert.ok(/推荐\|recommended/.test(thread), 'label marker is not stripped');
});

test('the answer keeps every checked option plus free text', () => {
  assert.ok(thread.includes('picked.concat([typed])'), 'free text drops the checked options');
});

test('free text is a selectable answer, not a bare input', () => {
  assert.ok(thread.includes("ask-opt-other"), 'other row has no indicator row');
  assert.ok(thread.includes('onfocus: ({ currentTarget })'), 'focusing the box does not select it');
  assert.ok(thread.includes("type: multi ? 'checkbox' : 'radio'"), 'other is not wired into the same group');
});

test('free text grows with its content', () => {
  assert.ok(thread.includes('autosizeTextarea'), 'no auto-grow helper');
  assert.ok(thread.includes("textarea.text-input.ask-other"), 'still a single-line input');
  assert.ok(css.includes('textarea.ask-other'), 'missing textarea rule');
});

test('the answered card keeps what the user picked', () => {
  assert.ok(thread.includes('answeredCard'), 'no answered card');
  assert.ok(app.includes("view.answered.set(requestId"), 'answers are dropped after submit');
  assert.ok(css.includes('.ask-answer'), 'missing answer chip rule');
});

test('the card is its own component, not an approval card', () => {
  assert.ok(thread.includes("h('div.ask-card', { 'data-key': `approval-${requestId}` })"), 'card container is not keyed by request');
  assert.ok(thread.includes('ask-opt'), 'option rows missing');
  assert.ok(thread.includes('ask-mark'), 'custom indicator missing');
  assert.ok(css.includes('.ask-card'), 'missing .ask-card rule');
  assert.ok(css.includes('.ask-opt:has(input:checked)'), 'selected row is not highlighted');
});

test('badge and hint are styled and translated', () => {
  assert.ok(css.includes('.ask-badge'), 'missing .ask-badge rule');
  assert.ok(css.includes('.ask-hint'), 'missing .ask-hint rule');
  assert.ok(i18n.includes('"推荐": "Recommended"'), 'missing translation');
  assert.ok(i18n.includes('"可多选"'), 'missing translation');
});

test('the DeepSeek prompt tells the model the tool exists', () => {
  assert.ok(prompt.includes('request_user_input'), 'tool not mentioned');
  assert.ok(prompt.includes('多选'), 'multi-select convention not documented');
  assert.ok(prompt.includes('推荐'), 'recommendation convention not documented');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

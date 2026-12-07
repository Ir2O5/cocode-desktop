'use strict';

/*
 * One-time hint on the model picker. Behaviour was checked in a real window; this
 * pins the parts that must not drift: it is shipped, shown once, never blocks the
 * picker, waits for the main screen and is translated.
 *
 * Run: node test/model-tip.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const R = path.join(__dirname, '..', 'src', 'renderer');
const TIP = fs.readFileSync(path.join(R, 'model-tip.js'), 'utf-8');
const HTML = fs.readFileSync(path.join(R, 'index.html'), 'utf-8');
const CSS = fs.readFileSync(path.join(R, 'style.css'), 'utf-8');
const I18N = fs.readFileSync(path.join(R, 'i18n-en.js'), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
  }
}

console.log('model tip');

test('the script is loaded by the page, before the app', () => {
  const tip = HTML.indexOf('src="model-tip.js"');
  assert.ok(tip > -1);
  assert.ok(tip < HTML.indexOf('src="app.js"'));
});

test('it is remembered, so it only ever shows once', () => {
  assert.ok(/localStorage\.setItem\(KEY, '1'\)/.test(TIP));
  assert.ok(/if \(tip \|\| seen\(\)\) return/.test(TIP));
});

test('opening the picker counts as the answer without swallowing the click', () => {
  assert.ok(/btn\.addEventListener\('click', dismiss, true\)/.test(TIP));
  assert.ok(!/stopPropagation|preventDefault/.test(TIP));
});

test('it waits for the main screen instead of covering a wizard or the settings', () => {
  for (const id of ['onboarding', 'profile-wizard', 'settings']) assert.ok(TIP.includes(`'${id}'`), id);
  assert.ok(/dialog-overlay/.test(TIP));
});

test('Esc, a button and a timeout all close it', () => {
  assert.ok(/e\.key === 'Escape'/.test(TIP));
  assert.ok(/model-tip-close/.test(TIP));
  assert.ok(/setTimeout\(dismiss, AUTO_HIDE_MS\)/.test(TIP));
});

test('it points at the picker button and has styles', () => {
  assert.ok(/getElementById\('btn-model'\)/.test(TIP));
  assert.ok(/\.model-tip\s*\{/.test(CSS) && /\.model-tip::after/.test(CSS));
});

test('every string has an English translation', () => {
  for (const s of ['知道了', '在这里切换 AI 模型', '也可以调整思考强度：想要更快选低一点，更深入选高一点。']) {
    assert.ok(I18N.includes(`"${s}"`), s);
    assert.ok(TIP.includes(s), s);
  }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

'use strict';

/*
 * One-time hint on the permission pill below the composer. Pins what must not
 * drift: shipped once, anchored to the pill, waits for the earlier tips, names
 * Settings › Security for network access (screen control now lives on its own
 * pill under 完全访问), and never blocks the menu click.
 *
 * Run: node test/permission-tip.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const R = path.join(__dirname, '..', 'src', 'renderer');
const TIP = fs.readFileSync(path.join(R, 'permission-tip.js'), 'utf-8');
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

console.log('permission tip');

test('the script is loaded after the earlier tips and before the app', () => {
  const project = HTML.indexOf('src="project-tip.js"');
  const permission = HTML.indexOf('src="permission-tip.js"');
  assert.ok(project > -1 && permission > project);
  assert.ok(permission < HTML.indexOf('src="app.js"'));
});

test('it is remembered, so it only ever shows once', () => {
  assert.ok(/localStorage\.setItem\(KEY, '1'\)/.test(TIP));
  assert.ok(/if \(tip \|\| seen\(\)/.test(TIP));
});

test('it waits for the model and project tips instead of stacking', () => {
  assert.ok(/!window\.ModelTip \|\| !window\.ModelTip\.seen\(\)/.test(TIP));
  assert.ok(/!window\.ProjectTip \|\| !window\.ProjectTip\.seen\(\)/.test(TIP));
});

test('it points at the permission pill in the composer', () => {
  assert.ok(/getElementById\('btn-permission'\)/.test(TIP));
  assert.ok(/getElementById\('composer'\)/.test(TIP));
  assert.match(TIP, /place\(\)/);
  assert.ok(/const pillCenter = p\.left \+ p\.width \/ 2/.test(TIP), 'place() must anchor to the pill, not the composer centre');
  assert.ok(/tip\.style\.setProperty\('--tip-arrow-right'/.test(TIP), 'place() must aim the arrow at the pill');
});

test('opening the menu counts as the answer without swallowing the click', () => {
  assert.ok(/btn\.addEventListener\('click', dismiss, true\)/.test(TIP));
  assert.ok(!/stopPropagation|preventDefault/.test(TIP));
});

test('Esc, the close button and a timeout all close it', () => {
  assert.ok(/e\.key === 'Escape'/.test(TIP));
  assert.ok(/model-tip-close/.test(TIP));
  assert.ok(/setTimeout\(dismiss, AUTO_HIDE_MS\)/.test(TIP));
});

test('the copy explains the feature and only names network access in Settings', () => {
  for (const s of [
    '在这里管理对话权限',
    '选择只读、默认或完全访问；它决定智能体能改哪些文件、能否运行命令。联网在「设置 › 安全」里单独设置。'
  ]) {
    assert.ok(TIP.includes(s), s);
    assert.ok(I18N.includes(`"${s}"`), s);
  }
  assert.ok(TIP.includes('设置 › 安全'));
  assert.ok(!TIP.includes('屏幕操作'), 'screen control has its own pill and is no longer described here');
  assert.ok(!TIP.includes('设置 › 通用'), 'the hint must not point at the screen control settings page');
});

test('it has a wider bubble style', () => {
  assert.ok(/\.permission-tip\s*\{[^}]*width:\s*320px/.test(CSS));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

'use strict';

/*
 * Closing the window must not stop the task or silence completion alerts, and
 * the notification settings must expose the foreground toggle on macOS plus the
 * sound/event switches on every platform.
 *
 * Run: node test/desktop-background.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf-8');
const SETTINGS = fs.readFileSync(path.join(ROOT, 'src/main/settings.cjs'), 'utf-8');
const NOTIFY = fs.readFileSync(path.join(ROOT, 'src/main/notifications.cjs'), 'utf-8');
const SETTINGS_UI = fs.readFileSync(path.join(ROOT, 'src/renderer/settings.js'), 'utf-8');
const APP = require('./renderer-source.cjs').appSource();
const I18N = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n-en.js'), 'utf-8');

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

process.stdout.write('\ndesktop: background running\n');

test('close-to-tray defaults on and is normalised', () => {
  assert.ok(/closeToTray: true/.test(SETTINGS), 'default must keep tasks alive');
  assert.ok(/s\.closeToTray = raw\.closeToTray !== false/.test(SETTINGS), 'old profiles default on');
  assert.ok(/'closeToTray'/.test(MAIN), 'update whitelist accepts the setting');
});

test('the X button hides the window instead of destroying the renderer', () => {
  const fn = /mainWindow\.on\('close', \(event\) => \{([\s\S]*?)\n  \}\);/.exec(MAIN);
  assert.ok(fn, 'close handler exists');
  assert.ok(/event\.preventDefault\(\)/.test(fn[1]), 'prevents the destroy');
  assert.ok(/mainWindow\.hide\(\)/.test(fn[1]), 'hides the window');
  assert.ok(/closeToTray !== false/.test(fn[1]), 'honours the setting');
});

test('the tray exists from startup, not only when scheduled tasks are on', () => {
  assert.ok(/automations\.start\(\);\n(?:.|\n)*?ensureTray\(\);/.test(MAIN), 'startup creates the tray');
  assert.ok(!/if \(automations\.hasEnabled\(\)\) ensureTray\(\);/.test(MAIN), 'no conditional tray');
});

test('macOS uses a native template menu bar icon, and OS resume checks due tasks', () => {
  assert.match(MAIN, /process\.platform === 'darwin'\) return macTrayIcon\(nativeImage, unread\)/);
  const { macTrayIcon } = require('../src/main/tray-icon.cjs');
  for (const unread of [false, true]) {
    const image = { setTemplateImage(value) { this.isTemplate = value; } };
    assert.strictEqual(macTrayIcon({ createFromBitmap: () => image }, unread), image);
    assert.strictEqual(image.isTemplate, true);
  }
  assert.doesNotMatch(MAIN, /function ensureTray\(\) \{\s*if \(process\.platform === 'darwin'\) return/);
  assert.match(MAIN, /powerMonitor\.on\('resume', \(\) => automations\.tick\(\)\)/);
});

test('closing the last window keeps the app alive when configured', () => {
  const fn = /app\.on\('window-all-closed', \(\) => \{([\s\S]*?)\n\}\);/.exec(MAIN);
  assert.ok(fn, 'window-all-closed exists');
  assert.ok(/closeToTray !== false/.test(fn[1]), 'tray keeps it alive');
  assert.ok(/app\.quit\(\)/.test(fn[1]), 'otherwise it quits');
});

process.stdout.write('\ndesktop: notifications\n');

test('Windows uses a silent toast plus an explicit system sound', () => {
  const fn = /_system\(entry, cfg\) \{([\s\S]*?)\n  \}/.exec(NOTIFY)[1];
  assert.ok(/process\.platform === 'win32'/.test(fn), 'detects Windows');
  assert.ok(/shell\.beep\(\)/.test(fn), 'main-process beep is not suppressed by the toast');
  assert.ok(/silent: cfg\.sound === false \|\| windowsBeep/.test(fn), 'no double sound');
});

test('Windows can open the notification pane', () => {
  assert.ok(/ms-settings:notifications/.test(NOTIFY));
});

test('the foreground setting removes both the renderer and main-process gate', () => {
  const fn = /function notifyTurnFinished\(view, turn, status\) \{([\s\S]*?)\n  \}/.exec(APP)[1];
  assert.ok(/onlyWhenUnfocused === false/.test(fn), 'renderer checks the setting');
  assert.ok(!/if \(!failed && watchingThisOne\) return;/.test(fn), 'old unconditional return is gone');
  assert.ok(/cfg\.onlyWhenUnfocused !== false && this\.isFocused\(\)/.test(NOTIFY), 'main gate still exists for the default');
});

test('settings expose foreground, sound and event switches', () => {
  assert.ok(/tr\('前台时也提醒'\)/.test(SETTINGS_UI));
  assert.ok(/saveNotify\(\{ onlyWhenUnfocused: !on \}\)/.test(SETTINGS_UI));
  assert.ok(/tr\('通知声音'\)/.test(SETTINGS_UI));
  for (const key of ['任务完成', '任务失败', '需要你确认', '定时任务']) {
    assert.ok(SETTINGS_UI.includes(`tr('${key}')`), `missing ${key} switch`);
  }
});

test('the English UI has the new strings', () => {
  for (const key of ['前台时也提醒', '后台运行', '关闭窗口后继续运行', '通知声音']) {
    assert.ok(I18N.includes(`"${key}`), `missing translation for ${key}`);
  }
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

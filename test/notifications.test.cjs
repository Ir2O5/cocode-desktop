'use strict';

/*
 * The "macOS is blocking our banners" warning.
 *
 * Ad-hoc signed builds get their system banners silently dropped, so this
 * warning used to appear at every launch and sit on screen for 12 seconds.
 * Now: 5 seconds, and a "不再提示" that stores the choice in settings.
 *
 * Run: node test/notifications.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = require('./renderer-source.cjs').appSource();
const UI = fs.readFileSync(path.join(ROOT, 'src/renderer/ui.js'), 'utf-8');
const SETTINGS = fs.readFileSync(path.join(ROOT, 'src/main/settings.cjs'), 'utf-8');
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

process.stdout.write('\nnotifications: blocked-banner warning\n');

test('it stays for 5 seconds, not 12', () => {
  const fn = /function checkSystemNotifications\(\) \{([\s\S]*?)\n  \}/.exec(APP)[1];
  assert.ok(/timeout: 5000/.test(fn), 'timeout must be 5s');
  assert.ok(!/12000/.test(fn), 'the old 12s must be gone');
});

test('the user can permanently dismiss it', () => {
  const fn = /function checkSystemNotifications\(\) \{([\s\S]*?)\n  \}/.exec(APP)[1];
  assert.ok(/不再提示/.test(fn), 'dismiss button');
  assert.ok(/blockedTip: true/.test(fn), 'dismissal is persisted');
  assert.ok(/n\.blockedTip\) return/.test(fn), 'a dismissed warning must not come back');
});

test('the choice lives in settings and survives a restart', () => {
  assert.ok(/notifications: \{[^}]*blockedTip: false \}/.test(SETTINGS), 'default off');
  assert.ok(/blockedTip: nt\.blockedTip === true/.test(SETTINGS), 'normalised to a boolean');
});

test('toasts can carry more than one button', () => {
  assert.ok(/function toast\(message, \{ kind = 'info', timeout = 4000, action, actions(, feedback = true)? \} = \{\}\)/.test(UI), 'actions parameter');
  assert.ok(/for \(const a of \(actions \|\| \(action \? \[action\] : \[\]\)\)\)/.test(UI), 'single action still works');
});

test('the button label is translated', () => {
  assert.ok(/"不再提示": "Don't show again"/.test(I18N));
});

process.stdout.write('\nnotifications: banner delivery\n');

const MAIN = fs.readFileSync(path.join(ROOT, 'src/main/notifications.cjs'), 'utf-8');

test('a signature guess no longer decides whether banners are posted', () => {
  assert.ok(!/isAdhocSigned/.test(MAIN), 'the ad-hoc veto made the app skip Notification entirely');
  assert.ok(!/_bannerWorks/.test(MAIN), 'the cached "banners are broken" flag is gone');
});

test('every notification is actually posted', () => {
  const fn = /_system\(entry, cfg\) \{([\s\S]*?)\n  \}/.exec(MAIN)[1];
  assert.ok(/new Notification\(/.test(fn), 'must construct a real notification');
  assert.ok(/n\.show\(\)/.test(fn), 'must show it');
  assert.ok(!/if \(!this\._bannerWorks\(\)\)/.test(fn), 'no early bail-out');
});

test('the normal path lets the system play the sound (no double beep)', () => {
  const fn = /_system\(entry, cfg\) \{([\s\S]*?)\n  \}/.exec(MAIN)[1];
  assert.ok(!/this\._sound\(\)/.test(fn), 'afplay would double the banner sound and ignore Focus');
  assert.ok(/silent: cfg\.sound === false/.test(fn), 'the banner owns the sound');
});

test('the fallback still makes noise when the banner is dropped', () => {
  const fb = /_fallback\(entry, cfg, \{ sound = true, bounce = true \} = \{\}\) \{([\s\S]*?)\n  \}/.exec(MAIN)[1];
  assert.ok(/this\._sound\(\)/.test(fb) && /this\._bounce\(\)/.test(fb));
});

test('the scripted fallback only runs on evidence', () => {
  const fn = /_system\(entry, cfg\) \{([\s\S]*?)\n  \}/.exec(MAIN)[1];
  assert.ok(/deliveredBytes\(\)/.test(fn), 'must check the notification database');
  assert.ok(/bannerDropped\(before, after\)/.test(fn), 'a rebuilt database must not count as evidence');
  // 2.1.3 called it without importing it: every banner crashed the main process
  // 1.5 s later with "ReferenceError: bannerDropped is not defined".
  assert.ok(/const \{ bannerDropped \} = require\('\.\/notification-evidence\.cjs'\)/.test(MAIN), 'bannerDropped must be imported');
  assert.ok(/_scriptedUntil = Date\.now\(\) \+ SCRIPTED_TTL_MS/.test(fn), 'the switch expires instead of sticking');
  assert.ok(/this\._fallback\(entry, cfg\)/.test(fn), 'falls back once, after evidence');
});

test('an empty or rebuilt database never triggers the fallback sound', () => {
  const { bannerDropped } = require('../src/main/notification-evidence.cjs');
  assert.strictEqual(bannerDropped(0, 0), false, '0 -> 0 is "cannot tell", not "dropped"');
  assert.strictEqual(bannerDropped(0, 120), false, 'a first delivery is not a drop');
  assert.strictEqual(bannerDropped(120, 240), false, 'growth means delivered');
  assert.strictEqual(bannerDropped(120, 120), true, 'a known bundle that did not grow was dropped');
  assert.strictEqual(bannerDropped(null, 0), false, 'an unreadable database proves nothing');
  assert.strictEqual(bannerDropped(0, null), false);
});

test('"registered but never delivered" is unknown, not blocked', () => {
  assert.ok(/info\.delivered \? 'granted' : 'unknown'/.test(MAIN), 'a guess must not read as a denial');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

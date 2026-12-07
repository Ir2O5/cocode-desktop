'use strict';

/*
 * The unread-update dot.
 *
 * Rules (from user feedback):
 *  - a pushed new version puts a red dot on the settings button, and, once
 *    settings is open, on the About tab, so it is clear which section holds it;
 *  - opening settings alone does not clear anything: opening About clears every
 *    dot for that version, for good, until a newer version is published;
 *  - a version that was found is still shown when About is opened again (it used
 *    to need another "check for updates" press after every visit).
 *
 * Run: node test/update-dot.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = require('./renderer-source.cjs').appSource();
const SETTINGS = fs.readFileSync(path.join(ROOT, 'src/renderer/settings.js'), 'utf-8');
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push({ name, err }); console.log(`  FAIL ${name}`); }
}

// The dot logic as it is in app.js, run against fakes.
const slice = APP.slice(APP.indexOf('  let updateState = null;'), APP.indexOf('  function onUpdateState('));
function build() {
  const calls = { seen: [], synced: 0 };
  const classes = new Set();
  const btn = { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) }, title: '' };
  const S = { settings: {} };
  const api = { updates: { seen: (v) => { calls.seen.push(v); return Promise.resolve(); } } };
  const win = { Settings: { syncUpdateDot: () => { calls.synced++; } } };
  const factory = new Function('S', '$', 'tr', 'api', 'window', `${slice}
    return { updateDotOn, markUpdateSeen, paintUpdateDot, set: (s) => { updateState = s; } };`);
  const dot = factory(S, () => btn, (t, p) => (p ? t.replace('{0}', p[0]) : t), api, win);
  return { ...dot, S, calls, btn, hasDot: () => classes.has('has-update') };
}

const NEW = { available: true, latest: '1.7.9', current: '1.7.8' };

console.log('\nupdate dot: when it shows');

test('no news, no dot', () => {
  const d = build();
  assert.strictEqual(d.updateDotOn(), false);
  d.set({ available: false, latest: '1.7.8' });
  assert.strictEqual(d.updateDotOn(), false);
});

test('a pushed version lights the settings button and tells the About tab to follow', () => {
  const d = build();
  d.set(NEW);
  d.paintUpdateDot();
  assert.strictEqual(d.updateDotOn(), true);
  assert.strictEqual(d.hasDot(), true);
  assert.ok(d.calls.synced >= 1, 'the About tab mirrors the same state');
  assert.ok(/1\.7\.9/.test(d.btn.title));
});

test('opening About clears every dot, once, and persists it', () => {
  const d = build();
  d.set(NEW);
  d.paintUpdateDot();
  d.markUpdateSeen();
  assert.strictEqual(d.updateDotOn(), false);
  assert.strictEqual(d.hasDot(), false);
  assert.deepStrictEqual(d.calls.seen, ['1.7.9']);
  assert.strictEqual(d.S.settings.lastSeenUpdate, '1.7.9');
  d.markUpdateSeen();
  assert.deepStrictEqual(d.calls.seen, ['1.7.9'], 'already read: no second write');
});

test('the same version pushed again (every 24h check) stays quiet', () => {
  const d = build();
  d.set(NEW);
  d.markUpdateSeen();
  d.set({ ...NEW });
  d.paintUpdateDot();
  assert.strictEqual(d.hasDot(), false);
});

test('only a newer version brings the dot back', () => {
  const d = build();
  d.set(NEW);
  d.markUpdateSeen();
  d.set({ available: true, latest: '1.8.0', current: '1.7.8' });
  d.paintUpdateDot();
  assert.strictEqual(d.hasDot(), true);
});

test('a version that was read before a restart stays read', () => {
  const d = build();
  d.S.settings.lastSeenUpdate = '1.7.9';
  d.set(NEW);
  d.paintUpdateDot();
  assert.strictEqual(d.hasDot(), false);
});

console.log('\nupdate dot: wiring');

test('opening settings does not clear the dot', () => {
  assert.ok(!/btn-open-settings'\)\?\.addEventListener\('click'/.test(APP), 'the settings button must not mark the version as read');
  assert.ok(/window\.App = \{[\s\S]{0,200}updateDot: updateDotOn,\s*markUpdateSeen/.test(APP));
});

test('a push that arrives while About is on screen is read immediately', () => {
  const fn = require('./renderer-source.cjs').fnBody(APP, 'onUpdateState');
  assert.ok(/window\.Settings\.aboutOpen\(\)\) markUpdateSeen\(\)/.test(fn));
});

test('About marks the version read before it draws, and shows a version already known', () => {
  const fn = SETTINGS.slice(SETTINGS.indexOf('  async function about('), SETTINGS.indexOf("s.appendChild(settingRow(tr('Codex 引擎')"));
  assert.ok(/window\.App\.markUpdateSeen\(\)/.test(fn.slice(0, 400)), 'first thing About does');
  assert.ok(/paintUpdate\(updateSnapshot \|\| \{ current: info\.version \}\)/.test(fn), 'cached state is drawn immediately');
  assert.ok(/await window\.agent\.updates\.state\(\);[\s\S]*updateStateChanged\(st\)/.test(fn), 'known version is refreshed without a check press');
  assert.ok(/await window\.agent\.updates\.check\(\);[\s\S]*paintUpdate\(updateSnapshot \|\| st, \{ checked: true \}\)/.test(fn));
  assert.ok(/updatePaint = paintUpdate/.test(fn), 'the live state callback is attached to the current page');
});

test('older asynchronous state responses cannot roll back a newer live progress update', () => {
  const fn = SETTINGS.slice(SETTINGS.indexOf('  function updateStateChanged('), SETTINGS.indexOf('  function open('));
  const calls = [];
  const build = new Function('calls', `let updateSnapshot=null; let updatePaint=st=>calls.push(st); ${fn}; return { push:updateStateChanged,last:()=>updateSnapshot };`);
  const state = build(calls);
  state.push({ revision: 5, progress: 80 });
  state.push({ revision: 4, progress: 50 });
  assert.strictEqual(state.last().progress, 80);
  assert.strictEqual(calls.length, 1);
});

test('the About tab carries the dot and settings exposes the hooks App needs', () => {
  assert.ok(/'data-tab': key/.test(SETTINGS));
  assert.ok(/tab\[data-tab="about"\]|\.settings-tab\[data-tab="about"\]/.test(SETTINGS));
  assert.ok(/window\.Settings = \{[^}]*syncUpdateDot, aboutOpen/.test(SETTINGS));
  assert.ok(/root\.appendChild\(pane\);\s*syncUpdateDot\(\);/.test(SETTINGS), 'a freshly built nav shows the dot');
  assert.ok(/\.settings-tab \.tab-dot \{[^}]*background: var\(--red\)/.test(CSS));
});

console.log('\nconversation list times');

test('a row\'s time carries its timestamp, is bumped when a turn starts, and is refreshed in place', () => {
  assert.ok(/const ts = threadActivity\(t\);[\s\S]*?h\('span\.thread-time', \{ text: relativeTime\(ts\), 'data-ts'/.test(APP), 'the label knows its activity timestamp');
  const started = APP.slice(APP.indexOf("case 'turn/started': {"), APP.indexOf("case 'turn/completed': {"));
  assert.ok(/startedMeta\.thread\.recencyAt = startedMeta\.thread\.updatedAt = Math\.floor\(Date\.now\(\) \/ 1000\)/.test(started), 'using a conversation moves its time at once');
  assert.ok(/querySelectorAll\('\.thread-time\[data-ts\]'\)/.test(APP) && /setInterval\(refreshTimes, 30 \* 1000\)/.test(APP));
  assert.ok(/if \(document\.hidden\) return;[\s\S]{0,80}\.thread-time/.test(APP), 'a hidden window does no work');
});

console.log('\nconversation rail spacing');

test('rows and ticks are spaced for reading, not packed', () => {
  const rule = /\.scrub-pop \{[\s\S]*?--row: (\d+)px;\s*width: (\d+)px/.exec(CSS);
  assert.ok(rule, '.scrub-pop must define --row and width');
  assert.ok(Number(rule[1]) >= 26, `row height ${rule[1]}px is the gap between lines and between ticks`);
  assert.ok(Number(rule[2]) >= 288, `panel width ${rule[2]}px`);
  assert.ok(/\.scrubber\.open \.scrub-row \{ gap: 18px; \}/.test(CSS), 'room between a title and its tick');
  assert.ok(/max-height: calc\(12 \* var\(--row\) \+ 16px\)/.test(CSS), 'twelve rows still fit without scrolling');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`\n${f.name}\n${f.err.stack}`);
  process.exit(1);
}

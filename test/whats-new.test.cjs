'use strict';

/*
 * What's New notice: one-time rules, release content and client wiring.
 * Run: node test/whats-new.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RN = require('../src/shared/release-notes.js');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const APP = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
const PAGE = fs.readFileSync(path.join(ROOT, 'src/renderer/whats-new.js'), 'utf8');
const HTML = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf8');
const MAIN = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf8');
const I18N = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n-en.js'), 'utf8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}`);
  }
}

console.log('\nwhats-new: when to show');

test('a fresh install opens the notice once with install copy', () => {
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.7', seen: '', freshInstall: true }), { show: true, kind: 'first-install' });
});

test('an existing install upgrading to the first version with the notice counts as an update', () => {
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.7', seen: '', freshInstall: false }), { show: true, kind: 'update' });
});

test('an older seen version opens an update notice for the newer version', () => {
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.8', seen: '2.3.7', freshInstall: false }), { show: true, kind: 'update' });
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.10', seen: '2.3.9', freshInstall: false }), { show: true, kind: 'update' }, 'numeric comparison, not string order');
});

test('the same version stays quiet on every later launch', () => {
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.7', seen: '2.3.7', freshInstall: false }), { show: false, kind: null });
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.7', seen: '2.3.7', freshInstall: true }), { show: false, kind: null });
});

test('a downgrade does not replay the notice for the older version', () => {
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.6', seen: '2.3.7', freshInstall: false }), { show: false, kind: null });
  assert.deepStrictEqual(RN.shouldShow({ current: '2.2.10', seen: '2.3.0', freshInstall: false }), { show: false, kind: null });
});

test('missing or malformed versions do not trigger, a malformed seen value counts as unseen', () => {
  assert.deepStrictEqual(RN.shouldShow({ current: '', seen: '', freshInstall: true }), { show: false, kind: null });
  assert.deepStrictEqual(RN.shouldShow({ current: 'dev', seen: '2.3.7', freshInstall: false }), { show: false, kind: null });
  assert.deepStrictEqual(RN.shouldShow({ current: '2.3.7', seen: 'garbage', freshInstall: false }), { show: true, kind: 'update' });
});

console.log('\nwhats-new: release content');

test('the current package version has bundled, bilingual text content', () => {
  const release = RN.get(pkg.version);
  assert.ok(release, `release notes missing for ${pkg.version}`);
  assert.strictEqual(release.version, pkg.version);
  assert.ok(RN.pick(release.headline, 'zh').includes(pkg.version));
  assert.ok(RN.pick(release.summary, 'zh') && RN.pick(release.summary, 'en'));
  assert.ok(RN.pick(release.installSummary, 'en'));
  assert.ok(release.sections.length >= 4);
  for (const section of release.sections) {
    assert.ok(RN.pick(section.title, 'zh'), 'title zh missing');
    assert.ok(RN.pick(section.title, 'en'), 'title en missing');
    assert.ok(RN.pick(section.text, 'zh'), 'text zh missing');
    assert.ok(RN.pick(section.text, 'en'), 'text en missing');
    assert.deepStrictEqual(Object.keys(section).sort(), ['text', 'title'], 'release entries are text-only');
  }
});

test('updater notes fallback splits lines and leading bullets into entries', () => {
  const entries = RN.parseNotes('- 新增：模型菜单支持筛选\n\n• 修复：页面闪烁\n-没有冒号的一行');
  assert.strictEqual(entries.length, 3);
  assert.strictEqual(RN.pick(entries[0].title, 'zh'), '新增');
  assert.strictEqual(RN.pick(entries[0].text, 'zh'), '模型菜单支持筛选');
  assert.strictEqual(RN.pick(entries[1].title, 'zh'), '修复');
  assert.strictEqual(RN.pick(entries[1].text, 'zh'), '页面闪烁');
  assert.strictEqual(RN.pick(entries[2].title, 'zh'), '', 'a line without a label is body text only');
  assert.strictEqual(RN.pick(entries[2].text, 'zh'), '没有冒号的一行');
  assert.deepStrictEqual(RN.parseNotes('  \n'), []);
});

test('fallback content keeps the version and remains renderable without notes', () => {
  const release = RN.fallback('9.9.9', '');
  assert.strictEqual(release.version, '9.9.9');
  assert.ok(RN.pick(release.headline, 'zh').includes('9.9.9'));
  assert.deepStrictEqual(release.sections, []);
});

console.log('\nwhats-new: persistence and wiring');

test('settings default, validate and persist lastSeenReleaseVersion', () => {
  process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-whats-new-'));
  const settings = require('../src/main/settings.cjs');
  assert.strictEqual(settings.loadSettings().lastSeenReleaseVersion, '');
  assert.strictEqual(settings.updateSettings({ lastSeenReleaseVersion: '2.3.7' }).lastSeenReleaseVersion, '2.3.7');
  assert.strictEqual(settings.loadSettings().lastSeenReleaseVersion, '2.3.7');
  assert.strictEqual(settings.updateSettings({ lastSeenReleaseVersion: 'not a version' }).lastSeenReleaseVersion, '');
});

test('settings:update accepts lastSeenReleaseVersion', () => {
  const handler = MAIN.slice(MAIN.indexOf("handle('settings:update'"));
  const match = handler.match(/const allowed = \[([^\]]*)\]/);
  assert.ok(match, 'settings:update allow-list found');
  assert.ok(match[1].includes("'lastSeenReleaseVersion'"));
});

test('index.html includes the notice, its scripts and the English catalog', () => {
  assert.ok(/<div class="screen whats-new-screen" id="whats-new" hidden role="dialog"[^>]*aria-labelledby="whats-new-title"/.test(HTML));
  assert.ok(HTML.includes('<script src="../shared/release-notes.js"></script>'));
  assert.ok(HTML.includes('<script src="whats-new.js"></script>'));
  assert.ok(HTML.indexOf('<script src="whats-new.js">') < HTML.indexOf('<script src="app.js">'));
});

test('boot records fresh install state before onboarding, and auth flows call the notice', () => {
  const boot = APP.slice(APP.indexOf('async function boot()'), APP.indexOf('async function refreshAuth()'));
  assert.ok(/S\.freshInstall = !S\.settings\.lastSeenReleaseVersion && !\(S\.settings\.profile && S\.settings\.profile\.completed\)/.test(boot));
  assert.ok(boot.indexOf('S.freshInstall') < boot.indexOf('await refreshAuth()'));
  const refresh = APP.slice(APP.indexOf('async function refreshAuth()'), APP.indexOf('window.App = { refreshAuth };'));
  assert.ok(/if \(!S\.auth\.mode \|\| !S\.auth\.ready\) \{[\s\S]*?window\.WhatsNew\?\.hide\(\)/.test(refresh));
  assert.ok(/refreshAccountProfile\(\);\s*if \(S\.settings\.profile\.completed\) window\.WhatsNew\?\.maybeShow\(\);/.test(refresh));
  const profileChanged = APP.slice(APP.indexOf('profileChanged: () => {'), APP.indexOf('contextSettingsChanged:'));
  assert.ok(/window\.WhatsNew\?\.maybeShow\(\);/.test(profileChanged));
});

test('the notice is text-only, floats in a panel and records the seen version first', () => {
  assert.ok(/rules\.shouldShow\(\{ current, seen, freshInstall: Boolean\(S\.freshInstall\) \}\)/.test(PAGE));
  assert.ok(/await markSeen\(current, settings\);/.test(PAGE));
  assert.ok(/api\.updateSettings\(\{ lastSeenReleaseVersion: current \}\)/.test(PAGE));
  assert.ok(PAGE.indexOf('await markSeen(current, settings);') < PAGE.indexOf('showView(root);'));
  assert.ok(/app\.inert = true/.test(PAGE) && /app\.inert = false/.test(PAGE));
  assert.ok(/section\.whats-new-panel/.test(PAGE));
  assert.ok(/ol\.whats-new-list/.test(PAGE));
  assert.ok(!/<svg/i.test(PAGE), 'no icons in the notice');
  assert.ok(!/只(?:在|会)首次安装|只显示一次|shown only once/i.test(PAGE), 'no meta explanation in the notice');
  assert.ok(/event\.target === root/.test(PAGE), 'backdrop click closes the notice');
  assert.ok(/event\.key !== 'Escape'/.test(PAGE));
  assert.ok(/hideAnimated\(root/.test(PAGE));
});

test('styles render a compact board with no icon/card decoration', () => {
  assert.ok(/\.whats-new-screen \{[\s\S]*?--wn-scrim: light-dark/.test(CSS));
  assert.ok(/\.whats-new-screen \{[\s\S]*?align-items: center;[\s\S]*?justify-content: center;/.test(CSS));
  assert.ok(/\.whats-new-panel \{[\s\S]*?width: min\(560px, calc\(100vw - 80px\)\);[\s\S]*?max-height: min\(640px, calc\(100vh - 80px\)\);/.test(CSS));
  assert.ok(/\.whats-new-entry::before \{[\s\S]*?counter\(whats-new-entry, decimal-leading-zero\)/.test(CSS));
  assert.ok(!/\.whats-new-item(?:-icon|-title|-text)?\b/.test(CSS), 'old card decoration is gone');
  assert.ok(/:root\[data-motion="reduced"\] \.whats-new-panel \{ animation: none; \}/.test(CSS));
});

test('English catalog has the new UI strings', () => {
  for (const key of ['首次安装', '版本更新', '本次更新', '开始使用', '继续使用', 'CoCode {0} 已就绪', '暂无更新说明。']) {
    assert.ok(I18N.includes(`${JSON.stringify(key)}:`), `missing English entry: ${key}`);
  }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const failure of failures) console.log(`\n${failure.name}\n${failure.err.stack}`);
  process.exit(1);
}

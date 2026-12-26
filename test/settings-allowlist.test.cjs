'use strict';

/*
 * `settings:update` drops every key that is not on its allow-list, and the
 * renderer still shows "已保存". Claude 缓存写入 (claudeCacheTtl) and the private
 * network switch (allowPrivateRequests) were missing, so 1 小时 / 关闭 never
 * reached config.json and the page fell back to the default on the next visit.
 *
 * Every key the renderer sends through `api.updateSettings({ key … })` must be
 * on the list.
 *
 * Run: node test/settings-allowlist.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RENDERER = path.join(ROOT, 'src/renderer');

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

function allowList() {
  const main = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf8');
  const handler = main.slice(main.indexOf("handle('settings:update'"));
  const m = handler.match(/const allowed = \[([^\]]*)\]/);
  assert.ok(m, 'settings:update allow-list found');
  return new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
}

// Top-level keys of an object literal starting at `src[start] === '{'`;
// nested objects such as `hooks: { ...hk, enabled }` are skipped.
function topLevelKeys(src, start) {
  const keys = [];
  let depth = 0;
  let expectKey = true;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if ('{[('.includes(c)) { depth++; continue; }
    if ('}])'.includes(c)) { if (--depth === 0) break; continue; }
    if (depth !== 1) continue;
    if (c === ',') { expectKey = true; continue; }
    if (expectKey && /[A-Za-z_$]/.test(c)) {
      const id = src.slice(i).match(/^[A-Za-z_$][\w$]*/)[0];
      keys.push(id);
      i += id.length - 1;
      expectKey = false;
    } else if (expectKey && c === '.') {
      expectKey = false; // spread: `...rest`
    }
  }
  return keys;
}

function rendererKeys() {
  const keys = new Map();
  for (const f of fs.readdirSync(RENDERER).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(RENDERER, f), 'utf8');
    for (const m of src.matchAll(/updateSettings\(\{/g)) {
      for (const k of topLevelKeys(src, m.index + m[0].length - 1)) keys.set(k, f);
    }
  }
  return keys;
}

process.stdout.write('\nsettings allow-list\n');

test('every key the renderer saves is accepted by settings:update', () => {
  const allowed = allowList();
  const keys = rendererKeys();
  assert.ok(keys.size > 10, `renderer keys found (${keys.size})`);
  const missing = [...keys].filter(([k]) => !allowed.has(k)).map(([k, f]) => `${k} (${f})`);
  assert.deepStrictEqual(missing, [], `dropped by settings:update: ${missing.join(', ')}`);
});

test('Claude cache TTL and the private-network switch persist through updateSettings', () => {
  process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cocode-settings-'));
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  const allowed = allowList();
  assert.ok(allowed.has('claudeCacheTtl') && allowed.has('allowPrivateRequests'));
  const next = settings.updateSettings({ claudeCacheTtl: '1h', allowPrivateRequests: false });
  assert.strictEqual(next.claudeCacheTtl, '1h');
  assert.strictEqual(next.allowPrivateRequests, false);
  assert.strictEqual(settings.updateSettings({ claudeCacheTtl: '2h' }).claudeCacheTtl, '5m', 'unknown TTLs still fall back to 5m');
});

test('animation preferences persist independently of temporary power saving', () => {
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  assert.ok(allowList().has('motionPreference'));
  assert.strictEqual(settings.loadSettings().motionPreference, 'system');
  for (const motionPreference of ['full', 'reduced', 'system']) {
    settings.updateSettings({ motionPreference });
    assert.strictEqual(settings.updateSettings({ powerSaving: true }).motionPreference, motionPreference);
    settings.updateSettings({ powerSaving: false });
    assert.strictEqual(settings.loadSettings().motionPreference, motionPreference);
  }
  assert.strictEqual(settings.updateSettings({ motionPreference: 'invalid' }).motionPreference, 'system');
});

test('the refresh limit defaults off and power saving only overrides it temporarily', () => {
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  assert.ok(allowList().has('limitRefreshRate') && allowList().has('powerSavingRefreshLimit'));
  assert.equal(settings.publicSettings().limitRefreshRate, false);
  for (const limited of [true, false]) {
    settings.updateSettings({ limitRefreshRate: limited });
    assert.equal(settings.updateSettings({ powerSaving: true }).powerSavingRefreshLimit, true);
    assert.equal(settings.updateSettings({ powerSavingRefreshLimit: false }).powerSavingRefreshLimit, false);
    assert.equal(settings.updateSettings({ powerSaving: false }).limitRefreshRate, limited);
  }
  assert.equal(settings.updateSettings({ limitRefreshRate: 'false' }).limitRefreshRate, false);
});

test('display sleep prevention defaults on and can be disabled', () => {
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  assert.equal(settings.publicSettings().preventDisplaySleepDuringRequests, true);
  assert.equal(settings.updateSettings({ preventDisplaySleepDuringRequests: false }).preventDisplaySleepDuringRequests, false);
  assert.equal(settings.publicSettings().preventDisplaySleepDuringRequests, false);
});

test('remote keep-awake defaults off and only accepts explicit opt-in', () => {
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  assert.equal(settings.publicSettings().keepRemoteAwakeOnAC, false);
  assert.equal(settings.updateSettings({ keepRemoteAwakeOnAC: true }).keepRemoteAwakeOnAC, true);
  assert.equal(settings.updateSettings({ keepRemoteAwakeOnAC: 'true' }).keepRemoteAwakeOnAC, false);
});

test('thinking display defaults to compact and persists the detailed preference', () => {
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  assert.ok(allowList().has('thinkingDisplayMode'));
  assert.strictEqual(settings.loadSettings().thinkingDisplayMode, 'compact');
  settings.updateSettings({ thinkingDisplayMode: 'detailed' });
  assert.strictEqual(settings.publicSettings().thinkingDisplayMode, 'detailed');
  assert.strictEqual(settings.updateSettings({ thinkingDisplayMode: 'invalid' }).thinkingDisplayMode, 'compact');
});

test('auto conversation titles default on and can be switched off', () => {
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  assert.ok(allowList().has('autoTitle'));
  assert.strictEqual(settings.publicSettings().autoTitle, true);
  assert.strictEqual(settings.updateSettings({ autoTitle: false }).autoTitle, false);
  assert.strictEqual(settings.publicSettings().autoTitle, false);
  assert.strictEqual(settings.updateSettings({ autoTitle: 'false' }).autoTitle, true, 'only an explicit false turns it off');
});

test('conversation font size defaults to 14 px, clamps to 12–20 and persists', () => {
  const settings = require(path.join(ROOT, 'src/main/settings.cjs'));
  assert.ok(allowList().has('fontSize'));
  assert.strictEqual(settings.loadSettings().fontSize, 14);
  assert.strictEqual(settings.publicSettings().fontSize, 14);
  assert.strictEqual(settings.updateSettings({ fontSize: 18 }).fontSize, 18);
  assert.strictEqual(settings.loadSettings().fontSize, 18, 'the value is written to disk');
  assert.strictEqual(settings.updateSettings({ fontSize: 99 }).fontSize, 20, 'clamps above the range');
  assert.strictEqual(settings.updateSettings({ fontSize: 4 }).fontSize, 12, 'clamps below the range');
  assert.strictEqual(settings.updateSettings({ fontSize: 15.6 }).fontSize, 16, 'stores whole pixels');
  assert.strictEqual(settings.updateSettings({ fontSize: '17' }).fontSize, 17, 'accepts a numeric string');
  assert.strictEqual(settings.updateSettings({ fontSize: 'large' }).fontSize, 14, 'invalid values fall back to the default');
  assert.strictEqual(settings.updateSettings({ fontSize: null }).fontSize, 14);
});
process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) process.exit(1);

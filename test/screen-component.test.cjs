'use strict';

/*
 * Screen control's driver comes from the installer with a server fallback, installs when the switch
 * is turned on (with a progress bar), and on macOS runs embedded so its system
 * permissions are CoCode's own: one authorization, no second app.
 *
 * Run: node test/screen-component.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-screen-'));
process.env.CODEX_AGENT_HOME = HOME;

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const sc = require('../src/main/screen-control.cjs');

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

/** Pretend the server install has run, the way NativeTools leaves it. */
function fakeInstall() {
  const dir = path.join(HOME, 'tools', 'cua-driver');
  const exe = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  fs.mkdirSync(path.join(dir, 'cua-driver-rs-v0.38.0'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cua-driver-rs-v0.38.0', exe), '');
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: 'cua-driver-rs-v0.38.0', entry: exe }));
  return path.join(dir, 'cua-driver-rs-v0.38.0', exe);
}

process.stdout.write('\nscreen control: component\n');

test('the server manifest carries the driver for all six platforms', () => {
  const tool = JSON.parse(read('native-tools/tools.json')).tools.find((t) => t.id === 'cua-driver');
  assert.ok(tool, 'listed');
  assert.strictEqual(tool.component, true, 'hidden from the native agents list');
  assert.deepStrictEqual(Object.keys(tool.assets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
  assert.strictEqual(tool.checksums, 'SHA256SUMS', 'mirrored only after matching upstream checksums');
  assert.ok(/does not match \$\{tool\.checksums\}/.test(read('native-tools/build.cjs')));
  assert.ok(/!t\.engine && !t\.component/.test(read('src/main/native-tools.cjs')), 'not offered as a native agent');
});

test('a new server manifest reaches clients within minutes despite the CDN', () => {
  // Cloudflare keeps /tools/manifest.json for hours; the query bucket bypasses that.
  assert.ok(/v=\$\{Math\.floor\(Date\.now\(\) \/ MANIFEST_TTL_MS\)\}/.test(read('src/main/native-tools.cjs')));
});

test('nothing is fetched from Cua\'s own installer any more', () => {
  const src = read('src/main/screen-control.cjs');
  assert.ok(!/cua\.ai\/driver\/install|irm |curl /.test(src));
  assert.ok(/nativeTools\.ensureEngine\(TOOL_ID\)/.test(src), 'prefer the archive before downloading');
});

test('the installed component is found and preferred', () => {
  const bin = fakeInstall();
  assert.strictEqual(sc.driverPath(), bin);
  const srv = sc.mcpServer({ screenControl: { enabled: true } });
  assert.strictEqual(srv.args[1], bin);
  assert.ok(srv.enabledTools.includes('verify_state'), 'the model can verify an exact window without an extra screenshot');
  assert.strictEqual(sc.mcpServer({ screenControl: { enabled: false } }), null);
});

test('macOS runs it embedded so the permissions are CoCode\'s', () => {
  assert.deepStrictEqual(sc.launchArgs('/x/cua-driver', true).slice(1), process.platform === 'darwin'
    ? ['mcp', '--embedded', '--direct', '--host-bundle-id', 'com.cocode.desktop']
    : ['mcp', '--embedded', '--direct']);
  if (process.platform === 'darwin') {
    const env = sc.mcpServer({ screenControl: { enabled: true } }).env;
    assert.strictEqual(env.CUA_DRIVER_EMBEDDED, '1', 'only the exact value 1 enables embedded mode');
  }
  // Must not go through LaunchServices (open -a): that breaks the responsibility chain.
  assert.ok(!/'open'|open -a/.test(read('src/main/screen-control.cjs')));
});

test('a driver from Cua\'s own installer keeps its old launch mode', () => {
  assert.deepStrictEqual(sc.launchArgs('/x/cua-driver', false).slice(1), ['mcp']);
});

test('CoCode asks for the macOS permissions itself', () => {
  const src = read('src/main/permission-health.cjs');
  assert.ok(/isTrustedAccessibilityClient\(true\)/.test(src), 'accessibility prompt for CoCode');
  assert.ok(/permissionGuide\(\)\.start\(\{ mode: mode === 'takeover' \? 'takeover' : 'setup'/.test(read('src/main/ipc/connectors.cjs')), 'screen control uses the step-by-step guide');
  assert.ok(/getMediaAccessStatus\('screen'\)/.test(src), 'screen recording status of CoCode');
  assert.ok(!/permissions', 'grant'/.test(src), 'no CuaDriver.app permission flow');
});

process.stdout.write('\nscreen control: settings page\n');

const SEC = read('src/renderer/security.js');

test('screen-control copy keeps takeover out of its own mode', () => {
  assert.ok(!SEC.includes('接管模式：点侧栏底部'), 'the page intro describes screen control only');
  assert.ok(!SEC.includes('同时管屏幕操作和接管模式'), 'the master switch describes its own component');
  assert.ok(!SEC.includes('屏幕操作和接管都不能操作它'), 'the app deny list is described without naming either mode');
});

test('turning it on installs the component first, with a progress bar', () => {
  assert.ok(/if \(on && !st\.installed\)/.test(SEC) && /await api\.screen\.install\(\)/.test(SEC));
  assert.ok(/api\.on\.screenInstallProgress\(/.test(SEC), 'progress is pushed');
  assert.ok(/send\('screen:install-progress', p\)/.test(read('src/main/ipc/connectors.cjs')));
  assert.ok(/\.install-bar i \{/.test(read('src/renderer/style.css')));
});

test('the permission step follows right after, and a relaunch is offered when needed', () => {
  assert.ok(/await api\.screen\.requestPermissions\(\)/.test(SEC));
  assert.ok(/st\.needsRelaunch/.test(SEC) && /api\.screen\.relaunch\(\)/.test(SEC));
});

test('the about page credits Cua Driver and the WeCom CLI, with their licenses shipped', () => {
  const about = read('src/renderer/settings.js');
  assert.ok(/github\.com\/trycua\/cua/.test(about) && /github\.com\/WecomTeam\/wecom-cli/.test(about));
  for (const f of ['cua-driver-LICENSE.txt', 'wecom-cli-LICENSE.txt']) assert.ok(/MIT License/.test(read(`licenses/${f}`)), f);
  assert.ok(/Cua Driver/.test(read('licenses/NOTICE.md')) && /wecom-cli/.test(read('licenses/NOTICE.md')));
});

fs.rmSync(HOME, { recursive: true, force: true });
process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

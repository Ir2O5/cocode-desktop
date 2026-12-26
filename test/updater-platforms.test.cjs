'use strict';

/*
 * The updater must hand every platform its own installer.
 *
 * Before 2026-10-27 latest.json carried one `url` (the Apple-silicon dmg) and
 * the installer mounted it with hdiutil. A Windows or Linux build would have
 * been offered that dmg and then failed with "找不到当前应用的位置".
 */

const assert = require('assert');
const { Updater, installerFor, compareVersions, PLATFORM_KEY } = require('../src/main/updater.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const manifest = {
  version: '1.7.2',
  url: '/downloads/CoCode-1.7.2-mac-arm64.dmg',
  platforms: {
    'mac-arm64': '/downloads/CoCode-1.7.2-mac-arm64.dmg',
    'mac-x64': '/downloads/CoCode-1.7.2-mac-x64.dmg',
    'win-x64': '/downloads/CoCode-1.7.2-win-x64.zip',
    'linux-x64': '/downloads/CoCode-1.7.2-linux-x86_64.AppImage'
  }
};

test('each platform gets its own installer', () => {
  assert.strictEqual(installerFor(manifest, 'win-x64'), '/downloads/CoCode-1.7.2-win-x64.zip');
  assert.strictEqual(installerFor(manifest, 'mac-x64'), '/downloads/CoCode-1.7.2-mac-x64.dmg');
  assert.strictEqual(installerFor(manifest, 'linux-x64'), '/downloads/CoCode-1.7.2-linux-x86_64.AppImage');
});

test('a platform without a build is not offered anything', () => {
  assert.strictEqual(installerFor(manifest, 'win-arm64'), null);
});

test('an old manifest (url only) still updates Apple silicon and nobody else', () => {
  const old = { version: '1.7.1', url: '/downloads/CoCode-1.7.1-mac-arm64.dmg' };
  assert.strictEqual(installerFor(old, 'mac-arm64'), old.url);
  assert.strictEqual(installerFor(old, 'win-x64'), null);
  assert.strictEqual(installerFor(old, 'mac-x64'), null);
});

test('the legacy url keeps pointing at the Apple-silicon dmg', () => {
  assert.strictEqual(manifest.url, manifest.platforms['mac-arm64'], 'clients that predate `platforms` are all mac-arm64');
});

test('platform key uses electron-builder naming', () => {
  assert.ok(/^(mac|win|linux)-(x64|arm64|ia32|armv7l)$/.test(PLATFORM_KEY), PLATFORM_KEY);
});

test('the app runs the bare installer when one is listed, the person downloads the zip', () => {
  const m = { ...manifest, updaters: { 'win-x64': '/downloads/CoCode-Setup-1.7.2-win-x64.exe' } };
  assert.strictEqual(installerFor(m, 'win-x64'), '/downloads/CoCode-Setup-1.7.2-win-x64.exe');
  assert.strictEqual(installerFor(m, 'win-arm64'), null, 'no updater and no download for arm64 here');
  assert.strictEqual(installerFor(m, 'linux-x64'), '/downloads/CoCode-1.7.2-linux-x86_64.AppImage', 'falls back to platforms');
});

test('the Windows self-update path refuses anything that is not an installer', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/main/updater.cjs'), 'utf-8');
  assert.ok(/IS_EXE = \/\\\.exe\(\\\?\|\$\)\/i/.test(src), 'what counts as an installer');
  assert.ok(/_installWindows\(url, tmp\) \{\s*if \(!IS_EXE\.test\(url\)\)/.test(src), 'a zip URL must not be executed');
  assert.ok(/manual: !this\._selfInstallable\(\)/.test(src) && /auto: this\._selfInstallable\(\)/.test(src),
    'a platform that only has a zip gets the download page and is never auto-updated into a browser');
  assert.ok(/if \(kind === 'win'\) return IS_EXE\.test\(installerFor\(this\.latest\)/.test(src), 'Windows needs a bare .exe');
  const { Updater } = require('../src/main/updater.cjs');
  const updater = new Updater({ app: { getVersion: () => '1.0.0' }, installKind: () => 'win', isAuto: () => false });
  updater.latest = { platforms: { [PLATFORM_KEY]: '/update.zip' } };
  assert.strictEqual(updater._selfInstallable(), false);
  updater.latest = { platforms: { [PLATFORM_KEY]: '/update.exe' } };
  assert.strictEqual(updater._selfInstallable(), true);
  assert.ok(src.includes("--updated") && src.includes("'/S --updated --no-start' + $permissionArg + ' /D='"), 'silent install that relaunches the app into the same folder');
  const nsis = require('fs').readFileSync(require('path').join(__dirname, '../build/installer.nsh'), 'utf-8');
  assert.ok(src.includes('/COCODEUSER=') && nsis.includes('icacls'), 'update permissions are repaired for the interactive user');
});

test('Windows self-update only runs for a per-user installed copy', () => {
  const { windowsSelfInstallOk } = require('../src/main/updater.cjs');
  const has = (...files) => (p) => files.includes(p);
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' };
  const perUser = 'C:\\Users\\a\\AppData\\Local\\Programs\\CoCode';
  assert.strictEqual(windowsSelfInstallOk(`${perUser}\\CoCode.exe`, env, has(`${perUser}\\Uninstall CoCode.exe`)), true, 'installed per user');
  assert.strictEqual(windowsSelfInstallOk('D:\\Apps\\CoCode\\CoCode.exe', env, has('D:\\Apps\\CoCode\\Uninstall CoCode.exe')), true, 'a custom folder is fine');
  assert.strictEqual(windowsSelfInstallOk(`${perUser}\\CoCode.exe`, env, has()), false, 'no uninstaller: a dev run or an unpacked zip');
  const pf = 'C:\\Program Files\\CoCode';
  assert.strictEqual(windowsSelfInstallOk(`${pf}\\CoCode.exe`, env, has(`${pf}\\Uninstall CoCode.exe`)), false, 'per-machine needs UAC');
});

test('a failed Windows install brings the current version back', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/main/updater.cjs'), 'utf-8');
  const installDir = 'C:\\Apps\\CoCode';
  const staging = 'C:\\Temp\\cocode-update-demo';
  const script = new Updater({})._windowsScript({
    file: `${staging}\\CoCode-Setup.exe`, tmp: staging, version: '1.7.2'
  }, `${installDir}\\CoCode.exe`, 123);
  assert.ok(script.includes('WaitForExit()'), 'wait for the installer to get its exit code');
  assert.ok(script.includes('if ($null -ne $code -and $code -ne 0)'), 'check installer exit code');
  assert.ok(script.includes('-Verb RunAs'), 'elevate only when the install directory needs it');
  assert.ok(script.includes('--no-start'), 'never start the app elevated');
  assert.ok(script.includes('install directory is not writable by the current user'));
  assert.ok(script.includes('UAC not granted'));
  assert.ok(script.includes(`} catch {\n  Write-Log ('update failed: ' + $_)\n  Start-Process -FilePath '${installDir}\\CoCode.exe' -WorkingDirectory $installDir\n}`),
    'relaunch on failure without keeping the staging directory open');
  assert.ok(/COCODE_SELF_UPDATE === '0'/.test(src), 'kill switch');
});

test('a version that was just tried is not installed again automatically', () => {
  const { Updater } = require('../src/main/updater.cjs');
  const u = new Updater({ app: { getVersion: () => '1.7.4' }, getServer: () => '', isAuto: () => true, send() {}, t: (s) => s });
  u.latest = { version: '1.7.5', platforms: { [require('../src/main/updater.cjs').PLATFORM_KEY]: '/x' } };
  assert.strictEqual(u._triedRecently(), false, 'nothing tried yet');
  u.attempt = { version: '1.7.5', at: Date.now() - 60 * 1000 };
  assert.strictEqual(u._triedRecently(), true, 'tried a minute ago');
  assert.strictEqual(u.state().auto, false, 'auto must stand down, or a broken package restarts the app forever');
  u.attempt = { version: '1.7.5', at: Date.now() - 7 * 3600 * 1000 };
  assert.strictEqual(u._triedRecently(), false, 'allowed again after six hours');
  u.attempt = { version: '1.7.4', at: Date.now() };
  assert.strictEqual(u._triedRecently(), false, 'an attempt at another version does not count');
});

test('version compare still works', () => {
  assert.ok(compareVersions('1.7.2', '1.7.1') > 0);
  assert.strictEqual(compareVersions('1.7.1', '1.7.1'), 0);
});

/*
 * updater.start() runs before the window exists, so its first push (the cached
 * result, or a fast check) reaches nobody. Found in a Windows VM on 2026-10-28:
 * with auto-update on, the new version was fetched but never installed. The
 * renderer therefore has to ask for the state once after subscribing.
 */
test('the renderer pulls the update state once after subscribing', () => {
  const fs = require('fs');
  const path = require('path');
  const app = require('./renderer-source.cjs').appSource();
  const sub = app.indexOf("api.on.updateState((st) => onUpdateState(st))");
  const pull = app.indexOf('api.updates.state()');
  assert.ok(sub > 0, 'subscription exists');
  assert.ok(pull > sub, 'the pull comes after the subscription, so nothing falls in between');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  ok   ${t.name}`); } catch (err) { failed++; console.log(`  FAIL ${t.name}\n       ${err.message}`); }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

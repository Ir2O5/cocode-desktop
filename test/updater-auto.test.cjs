'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-auto-test-'));
process.env.CODEX_AGENT_HOME = path.join(root, 'profile');
const { Updater, downloadUrl, selfInstallKind, PLATFORM_KEY } = require('../src/main/updater.cjs');
const { isUpdateIdle } = require('../src/main/update-activity.cjs');
const { buildManifest } = require('../scripts/release/update-manifest.cjs');
const tests = [];
const staging = new Set();
const test = (name, fn) => tests.push({ name, fn });
let seq = 0;
const digest = (data) => crypto.createHash('sha256').update(data).digest('hex');
const mirror = 'https://cocode.oss-cn-hangzhou.aliyuncs.com';

function fixture() {
  const dir = path.join(root, `case-${seq++}`);
  fs.mkdirSync(dir);
  let idle = true, auto = true, quits = 0, preparations = 0, launches = 0;
  const u = new Updater({
    app: { isPackaged: true, getVersion: () => '1.0.0' },
    stateFile: path.join(dir, 'state.json'), getServer: () => 'https://site.example',
    isAuto: () => auto, isIdle: () => idle, requestQuit: () => { quits++; },
    installKind: () => 'appimage', send() {}, launch: async () => { launches++; }
  });
  u.latest = { version: '1.1.0', platforms: { [PLATFORM_KEY]: `${mirror}/CoCode.AppImage` },
    sha256: { [PLATFORM_KEY]: digest('prepared') } };
  u._installAppImage = async (url, tmp) => {
    preparations++;
    const file = path.join(dir, 'next');
    fs.writeFileSync(file, 'prepared');
    staging.add(tmp);
    return { file, target: path.join(dir, 'live'), sha256: digest('prepared') };
  };
  u.stopped = false;
  return { u, dir, setIdle: (v) => { idle = v; }, setAuto: (v) => { auto = v; },
    counts: () => ({ quits, preparations, launches }) };
}

test('fresh install defaults on, an explicit opt-out survives normalization', () => {
  const settings = require('../src/main/settings.cjs');
  assert.strictEqual(settings.loadSettings().autoUpdate, true);
  assert.strictEqual(settings.updateSettings({ autoUpdate: false }).autoUpdate, false);
  assert.strictEqual(settings.loadSettings().autoUpdate, false);
  settings.updateSettings({ autoUpdate: true });
  assert.strictEqual(settings.loadSettings().autoUpdate, true);
});

test('automatic URLs use Cloudflare origin; manual URLs keep the fast bucket', () => {
  const info = { platforms: { [PLATFORM_KEY]: `${mirror}/installer.dmg?version=1` } };
  assert.strictEqual(downloadUrl(info, 'https://site.example', { automatic: true }), 'https://site.example/downloads/installer.dmg');
  assert.strictEqual(downloadUrl(info, 'https://site.example'), info.platforms[PLATFORM_KEY]);
  info.background = { [PLATFORM_KEY]: '/downloads/new.dmg' };
  assert.strictEqual(downloadUrl(info, 'https://site.example', { automatic: true }), 'https://site.example/downloads/new.dmg');
  info.background[PLATFORM_KEY] = '/downloads/%2Fbad.exe';
  assert.throws(() => downloadUrl(info, 'https://site.example', { automatic: true }), /无效/);
});

test('main-process automatic update prepares, launches once and requests quit without renderer', async () => {
  const f = fixture();
  let seen;
  const prepare = f.u._installAppImage;
  f.u._installAppImage = (url, tmp) => { seen = url; return prepare(url, tmp); };
  await Promise.all([f.u.autoTick(), f.u.autoTick()]);
  assert.deepStrictEqual(f.counts(), { quits: 1, preparations: 1, launches: 1 });
  assert.strictEqual(seen, 'https://site.example/downloads/CoCode.AppImage?v=1.1.0');
  assert.strictEqual(f.u.phase, 'restarting');
  await f.u.autoTick();
  assert.strictEqual(f.counts().launches, 1);
});

test('an incomplete manifest or untrusted download cannot start an install', async () => {
  const f = fixture();
  for (const missing of [undefined, '', 'not-a-sha256']) {
    f.u.latest.sha256[PLATFORM_KEY] = missing;
    await assert.rejects(f.u.install(), /SHA-256/);
  }
  assert.strictEqual(f.counts().preparations, 0);
  for (const target of ['https://example.invalid/file', `${mirror}:123/file`, 'http://site.example/file', 'https://user@site.example/file']) {
    for (const automatic of [true, false]) {
      assert.throws(() => downloadUrl({ url: target }, 'https://site.example', { key: 'mac-arm64', automatic }), /受信任/);
    }
  }
});

test('a downloaded manifest cannot redirect a manual download outside the allowlist', async () => {
  const f = fixture();
  let calls = 0;
  const { EventEmitter } = require('events');
  f.u.deps.httpGet = (_url, _opts, cb) => {
    calls++;
    process.nextTick(() => cb({ statusCode: 302, headers: { location: 'https://third-party.invalid/file' }, resume() {} }));
    return new EventEmitter();
  };
  await assert.rejects(f.u._download(`${mirror}/file`, path.join(f.dir, 'payload')), /受信任/);
  assert.strictEqual(calls, 1);
});

test('busy apps may download in the background but never replace or quit', async () => {
  const f = fixture();
  f.setIdle(false);
  await f.u.autoTick();
  assert.deepStrictEqual(f.counts(), { quits: 0, preparations: 1, launches: 0 });
});

test('disabled and development apps do not automatically download or quit', async () => {
  const f = fixture();
  f.setAuto(false);
  await f.u.autoTick();
  f.setAuto(true);
  f.u.deps.app.isPackaged = false;
  await f.u.autoTick();
  assert.deepStrictEqual(f.counts(), { quits: 0, preparations: 0, launches: 0 });
});

test('a task beginning during preparation defers restart; idle polling resumes it', async () => {
  const f = fixture();
  const prepare = f.u._installAppImage;
  f.u._installAppImage = async (...args) => {
    const result = await prepare(...args);
    f.setIdle(false);
    return result;
  };
  await f.u.autoTick();
  assert.strictEqual(f.u.phase, 'ready');
  assert.strictEqual(f.counts().quits, 0);
  f.setIdle(true);
  await f.u.autoTick();
  assert.strictEqual(f.counts().quits, 1);
});

test('turning off automatic updates during download prevents restart', async () => {
  const f = fixture();
  const prepare = f.u._installAppImage;
  f.u._installAppImage = async (...args) => { const result = await prepare(...args); f.setAuto(false); return result; };
  await f.u.autoTick();
  assert.strictEqual(f.u.phase, 'ready');
  assert.strictEqual(f.counts().quits, 0);
});

test('activity appearing during final validation defers the helper and clears retry timestamp', async () => {
  const f = fixture();
  let reads = 0;
  f.u.deps.isIdle = () => ++reads < 2;
  await f.u.autoTick();
  assert.strictEqual(f.u.phase, 'ready');
  assert.strictEqual(f.counts().launches, 0);
  assert.strictEqual(f.u.pending.restartAt, undefined);
  f.u.deps.isIdle = () => true;
  await f.u.autoTick();
  assert.strictEqual(f.counts().quits, 1);
});

test('start owns both timers and stop clears them without renderer participation', async () => {
  const f = fixture();
  f.setIdle(false);
  f.u.lastCheck = Date.now();
  f.setAuto(false);
  f.u._persist();
  f.u.start();
  assert.ok(f.u.timer);
  assert.ok(f.u.autoTimer);
  f.u.stop();
  assert.strictEqual(f.u.timer, null);
  assert.strictEqual(f.u.autoTimer, null);
  await f.u.autoTick();
  assert.strictEqual(f.counts().preparations, 0);
});

test('manual preparation uses the fast URL and never becomes an automatic restart', async () => {
  const f = fixture();
  let seen;
  const prepare = f.u._installAppImage;
  f.u._installAppImage = (url, tmp) => { seen = url; return prepare(url, tmp); };
  await f.u.install();
  await f.u.autoTick();
  assert.strictEqual(seen, `${mirror}/CoCode.AppImage`);
  assert.strictEqual(f.u.pending.automatic, false);
  assert.strictEqual(f.counts().quits, 0);
});

test('download failures are throttled; no browser fallback or quit', async () => {
  const f = fixture();
  let failures = 0;
  f.u._installAppImage = async (_url, tmp) => {
    fs.rmSync(tmp, { recursive: true, force: true });
    failures++;
    throw new Error('network unavailable');
  };
  await assert.rejects(f.u.autoTick(), /network unavailable/);
  await f.u.autoTick();
  assert.strictEqual(failures, 1);
  assert.strictEqual(f.counts().quits, 0);
});

test('helper launch failures remain ready and cannot spin in a restart loop', async () => {
  const f = fixture();
  let launches = 0;
  f.u.deps.launch = async () => { launches++; throw new Error('helper unavailable'); };
  await assert.rejects(f.u.autoTick(), /helper unavailable/);
  assert.strictEqual(f.u.phase, 'ready');
  await f.u.autoTick();
  assert.strictEqual(launches, 1);
  assert.strictEqual(f.counts().quits, 0);
});

test('automatic staging survives recreation and stop prevents pending launch', async () => {
  const f = fixture();
  await f.u.install({ automatic: true });
  const restored = new Updater(f.u.deps);
  restored._restore();
  assert.strictEqual(restored.pending.automatic, true);
  restored.stopped = false;
  restored.stop();
  await restored.autoTick();
  assert.strictEqual(f.counts().launches, 0);
  restored.stopped = false;
  await restored.autoTick();
  assert.strictEqual(f.counts().quits, 1);
});

test('staged payload tampering is rejected before helper launch', async () => {
  const f = fixture();
  await f.u.install({ automatic: true });
  fs.appendFileSync(f.u.pending.file, 'tampered');
  await assert.rejects(f.u.autoTick(), /校验失败/);
  assert.strictEqual(f.counts().launches, 0);
  assert.strictEqual(f.u.phase, 'error');
});

test('idle predicate covers each engine, pending starts, approvals and background work', () => {
  const base = { powerMonitor: { getSystemIdleTime: () => 600 } };
  assert.strictEqual(isUpdateIdle(base), true);
  for (const patch of [
    { powerMonitor: { getSystemIdleTime: () => 599 } }, { requests: 1 }, { quitting: true },
    { engine: { activeTurns: new Map([['a', 'b']]) } },
    { engine: { client: { pending: new Map([['a', {}]]) } } },
    { engine: { requestsInFlight: 1 } },
    { claude: { state: new Map([['a', {}]]) } },
    { gemini: { state: new Map([['a', {}]]) } },
    { gemini: { starting: new Map([['a', Promise.resolve()]]) } },
    { claude: { requests: new Map([['a', {}]]) } },
    { claude: { conns: new Map([['a', { busy: 1 }]]) } },
    { automations: { tasks: [{ lastStatus: 'running' }] } },
    { backgroundShells: { list: () => [{ status: 'running' }] } },
    { pluginLlm: { inflight: new Map([['a', 1]]) } },
    { pluginQuestions: { pending: new Map([['a', {}]]) } },
    { nativeTools: { installing: new Map([['a', {}]]) } },
    { renderQueue: { busy: true } }, { pluginInstaller: { busy: true } }
  ]) assert.strictEqual(isUpdateIdle({ ...base, ...patch }), false, Object.keys(patch).join());
  assert.strictEqual(isUpdateIdle({ powerMonitor: { getSystemIdleTime() { throw new Error('unavailable'); } } }), false);
});

test('engine tracks startup requests and refuses scheduled work once update restart begins', async () => {
  const { Engine } = require('../src/main/engine.cjs');
  let updating = false, completeStart, calls = 0;
  const started = new Promise((resolve) => { completeStart = resolve; });
  const fake = {
    requestsInFlight: 0, isUpdating: () => updating,
    start: async () => {
      await started;
      fake.client = { alive: true, request: async () => { calls++; return {}; } };
    }
  };
  const pending = Engine.prototype.request.call(fake, 'thread/start', {});
  assert.strictEqual(fake.requestsInFlight, 1);
  updating = true;
  completeStart();
  await assert.rejects(pending, /正在重启/);
  assert.strictEqual(fake.requestsInFlight, 0);
  await assert.rejects(Engine.prototype.request.call(fake, 'turn/start', {}), /正在重启/);
  assert.strictEqual(calls, 0);
});

test('Windows helper preserves special paths without cmd expansion and keeps /D last', async () => {
  const f = fixture();
  const file = "C:\\Apps\\O'Brien & 50%\\Setup.exe";
  const exec = "C:\\Apps\\O'Brien & 50%\\CoCode.exe";
  const script = f.u._windowsScript({ file }, exec, 12345);
  assert.ok(script.includes('Get-Process -Id 12345'));
  assert.ok(script.includes("C:\\Apps\\O''Brien & 50%\\Setup.exe"));
  // /D must stay the last token and unquoted: Start-Process -ArgumentList used
  // to quote a path containing spaces, which made NSIS ignore it.
  assert.ok(script.includes("$installerArgs = '/S --updated --no-start' + $permissionArg + ' /D=' + $installDir"));
  assert.ok(script.includes("$permissionArg = ' /COCODEUSER=' + $userSid"), 'the elevated installer receives the normal user SID');
  assert.ok(script.includes('$repairAcl = $true'), 'repair is armed only after the write probe fails');
  assert.ok(script.includes('if ($repairAcl -and $userSid)'), 'process-only elevation does not widen the install folder');
  assert.ok(script.includes("$psi.Arguments = $installerArgs"));
  assert.ok(script.includes('-Verb RunAs'), 'needs UAC for a read-only install directory');
  assert.ok(script.includes('install directory is not writable by the current user'));
  assert.ok(script.includes('CoCode processes still running'));
  assert.ok(!script.includes('"/D='));
  assert.ok(script.includes('Get-Process CoCode'));
  assert.ok(script.includes("  Start-Process -FilePath 'C:\\Apps\\O''Brien & 50%\\CoCode.exe' -WorkingDirectory $installDir\n}"));
  assert.ok(script.includes("$log = 'C:\\Apps\\O''Brien & 50%\\install.log'"));
  assert.ok(script.includes('Add-Content -LiteralPath $log'));
  let launch;
  f.u.deps.launch = async (...args) => { launch = args; };
  await f.u._launchWindows({ file, tmp: f.dir });
  assert.ok(launch[0].endsWith('cmd.exe'));
  assert.deepStrictEqual(launch[1].slice(0, 3), ['/d', '/s', '/c']);
  assert.ok(launch[1][3].includes('-EncodedCommand'));
  assert.strictEqual(launch[2].windowsHide, true);
  assert.strictEqual(launch[2].windowsVerbatimArguments, true);
  const encoded = launch[1][3].match(/-EncodedCommand ([A-Za-z0-9+/=]+)"$/)[1];
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
  assert.ok(decoded.includes(path.join(f.dir, 'update-helper.ps1').replace(/'/g, "''")));
  assert.ok(fs.readFileSync(path.join(f.dir, 'update-helper.ps1'), 'utf8').includes("C:\\Apps\\O''Brien & 50%\\Setup.exe"));
  const nsis = fs.readFileSync(path.join(__dirname, '../build/installer.nsh'), 'utf8');
  assert.ok(!nsis.includes('/IM "codex.exe"'));
  assert.ok(!nsis.includes('/IM "opencode.exe"'));
  // Engines left behind by a slow shutdown are closed by install-dir path, so
  // a user's own Codex/opencode session is never touched.
  assert.ok(nsis.includes('cocodeCloseInstallDirProcesses'));
  assert.ok(nsis.includes('StartsWith($$root'));
  assert.doesNotMatch(nsis, /taskkill\s+.*\/IM\b/i);
  const enumerate = nsis.indexOf('Get-Process -ErrorAction');
  for (const guard of ['IsNullOrWhiteSpace', 'GetPathRoot', 'CoCode.exe") -PathType Leaf', 'resources\\app.asar") -PathType Leaf']) {
    assert.ok(nsis.indexOf(guard) >= 0 && nsis.indexOf(guard) < enumerate, `missing install-root guard: ${guard}`);
  }
  for (const hook of ['customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
    assert.ok(nsis.includes(`!macro ${hook}\n  !insertmacro cocodeCheckOldUninstall`));
  }
  assert.ok(nsis.includes('${GetOptions} $R0 "--no-start" $R1'), 'silent updates can suppress the elevated relaunch');
  assert.ok(nsis.includes('cocodeRepairUpdateAcl'), 'the installer repairs update permissions');
  assert.ok(nsis.includes('icacls.exe') && nsis.includes('/grant'), 'the interactive user gets modify rights');
  assert.ok(nsis.includes('ProgramFiles') && nsis.includes('ProgramData'), 'system-wide roots are never widened');
  assert.ok(/\$\{If\} \$\{Errors\}\s+Exec '"\$INSTDIR\\CoCode\.exe"'/.test(nsis), 'manual installs still start the app');
  assert.match(nsis, /MessageBox .*uninstallFailed.* \/SD IDOK\s+SetErrorLevel 2\s+Quit/);

  // Replace electron-builder's two-shot CHECK_APP_RUNNING (which gives up with
  // "CoCode 无法关闭" while a renderer/helper is still exiting) with a loop that
  // waits until every CoCode process in the install directory is gone.
  assert.ok(nsis.includes('!macro customCheckAppRunning'));
  assert.ok(nsis.includes('Get-CimInstance -ClassName Win32_Process'));
  assert.ok(nsis.includes('cocodeCheckLoop:'));
  assert.ok(nsis.includes('IntCmp $R1 1 0 cocodeCheckOk cocodeCheckOk'));
  assert.ok(!nsis.includes('$$ErrorActionPreference = "Stop"'));

  // Rebuild the PowerShell script from the NSIS FileWrite lines so an escaping
  // mistake (a bare $root that NSIS would expand, or an unbalanced block) fails
  // here instead of on a user's Windows machine.
  const ps = nsis.split(/\r?\n/)
    .map((line) => line.match(/^\s*FileWrite \$0 '(.*)'\s*$/))
    .filter(Boolean)
    .map((m) => m[1].replace(/\$\$/g, '$').replace(/\$\\r\$\\n/g, '\n'))
    .join('');
  assert.ok(ps.includes('param([string]$root)'));
  assert.ok(ps.includes('param([string]$root, [string]$sid)'));
  assert.ok(ps.includes('Stop-Process -Id $procId -Force'));
  assert.ok(ps.includes('Win32_ComputerSystem'));
  assert.ok(ps.includes('icacls.exe'));
  assert.ok(ps.includes('$full -notmatch'));
  assert.ok(ps.includes('exit 1'));
  assert.ok(!ps.includes('$$'), 'NSIS escape leaked into the PowerShell script');
  assert.strictEqual((ps.match(/\{/g) || []).length, (ps.match(/\}/g) || []).length);
});

test('SHA256 rejects corrupt downloads and accepts valid checksums case-insensitively', async () => {
  const f = fixture();
  const file = path.join(f.dir, 'payload');
  fs.writeFileSync(file, 'test data');
  await assert.rejects(f.u._verifyDownload(file), /校验失败/);
  f.u.expectedHash = '0'.repeat(64);
  await assert.rejects(f.u._verifyDownload(file), /校验失败/);
  f.u.expectedHash = digest('test data').toUpperCase();
  assert.strictEqual(await f.u._verifyDownload(file), digest('test data'));
});

test('automatic downloads refuse redirects that would consume the fast bucket', async () => {
  const f = fixture();
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'https://bucket.example/installer.exe' });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  f.u.deps.httpGet = (_url, opts, cb) => http.get(`http://127.0.0.1:${server.address().port}/redirect`, opts, cb);
  f.u.installAutomatic = true;
  try {
    await assert.rejects(f.u._download(`${f.u.deps.getServer()}/redirect`, path.join(f.dir, 'payload')), /外部存储/);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('manifest generation publishes both Windows EXEs and all six slow routes with hashes', () => {
  const files = {};
  for (const platform of ['mac', 'win', 'linux']) for (const arch of ['arm64', 'x64']) {
    const name = platform === 'mac' ? `CoCode-1.2.3-mac-${arch}.dmg`
      : platform === 'win' ? `CoCode-1.2.3-win-${arch}.zip`
        : `CoCode-1.2.3-linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`;
    files[name] = 'a'.repeat(64);
    if (platform === 'win') files[`CoCode-Setup-1.2.3-win-${arch}.exe`] = 'b'.repeat(64);
  }
  const previous = { url: 'https://bucket.example/old.dmg', notes: 'keep notes', custom: true };
  const info = buildManifest(previous, '1.2.3', files);
  assert.strictEqual(info.notes, previous.notes);
  assert.strictEqual(info.custom, true);
  assert.strictEqual(Object.keys(info.background).length, 6);
  assert.strictEqual(info.updaters['win-arm64'], 'https://bucket.example/CoCode-Setup-1.2.3-win-arm64.exe');
  assert.strictEqual(info.sha256['win-arm64'], 'b'.repeat(64));
  assert.strictEqual(info.url, info.platforms['mac-arm64']);
  const versioned = buildManifest({ ...previous, url: 'https://bucket.example/releases/1.2.2/old.dmg' }, '1.2.3', files);
  assert.strictEqual(versioned.updaters['win-arm64'], 'https://bucket.example/releases/1.2.3/CoCode-Setup-1.2.3-win-arm64.exe');
  delete files['CoCode-Setup-1.2.3-win-arm64.exe'];
  assert.throws(() => buildManifest(previous, '1.2.3', files), /Missing artifact/);
});

test('Linux self-update is no longer opt-in and still respects the kill switch', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/updater.cjs'), 'utf8');
  assert.ok(!source.includes("COCODE_SELF_UPDATE === '1'"));
  const saved = process.env.COCODE_SELF_UPDATE;
  try { process.env.COCODE_SELF_UPDATE = '0'; assert.strictEqual(selfInstallKind(), null); }
  finally { if (saved === undefined) delete process.env.COCODE_SELF_UPDATE; else process.env.COCODE_SELF_UPDATE = saved; }
});

test('AppImage restart preserves an explicit no-sandbox flag but never adds it by default', () => {
  const f = fixture();
  const pending = { target: '/tmp/live', file: '/tmp/next', tmp: f.dir };
  const argv = process.argv;
  try {
    process.argv = argv.filter((arg) => arg !== '--no-sandbox');
    assert.ok(!f.u._appImageScript(pending).includes('"$APP" --no-sandbox'));
    process.argv = [...process.argv, '--no-sandbox'];
    assert.ok(f.u._appImageScript(pending).includes('"$APP" --no-sandbox'));
  } finally { process.argv = argv; }
});

test('real AppImage helper atomically replaces an image and restores it on early startup failure', () => {
  for (const crash of [false, true]) {
    const f = fixture();
    const app = path.join(f.dir, "CoCode's AppImage");
    const next = path.join(f.dir, 'next');
    const marker = path.join(f.dir, 'started');
    const quotedMarker = `'${marker.replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(app, `#!/bin/sh\nprintf old >> ${quotedMarker}\n`, { mode: 0o755 });
    fs.writeFileSync(next, `#!/bin/sh\nprintf new >> ${quotedMarker}\n${crash ? 'exit 1' : 'sleep 0.2'}\n`, { mode: 0o755 });
    const script = path.join(f.dir, 'helper.sh');
    fs.writeFileSync(script, f.u._appImageScript({ target: app, file: next, tmp: f.dir })
      .replace(`while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done`, ':')
      .replace('sleep 5', 'sleep 0.05'));
    assert.strictEqual(spawnSync('/bin/sh', ['-n', script]).status, 0);
    const result = spawnSync('/bin/sh', [script], { timeout: 5000, env: { ...process.env, APPIMAGE: 'stale', APPDIR: 'stale' } });
    assert.strictEqual(result.status, 0, result.stderr?.toString());
    assert.strictEqual(fs.readFileSync(marker, 'utf8'), crash ? 'newold' : 'new');
    assert.ok(fs.readFileSync(app, 'utf8').includes(crash ? 'printf old' : 'printf new'));
    assert.ok(fs.existsSync(`${app}.previous-${path.basename(f.dir)}`) !== crash);
  }
});

(async () => {
  let failed = 0;
  try {
    for (const { name, fn } of tests) {
      try { await fn(); console.log(`  ok  ${name}`); }
      catch (err) { failed++; console.error(`  FAIL ${name}: ${err.stack}`); }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    for (const dir of staging) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();

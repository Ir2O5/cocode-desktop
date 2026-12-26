'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { Updater, PLATFORM_KEY } = require('../src/main/updater.cjs');
const roots = new Set();
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function macCopyEnv(dir) {
  if (process.platform === 'darwin') return process.env;
  const bin = path.join(dir, 'mac-fixture-bin');
  fs.mkdirSync(bin);
  // The fixture contains just regular files and executable mode bits. macOS
  // exercises ditto itself; Linux still performs the copy, rename and rollback.
  fs.writeFileSync(path.join(bin, 'ditto'), '#!/bin/sh\nexec cp -pR "$1" "$2"\n', { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

function fixture(kind = 'mac') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-update-test-'));
  roots.add(dir);
  const live = path.join(dir, 'Running.app');
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(live, 'original'), 'keep running');
  const version = { value: '1.0.0' };
  const events = [], commands = [], launches = [];
  const updater = new Updater({
    app: { isPackaged: true, getVersion: () => version.value, getPath: () => `${live}/Contents/MacOS/CoCode`, quit: () => { throw new Error('must not quit'); } },
    stateFile: path.join(dir, 'state.json'), getServer: () => 'https://updates.example.invalid',
    isAuto: () => false, installKind: () => kind, send: (_name, st) => events.push(st),
    launch: async (...args) => launches.push(args),
    run: async (command, args) => {
      commands.push({ command, args });
      if (command === 'hdiutil' && args[0] === 'attach') fs.mkdirSync(path.join(args.at(-1), 'CoCode.app'));
      if (command === 'ditto') fs.mkdirSync(args.at(-1));
      return { stdout: command.includes('PlistBuddy') ? '1.1.0\n' : '' };
    }
  });
  const data = Buffer.alloc(kind === 'win' ? 10 * 1024 * 1024 : 16);
  if (kind === 'win') data.write('MZ');
  updater.latest = { version: '1.1.0', platforms: { [PLATFORM_KEY]: kind === 'win' ? '/update.exe' : '/update.dmg' },
    sha256: { [PLATFORM_KEY]: require('crypto').createHash('sha256').update(data).digest('hex') } };
  updater._download = async (_url, file) => {
    roots.add(path.dirname(file));
    fs.writeFileSync(file, data);
    updater.downloadedBytes = 16;
    updater.totalBytes = 16;
    updater.progress = 100;
    updater._publish();
  };
  return { updater, dir, live, version, events, commands, launches };
}

test('preparation is idempotent, emits both stages and never quits or launches an installer', async () => {
  const f = fixture();
  const a = f.updater.install();
  const b = f.updater.install();
  assert.strictEqual(a, b, 'repeat click joins the same promise');
  const result = await a;
  assert.strictEqual(result.ready, true);
  assert.strictEqual(f.updater.state().ready, true);
  assert.strictEqual(f.updater.state().installing, false);
  assert.strictEqual(f.launches.length, 0);
  assert.ok(f.events.some((s) => s.phase === 'downloading'));
  assert.ok(f.events.some((s) => s.phase === 'installing' && s.progress === 80));
  assert.strictEqual(f.events.at(-1).phase, 'ready');
  assert.strictEqual(fs.readFileSync(path.join(f.live, 'original'), 'utf8'), 'keep running');
  const count = f.commands.length;
  await f.updater.install();
  assert.strictEqual(f.commands.length, count, 'ready state is not reinstalled');
});

test('ready state survives process recreation and clears after the new version starts', async () => {
  const f = fixture();
  await f.updater.install();
  const restored = new Updater(f.updater.deps);
  restored._restore();
  assert.strictEqual(restored.state().phase, 'ready');
  assert.strictEqual(restored.state().progress, 100);
  f.version.value = '1.1.0';
  const updated = new Updater(f.updater.deps);
  updated._restore();
  assert.strictEqual(updated.state().phase, 'idle');
  assert.strictEqual(updated.pending, null);
});

test('only explicit restart launches the helper, and the script waits for the current PID', async () => {
  const f = fixture();
  await assert.rejects(f.updater.restart(), /尚未准备/);
  await f.updater.install();
  const a = f.updater.restart();
  const b = f.updater.restart();
  assert.strictEqual(a, b);
  await a;
  assert.strictEqual(f.launches.length, 1);
  assert.strictEqual(f.updater.state().phase, 'restarting');
  const script = fs.readFileSync(f.launches[0][1][0], 'utf8');
  assert.ok(script.includes(`while kill -0 ${process.pid}`));
  assert.ok(!script.includes('hdiutil attach'), 'the install image was already validated and staged');
  assert.strictEqual(spawnSync('/bin/sh', ['-n', f.launches[0][1][0]]).status, 0);
  assert.strictEqual(fs.readFileSync(path.join(f.live, 'original'), 'utf8'), 'keep running');
});

test('a restart that came back on the old version reports failure instead of offering the same restart again', async () => {
  const f = fixture();
  await f.updater.install();
  await f.updater.restart();
  const tmp = f.updater.pending.tmp;
  roots.add(tmp);
  fs.writeFileSync(path.join(tmp, 'install.log'), "mv: rename CoCode.app: Operation not permitted\n");
  // The helper rolled back and reopened 1.0.0.
  const rolledBack = new Updater(f.updater.deps);
  rolledBack._restore();
  const st = rolledBack.state();
  assert.strictEqual(st.phase, 'error');
  assert.strictEqual(st.ready, false);
  assert.strictEqual(rolledBack.pending, null);
  assert.match(st.error, /没有替换成功/);
  assert.match(st.error, /Operation not permitted/);
  assert.strictEqual(st.manual, true, 'the same version is offered as a download, not another self-install');
  assert.strictEqual(st.auto, false);
  assert.ok(!fs.existsSync(tmp), 'staged bundle is reclaimed');
  // A later start keeps the verdict instead of looping.
  const again = new Updater(f.updater.deps);
  again._restore();
  assert.strictEqual(again.state().ready, false);
  assert.strictEqual(again.state().manual, true);
  // A newer release gets a fresh self-install attempt.
  again.latest = { ...again.latest, version: '1.2.0' };
  assert.strictEqual(again.state().manual, false);
  // Installing the version by hand clears everything.
  f.version.value = '1.1.0';
  const updated = new Updater(f.updater.deps);
  updated._restore();
  assert.strictEqual(updated.state().phase, 'idle');
  assert.strictEqual(updated.failedVersion, null);
});

test('mac helper stages beside the app and keeps a same-filesystem rollback bundle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-update-shell-'));
  roots.add(dir);
  const live = path.join(dir, 'CoCode.app');
  const staged = path.join(dir, 'CoCode.new.app');
  const tmp = path.join(dir, 'cocode-update-test');
  const newPid = path.join(dir, 'new.pid');
  const shq = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
  for (const [root, body] of [
    [live, "printf old > \"$HERE/old.txt\"\n"],
    [staged, `printf new > ${shq(path.join(dir, 'launch.txt'))}\necho $$ > ${shq(newPid)}\nsleep 30\n`]
  ]) {
    const macos = path.join(root, 'Contents', 'MacOS');
    fs.mkdirSync(macos, { recursive: true });
    const exe = path.join(macos, 'CoCode');
    const marker = path.join(root, 'old.txt');
    fs.writeFileSync(exe, root === live
      ? `#!/bin/sh\nprintf old > ${shq(marker)}\n`
      : `#!/bin/sh\nprintf new > ${shq(path.join(dir, 'launch.txt'))}\necho $$ > ${shq(newPid)}\nsleep 30\n`);
    fs.chmodSync(exe, 0o755);
  }
  fs.writeFileSync(path.join(live, 'old.txt'), 'old');
  fs.mkdirSync(tmp);
  const updater = fixture().updater;
  const script = path.join(tmp, 'install.sh');
  fs.writeFileSync(script, updater._script(live, staged, tmp, {
    waitPid: 99999999, probeSeconds: 1, verifySignature: false
  }));
  assert.strictEqual(spawnSync('/bin/sh', ['-n', script]).status, 0);
  const result = spawnSync('/bin/sh', [script], { env: macCopyEnv(dir), timeout: 10000 });
  try {
    assert.strictEqual(result.status, 0, String(result.stderr || ''));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'launch.txt'), 'utf8'), 'new');
    const backups = fs.readdirSync(dir).filter((name) => name.startsWith('CoCode.app.cocode-old-'));
    assert.strictEqual(backups.length, 1, 'the old bundle survives beside the live app');
    assert.strictEqual(fs.readFileSync(path.join(dir, backups[0], 'old.txt'), 'utf8'), 'old');
  } finally {
    try { process.kill(Number(fs.readFileSync(newPid, 'utf8')), 'SIGTERM'); } catch (_) {}
  }
});

test('an incomplete staged bundle leaves the current app untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-update-incomplete-'));
  roots.add(dir);
  const live = path.join(dir, 'CoCode.app');
  const staged = path.join(dir, 'CoCode.new.app');
  const tmp = path.join(dir, 'cocode-update-test');
  const liveMac = path.join(live, 'Contents', 'MacOS');
  fs.mkdirSync(liveMac, { recursive: true });
  fs.writeFileSync(path.join(liveMac, 'CoCode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(staged);
  fs.mkdirSync(tmp);
  const updater = fixture().updater;
  const script = path.join(tmp, 'install.sh');
  fs.writeFileSync(script, updater._script(live, staged, tmp, {
    waitPid: 99999999, probeSeconds: 1, verifySignature: false
  }));
  const result = spawnSync('/bin/sh', [script], { env: macCopyEnv(dir), timeout: 10000 });
  assert.notStrictEqual(result.status, 0);
  assert.ok(fs.existsSync(path.join(liveMac, 'CoCode')), 'live app is still in place');
  assert.ok(!fs.readdirSync(dir).some((name) => name.startsWith('CoCode.app.cocode-old-')), 'nothing was moved');
});

test('mac helper restores and reopens the previous app when the replacement exits at startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-update-rollback-'));
  roots.add(dir);
  const live = path.join(dir, 'CoCode.app');
  const staged = path.join(dir, 'CoCode.new.app');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/sh\n"$1/Contents/MacOS/CoCode"\n', { mode: 0o755 });
  for (const [app, entry] of [
    [live, '#!/bin/sh\nprintf old > "$COCODE_TEST_REOPENED"\n'],
    [staged, '#!/bin/sh\nexit 1\n']
  ]) {
    const exe = path.join(app, 'Contents', 'MacOS', 'CoCode');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, entry, { mode: 0o755 });
  }
  const reopened = path.join(dir, 'reopened');
  const script = path.join(dir, 'install.sh');
  fs.writeFileSync(script, fixture().updater._script(live, staged, dir, {
    waitPid: 99999999, probeSeconds: 1, verifySignature: false
  }));
  const result = spawnSync('/bin/sh', [script], {
    env: { ...process.env, PATH: `${bin}${path.delimiter}${macCopyEnv(dir).PATH}`, COCODE_TEST_REOPENED: reopened },
    timeout: 10000
  });
  assert.strictEqual(result.status, 1);
  assert.strictEqual(fs.readFileSync(reopened, 'utf8'), 'old');
  assert.match(fs.readFileSync(path.join(dir, 'install.log'), 'utf8'), /restored the previous version/);
});

test('failed validation records an error, detaches the image, and permits retry', async () => {
  const f = fixture();
  const run = f.updater.deps.run;
  f.updater.deps.run = async (command, args) => {
    if (command === 'codesign') throw new Error('signature failed');
    return run(command, args);
  };
  await assert.rejects(f.updater.install(), /signature failed/);
  assert.strictEqual(f.updater.state().phase, 'error');
  assert.strictEqual(f.updater.state().installing, false);
  assert.ok(f.commands.some((c) => c.command === 'hdiutil' && c.args[0] === 'detach'));
  assert.strictEqual(f.launches.length, 0);
  f.updater.deps.run = run;
  await f.updater.install();
  assert.strictEqual(f.updater.state().phase, 'ready');
});

test('interrupted downloads are not restored as an eternally running update', () => {
  const f = fixture();
  f.updater._phase('downloading', 50);
  const restored = new Updater(f.updater.deps);
  restored._restore();
  assert.strictEqual(restored.state().phase, 'error');
  assert.match(restored.state().error, /中断/);
});

test('Windows stages its installer but does not execute it before restart', async () => {
  const f = fixture('win');
  await f.updater.install();
  assert.strictEqual(f.launches.length, 0);
  await f.updater.restart();
  assert.strictEqual(f.launches.length, 1);
  const encoded = f.launches[0][1].at(-1).match(/-EncodedCommand ([A-Za-z0-9+/=]+)"$/)[1];
  const bootstrap = Buffer.from(encoded, 'base64').toString('utf16le');
  const helper = path.join(f.updater.pending.tmp, 'update-helper.ps1');
  assert.ok(bootstrap.includes(helper.replace(/'/g, "''")));
  const script = fs.readFileSync(helper, 'utf8');
  assert.ok(script.includes("--updated"));
  assert.ok(script.includes("'/S --updated --no-start' + $permissionArg + ' /D='"));
  assert.ok(script.includes('Wait-Process -Timeout 30'));
});

test('a vanished staged package fails safely without exiting', async () => {
  const f = fixture();
  await f.updater.install();
  fs.rmSync(f.updater.pending.staged, { recursive: true });
  await assert.rejects(f.updater.restart(), /不存在/);
  assert.strictEqual(f.launches.length, 0);
  assert.strictEqual(f.updater.state().phase, 'error');
  await f.updater.install();
  assert.strictEqual(f.updater.state().ready, true);
});

test('completion toast lasts eight seconds and restart remains an explicit, confirmed action', async () => {
  const vm = require('vm');
  const context = vm.createContext({ window: { Features: {}, Settings: { updateStateChanged() {} } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/features/update-badge.js'), 'utf8'), context);
  const notes = [];
  const S = { settings: {}, runningThreads: new Set() };
  let restarts = 0, installs = 0, confirmed = false;
  const api = { updates: { restart: async () => { restarts++; }, install: async () => { installs++; }, seen: async () => {} } };
  const badge = context.window.Features.updateBadge({
    $: () => null, S, api, tr: (s) => s, toast: (message, opts) => notes.push(opts),
    dialog: async () => confirmed
  });
  const ready = { available: true, latest: '1.1.0', targetVersion: '1.1.0', ready: true, phase: 'ready', auto: true };
  badge.onUpdateState(ready);
  badge.onUpdateState(ready);
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(notes[0].kind, 'update');
  assert.strictEqual(notes[0].timeout, 8000);
  assert.strictEqual(restarts, 0);
  assert.strictEqual(installs, 0);
  S.runningThreads.add('busy');
  await notes[0].action.onClick();
  assert.strictEqual(restarts, 0);
  confirmed = true;
  await notes[0].action.onClick();
  assert.strictEqual(restarts, 1);
  badge.onUpdateState({ available: true, auto: true, installing: true, phase: 'downloading' });
  assert.strictEqual(installs, 0);
});

test('real loopback downloads report bytes, reject broken bodies and reset redirect limits', async () => {
  const f = fixture();
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect' || req.url === '/loop') {
      res.writeHead(302, { Location: req.url === '/loop' ? '/loop' : '/ok' }); res.end(); return;
    }
    res.writeHead(200, { 'Content-Length': 8 });
    res.write('1234');
    setTimeout(() => req.url === '/cut' ? res.destroy() : res.end('5678'), 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  f.updater.deps.httpGet = (url, opts, cb) => http.get(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, opts, cb);
  f.updater._download = Updater.prototype._download;
  const base = f.updater.deps.getServer();
  const file = path.join(f.dir, 'download');
  f.updater._phase('downloading', 0);
  try {
    await f.updater._download(`${base}/redirect`, file);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '12345678');
    assert.strictEqual(f.updater.state().downloadedBytes, 8);
    assert.ok(f.events.some((s) => s.progress === 50));
    await assert.rejects(f.updater._download(`${base}/cut`, file), /中断|不完整/);
    await assert.rejects(f.updater._download(`${base}/loop`, file), /重定向过多/);
    await f.updater._download(`${base}/redirect`, file);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('install IPC does not quit; only the distinct restart IPC can quit', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');
  const install = src.slice(src.indexOf("handle('updates:install'"), src.indexOf("handle('updates:restart'"));
  assert.ok(!install.includes('app.quit'));
  assert.ok(src.slice(src.indexOf("handle('updates:restart'"), src.indexOf("handle('updates:seen'")).includes('requestUpdateQuit()'));
});

test('a Windows restart in progress is not declared failed while the installer is still running', async () => {
  const f = fixture('win');
  await f.updater.install();
  await f.updater.restart();
  const pending = f.updater.pending;
  const tmp = pending.tmp;
  roots.add(tmp);
  assert.strictEqual(f.updater.state().phase, 'restarting');
  assert.strictEqual(f.updater.blocksRpc('thread/list'), true, 'the instance actually quitting still blocks requests');
  // The old window came back before the installer finished; keep the staging
  // file and wait instead of deleting it and reporting a rollback.
  const early = new Updater(f.updater.deps);
  early._restore();
  assert.strictEqual(early.state().phase, 'restarting');
  assert.strictEqual(early.state().ready, false);
  assert.ok(early.pending && early.pending.tmp === tmp);
  assert.ok(fs.existsSync(tmp), 'staging survives an early old-version start');
  const { Engine } = require('../src/main/engine.cjs');
  const engine = {
    requestsInFlight: 0,
    isUpdating: (method) => early.blocksRpc(method),
    client: { alive: true, request: async (method) => method }
  };
  for (const method of ['thread/list', 'thread/read', 'thread/resume', 'thread/turns/list']) {
    assert.strictEqual(await Engine.prototype.request.call(engine, method, {}), method);
  }
  for (const method of ['turn/start', 'thread/start', 'thread/archive', 'thread/delete']) {
    await assert.rejects(Engine.prototype.request.call(engine, method, {}), /正在重启/);
  }
  await assert.rejects(early.restart(), /安装程序尚未完成/, 'cannot request another quit while observing');
  // A stale launch (older than the grace window) is a real rollback.
  const state = JSON.parse(fs.readFileSync(f.updater.deps.stateFile, 'utf8'));
  state.pending.launchedAt = Date.now() - 4 * 60 * 1000;
  fs.writeFileSync(f.updater.deps.stateFile, JSON.stringify(state));
  const late = new Updater(f.updater.deps);
  late._restore();
  assert.strictEqual(late.state().phase, 'error');
  assert.match(late.state().error, /没有替换成功/);
});

test('a recorded Windows installer failure skips the grace period and offers a manual installer', async () => {
  const f = fixture('win');
  await f.updater.install();
  await f.updater.restart();
  const { tmp } = f.updater.pending;
  roots.add(tmp);
  fs.writeFileSync(path.join(tmp, 'install.log'), [
    '\ufeff2026-11-25T02:10:54.7193689+08:00 update helper started',
    '2026-11-25T02:13:12.7731385+08:00 Installer exit code 2',
    ''
  ].join('\r\n'));

  const restored = new Updater(f.updater.deps);
  restored._restore();
  const state = restored.state();
  assert.strictEqual(state.phase, 'error');
  assert.strictEqual(state.manual, true);
  assert.match(state.error, /退出码 2，可能是旧版卸载失败/);
  assert.doesNotMatch(state.error, /update helper started/);
  assert.ok(!fs.existsSync(tmp), 'staging is reclaimed only after a terminal failure');
});

test('a helper-reported UAC failure is terminal immediately and says why', async () => {
  const f = fixture('win');
  await f.updater.install();
  await f.updater.restart();
  const { tmp } = f.updater.pending;
  roots.add(tmp);
  fs.writeFileSync(path.join(tmp, 'install.log'), [
    '\ufeff2026-12-27T04:00:00.0000000+08:00 update helper started',
    '2026-12-27T04:00:01.0000000+08:00 install directory is not writable by the current user',
    '2026-12-27T04:00:01.0000000+08:00 UAC not granted: The operation was canceled by the user',
    '2026-12-27T04:00:01.0000000+08:00 update failed: UAC not granted: The operation was canceled by the user',
    ''
  ].join('\r\n'));
  const restored = new Updater(f.updater.deps);
  restored._restore();
  const state = restored.state();
  assert.strictEqual(state.phase, 'error');
  assert.strictEqual(state.manual, true);
  assert.match(state.error, /管理员授权/);
  assert.doesNotMatch(state.error, /退出码/);
  assert.ok(!fs.existsSync(tmp), 'a terminal helper failure releases its staging files');
});

test('a post-install version mismatch is reported from the helper log', async () => {
  const f = fixture('win');
  await f.updater.install();
  await f.updater.restart();
  const pending = f.updater.pending;
  roots.add(pending.tmp);
  fs.writeFileSync(path.join(pending.tmp, 'install.log'), [
    '\ufeff2026-12-27T04:00:00.0000000+08:00 installed version: 2.3.6.0',
    '2026-12-27T04:00:00.0000000+08:00 update failed: Version mismatch: expected 2.3.7, found 2.3.6.0',
    ''
  ].join('\r\n'));
  f.updater._failedSwap(pending, null);
  const state = f.updater.state();
  assert.strictEqual(state.phase, 'error');
  assert.match(state.error, /安装后版本没有更新/);
  assert.match(state.error, /expected 2\.3\.7, found 2\.3\.6\.0/);
});

test('restart snapshots permissions before launching the replacement helper', async () => {
  const f = fixture();
  await f.updater.install();
  const calls = [];
  f.updater.deps.beforeReplace = async () => { calls.push('snapshot'); };
  const launch = f.updater.deps.launch;
  f.updater.deps.launch = async (...args) => { calls.push('launch'); return launch(...args); };
  await f.updater.restart();
  assert.deepEqual(calls, ['snapshot', 'launch']);
});

(async () => {
  let failed = 0;
  try {
    for (const { name, fn } of tests) {
      try { await fn(); console.log(`  ok  ${name}`); }
      catch (err) { failed++; console.error(`  FAIL ${name}: ${err.stack}`); }
    }
  } finally {
    for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();

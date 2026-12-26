'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Updater } = require('../src/main/updater.cjs');

(async () => {
  const calls = [];
  const updater = new Updater({
    launch: async (command, args, options) => calls.push({ command, args, options })
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cocode % & ' 测试-"));
  try {
    const pending = {
      file: 'C:\\Users\\Example User\\Temp\\CoCode-Setup.exe',
      tmp,
      version: '2.1.12'
    };
    await updater._launchWindows(pending);
    assert.strictEqual(calls.length, 1);
    const { command, args, options } = calls[0];
    assert.ok(command.toLowerCase().endsWith('\\system32\\cmd.exe'));
    assert.strictEqual(options.detached, true, 'the cmd wrapper must outlive the app');
    assert.strictEqual(options.windowsVerbatimArguments, true, 'preserve cmd outer quotes without libuv escaping');
    assert.strictEqual(options.windowsHide, true, 'the update helper must remain hidden');
    assert.strictEqual(options.stdio, 'ignore');
    assert.strictEqual(options.cwd, path.dirname(tmp), 'the detached helper cannot lock the installation or staging directory');
    assert.deepStrictEqual(args.slice(0, 3), ['/d', '/s', '/c']);
    assert.ok(args[3].startsWith('""') && args[3].endsWith('"'));
    assert.ok(args[3].includes('-WindowStyle Hidden -EncodedCommand '));
    assert.ok(args[3].length < 8191, 'the bootstrap must fit cmd command-line limits');
    assert.ok(!args[3].includes(tmp), 'cmd must not expand special characters in user paths');
    const encoded = args[3].match(/-EncodedCommand ([A-Za-z0-9+/=]+)"$/)[1];
    const bootstrap = Buffer.from(encoded, 'base64').toString('utf16le');
    const helper = path.join(tmp, 'update-helper.ps1');
    assert.ok(bootstrap.includes(helper.replace(/'/g, "''")));
    assert.ok(bootstrap.includes('[ScriptBlock]::Create([IO.File]::ReadAllText('));
    const script = fs.readFileSync(helper, 'utf8');
    assert.ok(script.includes("'C:\\Users\\Example User\\Temp\\CoCode-Setup.exe'"));
    assert.ok(script.includes("'/S --updated --no-start' + $permissionArg + ' /D='"), 'preserve in-place NSIS installation without an elevated relaunch');
    assert.ok(script.includes('/COCODEUSER=') && script.includes('$userSid'), 'pass the normal user SID for the permission repair');
    assert.ok(script.includes('-Verb RunAs'), 'elevate the installer when the install folder needs it');
    assert.ok(script.includes('update failed: '), 'mark terminal helper failures for the next start');
    assert.ok(script.includes(`$psi.WorkingDirectory = '${tmp.replace(/'/g, "''")}'`), 'installer runs from staging');
    assert.ok(script.includes("StartsWith('2.1.12')"), 'preserve installed-version validation');
    assert.ok(script.includes('Wait-Process -Timeout 30'), 'preserve parent exit synchronization');
    console.log('ok: detached cmd launches a hidden helper with encoded paths and retains update safeguards');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

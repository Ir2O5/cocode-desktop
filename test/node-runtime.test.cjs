'use strict';

/*
 * Private Node.js for connectors: a user without Node must still be able to turn
 * on an npx connector, and a user who has Node must be left alone.
 * Offline: the download itself is covered by running ensure() by hand.
 *
 * Run: node test/node-runtime.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-noderuntime-'));
process.env.CODEX_AGENT_HOME = home;
delete process.env.npm_config_registry;
const rt = require('../src/main/node-runtime.cjs');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
  }
}

const npxServer = { name: 'memory', enabled: true, transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: {} };

// A bare PATH with no Node on it, as a Finder-launched app sees on a clean Mac.
const BARE = '/usr/bin:/bin';

function fakeRuntime() {
  fs.mkdirSync(rt.binDir(), { recursive: true });
  for (const f of ['node', 'npx']) fs.writeFileSync(path.join(rt.binDir(), process.platform === 'win32' ? (f === 'node' ? 'node.exe' : 'npx.cmd') : f), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(rt.installDir(), 'installed.json'), '{}');
}

(async () => {
  console.log('node-runtime');

  await test('only enabled stdio connectors that start through node need it', () => {
    assert.strictEqual(rt.needsNode(npxServer), true);
    assert.strictEqual(rt.needsNode({ ...npxServer, command: '/opt/x/bin/npx' }), true);
    assert.strictEqual(rt.needsNode({ ...npxServer, enabled: false }), false);
    assert.strictEqual(rt.needsNode({ ...npxServer, transport: 'http', command: '' }), false);
    assert.strictEqual(rt.needsNode({ ...npxServer, command: 'uvx' }), false);
    assert.strictEqual(rt.anyNeedsNode([{ ...npxServer, enabled: false }, npxServer]), true);
    assert.strictEqual(rt.anyNeedsNode([]), false);
  });

  await test('with no Node anywhere nothing is ready and the command is left alone', () => {
    rt.setLoginPath(BARE);
    assert.strictEqual(rt.ready(), false);
    const spec = rt.adapt(npxServer);
    assert.strictEqual(spec.command, 'npx');
    assert.strictEqual(spec.startupTimeoutSec, 120, 'a first run downloads the package too');
  });

  await test('once the private runtime exists, npx points at it and its PATH wins', () => {
    fakeRuntime();
    assert.strictEqual(rt.isInstalled(), true);
    const spec = rt.adapt(npxServer, { zh: true });
    assert.strictEqual(spec.command, path.join(rt.binDir(), process.platform === 'win32' ? 'npx.cmd' : 'npx'));
    assert.ok(spec.env.PATH.startsWith(rt.binDir() + path.delimiter));
    assert.ok(spec.env.PATH.includes(BARE), 'the rest of the PATH is kept');
    assert.strictEqual(spec.env.npm_config_registry, 'https://registry.npmmirror.com');
    assert.strictEqual(rt.adapt(npxServer, { zh: false }).env.npm_config_registry, undefined, 'English UI keeps the default registry');
  });

  await test('a connector that already sets its own registry keeps it', () => {
    const spec = rt.adapt({ ...npxServer, env: { npm_config_registry: 'https://example.test' } }, { zh: true });
    assert.strictEqual(spec.env.npm_config_registry, 'https://example.test');
  });

  await test('a Node the user already has is preferred and never replaced', async () => {
    const dir = fs.mkdtempSync(path.join(home, 'sys-'));
    for (const f of ['node', 'npx']) fs.writeFileSync(path.join(dir, process.platform === 'win32' ? (f === 'node' ? 'node.exe' : 'npx.cmd') : f), '#!/bin/sh\n', { mode: 0o755 });
    rt.setLoginPath(dir + path.delimiter + BARE);
    assert.strictEqual(rt.hasSystemNode(), true);
    assert.strictEqual(rt.adapt(npxServer).command, 'npx');
    assert.strictEqual(await rt.ensure(), 'system');
  });

  await test('non-node connectors and remote ones are passed through unchanged', () => {
    rt.setLoginPath(BARE);
    const other = { name: 'x', enabled: true, transport: 'stdio', command: '/usr/bin/python3', args: ['a.py'], env: { K: 'v' } };
    const spec = rt.adapt(other);
    assert.deepStrictEqual([spec.command, spec.args, spec.env, spec.startupTimeoutSec], ['/usr/bin/python3', ['a.py'], { K: 'v' }, 30]);
  });

  await test('the wiring is in place', () => {
    const root = path.join(__dirname, '..', 'src');
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');
    assert.ok(/nodeRuntime\.adapt\(/.test(read('main/mcp/servers.cjs')), 'config.toml goes through adapt');
    assert.ok(/handle\('mcp:prepare'/.test(read('main/ipc/connectors.cjs')));
    assert.ok(/ensureConnectorRuntime\(\)/.test(read('main/ipc/connectors.cjs')));
    assert.ok(/ensureConnectorRuntime\(\)/.test(read('main.cjs')), 'startup still prepares the runtime');
    assert.ok(/setLoginPath\(/.test(read('main/engine.cjs')));
    assert.ok(/prepare: \(\) => call\('mcp:prepare'\)/.test(read('preload.cjs')));
    assert.ok(/mcpRuntimeProgress/.test(read('renderer/connectors.js')));
  });

  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();

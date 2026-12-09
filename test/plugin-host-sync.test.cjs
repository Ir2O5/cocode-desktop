'use strict';

/*
 * PluginHost.sync(): what starts, stops and comes back after an update.
 *
 * An update installs new code under the same folder name; the old process is
 * stopped and the installed version must start by itself. Before this test the
 * back-end stayed down until the user toggled the plugin or restarted the app.
 */

const test = require('node:test');
const assert = require('assert');

const hostPath = require.resolve('../src/main/plugin-host.cjs');
const nativeHost = require(hostPath);
// sync's process launcher is already a stub. Run the same supported-host
// state transitions on CI without pretending that the Linux sandbox exists.
function macHost() {
  if (process.platform === 'darwin') return nativeHost.PluginHost;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const saved = require.cache[hostPath];
  try {
    delete require.cache[hostPath];
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    return require(hostPath).PluginHost;
  } finally {
    Object.defineProperty(process, 'platform', platform);
    require.cache[hostPath] = saved;
  }
}
const PluginHost = macHost();

test('the real platform gate does not enable the plugin sandbox on Linux or Windows', () => {
  assert.strictEqual(nativeHost.PluginHost.supported, process.platform === 'darwin');
  if (!nativeHost.PluginHost.supported) {
    const host = new nativeHost.PluginHost({ app: {}, settings: () => ({}) });
    assert.deepStrictEqual(host.wanted(), []);
  }
});

function makeHost() {
  const starts = [];
  const stops = [];
  let installed = [{ dir: 'demo', name: 'demo', hostEntry: 'lib/index.js', installedAt: 'v1' }];
  const settings = { pluginHost: { demo: { on: true, approved: 'v1' } } };
  const host = new PluginHost({ app: {}, settings: () => settings, installed: () => installed, runtime: process.execPath });
  host.start = (meta) => {
    starts.push(meta.installedAt);
    host.procs.set(meta.dir, { meta, status: 'running', restart: false, child: { exitCode: null } });
  };
  host.stop = (dir) => { stops.push(dir); };
  return {
    host,
    starts,
    stops,
    settings,
    setInstalled: (list) => { installed = list; }
  };
}

test('sync starts the approved version once, not on every call', () => {
  const { host, starts } = makeHost();
  host.sync();
  host.sync();
  assert.deepStrictEqual(starts, ['v1']);
});

test('an update restarts the back-end on the new code instead of leaving it stopped', () => {
  const { host, starts, stops, settings, setInstalled } = makeHost();
  host.sync();
  setInstalled([{ dir: 'demo', name: 'demo', hostEntry: 'lib/index.js', installedAt: 'v2' }]);
  settings.pluginHost.demo = { on: true, approved: 'v2' };
  host.sync();
  assert.deepStrictEqual(stops, ['demo'], 'the old process is stopped');
  assert.strictEqual(host.procs.get('demo').restart, true, 'the exit handler is told to start again');
  // The child exits: its state is dropped and sync starts the installed version.
  host.procs.delete('demo');
  host.sync();
  assert.deepStrictEqual(starts, ['v1', 'v2']);
});

test('switching a plugin off stops it without restarting', () => {
  const { host, stops, settings } = makeHost();
  host.sync();
  settings.pluginHost.demo.on = false;
  host.sync();
  assert.deepStrictEqual(stops, ['demo']);
  assert.notStrictEqual((host.procs.get('demo') || {}).restart, true);
});

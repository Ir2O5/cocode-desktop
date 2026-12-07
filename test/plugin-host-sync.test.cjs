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

const { PluginHost } = require('../src/main/plugin-host.cjs');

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

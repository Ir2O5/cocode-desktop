'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { DesktopDriver } = require('../src/main/cobot-desktop-driver.cjs');

const relay = path.join(__dirname, '../src/main/mcp-image-relay.cjs');
const server = `
  const lines = require('node:readline').createInterface({input: process.stdin});
  lines.on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const properties = {query:{type:'string'}};
    if (!process.env.LEGACY_SCREEN_FIXTURE) {
      properties.include_screenshot = {type:'boolean'};
      properties.max_image_dimension = {type:'integer'};
      properties.max_dimension = {type:'integer'};
      properties.session = {type:'string'};
    }
    const result = method === 'tools/list'
      ? {tools:[{name:'get_window_state', inputSchema:{properties}}]}
      : method === 'tools/call' ? {arguments:params.arguments} : {};
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, result}) + '\\n');
  });
`;

async function connect(t, legacy = false) {
  const d = new DesktopDriver({
    command: process.execPath, args: [relay, process.execPath, '-e', server],
    env: { ...process.env, LEGACY_SCREEN_FIXTURE: legacy ? '1' : '', COCODE_PIP_DIR: '' }
  });
  t.after(() => d.close());
  await d._start();
  return d;
}

// A picture must reach the model at the size the driver sent: anything larger is
// scaled down on the way and every point named in it is then off. The driver
// maps coordinates back from the capped picture itself.
const capped = (args) => ({ ...args, max_image_dimension: 1280 });

test('a targeted control read omits pixels by default after discovery; IDs and Unicode survive', async (t) => {
  const d = await connect(t);
  const a = { pid: 123, window_id: 456, query: '保存 🎨', since: 'latest', session: 'fixture' };
  assert.deepEqual((await d.call('get_window_state', a)).arguments, a, 'no assumptions before discovery');
  const list = await d._request('tools/list', {});
  assert.match(list.tools[0].description, /include_screenshot:true/);
  assert.deepEqual((await d.call('get_window_state', a)).arguments, { ...a, include_screenshot: false, max_image_dimension: 1280 });
  assert.deepEqual((await d.call('get_browser_state', a)).arguments, a, 'browser semantics are independent');
});

test('screenshot calls get a default long-edge cap; explicit limits win up to what a model is shown unscaled', async (t) => {
  const d = await connect(t);
  await d._request('tools/list', {});
  for (const args of [
    { session: 'fixture' },
    { session: 'fixture', query: ' ' },
    { session: 'fixture', query: '保存', include_screenshot: true },
    { session: 'fixture', query: '保存', include_screenshot: false },
    { session: 'fixture', query: 'Preview', include_accessibility_tree: false },
    { session: 'fixture', query: 'Preview', screenshot_out_file: 'fixture.png' },
    { session: 'fixture', query: 'Preview', capture_mode: 'vision' },
    { session: 'fixture', query: 'Preview', full_output: true },
    { session: 'fixture', query: 'Preview', display_only: true }
  ]) assert.deepEqual((await d.call('get_window_state', args)).arguments, capped(args));
  for (const args of [
    { session: 'fixture', query: 'Preview', max_dimension: 600 },
    { session: 'fixture', max_image_dimension: 1500 },
    { session: 'fixture', max_image_dimension: 0, screenshot_out_file: 'fixture.png' }
  ]) assert.deepEqual((await d.call('get_window_state', args)).arguments, args, 'an explicit limit wins');
  for (const args of [
    { session: 'fixture', query: 'Preview', max_image_dimension: 0 },
    { session: 'fixture', max_dimension: 0 },
    { session: 'fixture', max_image_dimension: 2000 }
  ]) {
    const key = 'max_dimension' in args ? 'max_dimension' : 'max_image_dimension';
    assert.deepEqual((await d.call('get_window_state', args)).arguments, { ...args, [key]: 1568 }, 'native pixels would be scaled down on the way');
  }
  const batch = { steps: [{ tool: 'click', args: { name: '完成' } }], observe: {} };
  // A batch carries the mode's default delivery so its steps inherit it.
  assert.deepEqual((await d.call('run_steps', batch)).arguments, { ...batch, delivery_mode: 'foreground' });
});

test('a legacy driver that does not advertise screenshot control receives no unknown parameter', async (t) => {
  const d = await connect(t, true);
  const list = await d._request('tools/list', {});
  assert.equal(list.tools[0].description, undefined);
  const args = { query: 'OK' };
  assert.deepEqual((await d.call('get_window_state', args)).arguments, args);
});

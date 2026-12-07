'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-desktop-control-'));
process.env.CODEX_AGENT_HOME = directory;
const { planDesktop, elementRows, isBlockedTarget, CoBotDesktop, DESKTOP_CONTROL_TOOLS } = require('../src/main/cobot-desktop.cjs');
const { CoBotGrants } = require('../src/main/cobot-grants.cjs');
const { CoBotEngine } = require('../src/main/cobot-engine.cjs');

const app = 'com.example.Chat';
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const TREE = [
  '- [0] AXWindow "Chat" [id=main actions=[raise]]',
  '  - [1] AXTextArea "Message" [actions=[confirm]]',
  '  - [2] AXButton [actions=[press]]',
  '    - AXStaticText = "发送"',
  '  - [3] AXButton "Bold" [actions=[press]]',
  '  - [4] AXButton "Delete conversation" [actions=[press]]'
].join('\n');
const snapshot = { pid: 42, windowId: 7, snapshotId: 's0000000a', rows: elementRows(TREE, []) };

test('grades each desktop action into view, click, type or a one-off submission', () => {
  const plan = (name, args, snap = snapshot) => planDesktop(name, { bundleId: app, ...args }, snap);
  assert.equal(plan('desktop_view', {}, null).capability, 'desktopView');
  assert.equal(plan('desktop_open', {}, null).capability, 'desktopClick');
  assert.equal(plan('desktop_click', { element: 3 }).capability, 'desktopClick');
  assert.equal(plan('desktop_click', { element: 1 }).capability, 'desktopClick', 'AX action names are not purposes');
  const send = plan('desktop_click', { element: 2 });
  assert.deepEqual([send.capability, send.target, send.persistable], ['desktopSubmit', `${app} · 点击「发送」`, false]);
  assert.equal(plan('desktop_click', { element: 4 }).capability, 'desktopSubmit');
  assert.equal(plan('desktop_click', { x: 10, y: 20 }).capability, 'desktopSubmit', 'a position click cannot be attributed');
  const opened = plan('desktop_click', { element: 3, button: 'double' });
  assert.deepEqual([opened.capability, opened.target], ['desktopSubmit', `${app} · 双击「Bold」`], 'double-click opens items (Finder runs scripts)');
  const finder = { ...snapshot, rows: elementRows('- [0] AXImage "deploy.command"\n- [1] AXMenuItem "移到废纸篓"\n- [2] AXButton "打开"', []) };
  for (const n of [1, 2]) assert.equal(plan('desktop_click', { element: n }, finder).capability, 'desktopSubmit');
  assert.equal(plan('desktop_click', { element: 0 }, finder).capability, 'desktopClick', 'selecting a file is ordinary');
  assert.equal(plan('desktop_type', { text: 'hello' }, null).capability, 'desktopType');
  assert.equal(plan('desktop_type', { text: 'hello\n' }, null).capability, 'desktopSubmit');
  assert.equal(plan('desktop_key', { key: 'tab' }, null).capability, 'desktopType');
  assert.equal(plan('desktop_key', { key: 'a', modifiers: ['cmd'] }, null).capability, 'desktopType');
  for (const [key, modifiers] of [['return'], ['enter'], ['v', ['cmd']], ['q', ['cmd']], ['delete', ['cmd']], ['down', ['cmd']], ['o', ['cmd']]]) {
    assert.equal(plan('desktop_key', { key, modifiers }, null).capability, 'desktopSubmit', `${modifiers || ''}+${key}`);
  }
  assert.equal(plan('desktop_scroll', { direction: 'down' }, null).capability, 'desktopClick');
});

test('refuses protected apps, malformed input and elements without a current view', () => {
  for (const blocked of ['com.cocode.desktop', 'com.apple.Terminal', 'com.apple.systempreferences', 'com.apple.keychainaccess', 'com.1password.1password']) {
    assert.ok(isBlockedTarget(blocked));
    assert.equal(planDesktop('desktop_view', { bundleId: blocked }).code, 'desktop_target_blocked');
  }
  for (const [name, args] of [
    ['desktop_view', { bundleId: 'Chat' }], ['desktop_view', { bundleId: app, pid: 1 }],
    ['desktop_click', { bundleId: app }], ['desktop_click', { bundleId: app, element: 1, x: 1, y: 1 }],
    ['desktop_type', { bundleId: app, text: 'a\u0007' }], ['desktop_key', { bundleId: app, key: 'rm -rf' }],
    ['desktop_key', { bundleId: app, key: 'a', modifiers: ['cmd', 'cmd'] }], ['desktop_drag', { bundleId: app }]
  ]) assert.equal(planDesktop(name, args, snapshot).code, 'invalid_arguments', `${name} ${JSON.stringify(args)}`);
  assert.equal(planDesktop('desktop_click', { bundleId: app, element: 2 }, null).code, 'desktop_view_required');
  assert.equal(planDesktop('desktop_click', { bundleId: app, element: 99 }, snapshot).code, 'desktop_element_unknown');
  assert.ok(DESKTOP_CONTROL_TOOLS.every(({ inputSchema }) => inputSchema.additionalProperties === false));
});

function fakeDriver({ pids = [42], launching = 0, respond = () => undefined, elements = [], bundleId = app } = {}) {
  const calls = [];
  let unready = launching;
  class Driver {
    constructor(launch) { this.launch = launch; }
    async call(name, args) {
      calls.push([name, args]);
      const custom = respond(name, args, this.launch);
      if (custom !== undefined) return custom;
      if (name === 'get_window_state' && unready-- > 0) return { content: [], structuredContent: { pid: args.pid, window_id: args.window_id, degraded_reason: 'ax_app_launching' } };
      if (name === 'list_apps') return { structuredContent: { apps: [
        ...pids.map((pid) => ({ bundle_id: bundleId, running: true, pid })),
        { bundle_id: app, running: false, pid: 0 }, { bundle_id: 'com.example.Other', running: true, pid: 9 }
      ] } };
      if (name === 'list_windows') return { structuredContent: { windows: [
        { pid: args.pid, layer: 0, window_id: 7, is_on_screen: true, z_index: 5 },
        { pid: args.pid, layer: 3, window_id: 8, is_on_screen: true, z_index: 9 }
      ] } };
      if (name === 'get_window_state') return {
        content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }, { type: 'text', text: 'tree' }],
        structuredContent: { pid: args.pid, window_id: args.window_id, snapshot_id: 's0000000a', tree_markdown: TREE, elements,
          window_title: 'Chat', screenshot_width: 300, screenshot_height: 200 }
      };
      if (name === 'launch_app') return { content: [{ type: 'text', text: 'launched' }] };
      return { content: [{ type: 'text', text: `${name} ok` }] };
    }
    close() {}
  }
  return { Driver, calls };
}

test('views bind element numbers to the proven app, window and snapshot', async () => {
  const { Driver, calls } = fakeDriver();
  const desktop = new CoBotDesktop({ launch: () => ({ command: 'driver', args: [] }), Driver });
  const state = { snapshots: new Map() };
  const viewed = await desktop.execute('desktop_view', { bundleId: app }, { state, owner: 'run' });
  assert.deepEqual(viewed.content.map(({ type }) => type), ['image', 'text']);
  assert.match(viewed.content[1].text, /\[2\] AXButton/);
  assert.deepEqual(calls.find(([name]) => name === 'get_window_state')[1].window_id, 7, 'only ordinary layer-0 windows');
  await desktop.execute('desktop_click', { bundleId: app, element: 3 }, { state, owner: 'run' });
  assert.deepEqual(calls.at(-1), ['click', { element_token: 's0000000a:3', delivery_mode: 'background' }]);
  await desktop.execute('desktop_click', { bundleId: app, x: 5, y: 6 }, { state, owner: 'run' });
  assert.deepEqual(calls.at(-1), ['click', { pid: 42, window_id: 7, x: 5, y: 6, delivery_mode: 'background' }]);
  await desktop.execute('desktop_key', { bundleId: app, key: 'Return' }, { state, owner: 'run' });
  assert.deepEqual(calls.at(-1), ['press_key', { pid: 42, key: 'return', window_id: 7, delivery_mode: 'background' }]);
  await desktop.execute('desktop_scroll', { bundleId: app, direction: 'down' }, { state, owner: 'run' });
  assert.deepEqual(calls.at(-1), ['scroll', { pid: 42, window_id: 7, direction: 'down', amount: 3, delivery_mode: 'background' }]);
  await desktop.execute('desktop_key', { bundleId: app, key: 'z', modifiers: ['cmd', 'shift'] }, { state, owner: 'run' });
  assert.deepEqual(calls.at(-1), ['hotkey', { pid: 42, window_id: 7, keys: ['cmd', 'shift', 'z'], delivery_mode: 'background' }]);
  const changed = await desktop.execute('desktop_click', { bundleId: app, element: 2 }, { state, owner: 'run',
    expected: { capability: 'desktopClick', target: app } });
  assert.equal(changed.code, 'desktop_view_stale', 'never runs an action under a different grant than approved');
});

test('an unverifiable AXPress is confirmed by re-reading a changed window and keeps stable numbering', async () => {
  let reads = 0;
  const changedTree = TREE.replace('AXStaticText = "发送"', 'AXStaticText = "发送 1"');
  const { calls, Driver } = fakeDriver({ respond(name, args) {
    if (name === 'get_window_state') {
      reads++;
      return { content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
        structuredContent: { pid: args.pid, window_id: args.window_id, snapshot_id: reads === 1 ? 's0000000a' : 's0000000b',
          tree_markdown: reads === 1 ? TREE : changedTree, elements: [], window_title: 'Chat',
          screenshot_width: 300, screenshot_height: 200 } };
    }
    if (name === 'click') return { structuredContent: { effect: 'unverifiable' } };
  } });
  const desktop = new CoBotDesktop({ launch: () => ({ command: 'driver', args: [] }), Driver });
  const state = { snapshots: new Map() };
  await desktop.execute('desktop_view', { bundleId: app }, { state, owner: 'run' });
  const clicked = await desktop.execute('desktop_click', { bundleId: app, element: 3 }, { state, owner: 'run' });
  assert.match(clicked.content[0].text, /操作已生效/);
  assert.equal(state.snapshots.get(app).snapshotId, 's0000000b', 'the fresh snapshot replaces the stale one');
  await desktop.execute('desktop_click', { bundleId: app, element: 3 }, { state, owner: 'run' });
  assert.deepEqual(calls.filter(([name]) => name === 'click').at(-1),
    ['click', { element_token: 's0000000b:3', delivery_mode: 'background' }]);
});

test('an unverifiable AXPress with no visible change still stops instead of pretending success', async () => {
  const { Driver } = fakeDriver({ respond(name) {
    if (name === 'click') return { structuredContent: { effect: 'unverifiable' } };
  } });
  const desktop = new CoBotDesktop({ launch: () => ({ command: 'driver', args: [] }), Driver });
  const state = { snapshots: new Map() };
  await desktop.execute('desktop_view', { bundleId: app }, { state, owner: 'run' });
  const clicked = await desktop.execute('desktop_click', { bundleId: app, element: 3 }, { state, owner: 'run' });
  assert.equal(clicked.code, 'desktop_effect_unconfirmed');
  assert.equal(state.snapshots.get(app).snapshotId, 's0000000a');
});

test('Chromium text uses screenshot-local fallback, then asks once for foreground, never replays uncertainty', async () => {
  const elements = [{ element_index: 9, role: 'AXTextField', label: 'Composer', frame: { x: 700, y: 800, w: 80, h: 20 },
    screenshot_frame: { x: 10, y: 20, w: 80, h: 20 } }];
  let phase = 'pixel';
  const background = { isError: true, structuredContent: { code: 'background_unavailable', effect: 'refused' } };
  const { calls, Driver } = fakeDriver({ elements, respond(name, args) {
    if (name !== 'type_text' || args.delivery_mode === 'foreground') return;
    if (phase === 'uncertain') return { structuredContent: { effect: 'unverifiable' } };
    if (args.element_token || phase !== 'pixel') return background;
  } });
  const desktop = new CoBotDesktop({ launch: () => ({ command: 'fixture' }), Driver });
  const state = { snapshots: new Map() };
  const view = () => desktop.execute('desktop_view', { bundleId: app }, { state, owner: 'run' });
  let approvals = 0;
  let allow = false;
  const type = () => desktop.execute('desktop_type', { bundleId: app, element: 9, text: 'hi' }, { state, owner: 'run',
    approveForeground: () => { approvals++; return allow; } });
  await view();
  assert.ok((await type()).content);
  assert.deepEqual(calls.at(-1), ['type_text', { pid: 42, window_id: 7, x: 50, y: 30, text: 'hi', delivery_mode: 'background' }]);
  assert.equal(approvals, 0);
  phase = 'denied';
  assert.equal((await type()).code, 'desktop_foreground_denied');
  assert.equal(approvals, 1);
  assert.ok(!calls.some(([, args]) => args.delivery_mode === 'foreground'));
  phase = 'uncertain';
  const actions = () => calls.filter(([name]) => name === 'type_text').length;
  const prior = actions();
  assert.equal((await type()).code, 'desktop_effect_unconfirmed');
  assert.equal(actions(), prior + 1);
  assert.equal(approvals, 1);
  phase = 'approved';
  allow = true;
  assert.ok((await type()).content);
  assert.equal(approvals, 2);
  assert.deepEqual(calls.at(-1), ['type_text', { pid: 42, window_id: 7, x: 50, y: 30, text: 'hi', delivery_mode: 'foreground' }]);
});

test('select refuses ordinary fields; controlled paste verifies the clipboard before a targeted hotkey', async () => {
  const elements = [{ element_index: 8, role: 'AXPopUpButton', label: 'Choose a color' },
    { element_index: 9, role: 'AXTextField', label: 'Composer', screenshot_frame: { x: 10, y: 20, w: 80, h: 20 } }];
  const { Driver, calls } = fakeDriver({ elements });
  let clipboard = 'different';
  const desktop = new CoBotDesktop({ launch: () => ({ command: 'fixture' }), Driver, readClipboard: () => clipboard });
  const run = { state: { snapshots: new Map() }, owner: 'run' };
  await desktop.execute('desktop_view', { bundleId: app }, run);
  assert.equal(desktop.plan('desktop_select', { bundleId: app, element: 9, value: 'blue' }, run.state).ok, false);
  await desktop.execute('desktop_select', { bundleId: app, element: 8, value: 'blue' }, run);
  assert.deepEqual(calls.at(-1), ['set_value', { element_token: 's0000000a:8', value: 'blue' }]);
  assert.equal((await desktop.execute('desktop_paste', { bundleId: app, element: 9, text: 'testing' }, run)).code, 'desktop_action_failed');
  assert.equal(calls.at(-1)[0], 'clipboard_write');
  await desktop.execute('desktop_view', { bundleId: app }, run);
  clipboard = 'testing';
  assert.ok((await desktop.execute('desktop_paste', { bundleId: app, element: 9, text: 'testing' }, run)).content);
  assert.deepEqual(calls.at(-1), ['hotkey', { pid: 42, window_id: 7, x: 50, y: 30, keys: ['cmd', 'v'], delivery_mode: 'background' }]);
});

test('browser attachment is explicit and native-window bound; page actions only use fresh issued DOM refs', async () => {
  const bundleId = 'com.google.Chrome';
  const response = (data) => ({ structuredContent: { status: 'ok', ...data } });
  const { Driver, calls } = fakeDriver({ bundleId, respond(name, args, launch) {
    if (name === 'browser_prepare') {
      assert.deepEqual(launch.args.slice(-2), ['--grant', 'existing-profile']);
      assert.deepEqual(args, { pid: 42, window_id: 7, delivery_mode: 'background', strategy: { kind: 'existing_profile' } });
      return response({});
    }
    if (name === 'get_browser_state' && args.pid) {
      if (!launch.args.includes('existing-profile')) return { structuredContent: { status: 'refused', refusal: 'browser_consent_required' } };
      return response({ binding_quality: 'exact', mutation_allowed: true, target_id: 'exact-window',
        tabs: [{ tab_id: 'proven-tab', active: true, title: 'Fixture' }] });
    }
    if (name === 'get_browser_state') return response({ outline: 'Page data', refs: [
      { ref: 'p3:7', role: 'textbox', name: 'Search', actions: ['type'] }
    ] });
  } });
  const desktop = new CoBotDesktop({ launch: () => ({ command: 'fixture', args: ['mcp'] }), Driver });
  const run = { state: { snapshots: new Map() }, owner: 'run' };
  const view = { bundleId };
  assert.equal((await desktop.execute('desktop_browser_view', view, run)).code, 'desktop_browser_unavailable');
  assert.ok(!calls.some(([name]) => name === 'browser_prepare'));
  assert.equal(desktop.plan('desktop_browser_attach', view, run.state).persistable, false);
  assert.ok((await desktop.execute('desktop_browser_attach', view, run)).content);
  assert.match((await desktop.execute('desktop_browser_view', view, run)).content[0].text, /\[0\] textbox Search/);
  assert.equal(desktop.plan('desktop_browser_click', { bundleId, element: 0 }, run.state).ok, false);
  assert.ok((await desktop.execute('desktop_browser_type', { bundleId, element: 0, text: 'fixture' }, run)).content);
  assert.deepEqual(calls.at(-1), ['browser_type', { target_id: 'exact-window', tab_id: 'proven-tab', ref: 'p3:7', text: 'fixture' }]);
  assert.equal(desktop.plan('desktop_browser_type', { bundleId, element: 0, text: 'again' }, run.state).ok, false);
  desktop.release('run');
});

test('a window that is still launching is read again, then reported as not ready', async () => {
  const launch = () => ({ command: 'driver', args: [] });
  const late = new CoBotDesktop({ launch, Driver: fakeDriver({ launching: 2 }).Driver });
  const state = { snapshots: new Map() };
  assert.ok((await late.execute('desktop_view', { bundleId: app }, { state })).content);
  assert.equal(state.snapshots.get(app).snapshotId, 's0000000a');
  const never = new CoBotDesktop({ launch, Driver: fakeDriver({ launching: 99 }).Driver });
  assert.equal((await never.execute('desktop_view', { bundleId: app }, { state: { snapshots: new Map() } })).code, 'desktop_not_ready');
});

test('one app is operated by one run at a time, and ambiguous or missing apps are refused', async () => {
  const { Driver } = fakeDriver();
  const desktop = new CoBotDesktop({ launch: () => ({ command: 'driver', args: [] }), Driver });
  assert.ok((await desktop.execute('desktop_scroll', { bundleId: app, direction: 'down' }, { state: { snapshots: new Map() }, owner: 'a' })).content);
  assert.equal((await desktop.execute('desktop_scroll', { bundleId: app, direction: 'down' }, { state: { snapshots: new Map() }, owner: 'b' })).code, 'desktop_busy');
  assert.ok((await desktop.execute('desktop_view', { bundleId: app }, { state: { snapshots: new Map() }, owner: 'b' })).content, 'viewing is not locked');
  desktop.release('a');
  assert.ok((await desktop.execute('desktop_scroll', { bundleId: app, direction: 'down' }, { state: { snapshots: new Map() }, owner: 'b' })).content);
  const twice = new CoBotDesktop({ launch: () => ({ command: 'driver', args: [] }), Driver: fakeDriver({ pids: [42, 43] }).Driver });
  assert.equal((await twice.execute('desktop_view', { bundleId: app }, { state: { snapshots: new Map() } })).code, 'desktop_target_ambiguous');
  const off = new CoBotDesktop({ launch: () => null, Driver });
  assert.equal((await off.execute('desktop_view', { bundleId: app }, { state: { snapshots: new Map() } })).code, 'desktop_driver_missing');
});

test('engine: per-app grants, one-off submissions, automatic review never submits', async () => {
  class Connection extends EventEmitter {
    alive = true;
    request(method) {
      if (method === 'session/new') return Promise.resolve({ sessionId: 'desktop-control' });
      if (method === 'session/prompt') return new Promise((resolve) => { this.finish = resolve; });
      return Promise.resolve({});
    }
    kill() { this.alive = false; this.emit('exit'); }
  }
  const { Driver, calls } = fakeDriver({ respond(name, args) {
    if (name === 'scroll' && args.delivery_mode === 'background') {
      return { isError: true, structuredContent: { code: 'target_focus_unconfirmed', effect: 'refused' } };
    }
  } });
  let conn, bridge;
  const engine = new CoBotEngine({
    grants: new CoBotGrants(path.join(directory, 'grants.json')), binary: () => 'fixture',
    endpoint: () => ({ baseURL: 'http://localhost', apiKey: 'fixture' }), baseEnv: () => ({}), shell: () => undefined,
    desktopEnabled: () => true, desktop: new CoBotDesktop({ launch: () => ({ command: 'driver', args: [] }), Driver }),
    connect: ({ env }) => { bridge = JSON.parse(env.OPENCODE_CONFIG_CONTENT).mcp?.cobot; conn = new Connection(); return conn; }
  });
  const finish = async (run) => {
    conn.emit('notification', 'session/update', { sessionId: run.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
    conn.finish({ stopReason: 'end_turn' });
    await run.done;
  };
  const call = (name, args) => fetch(bridge.url, { method: 'POST', headers: bridge.headers,
    body: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: { bundleId: app, ...args } } }) }).then((r) => r.json());
  const settings = { botId: 'operator', cwd: fs.realpathSync(directory), model: 'fixture', text: 'operate', interactive: true };
  try {
    let run = await engine.start({ ...settings, policy: { mode: 'ask', rules: {} } });
    let asked = once(engine, 'approval');
    let reply = call('desktop_view', {});
    await asked;
    let [grant] = engine.pending();
    assert.deepEqual([grant.capability, grant.target, grant.persistable], ['desktopView', app, true]);
    engine.resolve('operator', grant.id, 'always');
    assert.equal((await reply).result.content[0].type, 'image');
    asked = once(engine, 'approval');
    reply = call('desktop_click', { element: 2 });
    await asked;
    [grant] = engine.pending();
    assert.equal(grant.capability, 'desktopSubmit');
    assert.equal(grant.persistable, false);
    assert.throws(() => engine.resolve('operator', grant.id, 'always'), /只支持本次/);
    engine.resolve('operator', grant.id, false);
    assert.ok((await reply).result.isError);
    assert.ok(!calls.some(([name]) => name === 'click'), 'a declined submission never reaches the driver');
    asked = once(engine, 'approval');
    reply = call('desktop_scroll', { direction: 'down' });
    await asked;
    [grant] = engine.pending();
    assert.equal(grant.capability, 'desktopClick');
    asked = once(engine, 'approval');
    engine.resolve('operator', grant.id, 'always');
    await asked;
    [grant] = engine.pending();
    assert.deepEqual([grant.capability, grant.singleUse, grant.persistable], ['desktopForeground', true, false]);
    assert.throws(() => engine.resolve('operator', grant.id, 'always'), /只支持本次/);
    engine.resolve('operator', grant.id, true);
    assert.ok(!(await reply).result.isError);
    assert.equal(calls.filter(([name, args]) => name === 'scroll' && args.delivery_mode === 'foreground').length, 1);
    await finish(run);

    run = await engine.start({ ...settings, policy: { mode: 'review', rules: {} } });
    assert.ok(!(await call('desktop_view', {})).result.isError, 'the saved view grant applies');
    assert.ok((await call('desktop_scroll', { direction: 'down' })).result.isError);
    assert.deepEqual(engine.pending(), [], 'automatic review never asks to foreground an app even with a saved desktop click grant');
    assert.equal(calls.filter(([name, args]) => name === 'scroll' && args.delivery_mode === 'foreground').length, 1);
    const submitted = await call('desktop_click', { element: 2 });
    assert.ok(submitted.result.isError);
    assert.match(submitted.result.content[0].text, /自动审核/, 'review explains why it never submits');
    assert.deepEqual(engine.pending(), [], 'automatic review never raises a one-off submission prompt');
    asked = once(engine, 'approval');
    reply = call('desktop_type', { text: 'hi' });
    await asked;
    [grant] = engine.pending();
    assert.deepEqual([grant.capability, grant.persistable], ['desktopType', true], 'a new per-app grant is asked once and can be saved');
    engine.resolve('operator', grant.id, false);
    assert.ok((await reply).result.isError);
    await finish(run);
  } finally { engine.stop(); }
});

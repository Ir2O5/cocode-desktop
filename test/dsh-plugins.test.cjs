'use strict';

/*
 * DSH plugin compatibility, data-only layer: codex → DSH event translation, the
 * pet activity reducer, Petdex manifests and DSH colour themes, plus the
 * main-process folder scan (path escapes, size limits, broken packages).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-plugins-'));
process.env.CODEX_AGENT_HOME = HOME;

const { createTranslator, createActivity } = require('../src/shared/dsh-events.js');
const Petdex = require('../src/shared/petdex.js');
const DshTheme = require('../src/shared/dsh-theme.js');

let failed = 0;
let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 3).join('\n       ')}`);
  }
};

// ---- event translation -----------------------------------------------------

function run(tr, list) {
  return list.flatMap(([m, p]) => tr.notification(m, p));
}

test('a command turn becomes turn/start → tool/call → tool/result → assistant/message → turn/end', () => {
  let t = 1000;
  const tr = createTranslator({ now: () => t++ });
  const out = run(tr, [
    ['turn/started', { threadId: 'A', turn: { id: 'T1' } }],
    ['item/started', { threadId: 'A', turnId: 'T1', item: { id: 'r1', type: 'reasoning' } }],
    ['item/started', { threadId: 'A', turnId: 'T1', item: { id: 'c1', type: 'commandExecution', command: 'ls', status: 'inProgress' } }],
    ['item/completed', { threadId: 'A', turnId: 'T1', item: { id: 'c1', type: 'commandExecution', command: 'ls', status: 'completed', exitCode: 0 } }],
    ['item/agentMessage/delta', { threadId: 'A', turnId: 'T1', itemId: 'm1', delta: 'hi' }],
    ['item/completed', { threadId: 'A', turnId: 'T1', item: { id: 'm1', type: 'agentMessage', text: 'hi' } }],
    ['turn/completed', { threadId: 'A', turn: { id: 'T1', status: 'completed' } }]
  ]);
  assert.deepStrictEqual(out.map((r) => r.event.type), ['turn/start', 'step/start', 'tool/call', 'tool/result', 'assistant/chunk', 'assistant/message', 'turn/end']);
  assert.deepStrictEqual(out.map((r) => r.event.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.strictEqual(out[2].event.data.name, 'bash');
  assert.deepStrictEqual(out[2].event.data.arguments, { command: 'ls' });
  assert.strictEqual(out[3].event.data.error, undefined);
  assert.deepStrictEqual(out[6].event.data.reason, { kind: 'completed' });
});

test('a tool seen only at completion still gets both call and result, once', () => {
  const tr = createTranslator();
  const item = { id: 'x', type: 'mcpToolCall', server: 'wecom', tool: 'send', status: 'completed' };
  const out = run(tr, [
    ['turn/started', { threadId: 'A', turn: { id: 'T' } }],
    ['item/completed', { threadId: 'A', turnId: 'T', item }],
    ['item/completed', { threadId: 'A', turnId: 'T', item }]
  ]);
  assert.deepStrictEqual(out.map((r) => r.event.type), ['turn/start', 'tool/call', 'tool/result']);
  assert.strictEqual(out[1].event.data.name, 'wecom.send');
});

test('failed commands and failed tools carry an error', () => {
  const tr = createTranslator();
  const out = run(tr, [
    ['item/completed', { threadId: 'A', turnId: 'T', item: { id: 'c', type: 'commandExecution', exitCode: 2, status: 'completed' } }],
    ['item/completed', { threadId: 'A', turnId: 'T', item: { id: 'd', type: 'dynamicToolCall', tool: 'x', status: 'failed' } }]
  ]);
  const results = out.filter((r) => r.event.type === 'tool/result');
  assert.strictEqual(results[0].event.data.error.code, '2');
  assert.strictEqual(results[1].event.data.error.code, 'failed');
});

test('turn end reasons: interrupted, failed, error', () => {
  const tr = createTranslator();
  const kinds = run(tr, [
    ['turn/completed', { threadId: 'A', turn: { id: '1', status: 'interrupted' } }],
    ['turn/completed', { threadId: 'A', turn: { id: '2', status: 'failed' } }],
    ['turn/completed', { threadId: 'A', turn: { id: '3', status: 'completed', error: { message: 'x' } } }]
  ]).map((r) => r.event.data.reason.kind);
  assert.deepStrictEqual(kinds, ['interrupted', 'error', 'error']);
});

test('plan updates become todo/write with DSH status names', () => {
  const tr = createTranslator();
  const [r] = tr.notification('turn/plan/updated', { threadId: 'A', turnId: 'T', plan: [{ step: 'a', status: 'inProgress' }, { step: 'b', status: 'completed' }] });
  assert.strictEqual(r.event.type, 'todo/write');
  assert.deepStrictEqual(r.event.data.todos, [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'completed' }]);
});

test('approvals: asked from the server request, decided from serverRequest/resolved', () => {
  const tr = createTranslator();
  const [asked] = tr.request('item/commandExecution/requestApproval', { threadId: 'A', turnId: 'T', itemId: 'c' }, 7);
  assert.strictEqual(asked.event.type, 'approval/asked');
  assert.strictEqual(asked.event.data.requestId, '7');
  assert.deepStrictEqual(tr.request('account/whatever', { threadId: 'A' }, 8), []);
  const [decided] = tr.resolved({ threadId: 'A', requestId: 7 });
  assert.strictEqual(decided.event.type, 'approval/decided');
  // codex reports the answer as an ordinary notification
  const [viaNote] = tr.notification('serverRequest/resolved', { threadId: 'A', requestId: 7 });
  assert.strictEqual(viaNote.event.type, 'approval/decided');
  assert.strictEqual(viaNote.event.data.requestId, '7');
});

test('sub-agent threads are marked with delegationDepth 1; notifications without a thread are ignored', () => {
  const tr = createTranslator();
  tr.notification('thread/started', { thread: { id: 'S', parentThreadId: 'A', cwd: '/x' } });
  assert.strictEqual(tr.header('S').delegationDepth, 1);
  assert.deepStrictEqual(tr.notification('account/updated', {}), []);
});

// ---- activity ---------------------------------------------------------------

function feed(list) {
  let t = 0;
  const tr = createTranslator({ now: () => t });
  const act = createActivity();
  const at = (time, m, p) => {
    t = time;
    for (const r of tr.notification(m, p)) act.apply(r);
  };
  return { tr, act, at, setT: (v) => { t = v; } };
}

test('activity: thinking → working → thinking → success pulse → idle', () => {
  const { act, at } = feed();
  at(0, 'turn/started', { threadId: 'A', turn: { id: 'T' } });
  assert.strictEqual(act.snapshot(0).state, 'thinking');
  at(10, 'item/started', { threadId: 'A', turnId: 'T', item: { id: 'c', type: 'commandExecution' } });
  assert.deepStrictEqual(act.snapshot(10), { state: 'working', running: 1, tool: 'bash' });
  at(20, 'item/completed', { threadId: 'A', turnId: 'T', item: { id: 'c', type: 'commandExecution', exitCode: 0 } });
  assert.strictEqual(act.snapshot(20).state, 'thinking');
  at(30, 'turn/completed', { threadId: 'A', turn: { id: 'T', status: 'completed' } });
  assert.strictEqual(act.snapshot(31).state, 'success');
  assert.strictEqual(act.nextChange(31), 30 + 2200);
  assert.strictEqual(act.snapshot(30 + 2200).state, 'idle');
  assert.strictEqual(act.nextChange(30 + 2200), null);
});

test('activity: an error pulse, and interrupted turns go straight to idle', () => {
  const { act, at } = feed();
  at(0, 'turn/started', { threadId: 'A', turn: { id: 'T' } });
  at(5, 'turn/completed', { threadId: 'A', turn: { id: 'T', status: 'failed' } });
  assert.strictEqual(act.snapshot(6).state, 'error');
  at(10, 'turn/started', { threadId: 'A', turn: { id: 'U' } });
  at(15, 'turn/completed', { threadId: 'A', turn: { id: 'U', status: 'interrupted' } });
  assert.strictEqual(act.snapshot(16).state, 'idle');
});

test('activity: waiting on an approval beats a working conversation, and clears when decided', () => {
  const { tr, act, at } = feed();
  at(0, 'turn/started', { threadId: 'A', turn: { id: 'T' } });
  at(0, 'turn/started', { threadId: 'B', turn: { id: 'U' } });
  at(1, 'item/started', { threadId: 'B', turnId: 'U', item: { id: 'c', type: 'commandExecution' } });
  for (const r of tr.request('item/fileChange/requestApproval', { threadId: 'A', turnId: 'T', itemId: 'f' }, 3)) act.apply(r);
  assert.deepStrictEqual(act.snapshot(2), { state: 'waiting', running: 2, tool: '' });
  for (const r of tr.resolved({ threadId: 'A', requestId: 3 })) act.apply(r);
  assert.strictEqual(act.snapshot(3).state, 'working');
});

test('activity: sub-agents are ignored unless asked for, deleted threads are forgotten', () => {
  const { act, at } = feed();
  at(0, 'thread/started', { thread: { id: 'S', parentThreadId: 'A' } });
  at(0, 'turn/started', { threadId: 'S', turn: { id: 'T' } });
  assert.strictEqual(act.snapshot(1).state, 'idle');
  at(2, 'turn/started', { threadId: 'A', turn: { id: 'T' } });
  assert.strictEqual(act.snapshot(3).state, 'thinking');
  at(4, 'thread/deleted', { threadId: 'A' });
  assert.strictEqual(act.snapshot(5).state, 'idle');
});

// ---- Petdex -----------------------------------------------------------------

test('Petdex v1 manifest: standard grid and rows', () => {
  const pet = Petdex.normalize({ id: 'boba', displayName: 'Boba', description: 'd', spritesheetPath: 'spritesheet.webp' }, 'dir');
  assert.deepStrictEqual([pet.cell, pet.cols, pet.rows, pet.format], [{ w: 192, h: 208 }, 8, 9, 'petdex-v1']);
  assert.deepStrictEqual(Petdex.sheetSize(pet), { width: 1536, height: 1872 });
  assert.strictEqual(pet.states.idle.frames.length, 6);
  assert.strictEqual(pet.states.review.row, 8);
  assert.strictEqual(Petdex.rowFor(pet, 'working'), 'running');
  assert.strictEqual(Petdex.rowFor(pet, 'thinking'), 'review');
  assert.strictEqual(Petdex.rowFor(pet, 'nonsense'), 'idle');
});

test('Petdex v2 has 11 rows; the folder name is the fallback id', () => {
  const pet = Petdex.normalize({ spriteVersionNumber: 2, spritesheetPath: 'a.png' }, 'my pet');
  assert.strictEqual(pet.rows, 11);
  assert.strictEqual(pet.id, 'my-pet');
});

test('deepseek-harness-pets variant: explicit grid, magenta key, only declared rows', () => {
  const pet = Petdex.normalize({
    name: 'Whale', slug: 'deepseek-whale', spritesheetPath: 'spritesheet.png',
    frame: { width: 192, height: 208, columns: 8, rows: 9, format: 'v1' },
    states: { idle: { row: 0, fps: 4 }, running: { row: 7, fps: 10 }, bogus: { row: 1 } }
  });
  assert.strictEqual(pet.format, 'dsh-pets');
  assert.strictEqual(pet.chromaKey, '#ff00ff');
  assert.deepStrictEqual(Object.keys(pet.states), ['idle', 'running']);
  assert.strictEqual(pet.states.idle.frames[0], 250);
  assert.strictEqual(Petdex.rowFor(pet, 'waiting'), 'idle');
});

test('Petdex rejects paths that leave the folder and non-image files', () => {
  for (const p of ['../x.png', '/etc/x.png', 'C:\\x.png', 'a/../../x.png', 'x.svg', '']) {
    assert.throws(() => Petdex.normalize({ id: 'a', spritesheetPath: p }), undefined, p);
  }
  assert.throws(() => Petdex.normalize([]));
});

// ---- themes -----------------------------------------------------------------

test('DSH tokens map onto CoCode variables per scheme', () => {
  const th = DshTheme.normalize({
    id: 'dafy', name: '大肥鱼',
    tokens: {
      '--dsw-alias-bg-base': { light: '#E9F3FC', dark: '#0A1428' },
      '--dsw-alias-label-primary': { light: '#0E2A5C', dark: '#DCEBFF' },
      '--dsw-alias-brand-primary': { light: '#3B62F6', dark: '#6C8CFF' },
      '--dsw-specific-sidebar-fill': { light: '#DCE9F8', dark: '#0C1830' },
      '--dsw-alias-something-unknown': '#000'
    }
  });
  assert.strictEqual(th.light['--bg'], '#E9F3FC');
  assert.strictEqual(th.dark['--bg'], '#0A1428');
  assert.strictEqual(th.light['--bg-sidebar'], '#DCE9F8');
  assert.strictEqual(th.light['--accent'], '#3B62F6');
  assert.strictEqual(th.light['--link'], '#3B62F6');
  assert.ok(!Object.values(th.light).includes('#000'));
});

test('CoCode variables written directly win over mapped tokens; fixed scheme fills one side', () => {
  const th = DshTheme.normalize({ id: 'x', colorScheme: 'dark', tokens: { '--bg': '#111', '--dsw-alias-bg-base': '#222' } });
  assert.deepStrictEqual(th.dark, { '--bg': '#111' });
  assert.deepStrictEqual(th.light, {});
});

test('values that are not plain colours are dropped', () => {
  for (const bad of ['red; } body { display:none', 'url(http://x/y.png)', 'var(--x)', 'expression(alert(1))', '"red"', 'red\\3b', 'x'.repeat(100)]) {
    assert.strictEqual(DshTheme.cleanValue(bad), null, bad);
  }
  for (const good of ['#fff', 'rgb(1, 2, 3)', 'rgba(0,0,0,.5)', 'color-mix(in srgb, #3B62F6 30%, transparent)', 'oklch(70% 0.1 200)', 'transparent']) {
    assert.strictEqual(DshTheme.cleanValue(good), good, good);
  }
  assert.throws(() => DshTheme.normalize({ id: 'x', tokens: { '--bg': 'url(x)' } }), /没有可用的颜色/);
});

test('generated CSS is scoped to the theme and orders dark after light', () => {
  const css = DshTheme.css(DshTheme.normalize({ id: 'sea', tokens: { '--bg': { light: '#fff', dark: '#000' } } }));
  const light = css.indexOf(':root[data-plugin-theme="sea"]:not([data-theme="dark"])');
  const dark = css.indexOf(':root[data-plugin-theme="sea"][data-theme="dark"]');
  const sys = css.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(light >= 0 && dark > light && sys > dark, css);
  assert.ok(!/[<>]/.test(css));
});

// ---- main-process folder scan -------------------------------------------------

const plugins = require('../src/main/plugins.cjs');

// 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function writePet(name, manifest, files) {
  const dir = path.join(plugins.PETS_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pet.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  for (const [f, data] of Object.entries(files || {})) fs.writeFileSync(path.join(dir, f), data);
  return dir;
}

test('pets folder: valid packages load, broken ones are listed with a reason', () => {
  writePet('boba', { id: 'boba', displayName: 'Boba', spritesheetPath: 'spritesheet.png' }, { 'spritesheet.png': PNG });
  writePet('nofile', { id: 'nofile', spritesheetPath: 'missing.png' });
  writePet('badjson', '{nope');
  fs.writeFileSync(path.join(HOME, 'secret.png'), PNG);
  const escape = writePet('escape', { id: 'escape', spritesheetPath: 'link.png' });
  fs.symlinkSync(path.join(HOME, 'secret.png'), path.join(escape, 'link.png'));

  const list = plugins.listPets().filter((p) => p.source === 'cocode');
  const by = Object.fromEntries(list.map((p) => [p.id, p]));
  assert.ok(by.boba && !by.boba.error);
  assert.ok(by.nofile.error);
  assert.ok(by.badjson.error);
  assert.match(by.escape.error, /宠物文件夹内/);
  assert.match(plugins.petImage('cocode:boba'), /^data:image\/png;base64,/);
  assert.throws(() => plugins.petImage('cocode:escape'));
  assert.throws(() => plugins.petImage('cocode:../boba'));
  assert.throws(() => plugins.petImage('elsewhere:boba'));
});

test('themes folder: CSS is precomputed, invalid files are listed with a reason', () => {
  const dir = plugins.folder('themes');
  fs.writeFileSync(path.join(dir, 'sea.json'), JSON.stringify({ id: 'sea', name: 'Sea', tokens: { '--dsw-alias-bg-base': '#E9F3FC' } }));
  fs.writeFileSync(path.join(dir, 'empty.json'), JSON.stringify({ id: 'empty', tokens: {} }));
  const list = plugins.listThemes();
  const sea = list.find((t) => t.id === 'sea');
  assert.match(sea.css, /--bg: #E9F3FC;/);
  assert.ok(list.find((t) => t.id === 'empty').error);
});

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

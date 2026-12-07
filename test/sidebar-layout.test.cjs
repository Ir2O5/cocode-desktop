'use strict';

/*
 * Sidebar pins, flat project order and manual conversation order.
 *
 * Projects are always siblings: the layout may reorder them but never gives one
 * a parent. Conversations can be filed under a project by dragging, and the
 * next conversation started there inherits the folders of the folder they came
 * from — never a running one.
 *
 * Run: node test/sidebar-layout.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const L = require(path.join(ROOT, 'src/shared/sidebar-layout.js'));

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

const projects = [
  { id: 'a', name: '课程作业', path: '/work/a', folders: ['/work/a/refs'] },
  { id: 'b', name: '论文', path: '/work/b', folders: ['/work/b/data'] },
  { id: 'c', name: '笔记', path: '/work/c', folders: [] }
];

process.stdout.write('\nsidebar: layout normalisation\n');

test('unknown keys and duplicates never reach the file', () => {
  const out = L.normalizeLayout({
    pinnedThreads: ['t1', 't1', '', null, 't2'],
    pinnedProjects: ['a', 4, 'a'],
    projectOrder: ['c', 'c', 'b'],
    somethingElse: ['x']
  });
  assert.deepStrictEqual(out.pinnedThreads, ['t1', 't2']);
  assert.deepStrictEqual(out.pinnedProjects, ['a']);
  assert.deepStrictEqual(out.projectOrder, ['c', 'b']);
  assert.ok(!('somethingElse' in out));
});

test('a project can never acquire a parent, even from an old file', () => {
  const out = L.normalizeLayout({ projectParents: { b: 'a', c: 'b' } });
  assert.ok(!('projectParents' in out), 'the nested shape is gone');
  assert.ok(!('mergedPaths' in out), 'projects do not merge either');
});

process.stdout.write('\nsidebar: flat project order\n');

test('projectOrder decides the flat list; missing ids keep their store order', () => {
  const layout = L.normalizeLayout({ projectOrder: ['c', 'a'] });
  const out = L.orderedProjects(projects, layout);
  assert.deepStrictEqual(out.map((p) => p.id), ['c', 'a', 'b']);
});

test('an empty order leaves the store order intact', () => {
  const out = L.orderedProjects(projects, L.normalizeLayout(null));
  assert.deepStrictEqual(out.map((p) => p.id), ['a', 'b', 'c']);
});

test('reorderIds moves a project before/after a sibling', () => {
  assert.deepStrictEqual(L.reorderIds(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b']);
  assert.deepStrictEqual(L.reorderIds(['a', 'b', 'c'], 'a', 'b', 'after'), ['b', 'a', 'c']);
  assert.deepStrictEqual(L.reorderIds(['a', 'b'], 'a', 'gone', 'after'), ['b', 'a']);
});

process.stdout.write('\nsidebar: folders for a new conversation\n');

test('a project folder is not repeated as an extra', () => {
  assert.deepStrictEqual(L.foldersForProject(projects[0]), ['/work/a/refs']);
  assert.deepStrictEqual(L.foldersForProject(projects[2]), []);
});

test('extra folders are unique and never include the main folder', () => {
  const p = { id: 'x', path: '/work/x', folders: ['/work/x/refs', '/work/x/refs', '/work/x', '/work/y', '/work/y/'] };
  assert.deepStrictEqual(L.foldersForProject(p), ['/work/x/refs', '/work/y']);
});

process.stdout.write('\nsidebar: manual conversation order\n');

test('dragged threads keep their places; new threads come first', () => {
  const list = [
    { id: 'old', updatedAt: 10 },
    { id: 'newest', updatedAt: 30 },
    { id: 'middle', updatedAt: 20 }
  ];
  const out = L.applyManualOrder(list, ['middle', 'old'], (t) => t.updatedAt);
  assert.deepStrictEqual(out.map((t) => t.id), ['newest', 'middle', 'old']);
});

test('missing ids in a saved order are ignored', () => {
  const list = [{ id: 'a', updatedAt: 1 }, { id: 'b', updatedAt: 2 }];
  const out = L.applyManualOrder(list, ['gone', 'a', 'b'], (t) => t.updatedAt);
  assert.deepStrictEqual(out.map((t) => t.id), ['a', 'b']);
});

test('priority, manual rank, recency and stable ties compose without mutating the input', () => {
  const list = Object.freeze([
    { id: 'idle', at: 8 }, { id: 'manual-a', at: 9 }, { id: 'equal-1', at: 4 },
    { id: 'waiting', at: 1 }, { id: 'equal-2', at: 4 }, { id: 'manual-b', at: 3 }, { id: 'latest', at: 7 }
  ]);
  const order = ['manual-b', 'missing', 'manual-a', 'waiting'];
  let lookups = 0;
  const rows = L.applyManualOrder(list, order, (t) => t.at, (t) => {
    lookups++;
    return t.id === 'waiting' ? 3 : t.id === 'idle' ? 0 : 2;
  });
  assert.deepStrictEqual(rows.map((t) => t.id), ['waiting', 'latest', 'equal-1', 'equal-2', 'manual-b', 'manual-a', 'idle']);
  assert.equal(lookups, list.length);
  assert.deepStrictEqual(L.applyManualOrder(list, order, (t) => t.at).map((t) => t.id),
    ['idle', 'latest', 'equal-1', 'equal-2', 'manual-b', 'manual-a', 'waiting']);
});

process.stdout.write('\nsidebar: persisted layout\n');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-sidebar-'));
process.env.CODEX_AGENT_HOME = home;
const store = require(path.join(ROOT, 'src/main/sidebar-layout.cjs'));

test('layout writes merge instead of replacing one another', () => {
  store.saveLayout({ pinnedProjects: ['a'] });
  const out = store.saveLayout({ pinnedThreads: ['t1'], projectOrder: ['c', 'a', 'b'] });
  assert.deepStrictEqual(out.pinnedProjects, ['a']);
  assert.deepStrictEqual(out.pinnedThreads, ['t1']);
  assert.deepStrictEqual(out.projectOrder, ['c', 'a', 'b']);
  const onDisk = JSON.parse(fs.readFileSync(store.LAYOUT_FILE, 'utf-8'));
  assert.deepStrictEqual(onDisk.pinnedThreads, ['t1']);
});

test('a bad payload is rejected without erasing the saved layout', () => {
  assert.throws(() => store.saveLayout('nope'));
  assert.deepStrictEqual(store.getLayout().pinnedProjects, ['a']);
});

test('a corrupt file reads as an empty layout, not an exception', () => {
  fs.writeFileSync(store.LAYOUT_FILE, '{not json');
  const out = store.getLayout();
  assert.deepStrictEqual(out.pinnedThreads, []);
  assert.deepStrictEqual(out.projectOrder, []);
});

process.stdout.write('\nsidebar: renderer wiring\n');

const APP = require('./renderer-source.cjs').appSource();
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf-8');
const HTML = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf-8');
const DRAG = fs.readFileSync(path.join(ROOT, 'src/renderer/features/sidebar-drag.js'), 'utf-8');

test('the pinned block is drawn before both list modes', () => {
  const body = APP.slice(APP.indexOf('function renderSidebar()'), APP.indexOf('function renderSidebar()') + 6000);
  const pin = body.indexOf('pinnedSection(');
  const priority = body.indexOf('if (priorityViewActive)');
  assert.ok(pin >= 0 && priority >= 0, 'both branches exist');
  assert.ok(pin < priority, 'pins are appended before the priority branch');
});

test('a pinned conversation keeps a grey project tag in its title row', () => {
  assert.ok(APP.includes("'span.thread-project-tag'"), 'renderer creates the tag');
  assert.ok(CSS.includes('.thread-project-tag'), 'the tag is styled');
  assert.ok(APP.includes('projectNameForThread'), 'the tag resolves the original project');
});

test('projects only reorder; nothing is nested or merged', () => {
  for (const action of ['pin-project', 'reorder-pinned-project', 'move-project', 'move-thread', 'pin-thread']) {
    assert.ok(APP.includes(`'${action}'`), `sidebar drop handles ${action}`);
  }
  assert.ok(!APP.includes("'nest-project'"), 'no project nesting');
  assert.ok(!APP.includes("'merge-project'"), 'no project merging');
  assert.ok(!APP.includes('projectParents'), 'no parent map in the controller');
  assert.ok(!APP.includes('data-depth'), 'no indentation by depth');
  assert.ok(DRAG.includes('projectTargetForHit'), 'project drops resolve to a flat position');
});

test('dragging is wired to pins and moves with animation', () => {
  assert.ok(DRAG.includes('pointerdown') && DRAG.includes('pointermove') && DRAG.includes('elementFromPoint'), 'pointer drag with hit testing');
  assert.ok(DRAG.includes('playFlip') && CSS.includes('@keyframes drop-line'), 'FLIP landing and insertion line');
  assert.ok(CSS.includes('.sidebar-drag-ghost') && CSS.includes('.drop-before'), 'ghost and insertion line');
});

test('new conversations merge folders, running ones are left alone', () => {
  const reset = APP.slice(APP.indexOf('function resetNewExtras()'), APP.indexOf('function resetNewExtras()') + 1000);
  assert.ok(reset.includes('foldersForProject'), 'new conversations use the project folder set');
  assert.ok(reset.includes('threadsByProject'), 'moved conversations contribute their original folder');
  assert.ok(!reset.includes('threadId'), 'the merge is not applied to an existing conversation id');
  const drop = require('./renderer-source.cjs').fnBody(APP, 'applySidebarDrop');
  assert.ok(drop.length > 0, 'applySidebarDrop found');
  assert.ok(!drop.includes('projects.setFolders'), 'moving rows never rewrites project folders');
});

test('both new scripts load before the app controller', () => {
  const shared = HTML.indexOf('shared/sidebar-layout.js');
  const drag = HTML.indexOf('features/sidebar-drag.js');
  const app = HTML.indexOf('src="app.js"');
  assert.ok(shared > 0 && drag > 0 && app > 0);
  assert.ok(shared < app && drag < app, 'app.js can use both globals');
});

test('the layout store is reachable from the renderer and seeded once', () => {
  const main = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf-8');
  const preload = fs.readFileSync(path.join(ROOT, 'src/preload.cjs'), 'utf-8');
  assert.ok(main.includes('sidebar-layout:get') && main.includes('sidebar-layout:save'), 'IPC handlers exist');
  assert.ok(preload.includes('sidebarLayout') && preload.includes('sidebar-layout:save'), 'preload exposes it');
  assert.ok(/if \(!S\.layout\.projectOrder\.length && S\.projects\.length\)/.test(APP), 'first load adopts the existing project order');
});

test('every new sidebar string has an English translation', () => {
  const en = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n-en.js'), 'utf-8');
  for (const key of [
    '置顶', '置顶项目', '取消置顶项目', '置顶对话', '取消置顶对话',
    '已置顶项目', '原项目：{0}', '无法保存侧边栏顺序：{0}',
    '已记录新的顺序；优先级模式按活跃度和最近回复排列，切回项目模式即可看到',
    '已移入「{0}」：之后在「{0}」新建的对话可以访问原文件夹；这个对话保持原权限'
  ]) {
    assert.ok(en.includes(`"${key}"`), `missing translation: ${key}`);
  }
});

if (fs.existsSync(home)) fs.rmSync(home, { recursive: true, force: true });

if (failures.length) {
  process.stdout.write(`\n${passed}/${passed + failures.length} checks passed\n`);
  for (const f of failures) process.stdout.write(`\n${f.name}\n${f.err.stack || f.err.message}\n`);
  process.exit(1);
}
process.stdout.write(`\n${passed} checks passed\n`);

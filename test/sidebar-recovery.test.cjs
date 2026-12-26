'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { appSource, fnBody } = require('./renderer-source.cjs');

test('unreadable project metadata is not a successful empty list or a basis for writing', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-project-index-'));
  try {
    const result = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { PROJECTS_FILE } = require('./src/main/paths.cjs');
      const projects = require('./src/main/projects.cjs');
      assert.deepEqual(projects.listProjects({ strict: true }), []);
      for (const corrupt of ['[', '{}']) {
        fs.writeFileSync(PROJECTS_FILE, corrupt);
        assert.throws(() => projects.listProjects({ strict: true }), /暂时无法读取/);
        assert.throws(() => projects.addProject(path.dirname(PROJECTS_FILE)), /暂时无法读取/);
        assert.throws(() => projects.removeProject('saved'), /暂时无法读取/);
        assert.throws(() => projects.renameProject('saved', 'new'), /暂时无法读取/);
        assert.throws(() => projects.setFolders('saved', []), /暂时无法读取/);
        assert.equal(fs.readFileSync(PROJECTS_FILE, 'utf8'), corrupt);
      }
      fs.writeFileSync(PROJECTS_FILE, JSON.stringify([{ id: 'saved', path: path.dirname(PROJECTS_FILE), name: 'Saved' }]));
      assert.equal(projects.listProjects({ strict: true })[0].id, 'saved');
    `], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, CODEX_AGENT_HOME: profile },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('startup overlaps layout, projects and automation IPC but paints only after all three resolve', async () => {
  const source = appSource();
  const calls = [], resolvers = {};
  const wait = (name) => () => new Promise((resolve) => { calls.push(name); resolvers[name] = resolve; });
  const S = { projects: [], settings: {}, automationThreadIds: new Set() };
  const ctx = vm.createContext({
    S, api: { sidebarLayout: { get: wait('layout') }, projects: { list: wait('projects') },
      automations: { list: wait('automations') } },
    renderSidebar: () => calls.push('render'), showNewThread: () => calls.push('new'),
    refreshAllThreadLists: async () => calls.push('history')
  });
  for (const name of ['loadProjects', 'refreshProjects', 'refreshAutomationThreadIds']) {
    vm.runInContext(`async ${fnBody(source, name)}\n}`, ctx);
  }
  const boot = ctx.loadProjects();
  assert.deepEqual(calls, ['layout', 'projects', 'automations']);
  resolvers.projects([{ id: 'a' }]);
  resolvers.layout({ projectOrder: ['a'] });
  await new Promise(setImmediate);
  assert.equal(calls.length, 3);
  resolvers.automations([{ threadIds: ['background'] }]);
  assert.equal(await boot, true);
  assert.equal(S.activeProjectId, 'a');
  assert.ok(S.automationThreadIds.has('background'));
  assert.deepEqual(calls.slice(3), ['render', 'new', 'history']);
});

test('sidebar distinguishes loading and failure from genuinely empty saved history', async () => {
  const source = appSource();
  const S = {
    projects: [], projectsStatus: 'loading', threadsStatus: 'loading',
    engine: { status: 'starting' }, search: '', threadLists: {}, threadLimits: {}, threadHasMore: {},
    worktreeOwner: new Map(), runningThreads: new Set()
  };
  const tree = {
    children: [], appendChild(node) { this.children.push(node); },
    set innerHTML(_) { this.children = []; }
  };
  const texts = (node) => [node.data?.text, ...node.children.flatMap(texts)].filter(Boolean);
  const rendered = () => tree.children.flatMap(texts);
  let listError = false, projectError = false;
  let projects = [{ id: 'project', path: '/workspace', exists: true }];
  const history = [{ id: 'saved-thread', cwd: '/workspace' }];
  const context = vm.createContext({
    S, THREAD_PAGE: 50, $: () => tree, tr: (s) => s,
    h: (_tag, data, ...children) => ({ data, children: children.filter(Boolean) }),
    document: { body: { classList: { contains: () => false } } },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    console: { warn: () => {} },
    api: { projects: { list: async () => {
      if (projectError) throw new Error('busy');
      return projects;
    } } },
    listThreadsByActivity: async () => {
      if (listError) throw new Error('unavailable');
      return { data: history };
    },
    worktreeFoldersFor: async () => [],
    orderedProjects: () => S.projects,
    allThreadsById: () => new Map(),
    threadsByProject: () => new Map(),
    layoutState: () => ({ pinnedThreads: [] }),
    pinnedProjectIds: () => [], pinnedSection: () => null,
    sortThreads: (threads) => threads, projectGroup: (p) => ({ data: { text: p.id }, children: [] }),
    retrySidebar: () => {}, addProject: () => {}, UNCATEGORIZED_KEY: '_uncategorized'
  });
  vm.runInContext(`let sidebarRenderHeld = false, sidebarPrimed = false, priorityViewActive = false, historyLoadSeq = 0, sidebarRefreshFrame = null;\n${[
    'renderSidebar', 'renderSidebarInner', 'scheduleSidebarRefresh', 'refreshProjects', 'refreshAllThreadLists', 'refreshThreadList'
  ].map((name) => `${name.startsWith('refresh') ? 'async ' : ''}${fnBody(source, name)}\n}`).join('\n')}`, context);

  context.renderSidebarInner();
  assert.deepEqual(rendered(), ['正在加载项目…']);
  await context.refreshProjects();
  assert.deepEqual(rendered(), ['正在加载会话记录…', 'project']);
  projectError = true;
  await assert.rejects(context.refreshProjects(), /busy/);
  assert.deepEqual(rendered(), ['暂时无法读取项目', '重试', 'project']);
  projectError = false;
  await context.refreshProjects();
  S.engine.status = 'ready';
  listError = true;
  await context.refreshAllThreadLists();
  assert.deepEqual(rendered(), ['暂时无法读取会话记录', '重试', 'project']);
  listError = false;
  await context.refreshAllThreadLists();
  assert.equal(S.threadLists.project[0].id, 'saved-thread');
  assert.deepEqual(rendered(), ['project']);
  projects = [];
  await context.refreshProjects();
  assert.ok(rendered().includes('添加文件夹'), 'the first-run action is shown for a successful empty project list');
});

test('bulk refresh coalesces project paints without hiding slow results or replaying an obsolete list', async () => {
  const source = appSource();
  const projects = Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, path: `/${i}`, exists: true }));
  const S = { projects, projectsStatus: 'ready', threadsStatus: 'loading', engine: { status: 'ready' },
    threadLists: {}, threadLimits: {}, threadHasMore: {}, worktreeOwner: new Map(), runningThreads: new Set() };
  const frames = new Map(), paints = [];
  let frameId = 0, block = null, generation = 1;
  const ctx = vm.createContext({
    S, THREAD_PAGE: 50, $: () => ({ scrollTop: 0 }), UNCATEGORIZED_KEY: '_uncategorized', worktreeFoldersFor: async () => [],
    listThreadsByActivity: async ({ cwd }) => {
      const name = `generation ${generation}`;
      if (block && cwd === '/39') await block;
      return { data: cwd ? [{ id: cwd, name, cwd }] : [] };
    },
    renderSidebarInner: () => paints.push(Object.keys(S.threadLists).filter((id) => id !== '_uncategorized').length),
    requestAnimationFrame: (fn) => { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame: (id) => frames.delete(id)
  });
  vm.runInContext(`let historyLoadSeq = 0, sidebarRefreshFrame = null;\n${[
    'renderSidebar', 'scheduleSidebarRefresh', 'refreshThreadList', 'refreshAllThreadLists'
  ].map((name) => `${name.startsWith('refresh') ? 'async ' : ''}${fnBody(source, name)}\n}`).join('\n')}`, ctx);
  await ctx.refreshAllThreadLists();
  assert.deepEqual(paints.splice(0), [40]);
  assert.equal(frames.size, 0);

  S.threadLists = {};
  let release;
  block = new Promise((resolve) => { release = resolve; });
  const slow = ctx.refreshAllThreadLists();
  await new Promise(setImmediate);
  assert.equal(frames.size, 1);
  for (const [id, fn] of frames) { frames.delete(id); fn(); }
  assert.deepEqual(paints.splice(0), [39]);
  block = null;
  generation++;
  await ctx.refreshAllThreadLists();
  release();
  await slow;
  assert.equal(S.threadLists.p39[0].name, 'generation 2');
  assert.deepEqual(paints.splice(0), [40]);
  assert.equal(frames.size, 0);

  await ctx.refreshThreadList('p0');
  assert.deepEqual(paints, [40], 'an individual refresh still paints before resolving');
  assert.equal(frames.size, 0);
});

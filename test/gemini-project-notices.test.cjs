'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-notices-'));
process.env.CODEX_AGENT_HOME = path.join(root, 'profile');
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const hooks = { BeforeTool: [{ hooks: [{ type: 'command', command: 'echo' }] }] };
let session = 0;

function settingsAt(cwd, settings) {
  const dir = path.join(cwd, '.gemini');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
  return cwd;
}

function createEngine() {
  const engine = new GeminiEngine({ settings: () => ({}) });
  const notices = [];
  const entry = {
    sessions: new Set(), appliedMode: new Map(), appliedModel: new Map(),
    conn: {
      alive: true,
      async request(method) {
        if (method === 'session/new') return { sessionId: `session-${++session}` };
        assert.ok(['session/set_mode', 'session/load'].includes(method), method);
        return {};
      },
      notify() {}
    }
  };
  engine._connection = async () => entry;
  engine.on('notice', (notice) => notices.push(notice));
  return { engine, notices, start: (cwd) => engine.request('thread/start', { cwd }) };
}

test('hook notices are once per project, even after threads are deleted and the engine restarts', async () => {
  const cwd = settingsAt(path.join(root, 'one', 'project'), { hooks });
  const other = settingsAt(path.join(root, 'two', 'project'), { hooks });
  const first = createEngine();
  const results = await Promise.all([first.start(cwd), first.start(cwd)]);
  assert.equal(first.notices.length, 1);
  assert.equal(first.notices[0].kind, 'project-settings');
  assert.match(first.notices[0].message, /钩子/);
  assert.ok(results.some(({ thread }) => thread.id === first.notices[0].threadId));
  for (const { thread } of results) await first.engine.request('thread/delete', { threadId: thread.id });

  const reopened = createEngine();
  await reopened.start(cwd);
  assert.deepEqual(reopened.notices, []);
  const { thread } = await reopened.start(other);
  assert.equal(reopened.notices.length, 1);
  assert.equal(reopened.notices[0].threadId, thread.id);
  assert.deepEqual(fs.readdirSync(path.join(cwd, '.gemini')), ['settings.json']);
});

test('a CoCode worktree shares the original project’s hook notice', async () => {
  const repo = path.join(root, 'repo');
  const copy = path.join(process.env.CODEX_AGENT_HOME, 'worktrees', 'copy');
  const originalProject = settingsAt(path.join(repo, 'project'), { hooks });
  const copiedProject = settingsAt(path.join(copy, 'project'), { hooks });
  fs.writeFileSync(path.join(process.env.CODEX_AGENT_HOME, 'worktrees.json'), JSON.stringify({
    [fs.realpathSync.native(copy)]: { repo: fs.realpathSync.native(repo) }
  }));
  const { start, notices } = createEngine();
  await start(copiedProject);
  await start(originalProject);
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /钩子/);
});

test('resuming a conversation also shares the project’s hook reminder', async () => {
  const cwd = settingsAt(path.join(root, 'resume'), {});
  const initial = createEngine();
  const { thread } = await initial.start(cwd);
  assert.deepEqual(initial.notices, []);
  settingsAt(cwd, { hooks });

  const { engine, start, notices } = createEngine();
  await engine._attach(thread.id, 'default');
  await start(cwd);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].threadId, thread.id);
  assert.match(notices[0].message, /钩子/);
});

test('other settings warnings are unchanged when hooks are added later', async () => {
  const cwd = path.join(root, 'mixed');
  const tools = { exclude: ['test-tool'] };
  const { start, notices } = createEngine();
  await start(settingsAt(cwd, { tools }));
  assert.match(notices[0].message, /工具设置/);

  settingsAt(cwd, { tools, hooks });
  await start(cwd);
  await start(cwd);
  assert.equal(notices.length, 3);
  assert.match(notices[1].message, /钩子/);
  assert.match(notices[2].message, /工具设置/);
  assert.doesNotMatch(notices[2].message, /钩子/);
});

test('a blocked project does not consume its one-time hook notice', async () => {
  const cwd = path.join(root, 'blocked');
  const { start, notices } = createEngine();
  await assert.rejects(start(settingsAt(cwd, { hooks, mcpServers: { test: {} } })), /MCP 服务器/);
  assert.deepEqual(notices, []);
  await start(settingsAt(cwd, { hooks }));
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /钩子/);
});

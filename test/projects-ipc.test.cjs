'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-ipc-'));
const original = process.env.CODEX_AGENT_HOME;
process.env.CODEX_AGENT_HOME = home;
const projects = require('../src/main/projects.cjs');
const { PROJECTS_FILE } = require('../src/main/paths.cjs');
assert.equal(PROJECTS_FILE, path.join(home, 'projects.json'));
const { registerProjectIpc } = require('../src/main/ipc/projects.cjs');
after(() => {
  if (original === undefined) delete process.env.CODEX_AGENT_HOME;
  else process.env.CODEX_AGENT_HOME = original;
  fs.rmSync(home, { recursive: true, force: true });
});

function fixture(open = () => assert.fail('unexpected dialog')) {
  process.env.CODEX_AGENT_HOME = home;
  fs.rmSync(PROJECTS_FILE, { force: true });
  const handlers = {};
  const state = { handlers, writes: 0, paths: [] };
  registerProjectIpc({
    handle(channel, fn) {
      assert.equal(handlers[channel], undefined);
      handlers[channel] = fn;
    },
    app: { getPath(key) { state.paths.push(key); return path.join(home, key); } },
    projects,
    windowDialogs: { open },
    writeConfig() { state.writes++; }
  });
  return state;
}

test('queued multiselect validates folders and preserves projects added while waiting', async () => {
  const main = fs.mkdtempSync(path.join(home, 'main-'));
  const extra = fs.mkdtempSync(path.join(home, 'extra-'));
  const missing = path.join(home, 'missing');
  let finish;
  const f = fixture((options, key) => {
    assert.equal(key, 'projects:add');
    assert.deepEqual(options.properties, ['openDirectory', 'createDirectory', 'multiSelections']);
    assert.equal(options.title, '选择文件夹，可多选；第一个是主文件夹');
    return new Promise((resolve) => { finish = resolve; });
  });
  const add = f.handlers['projects:add'];
  const selection = add();
  const direct = await add(home);
  finish({ filePaths: [main, missing, PROJECTS_FILE, extra, extra, main] });
  const project = await selection;
  assert.equal(project.path, main);
  assert.deepEqual(project.folders, [extra]);
  assert.equal(projects.getProject(direct.id).path, home);
  const updated = f.handlers['projects:set-folders'](project.id, [null, PROJECTS_FILE, missing, home]);
  assert.deepEqual(updated.folders, [home]);
  f.handlers['projects:rename'](project.id, '  changed  ');
  assert.equal(projects.getProject(project.id).name, 'changed');
  f.handlers['projects:remove'](project.id);
  assert.equal(projects.getProject(project.id), null);
  assert.ok(fs.existsSync(main));
  assert.equal(f.writes, 2);
});

test('cancellation, empty selections and invalid targets do not mutate the index', async () => {
  const results = [{ canceled: true }, { filePaths: [] }];
  const f = fixture(() => results.shift());
  const add = f.handlers['projects:add'];
  assert.equal(await add(), null);
  assert.equal(await add(), null);
  await assert.rejects(add(path.join(home, 'absent')), /文件夹不存在/);
  assert.equal(f.writes, 0);
  assert.equal(fs.existsSync(PROJECTS_FILE), false);
});

test('create validates names, protects existing folders and respects Documents and isolated profiles', () => {
  const f = fixture();
  const create = f.handlers['projects:create'];
  assert.throws(() => create(' /:*? '), /请输入文件夹名称/);
  const isolated = create(' a/b:c ');
  assert.equal(isolated.path, path.join(home, 'abc'));
  assert.deepEqual(f.paths, []);
  assert.throws(() => create('abc'), /同名/);
  delete process.env.CODEX_AGENT_HOME;
  const doc = create('x'.repeat(65));
  assert.equal(doc.path, path.join(home, 'documents', 'x'.repeat(60)));
  assert.deepEqual(f.paths, ['documents']);
  assert.equal(f.writes, 2);
});

test('mutations fail closed on a corrupt project index', async () => {
  const f = fixture();
  fs.writeFileSync(PROJECTS_FILE, '{}');
  await assert.rejects(f.handlers['projects:add'](home), /项目列表暂时无法读取/);
  for (const key of ['remove', 'rename', 'set-folders']) {
    assert.throws(() => f.handlers['projects:' + key]('id'), /项目列表暂时无法读取/);
  }
  assert.equal(fs.readFileSync(PROJECTS_FILE, 'utf8'), '{}');
  assert.equal(f.writes, 0);
});

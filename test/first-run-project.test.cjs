'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Bind the real storage modules to a disposable profile before exercising Desktop mode.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'firstrun-'));
const original = process.env.CODEX_AGENT_HOME;
process.env.CODEX_AGENT_HOME = home;
const projects = require('../src/main/projects.cjs');
const { PROJECTS_FILE } = require('../src/main/paths.cjs');
assert.equal(PROJECTS_FILE, path.join(home, 'projects.json'));
const { updateSettings } = require('../src/main/settings.cjs');
const { registerProjectIpc } = require('../src/main/ipc/projects.cjs');
after(() => {
  if (original === undefined) delete process.env.CODEX_AGENT_HOME;
  else process.env.CODEX_AGENT_HOME = original;
  fs.rmSync(home, { recursive: true, force: true });
});

function fixture(language = 'zh') {
  delete process.env.CODEX_AGENT_HOME;
  fs.rmSync(PROJECTS_FILE, { force: true });
  updateSettings({ language });
  const desktop = fs.mkdtempSync(path.join(home, 'desktop-'));
  const settings = {};
  const state = { desktop, settings, writes: 0, paths: [] };
  registerProjectIpc({
    handle(channel, fn) { if (channel === 'projects:list') state.list = fn; },
    app: { getPath(key) { state.paths.push(key); return desktop; } },
    projects,
    loadSettings: () => settings,
    updateSettings: (patch) => Object.assign(settings, patch),
    writeConfig() { state.writes++; }
  });
  return state;
}

test('first run creates a named Desktop project only once, even after removal', () => {
  const f = fixture();
  const [project] = f.list();
  assert.deepEqual(f.paths, ['desktop']);
  assert.equal(project.path, path.join(f.desktop, 'Cocode新项目'));
  assert.equal(project.name, 'Cocode新项目');
  assert.ok(fs.statSync(project.path).isDirectory());
  assert.equal(f.settings.defaultWorkspaceCreated, true);
  projects.removeProject(project.id);
  assert.deepEqual(f.list(), []);
  assert.equal(f.writes, 1);
});

test('reuses empty folders containing only Desktop metadata', () => {
  const f = fixture();
  const dir = path.join(f.desktop, 'Cocode新项目');
  fs.mkdirSync(dir);
  for (const file of ['.DS_Store', 'desktop.ini']) fs.writeFileSync(path.join(dir, file), '');
  assert.equal(f.list()[0].path, dir);
});

test('preserves user files and names the project after the numbered folder', () => {
  const f = fixture();
  const dir = path.join(f.desktop, 'Cocode新项目');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.DS_Store'), '');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
  const [project] = f.list();
  assert.equal(project.path, dir + ' 2');
  assert.equal(project.name, 'Cocode新项目 2');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.DS_Store', 'notes.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'mine');
});

test('isolated profiles use the localized name without looking up Desktop', () => {
  const f = fixture('en');
  process.env.CODEX_AGENT_HOME = home;
  const [project] = f.list();
  assert.equal(project.path, path.join(home, 'CoCode New Project'));
  assert.equal(project.name, 'CoCode New Project');
  assert.deepEqual(f.paths, []);
});

test('a failed creation leaves first run available for retry', () => {
  const f = fixture();
  const blocked = path.join(f.desktop, 'Cocode新项目');
  fs.writeFileSync(blocked, 'mine');
  assert.deepEqual(f.list(), []);
  assert.equal(f.settings.defaultWorkspaceCreated, undefined);
  assert.equal(f.writes, 0);
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'mine');
  fs.unlinkSync(blocked);
  assert.equal(f.list()[0].path, blocked);
  assert.equal(f.writes, 1);
});

test('unreadable and nonempty indexes never trigger initialization', () => {
  const f = fixture();
  fs.writeFileSync(PROJECTS_FILE, '{broken');
  assert.throws(f.list, /项目列表暂时无法读取/);
  assert.equal(fs.readFileSync(PROJECTS_FILE, 'utf8'), '{broken');
  fs.unlinkSync(PROJECTS_FILE);
  const project = projects.addProject(home);
  assert.equal(f.list()[0].id, project.id);
  assert.equal(f.settings.defaultWorkspaceCreated, undefined);
  assert.deepEqual(f.paths, []);
  assert.equal(f.writes, 0);
});

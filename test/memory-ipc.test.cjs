'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-memory-ipc-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CODEX_AGENT_HOME = tmp;
const { registerMemoryIpc } = require('../src/main/ipc/memory.cjs');
const project = 'p_012345abcdef';

function setup() {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const projects = new Map([[project, { id: project }]]);
  const handlers = new Map();
  registerMemoryIpc({
    home, projects: { getProject: (id) => projects.get(id) },
    handle(channel, handler) {
      assert.equal(handlers.has(channel), false);
      handlers.set(channel, handler);
    },
  });
  assert.equal(handlers.size, 6);
  return { home, projects, call: (name, ...args) => handlers.get('memory:' + name)(...args) };
}

test('cards distinguish empty, duplicate, superseded and failed writes', () => {
  const { call, home } = setup();
  assert.equal(call('add', '  '), 'empty');
  assert.equal(call('add', 'old note', null, 'thread-1'), 'written');
  assert.equal(call('add', 'old   note'), 'present');
  const [old] = call('list', 'global').notes;
  assert.equal(old.threadId, 'thread-1');
  assert.equal(call('add', 'new note', null, 'thread-2', old.id), 'written');
  assert.deepEqual(call('list', 'global').notes.map((n) => n.status), ['superseded', 'active']);
  assert.deepEqual(call('check', [null, ' ', 'old note', 'new note']), [false, true]);
  assert.deepEqual(call('status', 'old note'), ['accepted']);
  fs.mkdirSync(path.join(home, 'MEMORY.md.tmp'));
  assert.equal(call('add', 'unwritable'), 'failed');
  assert.deepEqual(call('status', 'unwritable'), ['new']);
});

test('project decisions override global ones, unknown cards fall back to global', () => {
  const { call } = setup();
  assert.equal(call('dismiss', 'shared'), true);
  assert.equal(call('add', 'global note'), 'written');
  assert.equal(call('add', 'shared', project), 'written');
  const list = ['shared', 'global note', 'unknown'];
  assert.deepEqual(call('status', list), ['dismissed', 'accepted', 'new']);
  assert.deepEqual(call('status', list, project), ['accepted', 'accepted', 'new']);
  assert.deepEqual(call('check', 'shared'), [false]);
  const { revision, notes } = call('list', project);
  const edit = { revision, id: notes[0].id, text: 'updated' };
  assert.equal(call('change', project, edit).notes[0].text, 'updated');
  assert.throws(() => call('change', project, edit), /Memory changed/);
  assert.deepEqual(call('status', ['shared', 'updated'], project), ['dismissed', 'accepted']);
  const local = call('list', 'global-local');
  call('change', 'global-local', { revision: local.revision, index: null, text: 'local' });
  assert.deepEqual(call('check', 'local'), [true]);
  assert.deepEqual(call('list', 'global').notes.map((n) => n.text), ['global note']);
});

test('project access is revalidated after removal, including card reads and edits', () => {
  const { call, projects } = setup();
  call('add', 'private', project);
  const { revision } = call('list', project);
  projects.delete(project);
  for (const args of [
    ['add', 'new', project], ['status', 'private', project], ['list', project],
    ['change', project, { revision, index: 0, text: null }], ['list', '../unknown'],
  ]) assert.throws(() => call(...args), /Unknown memory scope/);
  projects.set('../invalid', {});
  assert.throws(() => call('list', '../invalid'), /Invalid memory scope/);
});

test('a card batch reads each layer at most once and the next batch sees external edits', (t) => {
  const { call, home } = setup();
  const global = path.join(home, 'MEMORY.md');
  const local = path.join(home, 'MEMORY.local.md');
  fs.writeFileSync(global, '- [2026-01-01] first note');
  fs.writeFileSync(local, 'second note');
  call('dismiss', 'ignored');
  const reads = t.mock.method(fs, 'readFileSync');
  const count = (file) => reads.mock.calls.filter((c) => c.arguments[0] === file).length;
  assert.deepEqual(call('status', ['ignored', 'ignored']), ['dismissed', 'dismissed']);
  assert.equal(count(global) + count(local), 0);
  const batch = ['first   note', 'second note', ...Array(100).fill('unknown')];
  assert.deepEqual(call('check', batch), [true, true, ...Array(100).fill(false)]);
  assert.equal(count(global), 1);
  assert.equal(count(local), 1);
  fs.writeFileSync(local, 'changed');
  assert.deepEqual(call('status', batch), ['accepted', ...Array(101).fill('new')]);
  assert.equal(count(global), 2);
  assert.equal(count(local), 2);
  assert.deepEqual(call('check', 'changed'), [true]);
});

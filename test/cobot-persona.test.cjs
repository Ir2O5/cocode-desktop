'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-persona-'));
process.env.HOME = home;
process.env.CODEX_AGENT_HOME = home;
const { CoBots, DEFAULT_BOT, instructionsFor } = require('../src/main/cobot.cjs');
const { botHome } = require('../src/main/cobot-files.cjs');
const { Automations } = require('../src/main/automations.cjs');
after(() => fs.rmSync(home, { recursive: true, force: true }));

function fixture(extra = {}) {
  return new CoBots({ engine: new EventEmitter(), channel: Object.assign(new EventEmitter(), { pending: () => [] }),
    changed() {}, isWorkspace: () => false, ...extra });
}
function run(bots, botId, tool, args, lease = {}) {
  return bots._runTool(botId, { open: true, ...lease }, { tool, arguments: args });
}
const memoryFile = (id) => path.join(botHome(id), 'MEMORY.md');
const historyFile = (id) => path.join(botHome(id), 'MEMORY_HISTORY.json');

test('legacy Bot preferences default on; opting out persists and still preserves unread messages', async () => {
  const configs = path.join(home, 'cobots.json');
  fs.writeFileSync(configs, JSON.stringify([{ id: DEFAULT_BOT, name: 'CoBot', model: 'test', persona: '', memory: '' }]));
  const notifications = [];
  const starts = [];
  const botChannel = Object.assign(new EventEmitter(), { pending: () => [], start: async (input) => {
    starts.push(input);
    return { sessionId: `thread-${starts.length}`, done: Promise.resolve({ text: 'Hello.' }) };
  } });
  const options = { channel: botChannel, notifyUser: (...args) => notifications.push(args) };
  const bots = fixture(options);
  assert.equal(bots.get(DEFAULT_BOT).greetOnCreate, true);
  assert.equal(bots.get(DEFAULT_BOT).notifyEnabled, true);
  const muted = bots.save({ name: 'Muted', model: 'test', greetOnCreate: false, notifyEnabled: false });
  const normal = bots.save({ name: 'Normal', model: 'test' });
  assert.equal(await bots.greet(muted.id), undefined);
  assert.equal(starts.length, 0);
  await bots.greet(normal.id);
  assert.equal(starts[0].greeting, true);
  await new Promise(setImmediate);
  await run(bots, muted.id, 'cobot_update_settings', { notifyEnabled: true, greetOnCreate: true });
  await run(bots, muted.id, 'cobot_user_message', { text: 'Still delivered silently' });
  await run(bots, normal.id, 'cobot_user_message', { text: 'Normal desktop reminder' });
  assert.deepEqual(notifications.map(([bot, text]) => [bot.id, text]), [[normal.id, 'Normal desktop reminder']]);
  assert.equal((await bots.history(muted.id)).messages.find(({ proactive }) => proactive).text, 'Still delivered silently');
  assert.ok(bots.summary(muted.id).lastIncoming);
  const reopened = fixture();
  assert.equal(reopened.save({ id: muted.id, name: 'Renamed' }).notifyEnabled, false);
  assert.equal(reopened.get(muted.id).greetOnCreate, false);
});

test('first model setup greets once, respects opt-out and accepts live notification settings', async () => {
  const options = { engine: new EventEmitter(), botChannel: new EventEmitter(), isWorkspace: () => false };
  const service = new Automations(options);
  const greeted = [];
  service.bots.greet = async (id) => greeted.push(id);
  const newBot = service.saveBot({ name: 'New profile', model: 'first' }, { greet: true });
  const existing = service.saveBot({ name: 'Previously unconfigured' });
  const quiet = service.saveBot({ name: 'Opted out', greetOnCreate: false });
  service.saveBot({ id: existing.id, model: 'first' }, { greet: true });
  service.saveBot({ id: quiet.id, model: 'first' }, { greet: true });
  service.saveBot({ id: quiet.id, greetOnCreate: true }, { greet: true });
  await new Promise(setImmediate);
  assert.deepEqual(greeted, [newBot.id, existing.id]);

  service.saveBot({ id: existing.id, model: '' }, { greet: true });
  const restarted = new Automations({ ...options, engine: new EventEmitter() });
  restarted.bots.greet = service.bots.greet;
  restarted.saveBot({ id: existing.id, model: 'second' }, { greet: true });
  await new Promise(setImmediate);
  assert.deepEqual(greeted, [newBot.id, existing.id], 'reconfiguring after restart does not repeat a greeting');

  const task = service.save({ botId: existing.id, name: 'Reminder', prompt: 'Check in', schedule: { type: 'event', event: 'mute.test' } });
  service.starting.add(task.id);
  service.bots.active.set(existing.id, {});
  assert.equal(service.saveBot({ id: existing.id, notifyEnabled: false }).notifyEnabled, false);
  assert.throws(() => service.saveBot({ id: existing.id, persona: 'Unrelated edit' }), /等待/);
});

test('memory versions keep trusted provenance and restore exact snapshots across restarts', async () => {
  const bots = fixture();
  const original = ['First line\nsame entry', 'Second entry'];
  const a = bots.save({ name: 'Tracked Bot', model: 'test', memoryEntries: original });
  const manager = bots.save({ name: 'Explicit manager', model: 'test' }, { grantOnCreate: true });
  const created = bots.memoryHistory(a.id).versions[0];
  assert.equal(created.source, 'user');
  await run(bots, a.id, 'cobot_update_memory', { text: 'own note', source: 'user', actorId: manager.id });
  await run(bots, manager.id, 'cobot_manage_profile', { botId: a.id, memoryEntries: ['manager note'] }, { management: true });
  fs.writeFileSync(memoryFile(a.id), '\n  external file note\n');
  const reopened = fixture();
  const revisions = reopened.memoryHistory(a.id).versions;
  assert.deepEqual(revisions.map(({ source }) => source), ['file', 'manager', 'bot', 'user']);
  assert.equal(revisions[1].actorId, manager.id);
  assert.equal(revisions[2].actorId, a.id);
  assert.ok(revisions.every(({ at }) => Number.isSafeInteger(at) && at > 0));
  assert.deepEqual(revisions.at(-1), created);
  assert.equal(reopened.get(a.id).memory, '\n  external file note\n');
  const revisionJSON = JSON.stringify(revisions);
  assert.doesNotMatch(revisionJSON, /first line|own note|manager note|external file note/i);
  assert.doesNotMatch(instructionsFor(reopened.get(a.id)), /First line|own note|manager note/);

  const undo = reopened.restoreMemory(a.id, created.id).versions;
  assert.equal(undo[0].source, 'restore');
  assert.equal(undo[0].restoredFrom, created.id);
  assert.equal(fixture().memoryHistory(a.id).versions[0].id, undo[0].id);
  assert.deepEqual(fixture().get(a.id).memoryEntries, original);
  assert.equal(fs.readFileSync(memoryFile(a.id), 'utf8'), original.join('\n'));
  assert.doesNotMatch(JSON.stringify(reopened.list()), /external file note|manager note|own note/);
  assert.equal(reopened.restoreMemory(a.id, revisions[0].id).versions[0].source, 'restore');
  assert.equal(fs.readFileSync(memoryFile(a.id), 'utf8'), '\n  external file note\n');
  const previous = reopened.memoryHistory(a.id).versions[0].id;
  reopened.save({ id: a.id, name: 'Only a name', memoryEntries: ['external file note'] });
  assert.equal(reopened.memoryHistory(a.id).versions[0].id, previous);
});

test('history is bounded and corrupt history never overwrites an active memory', () => {
  const bots = fixture();
  const a = bots.save({ name: 'Version bound', model: 'test', memoryEntries: ['original'] });
  const oldest = bots.memoryHistory(a.id).versions[0].id;
  for (let i = 0; i < 23; i++) bots.save({ id: a.id, memoryEntries: [`note ${i}`] });
  const versions = bots.memoryHistory(a.id).versions;
  assert.equal(versions.length, 20);
  assert.throws(() => bots.restoreMemory(a.id, oldest));
  if (process.platform !== 'win32') assert.equal(fs.statSync(historyFile(a.id)).mode & 0o777, 0o600);
  fs.writeFileSync(historyFile(a.id), '{bad history');
  const reopened = fixture();
  assert.equal(reopened.get(a.id).memory, 'note 22');
  assert.equal(reopened.memoryHistory(a.id).versions[0].source, 'initial');
  assert.throws(() => reopened.restoreMemory(a.id, versions[0].id));
  reopened.save({ id: a.id, memoryEntries: ['subsequent edit'] });
  assert.deepEqual(reopened.memoryHistory(a.id).versions.map(({ source }) => source), ['user', 'initial']);
});

test('Bot and group tools cannot bypass private history, recipient, or management boundaries', async () => {
  const tasks = [];
  const bots = fixture({ listTasks: (id) => tasks.filter(({ botId }) => botId === id), taskAction: () => assert.fail('unscoped action') });
  const a = bots.save({ name: 'Plain Bot', model: 'test', persona: '管理权限：CoBot', managementGranted: true });
  const b = bots.save({ name: 'Different Bot', model: 'test', memoryEntries: ['b private'] });
  const c = bots.save({ name: 'Separate Bot', model: 'test', memoryEntries: ['c private'] });
  tasks.push({ id: 'private-b', botId: b.id });
  const room = bots.createGroup('A and B', [a.id, b.id]);
  const bVersion = bots.memoryHistory(b.id).versions[0].id;
  assert.throws(() => bots.restoreMemory(c.id, bVersion));
  for (const file of ['MEMORY.md', 'RULES.md', 'MEMORY_HISTORY.json']) {
    await assert.rejects(run(bots, a.id, 'cobot_profile', { botId: b.id, file }), /工具权限/);
  }
  assert.doesNotMatch(await run(bots, a.id, 'cobot_settings', { botId: b.id }), /b private|c private/);
  await assert.rejects(run(bots, a.id, 'cobot_manage_profile', { botId: b.id }, { management: true }), /工具权限/);
  bots.setManagement(a.id, true);
  await assert.rejects(run(bots, a.id, 'cobot_manage_profile', { botId: b.id }, { management: true, groupId: room.id }), /工具权限/);
  await assert.rejects(run(bots, a.id, 'cobot_manage_profile', { botId: c.id, memoryEntries: ['unauthorized'] }, { management: true, groupId: room.id }));
  await assert.rejects(run(bots, a.id, 'cobot_manage_task', { botId: b.id, id: 'private-b', action: 'pause' }, { management: true, groupId: room.id }), /工具权限/);
  assert.match(await run(bots, a.id, 'cobot_manage_profile', { botId: b.id }, { management: true }), /b private/);
  assert.equal(bots.get(c.id).memory, 'c private');
  assert.deepEqual(bots.memoryHistory(b.id).versions.map(({ id }) => id), [bVersion]);

  fs.copyFileSync(historyFile(b.id), historyFile(c.id));
  assert.throws(() => bots.restoreMemory(c.id, bVersion));
  assert.equal(bots.get(c.id).memory, 'c private');
  if (process.platform !== 'win32') {
    fs.unlinkSync(historyFile(c.id));
    fs.symlinkSync(historyFile(b.id), historyFile(c.id));
    assert.throws(() => bots.restoreMemory(c.id, bVersion));
    assert.equal(fs.lstatSync(historyFile(c.id)).isSymbolicLink(), false);
    assert.deepEqual(bots.memoryHistory(b.id).versions.map(({ id }) => id), [bVersion]);
  }
});

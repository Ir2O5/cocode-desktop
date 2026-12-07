'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-archive-'));
process.env.CODEX_AGENT_HOME = home;
const { Automations } = require('../src/main/automations.cjs');
const make = () => new Automations({ engine: new EventEmitter(), botChannel: Object.assign(new EventEmitter(), {
  pending: () => []
}), notify() {}, isWorkspace: () => true });

test('removing a colleague is recoverable, persisted, and cannot race active work', () => {
  const service = make();
  const kept = 'cobot_default';
  const bot = service.saveBot({ name: 'Colleague', model: 'test-model', persona: 'Review changes' });
  const group = service.bots.createGroup('Peer review', [kept, bot.id]);
  const task = service.save({ botId: bot.id, name: 'Report', prompt: 'Summarize', schedule: { type: 'daily', time: '08:00' } });
  assert.throws(() => service.removeBot(kept));
  service.starting.add(task.id);
  assert.throws(() => service.removeBot(bot.id));
  service.starting.clear();
  assert.equal(service.bots.get(bot.id).name, 'Colleague');
  service.bots.active.set(bot.id, {});
  assert.throws(() => service.removeBot(bot.id));
  service.bots.active.clear();
  service.removeBot(bot.id);
  const reopened = make();
  assert.throws(() => reopened.bots.get(bot.id));
  assert.ok(reopened.bots.get(kept));
  assert.deepEqual(reopened.bots.activity.group(group.id).members, [kept]);
  const archived = reopened.tasks.find((row) => row.id === task.id);
  assert.equal(archived.archived, true);
  assert.equal(archived.enabled, false);
  const folder = path.join(home, 'cobot-archive');
  const backup = JSON.parse(fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'utf8'));
  assert.equal(backup.bot.persona, 'Review changes');
  assert.equal(backup.tasks[0].enabled, true);
});

test('a group can be renamed and dissolved; dissolving waits for its work and keeps a record', () => {
  const service = make();
  const a = service.saveBot({ name: 'Writer', model: 'test-model' });
  const b = service.saveBot({ name: 'Editor', model: 'test-model' });
  const group = service.bots.createGroup('Draft room', [a.id, b.id]);
  assert.throws(() => service.bots.updateGroup(group.id, { name: '' }), /内容为空或过长/);
  service.bots.updateGroup(group.id, { name: 'Final room' });
  assert.equal(service.bots.groups().find((entry) => entry.id === group.id).name, 'Final room');
  service.bots.groupRuns.add(group.id);
  assert.throws(() => service.archiveGroup(group.id), /工作结束/);
  service.bots.groupRuns.delete(group.id);
  service.archiveGroup(group.id);
  const reopened = make();
  assert.ok(!reopened.bots.groups().some((entry) => entry.id === group.id));
  assert.throws(() => reopened.bots.activity.group(group.id));
  assert.equal(reopened.bots.activity.data.archivedGroups.at(-1).name, 'Final room');
  assert.ok(reopened.bots.get(a.id) && reopened.bots.get(b.id), 'members stay');
});

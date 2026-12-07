'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-room-management-'));
process.env.CODEX_AGENT_HOME = home;
const { Automations } = require('../src/main/automations.cjs');
const { updateSettings } = require('../src/main/settings.cjs');
const { globalPolicy } = require('../src/main/cobot-policy.cjs');
after(() => fs.rmSync(home, { recursive: true, force: true }));

test('group rules, membership, human commands, scheduled delivery and approvals stay bound to the room', async () => {
  updateSettings({ authMode: 'account' });
  const channel = new EventEmitter(), calls = [], notifications = [];
  channel.pending = () => [];
  channel.start = async (options) => {
    calls.push(options);
    return { sessionId: `room-${calls.length}`, done: Promise.resolve({ text: '核对完成。', files: [] }) };
  };
  const scheduler = new Automations({ engine: new EventEmitter(), botChannel: channel, isWorkspace: () => true, notify: (...args) => notifications.push(args) });
  const bots = scheduler.bots, member = (name) => bots.save({ name, model: 'test-model', guidance: ['先核验来源'], memory: 'Private memo' });
  const a = member('甲'), b = member('乙'), c = member('丙');
  const room = bots.createGroup('群 A', [a.id, b.id]), other = bots.createGroup('群 B', [a.id, c.id]);
  bots.updateGroup(room.id, { rules: '只用中文交付', members: [a.id, b.id, c.id] });
  assert.equal(bots.group(room.id).rules, '只用中文交付');
  assert.throws(() => bots.updateGroup(room.id, { members: [a.id, a.id] }));
  assert.throws(() => bots.updateGroup(room.id, { members: [a.id] }));
  assert.throws(() => bots.updateGroup(room.id, { rules: 'x'.repeat(8001) }));
  await new Promise(setImmediate);
  assert.ok(bots.group(room.id).notices.some((notice) => notice.kind === 'groupInvitation' && notice.botId === c.id));

  const internal = scheduler.save({ botId: a.id, name: '私人', prompt: '私聊任务', schedule: { type: 'daily', time: '10:00' } });
  const run = await new Promise((resolve, reject) => {
    const start = channel.start;
    channel.start = async (opts) => {
      channel.start = start;
      try {
        assert.ok(opts.interactive);
        assert.equal(opts.groupId, room.id);
        assert.equal(opts.policy.mode, 'ask');
        assert.match(opts.instructions, /只用中文交付/);
        assert.match(opts.instructions, /先核验来源/);
        assert.doesNotMatch(opts.instructions, /Private memo/);
        assert.match(opts.memoryContext, /Private memo/);
        assert.match(opts.instructions, /不得向群公开/);
        assert.ok(!opts.tools.some((x) => x.name === 'cobot_private_records'));
        assert.deepEqual(JSON.parse(await opts.callTool('cobot_tasks', {})).map(({ id, scope }) => [id, scope]), [[internal.id, 'private']]);
        assert.equal(JSON.parse(await opts.callTool('cobot_tasks', { id: internal.id })).prompt, undefined);
        const created = JSON.parse(await opts.callTool('cobot_create_task', { name: '群报告', prompt: '写群报告', time: '09:00' }));
        resolve(created.id);
        return start(opts);
      } catch (err) { reject(err); throw err; }
    };
    bots.postGroup(room, null, '@甲 创建群任务');
  });
  await new Promise(setImmediate);
  let task = scheduler.list().find((t) => t.id === run);
  assert.equal(task.groupId, room.id);
  assert.throws(() => scheduler.save({ ...task, groupId: other.id }));
  assert.throws(() => bots.updateGroup(room.id, { members: [b.id, c.id] }));
  task = scheduler.save({ ...task, botId: b.id });
  bots.updateGroup(room.id, { members: [b.id, c.id] });
  assert.throws(() => scheduler.save({ ...task, botId: a.id }));
  await scheduler.run(task.id, 'scheduled');
  await new Promise(setImmediate);
  const options = calls.at(-1);
  assert.equal(options.groupId, room.id);
  assert.equal(options.interactive, false);
  assert.match(options.instructions, /只用中文交付/);
  assert.match(options.instructions, /先核验来源/);
  assert.doesNotMatch(options.instructions, /Private memo/);
  assert.match(options.memoryContext, /Private memo/);
  assert.match(options.instructions, /不要泄露个人记忆/);
  assert.equal(bots.group(room.id).messages.filter((m) => m.taskRunId).length, 1);
  assert.equal(bots.group(other.id).messages.length, 0);
  assert.ok(!(await bots.history(b.id)).messages.some((m) => m.taskId === task.id));
  assert.deepEqual(notifications, []);
  await scheduler.archive(task.id);
  assert.ok(!scheduler.list().some((t) => t.id === task.id));
  const reopened = new Automations({ engine: new EventEmitter(), botChannel: channel, notify() {}, isWorkspace: () => true });
  assert.deepEqual(reopened.bots.group(room.id).members, [b.id, c.id]);
  assert.equal(reopened.bots.group(room.id).rules, '只用中文交付');
});

test('a group command can DM the user, create a private task, and request or directly assign a group task', async () => {
  const channel = Object.assign(new EventEmitter(), { pending: () => [], start: async () => ({
    sessionId: 'assignment', done: Promise.resolve({ text: '[[NO_REPLY]]' })
  }) });
  const scheduler = new Automations({ engine: new EventEmitter(), botChannel: channel, isWorkspace: () => false, notify() {} });
  const bots = scheduler.bots;
  const a = bots.save({ name: 'Sender', model: 'test-model' });
  const b = bots.save({ name: 'Receiver', model: 'test-model' });
  const room = bots.createGroup('Task room', [a.id, b.id], null, { topic: 'Nightly reports', ruleEntries: ['Keep it brief'] });
  const call = async (actor, tool, args, group = room.id) => {
    const result = await bots._runTool(actor.id, { groupId: group, open: true, canLaunch: true }, { tool, arguments: args });
    return tool === 'cobot_user_message' ? result : JSON.parse(result);
  };
  await call(a, 'cobot_user_message', { text: 'Private hello' });
  assert.ok((await bots.history(a.id)).messages.some((message) => message.role === 'assistant' && message.text === 'Private hello'));
  assert.ok(!room.messages.some((message) => message.text === 'Private hello'));
  const reminder = await call(a, 'cobot_create_task', { scope: 'private', name: 'Personal reminder', prompt: 'Send a DM', time: '21:00' });
  assert.equal(scheduler.list().find(({ id }) => id === reminder.id).groupId, undefined);
  const roomTask = await call(a, 'cobot_create_task', { scope: 'all', name: 'Shared reminder', prompt: 'Post a reminder', time: '21:00' });
  assert.ok((await call(b, 'cobot_tasks', {})).some(({ id, scope }) => id === roomTask.id && scope === 'all'));
  const assign = (name) => call(a, 'cobot_create_task', { assignBotId: b.id, name, prompt: 'Make a report', time: '09:00' });
  globalPolicy({ mode: 'review', rules: { taskAssignment: 'ask' } });
  const pending = await assign('Requires consent');
  assert.equal(pending.status, 'pending');
  assert.equal(scheduler.list().some(({ name }) => name === 'Requires consent'), false);
  assert.ok((await bots.history(b.id)).messages.some(({ id, kind }) => id === pending.proposalId && kind === 'taskAssignment'));
  assert.throws(() => bots.resolveAssignment(a.id, pending.proposalId, true), /审批已经失效/);
  assert.equal(bots.resolveAssignment(b.id, pending.proposalId, true), 'accepted');
  assert.ok(scheduler.list().some(({ botId, name }) => botId === b.id && name === 'Requires consent'));
  globalPolicy({ mode: 'review', rules: { taskAssignment: 'allow' } });
  const automatic = await assign('Accept automatically');
  assert.ok(scheduler.list().some(({ id, botId }) => id === automatic.id && botId === b.id));
  const roster = await call(a, 'cobot_group_read', { groupId: room.id });
  assert.equal(roster.topic, 'Nightly reports');
  assert.deepEqual(roster.ruleEntries, ['Keep it brief']);
  assert.deepEqual(roster.members.map(({ id }) => id), [a.id, b.id]);
});

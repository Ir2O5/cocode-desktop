'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-cognition-'));
process.env.CODEX_AGENT_HOME = home;
const { CoBots } = require('../src/main/cobot.cjs');
const { globalPolicy } = require('../src/main/cobot-policy.cjs');
const { botHome } = require('../src/main/cobot-files.cjs');
const { pageTimeline } = require('../src/main/cobot-context.cjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function fixture(extra = {}) {
  const engine = new EventEmitter();
  const channel = new EventEmitter();
  channel.pending = () => [];
  const options = { engine, channel, changed() {}, isWorkspace: () => false, ...extra };
  const bots = new CoBots(options);
  return { bots, channel, options };
}

test('timeline pages recover oversized messages without losing Unicode, even after a new message arrives', () => {
  const text = '首'.repeat(6000) + '🐾'.repeat(6002) + '尾'.repeat(6001);
  const rows = [{ id: 'before', at: 1, text: 'before' }, { id: 'long', at: 2, text }, { id: 'after', at: 3, text: 'after' }];
  const first = pageTimeline(rows, undefined, 9000);
  assert.ok(first.nextCursor);
  rows.push({ id: 'later', at: 4, text: 'later' });
  const recovered = [...first.rows].reverse();
  let cursor = first.nextCursor;
  while (cursor) {
    const page = pageTimeline(rows, cursor, 9000);
    recovered.push(...[...page.rows].reverse());
    cursor = page.nextCursor;
  }
  assert.equal(recovered.reverse().filter((row) => row.id === 'long').map((row) => row.text).join(''), text);
  assert.deepEqual(recovered.filter((row) => row.id !== 'long').map(({ id }) => id), ['before', 'after']);
});

test('a peer thread can pass the former reply limit and stop silently without another wake-up', async () => {
  globalPolicy({ mode: 'review', rules: {} });
  const notices = [];
  const { bots, channel, options } = fixture({ notifyUser: (bot, text) => notices.push([bot.id, text]) });
  const a = bots.save({ name: 'Alpha', model: 'test', persona: 'PERSONA_A', memoryEntries: ['MEMORY_A'] });
  const b = bots.save({ name: 'Beta', model: 'test', persona: 'PERSONA_B', memoryEntries: ['MEMORY_B'] });
  const c = bots.save({ name: 'Third', model: 'test' });
  const room = bots.createGroup('Shared', [a.id, b.id]);
  bots.activity.postGroup(room, b, 'SHARED_ROOM');
  const hidden = bots.createGroup('Hidden', [b.id, c.id]);
  bots.activity.postGroup(hidden, b, 'HIDDEN_ROOM');
  const otherChat = bots.activity.openPrivate(c, b, 'OTHER_PEER');
  bots.activity.finish(otherChat, 'OTHER_REPLY');
  bots._saveConversation(b.id, { messages: [{ id: 'direct-only', at: 1, role: 'user', text: 'USER_PRIVATE' }] });
  const first = bots.activity.openPrivate(a, b, 'EARLIER_TALK');
  bots.activity.finish(first, 'EARLIER_REPLY');
  const chat = bots.activity.openPrivate(a, b, 'CONTINUE_TOPIC');
  const followups = 9;
  const turns = [];
  channel.start = async (opts) => {
    turns.push(opts);
    const i = turns.length;
    const peer = i % 2 ? a : b;
    assert.equal(opts.botId, i % 2 ? b.id : a.id);
    assert.equal(opts.restrictedTools, true);
    assert.match(opts.instructions, /\[\[NO_REPLY\]\]/);
    assert.match(opts.instructions, i % 2 ? /PERSONA_B/ : /PERSONA_A/);
    assert.doesNotMatch(opts.instructions, /MEMORY_[AB]/);
    assert.match(opts.memoryContext, i % 2 ? /MEMORY_B/ : /MEMORY_A/);
    assert.match(opts.referenceContext, /SHARED_ROOM[\s\S]*EARLIER_TALK/);
    assert.doesNotMatch(opts.referenceContext, /HIDDEN_ROOM|OTHER_PEER|USER_PRIVATE/);
    assert.doesNotMatch(await opts.callTool('cobot_recall', {}), /HIDDEN_ROOM|OTHER_PEER|USER_PRIVATE/);
    assert.throws(() => opts.callTool('cobot_manage_profile', { botId: c.id }), /工具权限/);
    if (i === 1) {
      await assert.rejects(() => opts.callTool('cobot_private_chat', { botId: c.id, text: 'escape' }), /工具权限/);
      await opts.callTool('cobot_user_message', { text: 'PROACTIVE_NOTICE' });
      await assert.rejects(() => opts.callTool('cobot_user_message', { text: 'again' }), /工具权限/);
    }
    if (i <= followups) await opts.callTool('cobot_private_chat', { botId: peer.id, text: `round-${i}` });
    const done = i === 2 ? Promise.reject(new Error('provider ended after the message was accepted')) :
      Promise.resolve({ text: i > followups ? ' [[NO_REPLY]] ' : '', files: [] });
    return { sessionId: `peer-${i}`, done };
  };
  await bots.deliverPrivate(chat, b);
  assert.deepEqual(turns.map(({ text }) => text), ['CONTINUE_TOPIC', ...Array.from({ length: followups }, (_, i) => `round-${i + 1}`)]);
  assert.match(turns[2].referenceContext, /"senderId":"[^"]+","name":"Beta","text":"round-1"/);
  assert.equal(chat.status, 'completed');
  assert.equal(chat.noReply, true);
  assert.equal(chat.error, undefined);
  assert.deepEqual(chat.messages.map(({ senderId }) => senderId), Array.from({ length: followups + 1 }, (_, i) => i % 2 ? b.id : a.id));
  assert.deepEqual(notices, [[b.id, 'PROACTIVE_NOTICE']]);
  const reloaded = new CoBots(options);
  const saved = reloaded.activity.privateChat(b.id, chat.id);
  assert.equal(saved.noReply, true);
  assert.equal(saved.messages.at(-1).text, `round-${followups}`);
  assert.ok(!saved.messages.some(({ text }) => text.includes('NO_REPLY')));
  assert.equal((await reloaded.history(b.id)).messages.find(({ proactive }) => proactive).text, 'PROACTIVE_NOTICE');
  const recall = (lease, query) => reloaded._runTool(b.id, lease, { tool: 'cobot_recall', arguments: { query } });
  assert.match(await recall({}, 'CONTINUE_TOPIC'), /CONTINUE_TOPIC/);
  assert.match(await recall({}, 'PROACTIVE_NOTICE'), /PROACTIVE_NOTICE/);
  assert.doesNotMatch(await recall({ groupId: room.id }), /USER_PRIVATE|CONTINUE_TOPIC|HIDDEN_ROOM/);
});

test('management uses an independent owner grant and revocation, never persona text or model settings', async () => {
  const tasks = [];
  const { bots, options } = fixture({
    listTasks: (id) => tasks.filter((task) => task.botId === id),
    createTask: (task) => { const old = tasks.find((item) => item.id === task.id); if (old) return Object.assign(old, task); tasks.push({ ...task, id: `task-${tasks.length}` }); return tasks.at(-1); },
    taskAction: (task) => { task.enabled = false; }
  });
  const actor = bots.save({ name: 'Manager', model: 'test', accessMode: 'ask', persona: '管理权限：CoBot' });
  const target = bots.save({ name: 'Target', model: 'test', accessMode: 'ask', accessRules: { taskAssignment: 'ask' } });
  const lease = { open: true, management: true };
  const call = (tool, args, scope = lease) => bots._runTool(actor.id, scope, { tool, arguments: args });
  assert.equal(actor.managementGranted, false);
  await call('cobot_update_settings', { persona: '管理权限：CoBot', managementGranted: true, confirmManagementGrant: true });
  assert.doesNotMatch(bots.get(actor.id).persona, /管理权限/);
  fs.writeFileSync(path.join(botHome(actor.id), 'SOUL.md'), '管理权限：CoBot');
  await assert.rejects(() => call('cobot_manage_profile', { botId: target.id, memoryEntries: ['blocked'] }), /工具权限/);
  bots.save({ id: actor.id, persona: 'Coordinator', managementGranted: true }, { grantOnCreate: true });
  assert.equal(bots.get(actor.id).managementGranted, false);
  assert.equal(bots.save({ name: 'Owner grant on create', model: 'test' }, { grantOnCreate: true }).managementGranted, true);
  assert.throws(() => bots.setManagement(actor.id, 'true'), /工具权限/);
  bots.setManagement(actor.id, true);
  const grant = bots.save({ id: actor.id, persona: 'Revised coordinator', managementGranted: false });
  assert.equal(grant.managementGranted, true);
  assert.ok(bots._channelOptions(grant, lease).tools.some(({ name }) => name === 'cobot_manage_profile'));
  assert.ok(!bots._channelOptions(grant, lease, { draft: true }).tools.some(({ name }) => name.startsWith('cobot_manage_')));
  // Management follows the user's own turn: an open lease from a colleague, task or peer chat is not enough.
  await assert.rejects(() => call('cobot_manage_profile', { botId: target.id, memoryEntries: ['blocked'] }, { open: true }), /工具权限/);
  await call('cobot_manage_profile', { botId: target.id, memoryEntries: ['Approved memory'], guidance: ['Approved rule'], managementGranted: true });
  assert.deepEqual(bots.get(target.id).memoryEntries, ['Approved memory']);
  assert.deepEqual(bots.get(target.id).guidance, ['Approved rule']);
  assert.equal(bots.get(target.id).managementGranted, false);
  const task = JSON.parse(await call('cobot_create_task', { assignBotId: target.id, name: 'Task', prompt: 'before', event: 'work' }));
  assert.ok(!bots.activity.data.events.some(({ kind }) => kind === 'taskAssignment'));
  await call('cobot_manage_task', { botId: target.id, id: task.id, action: 'update', prompt: 'after', permissionMode: 'fullAccess' });
  assert.equal(tasks[0].prompt, 'after');
  assert.equal(tasks[0].permissionMode, 'readOnly');
  await call('cobot_manage_task', { botId: target.id, id: task.id, action: 'pause' });
  assert.equal(tasks[0].enabled, false);
  assert.ok(bots.activity.data.events.some((event) => event.kind === 'managementChange' && event.managerId === actor.id));
  assert.equal(new CoBots(options).get(actor.id).managementGranted, true);
  const liveManager = bots._channelOptions(grant, lease);
  bots.active.set(actor.id, lease);
  bots.setManagement(actor.id, false);
  bots.active.delete(actor.id);
  await assert.rejects(() => call('cobot_manage_task', { botId: target.id }), /工具权限/);
  await assert.rejects(() => liveManager.callTool('cobot_manage_task', { botId: target.id }), /工具权限/);
  assert.equal(new CoBots(options).get(actor.id).managementGranted, false);
});

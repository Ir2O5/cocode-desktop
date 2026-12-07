'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-live-'));
process.env.CODEX_AGENT_HOME = home;
const { CoBots, instructionsFor, botMemory } = require('../src/main/cobot.cjs');
const { effectivePolicy } = require('../src/main/cobot-policy.cjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const tick = () => new Promise(setImmediate);
const settle = async (times = 16) => { for (let i = 0; i < times; i++) await tick(); };
const defer = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };

function fixture(start, extra = {}) {
  const channel = Object.assign(new EventEmitter(), { pending: extra.pending || (() => []), start });
  const bots = new CoBots({
    engine: new EventEmitter(), channel, changed() {}, isWorkspace: () => true,
    listModels: extra.listModels || (async () => [{ id: 'gpt-4o-mini' }, { id: 'test-model' }]),
    ...extra
  });
  return { bots, channel };
}

test('live progress is visible in the group roster, never on the private row, then shows just-finished', async () => {
  const gate = defer();
  const { bots } = fixture(async (options) => {
    if (String(options.botId).startsWith('manager-')) {
      return { sessionId: 'mgr', done: Promise.resolve({ text: '{"wake":[]}' }) };
    }
    return { sessionId: options.botId, done: gate.promise };
  });
  const a = bots.save({ name: '甲', model: 'test-model', persona: '摄影' });
  const b = bots.save({ name: '乙', model: 'test-model', persona: '校对' });
  const room = bots.createGroup('协作', [a.id, b.id], a.id);
  bots.postGroup(room, null, `@${a.name} 请开始`, [{ id: a.id, start: 0, end: 1 + a.name.length }]);
  await settle();
  const live = bots.group(room.id);
  assert.deepEqual(live.liveWorkingIds, [a.id]);
  assert.ok(live.liveProgress[a.id]);
  assert.equal(live.liveProgress[a.id].phase, 'starting');
  assert.ok(!Object.keys(live.liveProgress).some((id) => String(id).startsWith('manager-')));
  assert.ok(live.members.every((id) => !String(id).startsWith('manager-')));
  const listed = bots.list().find((bot) => bot.id === a.id);
  assert.equal(listed.isWorking, true);
  assert.equal(listed.isDirectWorking, false);
  assert.equal(listed.liveProgress, undefined, 'group work is shown in the group, not on the private row');

  const lease = { open: true, turnId: 'turn', progress: live.liveProgress[a.id] };
  lease.progress.startedAt = Date.now() - 10000;
  bots.reportProgress(lease, { kind: 'search', status: 'running', reported: true, summary: '正在查仓库' });
  assert.equal(bots.group(room.id).liveProgress[a.id].bubble.text, '正在查仓库');
  assert.equal(bots.group(room.id).liveProgress[a.id].bubble.ephemeral, true);
  bots.reportProgress(lease, { kind: 'execute', status: 'running', reported: true, summary: '还在跑测试' });
  assert.equal(bots.group(room.id).liveProgress[a.id].bubble.text, '正在查仓库', 'bubbles are throttled');

  gate.resolve({ text: '好了。' });
  await settle();
  const after = bots.group(room.id);
  assert.deepEqual(after.liveWorkingIds, []);
  assert.equal(after.liveProgress[a.id]?.phase, 'completed');
  assert.equal(bots.list().find((bot) => bot.id === a.id).liveProgress, undefined);
  assert.ok(!after.messages.some((row) => row.ephemeral || row.text === '正在查仓库'));
});

test('the default coordinator is DeepSeek when the current list has one, otherwise a cheap model on that list', async () => {
  const withDeepSeek = fixture(async () => ({ sessionId: 'x', done: Promise.resolve({ text: '[[NO_REPLY]]' }) }), {
    listModels: async () => [{ id: 'gpt-4o-mini' }, { id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }]
  }).bots;
  assert.equal(await withDeepSeek.defaultManager(), 'deepseek-chat');
  const apiOnly = fixture(async () => ({ sessionId: 'x', done: Promise.resolve({ text: '[[NO_REPLY]]' }) }), {
    listModels: async () => [{ id: 'custom-reasoner' }, { id: 'gpt-4o-mini' }, { id: 'claude-3-5-sonnet' }]
  }).bots;
  assert.equal(await apiOnly.defaultManager(), 'gpt-4o-mini');
});

test('the coordinator stays hidden, can be switched to a model on the current list, and rejects models not on it', async () => {
  const starts = [];
  const { bots } = fixture(async (options) => {
    starts.push(options);
    const text = String(options.botId).startsWith('manager-') ? '{"wake":[]}' : '[[NO_REPLY]]';
    return { sessionId: options.botId, done: Promise.resolve({ text }) };
  }, { listModels: async () => [{ id: 'gpt-4o-mini' }, { id: 'claude-3-5' }] });
  const a = bots.save({ name: '甲', model: 'test-model' });
  const b = bots.save({ name: '乙', model: 'test-model' });
  const room = bots.createGroup('协作', [a.id, b.id], a.id);
  assert.equal(await bots.defaultManager(), 'gpt-4o-mini');
  await assert.rejects(() => bots.assertManagerModel('not-in-catalog'), /当前可用的群管理 AI 模型/);
  assert.equal(await bots.assertManagerModel(''), '');
  assert.equal(await bots.assertManagerModel('claude-3-5'), 'claude-3-5');
  bots.updateGroup(room.id, { managerModel: 'claude-3-5' });
  bots.postGroup(room, null, '这个细节现在可以先放一放');
  await settle();
  const manager = starts.find((item) => String(item.botId).startsWith('manager-'));
  assert.ok(manager);
  assert.equal(manager.model, 'claude-3-5');
  assert.equal(manager.privateReply, true);
  assert.equal(manager.hidden, true);
  assert.equal(manager.silent, true);
  const view = bots.group(room.id);
  assert.ok(view.members.every((id) => !String(id).startsWith('manager-')));
  assert.ok(view.notices.every((entry) => !String(entry.botId || '').startsWith('manager-')));
  assert.ok(view.messages.every((row) => !String(row.senderId || '').startsWith('manager-')));
  assert.ok(bots.list().every((bot) => !String(bot.id).startsWith('manager-')));
});

test('persona and grants stay in instructions; only shareable notes enter group and peer memory context', async () => {
  const starts = [];
  const { bots } = fixture(async (options) => {
    starts.push(options);
    return { sessionId: options.botId, done: Promise.resolve({ text: '[[NO_REPLY]]' }) };
  });
  const admin = bots.save({
    name: 'Lead', model: 'test-model', persona: '冷静的调度员',
    memoryEntries: ['记得仓库在桌面', '私密：用户的体检结果'], guidance: ['先核对范围']
  });
  bots.setManagement(admin.id, true);
  const peer = bots.save({ name: 'Mate', model: 'test-model', persona: '执笔' });
  const room = bots.createGroup('协作', [admin.id, peer.id], admin.id);
  bots.postGroup(room, null, `@${admin.name} 看一下`, [{ id: admin.id, start: 0, end: 1 + admin.name.length }]);
  await settle();
  const groupStart = starts.find((item) => item.botId === admin.id);
  assert.ok(groupStart.instructions.includes('冷静的调度员'));
  assert.ok(!groupStart.instructions.includes('记得仓库在桌面'));
  assert.ok(groupStart.memoryContext.includes('记得仓库在桌面') && !groupStart.memoryContext.includes('体检结果'));
  assert.ok(groupStart.instructions.includes('先核对范围'));
  assert.ok(!groupStart.instructions.includes('体检结果'));
  assert.ok(groupStart.instructions.includes('CoBot 管理权限'));
  starts.length = 0;
  const chat = bots.activity.openPrivate(peer, admin, '私下问一下');
  await bots.deliverPrivate(chat, admin);
  await settle();
  const peerStart = starts.find((item) => item.botId === admin.id);
  assert.ok(peerStart);
  assert.ok(peerStart.instructions.includes('冷静的调度员'));
  assert.ok(!peerStart.instructions.includes('记得仓库在桌面'));
  assert.ok(peerStart.memoryContext.includes('记得仓库在桌面') && !peerStart.memoryContext.includes('体检结果'));
  assert.ok(peerStart.instructions.includes('先核对范围'));
  assert.ok(!peerStart.instructions.includes('体检结果'));
  assert.ok(peerStart.instructions.includes('CoBot 管理权限'));
  assert.equal(bots.get(admin.id).managementGranted, true);
  const same = instructionsFor(admin, { policy: effectivePolicy(admin) });
  assert.ok(same.includes('冷静的调度员') && !same.includes('记得仓库在桌面'));
  assert.ok(botMemory(admin).includes('体检结果'));
});

test('cobot_group_post mentions wake the colleague to speak, without granting tools', async () => {
  const starts = [];
  let target = null;
  const { bots } = fixture(async (options) => {
    starts.push(options);
    return { sessionId: options.botId, done: Promise.resolve({ text: options.botId === target ? '收到。' : '[[NO_REPLY]]' }) };
  });
  const speaker = bots.save({ name: '甲', model: 'test-model' });
  const wakee = bots.save({ name: '乙', model: 'test-model' });
  target = wakee.id;
  const room = bots.createGroup('协作', [speaker.id, wakee.id], speaker.id);
  const mentions = [{ id: wakee.id, start: 0, end: 1 + wakee.name.length }];
  await bots._runTool(speaker.id, { open: true, groupId: room.id }, {
    tool: 'cobot_group_post',
    arguments: { groupId: room.id, text: `@${wakee.name} 帮我看一眼`, mentions }
  });
  await settle();
  const wake = starts.find((item) => item.botId === wakee.id);
  assert.ok(wake, 'validated mentions on cobot_group_post start a speech turn');
  assert.ok(!wake.tools || !wake.tools.some(({ name }) => name === 'cobot_assign_work' || name === 'cobot_status' && wake.desktop));
  assert.equal(wake.privateReply || !wake.tools, true);
  const posted = bots.group(room.id).messages.filter((row) => row.senderId === wakee.id);
  assert.equal(posted.at(-1)?.text, '收到。');
});

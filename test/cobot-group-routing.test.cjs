'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-route-'));
process.env.CODEX_AGENT_HOME = home;
const { routeGroup } = require('../src/main/cobot-group-routing.cjs');
const { CoBots } = require('../src/main/cobot.cjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const users = [{ id: 'a', name: '小白', persona: '活动摄影' }, { id: 'b', name: '小白兔', persona: '数据分析和统计' },
  { id: 'c', name: '第三位', persona: '负责写作与校对文稿' }];
const question = (text, id = 'q') => ({ id, senderId: null, text });
const reply = (id, text = '在的', replyTo = 'q') => ({ id: `${replyTo}:${id}`, senderId: id, text, replyTo });
const route = (entry, previous = [], members = users, hints) =>
  routeGroup({ messages: [...previous, entry] }, entry, members, hints).bots.map(({ id }) => id);
const tick = () => new Promise(setImmediate);
const defer = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };

test('spoken intents select real recipients; exact @ has priority, silence and ambiguous names never awaken by prefix', () => {
  for (const text of ['大家都出来', '都说句自己的看法', '请每个人介绍一下', '@全体成员 报到', 'hi各位，都露个面']) {
    assert.deepEqual(route(question(text)), ['a', 'b', 'c']);
  }
  assert.deepEqual(route(question('@小白兔 来一下，大家都出来')), ['b']);
  assert.deepEqual(route(question('@小白兔子 来一下')), []);
  assert.deepEqual(route(question('请校对文稿中 contact@example.org 的拼写')), ['c']);
  assert.deepEqual(route(question('都不用回复，先保持安静。')), []);
  assert.deepEqual(route(question('@小白 不用回复')), []);
  const twins = [{ id: 'a', name: '同 名' }, { id: 'b', name: '同 名' }];
  const msg = question('🐱 @同 名 回复');
  assert.deepEqual(route(msg, [], twins), []);
  assert.deepEqual(route(msg, [], twins, [{ id: 'b', start: 3, end: 7 }]), ['b']);
  assert.deepEqual(route(msg, [], twins, [{ id: 'b', start: 1, end: 7 }]), []);
  assert.deepEqual(route({ ...question('大家都出来'), senderId: 'b' }), []);
  assert.deepEqual(route({ id: 'm', senderId: 'c', text: '@小白 请看一眼', replyTo: 'q' }), ['a'],
    'a bot @ still wakes the named colleague, even when the message is a reply');
  assert.deepEqual(route({ id: 'm2', senderId: 'c', text: '🐱 @同 名 回复', replyTo: 'q' }, [], twins, [{ id: 'b', start: 3, end: 7 }]), ['b'],
    'validated mention hints are enough to route a bot post');
});

test('a failed group reply produces a dated status without impersonating a speaker or notifying the group', async () => {
  const { bots, group, profiles } = fixture(async () => { throw new Error('fixture error with private details'); });
  bots.postGroup(group, null, `@${profiles[0].name} 请回答`, [{ id: profiles[0].id, start: 0, end: 1 + profiles[0].name.length }]);
  await tick();
  const saved = bots.group(group.id);
  assert.equal(saved.messages.length, 1);
  assert.equal(saved.notices.length, 1);
  assert.equal(saved.notices[0].botId, profiles[0].id);
  assert.ok(saved.notices[0].at);
  assert.doesNotMatch(JSON.stringify(saved.notices[0]), /private details/);
  assert.equal(saved.lastMention, null);
});

test('the other two means those who did not answer this discussion; ordinary questions use role or continuation', () => {
  const rounds = [question('@小白 先来'), reply('a')];
  assert.deepEqual(route(question('其他两位呢', 'q2'), rounds), ['b', 'c']);
  assert.deepEqual(route(question('剩下的人呢', 'q3'), [...rounds, question('其他两位呢', 'q2'), reply('b', '我在', 'q2')]), ['c']);
  assert.deepEqual(route(question('这份统计数据怎么分析？')), ['b']);
  assert.deepEqual(route(question('继续说下去', 'q2'), [question('写作怎么组织？'), reply('c', '先定提纲')]), ['c']);
  assert.deepEqual(route(question('说点新鲜事', 'q2'), rounds), ['b']);
});

test('the tool-less coordinator can wake several members or none; invalid output falls back and explicit audiences skip the model', async () => {
  const starts = [];
  let decision = [];
  let lead;
  const { bots, group, profiles } = fixture(async (options) => {
    starts.push(options);
    const text = options.botId.startsWith('manager-') ? JSON.stringify({ wake: decision, lead }) : '[[NO_REPLY]]';
    return { sessionId: options.botId, done: Promise.resolve({ text }) };
  });
  bots.updateGroup(group.id, { managerModel: 'deepseek-test', topic: '图像和文字' });
  const submit = async (text) => { bots.postGroup(group, null, text); await tick(); return starts.splice(0); };
  let round = await submit('这个细节现在可以先放一放');
  assert.equal(round.length, 1);
  assert.equal(round[0].model, 'deepseek-test');
  assert.equal(round[0].privateReply, true);
  assert.equal(round[0].tools, undefined);
  assert.match(round[0].text, /图像和文字/);
  decision = [profiles[1].id, profiles[2].id, profiles[1].id];
  round = await submit('这个项目有哪些合适的做法？');
  assert.deepEqual(round.slice(1).map(({ botId }) => botId), [profiles[1].id, profiles[2].id]);
  decision = ['not-a-member'];
  round = await submit('这个流程有哪些合适的做法？');
  assert.equal(round[0].botId, `manager-${group.id}`);
  assert.equal(round.length, 2, 'invalid coordinator output falls back to the local suggestion');
  round = await submit('这份统计数据怎么分析？');
  assert.deepEqual(round.map(({ botId }) => botId), [profiles[1].id], 'a member who plainly owns the topic answers without the coordinator');
  decision = [profiles[0].id, profiles[2].id];
  round = await submit('这个问题大家看看怎么处理');
  assert.equal(round[0].botId, `manager-${group.id}`);
  assert.deepEqual(round.slice(1).map(({ botId }) => botId), [profiles[0].id, profiles[2].id]);
  assert.match(JSON.stringify(JSON.parse(round[1].text).conversation || JSON.parse(round[1].text)), /./);
  decision = ['not-a-member'];
  round = await submit('这个方案大家看看');
  assert.equal(round[0].botId, `manager-${group.id}`);
  assert.equal(round.length, 2, 'a casual "大家" without a usable coordinator answer goes to one member, not everyone');
  decision = [];
  round = await submit('那个排期大家看看');
  assert.equal(round.length, 2, 'an empty pick for a question to the group still gets one answer');
  decision = [profiles[0].id, profiles[1].id, profiles[2].id];
  lead = profiles[2].id;
  round = await submit('这个流程大家看看');
  assert.deepEqual(round.slice(1).map(({ botId }) => botId), [profiles[2].id, profiles[0].id], 'the lead answers first; casual asks wake at most two');
  assert.equal(JSON.parse(round[2].text).lead.id, profiles[2].id);
  assert.match(JSON.parse(round[2].text).responsePolicy, /只补充/);
  assert.match(round[0].text, /"role":/);
  lead = undefined;
  round = await submit('请每个人介绍一下这个方案');
  assert.deepEqual(round.map(({ botId }) => botId), profiles.map(({ id }) => id), 'asking each member wakes everyone without the coordinator');
  round = await submit('@全体成员 报到');
  assert.deepEqual(round.map(({ botId }) => botId), profiles.map(({ id }) => id));
  assert.ok(round.every(({ botId }) => !String(botId).startsWith('manager-')), 'explicit @all skips the coordinator');
  assert.equal(group.messages.filter(({ senderId }) => senderId).length, 0);
});

test('an empty manager model disables the coordinator; unset falls back to the default', async () => {
  const starts = [];
  const { bots, group, profiles } = fixture(async (options) => {
    starts.push(options);
    const text = options.botId.startsWith('manager-') ? JSON.stringify({ wake: [profiles[1].id] }) : '[[NO_REPLY]]';
    return { sessionId: options.botId, done: Promise.resolve({ text }) };
  });
  bots.listModels = async () => [{ id: 'deepseek-test' }];
  bots.postGroup(group, null, '这个细节现在可以先放一放');
  await tick();
  assert.ok(starts.some((item) => String(item.botId).startsWith('manager-')), 'unset model uses defaultManager');
  starts.length = 0;
  bots.updateGroup(group.id, { managerModel: '' });
  bots.postGroup(group, null, '这个细节还是先放一放吧');
  await tick();
  assert.ok(starts.every((item) => !String(item.botId).startsWith('manager-')), 'empty model disables routing');
});

function fixture(start) {
  const channel = Object.assign(new EventEmitter(), { start, pending: () => [] });
  const engine = new EventEmitter();
  const bots = new CoBots({ engine, channel, isWorkspace: () => false, changed() {} });
  const profiles = users.map(({ name, persona }) => bots.save({ name, persona, model: 'local-model' }));
  const group = bots.createGroup('工作群', profiles.map(({ id }) => id));
  return { bots, group, profiles, channel };
}

test('a new group message interrupts a busy round and preserves the latest broadcast and group isolation', async () => {
  const starts = [], waits = [];
  const { bots, group, profiles } = fixture(async (options) => {
    starts.push(options);
    const gate = defer(); waits.push(gate);
    return { sessionId: `group-${waits.length}`, done: gate.promise };
  });
  const state = () => profiles.map(({ id }) => { const p = bots.list().find((row) => row.id === id); return [p.busy, p.isWorking]; });
  const send = (text, key) => bots.postGroup(group, null, text, null, key);
  const first = send('@小白 先说', 'user-msg-1');
  await tick();
  assert.deepEqual(state(), [[false, true], [false, false], [false, false]]);
  const followUp = '@小白兔 @第三位 请补充';
  const next = send(followUp, 'user-msg-2');
  assert.equal(send(followUp, 'user-msg-2'), next);
  assert.equal(starts[0].signal.aborted, true);
  const foreign = bots.createGroup('另一群', [profiles[0].id, profiles[1].id]);
  bots.activity.postGroup(foreign, profiles[1], '仅另一群看到的历史');
  waits[0].resolve({ text: '旧回答不会显示' }); await tick();
  assert.deepEqual(group.messages.filter((m) => m.replyTo === first).map((m) => m.text), []);
  assert.deepEqual(state(), [[false, false], [false, true], [false, false]], 'a queued speaker has not begun working yet');
  assert.deepEqual(bots.groups().find((g) => g.id === group.id).liveWorkingIds, [profiles[1].id]);
  assert.deepEqual(bots.group(foreign.id).liveWorkingIds, []);
  assert.ok(profiles.every(({ id }) => !bots.list().find((b) => b.id === id).isDirectWorking));
  assert.deepEqual(JSON.parse(starts[1].text).members.map(({ id }) => id), profiles.map(({ id }) => id));
  assert.doesNotMatch(JSON.stringify(starts[1]), /仅另一群看到的历史/);
  assert.match(starts[1].text, /先说/);
  waits[1].resolve({ text: '第一段。\n\n第二段。' }); await tick();
  assert.deepEqual(bots.group(group.id).liveWorkingIds, [profiles[2].id]);
  waits[2].resolve({ text: '@小白 谢谢。' }); await tick();
  const mentionWake = starts.find((item, index) => index >= 3 && item.botId === profiles[0].id);
  assert.ok(mentionWake, 'a generated @ mention wakes the named colleague to speak');
  assert.equal(mentionWake.tools, undefined);
  assert.ok(!JSON.parse(mentionWake.text).assigned);
  waits[3].resolve({ text: '不客气。' }); await tick();
  assert.deepEqual(state(), [[false, false], [false, false], [false, false]]);
  assert.equal(group.messages.filter((m) => m.replyTo === next).length, 3);
  assert.equal(group.messages.filter((m) => m.senderId === profiles[0].id && m.text === '不客气。').length, 1);
  const own = bots.ownSpeech(profiles[1].id, group.id);
  assert.match(own, /第一段/);
  assert.doesNotMatch(own, /旧回答不会显示|仅另一群看到的历史/);
});

test('direct follow-ups cancel the old lease, keep both messages and do not publish a stale reply', async () => {
  const starts = [], gates = [];
  const { bots, profiles: [bot] } = fixture(async (options) => {
    starts.push(options);
    const gate = defer();
    gates.push(gate);
    return { sessionId: `dm-${gates.length}`, done: gate.promise };
  });
  await bots.send(bot.id, '最初问题');
  await bots.send(bot.id, '加上这个条件');
  assert.equal(starts[0].signal.aborted, true);
  assert.match(starts[1].recoveryContext, /最初问题/);
  assert.match(starts[1].text, /加上这个条件/);
  assert.equal(starts[1].sessionId, undefined);
  gates[0].resolve({ text: '过期回复' });
  await tick();
  assert.equal((await bots.history(bot.id)).busy, true);
  gates[1].resolve({ text: '新的回复' });
  await tick();
  const result = await bots.history(bot.id);
  assert.equal(result.busy, false);
  assert.deepEqual(result.messages.map(({ text }) => text), ['最初问题', '加上这个条件', '新的回复']);
});

test('overlapping direct and group leases stay isolated, including multiple leases on the same member', () => {
  const { bots, group, profiles: [a,b] } = fixture(async () => {});
  const other = bots.createGroup('另一个房间', [a.id,b.id]);
  const finish1 = bots.beginGroupWork(group.id,a.id), finish2 = bots.beginGroupWork(group.id,a.id);
  const finishOther = bots.beginGroupWork(other.id,b.id);
  assert.deepEqual(bots.group(group.id).liveWorkingIds,[a.id]); assert.deepEqual(bots.group(other.id).liveWorkingIds,[b.id]);
  assert.equal(bots.isDirectWorking(a.id),false);
  const finishDirect = bots.beginWork(a.id);
  finish1();finish1();assert.deepEqual(bots.group(group.id).liveWorkingIds,[a.id]);
  finish2();assert.deepEqual(bots.group(group.id).liveWorkingIds,[]);assert.equal(bots.isDirectWorking(a.id),true);
  finishDirect();finishOther();assert.equal(bots.isWorking(a.id),false);assert.equal(bots.groupWork.size,0);
});

test('private chat gets shared group context with speaker IDs; unchanged context does not need retransmitting on resume', async () => {
  const calls = [];
  const { bots, group, profiles, channel } = fixture(async (opts) => {
    calls.push(opts); return { sessionId: 'private-user-session', done: Promise.resolve({ text: '明白', files: [] }) };
  });
  const [a, b] = profiles;
  bots.activity.postGroup(group, a, '这是甲本人说的');
  bots.activity.postGroup(group, b, '这是乙自己说的');
  await bots.send(a.id, '我刚才在群里说了什么');
  await tick();
  await bots.send(a.id, '再想想');
  await tick();
  assert.ok(calls.every((opts) => opts.sharedContext.includes('这是甲本人说的') && opts.sharedContext.includes('这是乙自己说的')));
  assert.match(calls[0].sharedContext, new RegExp(`"senderId":"${b.id}"[^}]+这是乙自己说的`));
  assert.equal(calls[1].sharedContextUnchanged, true);
  assert.equal(calls[1].sessionId, calls[0].sessionId || 'private-user-session');
  const prepare = defer(), done = defer();
  channel.start = async () => { await prepare.promise; return { sessionId: 'schedule', done: done.promise }; };
  const task = bots.startTask(a, { prompt: 'test' }, 'run');
  assert.ok(bots.isWorking(a.id)); assert.ok(!bots.active.has(a.id));
  prepare.resolve(); const started = await task;
  assert.ok(bots.isWorking(a.id));
  done.reject(new Error('failed'));
  await assert.rejects(started.done, /failed/);
  assert.equal(bots.isWorking(a.id), false);
  channel.start = () => { throw new Error('could not prepare'); };
  await assert.rejects(bots.startTask(a, { prompt: 'test' }, 'run2'), /could not prepare/);
  assert.equal(bots.isWorking(a.id), false);
});

test('a peer consultation sees shared-group speech with speaker IDs, not a private group', async () => {
  const calls = [], gate = defer();
  const { bots, group, profiles } = fixture(async (opts) => { calls.push(opts); return { sessionId: 'consult', done: gate.promise }; });
  const [a, b, c] = profiles;
  const restricted = bots.createGroup('另一个组', [b.id, c.id]);
  bots.activity.postGroup(group, b, '共享群乙自己说的');
  bots.activity.postGroup(group, a, '甲自身说的话');
  bots.activity.postGroup(restricted, b, '不对甲开放');
  const chat = bots.activity.openPrivate(a, b, '刚才说的是什么？');
  const done = bots.deliverPrivate(chat, b);
  await tick();
  assert.equal(bots.isWorking(b.id), true);
  assert.match(calls[0].instructions, new RegExp(b.id));
  assert.match(calls[0].referenceContext, /共享群乙自己说的/);
  assert.match(calls[0].referenceContext, new RegExp(`"senderId":"${a.id}"[^}]+甲自身说的话`));
  assert.doesNotMatch(calls[0].referenceContext, /不对甲开放/);
  gate.resolve({ text: '答复。' }); await done;
  assert.equal(bots.isWorking(b.id), false);
});

test('a saved coordinator that disappeared from the provider falls back to built-in routing', async () => {
  const { bots, group } = fixture(async () => ({ sessionId: 'route', done: Promise.resolve({ text: '' }) }));
  bots.listModels = async () => [{ id: 'Deepseek-v4.1-flash' }, { id: 'Deepseek-v3.2' }];
  assert.equal(await bots.coordinatorModel({ ...group, managerModel: 'Deepseek-v4.1-flash' }), 'Deepseek-v4.1-flash');
  assert.equal(await bots.coordinatorModel({ ...group, managerModel: 'Gone-Model' }), '');
  assert.equal(await bots.coordinatorModel({ ...group, managerModel: '' }), '');
  bots.listModels = async () => [];
  assert.equal(await bots.coordinatorModel({ ...group, managerModel: undefined }), '');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { EventEmitter, once } = require('node:events');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-channel-test-'));
process.env.CODEX_AGENT_HOME = home;
const { globalPolicy, effectivePolicy, toolPermissions } = require('../src/main/cobot-policy.cjs');
const { CoBotWake } = require('../src/main/cobot-wake.cjs');
const { CoBotEngine, buildBotConfig } = require('../src/main/cobot-engine.cjs');
const { TOOLS, TOOL_SCOPES } = require('../src/main/cobot-activity.cjs');
const { CoBots, instructionsFor } = require('../src/main/cobot.cjs');
const { Automations, computeNext } = require('../src/main/automations.cjs');
const { updateSettings } = require('../src/main/settings.cjs');

test('Fresh installation asks for file reads, writes, commands, external paths, communications and state', () => {
  const policy = globalPolicy();
  assert.equal(policy.mode, 'ask');
  assert.ok(Object.values(policy.rules).every((action) => action === 'ask'));
  const native = toolPermissions(policy);
  for (const permission of [native.read['*'], native.grep, native.list, native.edit, native.bash['*'], native.external_directory, native.webfetch]) {
    assert.equal(permission, 'ask');
  }
});

test('CoBot uses live global rules, with sparse bot overrides and safe legacy migration', async () => {
  globalPolicy({ mode: 'ask', rules: { network: 'allow', shell: 'ask' } });
  const engine = new EventEmitter();
  const channel = new EventEmitter();
  const bots = new CoBots({ engine, channel, changed() {}, isWorkspace: () => false });
  const bot = bots.save({ name: 'QA', model: 'deepseek-test' });
  assert.equal(bot.accessMode, 'inherit');
  assert.equal(effectivePolicy(bot).rules.network, 'allow');
  assert.deepEqual(bot.accessOverrides, {});
  globalPolicy({ mode: 'ask', rules: { network: 'ask', shell: 'allow' } });
  assert.equal(effectivePolicy(bots.get(bot.id)).rules.network, 'ask');
  assert.equal(effectivePolicy({ accessMode: 'inherit', accessRules: { shell: 'ask' } }).rules.shell, 'allow');
  const scoped = bots.save({ id: bot.id, accessOverrides: { network: 'allow' } });
  assert.equal(effectivePolicy(scoped).rules.network, 'allow');
  assert.equal(effectivePolicy(scoped).rules.shell, 'allow');
  assert.equal(effectivePolicy(bots.save({ id: bot.id, resetRules: true })).rules.network, 'ask');
  globalPolicy({ mode: 'review', rules: { network: 'allow' } });
  assert.equal(globalPolicy().rules.network, 'ask', 'auto review does not overwrite saved ask rules');
  const review = bots.save({ id: bot.id, accessRules: { network: 'allow' } });
  assert.equal(effectivePolicy(review).rules.network, 'ask');
  assert.equal(toolPermissions(effectivePolicy(review)).webfetch, 'allow', 'automatic review permits ordinary lookups independently of manual rules');
  assert.equal(toolPermissions({ mode: 'ask', rules: { network: 'allow', shell: 'ask' } }).webfetch, 'allow');
  assert.equal(toolPermissions({ mode: 'ask', rules: { network: 'allow' } }, { allowNetwork: false }).webfetch, 'deny');
  const ask = bots.save({ id: bot.id, accessMode: 'ask', memoryEntries: ['First\ncontinued', 'Second'] });
  assert.deepEqual(ask.memoryEntries, ['First\ncontinued', 'Second']);
  await bots._runTool(bot.id, {}, { tool: 'cobot_update_settings', arguments: {
    name: 'untrusted', avatar: 'untrusted', accessMode: 'review', accessRules: { network: 'allow' }, guidance: ['New work rule'], model: 'gpt-test'
  } });
  assert.equal(bots.get(bot.id).name, 'QA');
  assert.equal(bots.get(bot.id).avatar, '');
  assert.equal(bots.get(bot.id).accessMode, 'ask');
  assert.equal(effectivePolicy(bots.get(bot.id)).rules.network, 'ask');
  assert.equal(bots.get(bot.id).model, 'deepseek-test', 'CoBot tools cannot change the user-chosen model');
});

test('Bot replies and tasks pin approval, task and persona ahead of compressible context', () => {
  const instructions = instructionsFor({ name: 'QA', persona: 'PERSONA', guidance: ['BOT RULE'], memoryEntries: ['MEMORY'] }, {
    policy: { mode: 'ask', rules: {} }, task: 'PINNED TASK'
  });
  assert.ok(!instructions.includes('MEMORY'));
  for (const [before, after] of [['审批：询问', 'PINNED TASK'], ['PINNED TASK', 'BOT RULE'], ['BOT RULE', 'PERSONA']]) {
    assert.ok(instructions.indexOf(before) >= 0 && instructions.indexOf(before) < instructions.indexOf(after));
  }
  const config = buildBotConfig({ endpoint: { baseURL: 'http://127.0.0.1/v1', apiKey: 'fake' }, model: 'deepseek-test',
    previousModel: 'gpt-test', instructions, policy: { mode: 'review', rules: {} } });
  assert.equal(config.model, 'cocode-bot/deepseek-test');
  assert.ok(config.provider['cocode-bot'].models['gpt-test']);
  assert.equal(config.agent.build.prompt, instructions);
  assert.equal(config.compaction.auto, true);
  assert.equal(config.agent.general.disable, true);
  const draft = buildBotConfig({ endpoint: { baseURL: 'http://127.0.0.1/v1', apiKey: 'fake' }, model: 'deepseek-test',
    instructions, policy: { mode: 'review', rules: {} }, draft: true, bridge: { url: 'http://localhost/mcp', token: 'fake' }, tools: TOOLS });
  assert.equal(draft.permission.edit, 'deny');
  assert.equal(draft.permission.cobot_cobot_settings, 'allow');
  assert.equal(draft.permission.cobot_cobot_update_memory, undefined);
});

test('ACP only exposes final replies; interacting with a tool requires an explicit one-time answer', async () => {
  class Fake extends EventEmitter {
    alive = true;
    prompts = [];
    request(method, params) {
      if (method === 'session/new') return Promise.resolve({ sessionId: 'bot-session' });
      if (method === 'session/prompt') {
        this.prompts.push(params);
        return new Promise((resolve) => { this.finish = resolve; });
      }
      return Promise.resolve({});
    }
    notifyUpdate(update) { this.emit('notification', 'session/update', { sessionId: 'bot-session', update }); }
    respond(id, outcome) { this.answer = { id, outcome }; }
    kill() { this.alive = false; this.emit('exit'); }
  }
  const fake = new Fake();
  const engine = new CoBotEngine({ binary: () => 'fake', endpoint: () => ({ baseURL: 'localhost', apiKey: 'fake' }),
    baseEnv: () => ({ NPM_CONFIG_OFFLINE: 'false' }), shell: () => undefined, connect: ({ env }) => {
      assert.equal(env.npm_config_offline, 'true', 'bundled plugin startup must not depend on a registry');
      assert.equal(env.NPM_CONFIG_OFFLINE, undefined, 'a conflicting inherited setting is removed');
      return fake;
    } });
  const run = await engine.start({ botId: 'b', groupId: 'explicit-room', interactive: true, model: 'gpt-test', text: 'hello',
    policy: { mode: 'ask', rules: {} }, instructions: 'Pinned' });
  fake.emit('request', 7, 'session/request_permission', {
    sessionId: 'another-session',
    toolCall: { kind: 'edit', title: 'Edit a file' }, options: [{ kind: 'reject_once', optionId: 'no' }]
  });
  assert.equal(engine.pending('b').length, 0);
  assert.equal(fake.answer.outcome.outcome.optionId, 'no');
  delete fake.answer;
  fake.emit('request', 8, 'session/request_permission', {
    sessionId: 'bot-session',
    toolCall: { kind: 'edit', title: 'Edit a file' }, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }]
  });
  const [approval] = engine.pending('b');
  assert.equal(approval.groupId, 'explicit-room', 'the room is assigned by the trusted run, not by tool parameters');
  assert.equal(fake.answer, undefined);
  assert.throws(() => engine.resolve('another', approval.id, true), /失效/);
  engine.resolve('b', approval.id, false);
  assert.deepEqual(fake.answer.outcome, { outcome: { outcome: 'selected', optionId: 'no' } });
  const type = (sessionUpdate, text) => fake.notifyUpdate({ sessionUpdate, content: { type: 'text', text } });
  type('agent_thought_chunk', 'private thought');
  type('agent_message_chunk', 'before tool');
  fake.notifyUpdate({ sessionUpdate: 'tool_call', kind: 'read', toolCallId: 'one' });
  type('agent_message_chunk', 'Result only');
  fake.finish({ stopReason: 'end_turn' });
  assert.deepEqual(await run.done, { text: 'Result only', files: [] });
  assert.equal(fake.alive, false);
});

function approvalChannel() {
  class Fake extends EventEmitter {
    alive = true;
    constructor(sessionId) { super(); this.sessionId = sessionId; }
    request(method) {
      if (method === 'session/new') return Promise.resolve({ sessionId: this.sessionId });
      if (method === 'session/prompt') return new Promise((resolve) => { this.finish = resolve; });
      return Promise.resolve({});
    }
    ask(id) {
      this.emit('request', id, 'session/request_permission', { sessionId: this.sessionId,
        toolCall: { kind: 'read', title: 'Read a file' }, options: [{ kind: 'allow_once', optionId: 'yes' }] });
    }
    respond(id, result) { this.answer = { id, result }; }
    kill() { this.alive = false; this.emit('exit'); }
  }
  const connections = [];
  const channel = new CoBotEngine({ binary: () => 'fake', endpoint: () => ({ baseURL: 'localhost', apiKey: 'fake' }),
    baseEnv: () => ({}), shell: () => undefined, connect: () => {
      const fake = new Fake(`scheduled-approval-${connections.length}`);
      connections.push(fake);
      return fake;
    } });
  return { channel, connections };
}

test('explicit blocks apply in both modes, override existing grants and never create an approval', async () => {
  const { channel, connections } = approvalChannel();
  const policy = effectivePolicy({ accessMode: 'ask', accessOverrides: { workspaceRead: 'allow' } },
    { mode: 'review', rules: { workspaceRead: 'deny', network: 'deny', externalDirectory: 'deny', desktop: 'deny' } });
  policy.mode = 'review';
  const permissions = buildBotConfig({ endpoint: { baseURL: 'localhost', apiKey: 'fake' }, model: 'gpt-test', policy,
    attachments: [{ path: path.join(home, 'attachment', 'example.txt') }] }).permission;
  assert.equal(permissions.read['*'], 'deny');
  assert.equal(permissions.edit, 'deny');
  assert.equal(permissions.bash, 'deny');
  assert.equal(permissions.webfetch, 'deny');
  assert.equal(permissions.external_directory, 'deny', 'attachments do not override a hard block');
  const botId = 'block-test';
  const cwd = fs.realpathSync(home);
  channel.grants.allow(botId, { capability: 'workspaceRead', target: cwd, persistable: true });
  policy.mode = 'ask';
  const run = await channel.start({ botId, cwd, model: 'gpt-test', text: 'hello', policy, interactive: true });
  try {
    const conn = connections[0];
    conn.emit('request', 10, 'session/request_permission', {
      sessionId: run.sessionId, toolCall: { kind: 'read', rawInput: { path: path.join(cwd, 'example.txt') } },
      options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }]
    });
    assert.equal(conn.answer.result.outcome.optionId, 'no');
    assert.deepEqual(channel.pending(), []);
    assert.equal(channel.grants.list(botId).length, 1);
  } finally {
    connFinish(connections[0]);
    await run.done;
  }
});

function connFinish(conn) {
  conn.emit('notification', 'session/update', { sessionId: conn.sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
  conn.finish({ stopReason: 'end_turn' });
}

test('tightening policy stops affected runs, clears pending approvals and rechecks a starting run', async () => {
  const { channel, connections } = approvalChannel();
  const original = globalPolicy();
  const legacy = new EventEmitter();
  const service = new Automations({ engine: legacy, botChannel: channel, notify() {}, isWorkspace: () => false });
  const a = service.saveBot({ name: 'Strict QA', model: 'gpt-test', accessMode: 'ask' });
  const b = service.saveBot({ name: 'Other QA', model: 'gpt-test', accessMode: 'ask' });
  const start = (bot) => channel.start({ ...service.bots._channelOptions(bot, {}, { interactive: true }), model: bot.model, text: 'hello' });
  try {
    const first = await start(a);
    const unaffected = await start(b);
    connections[0].ask(1);
    assert.equal(channel.pending(a.id).length, 1);
    service.saveBot({ id: a.id, notifyEnabled: false });
    assert.equal(connections[0].alive, true, 'preference saves do not interrupt a reply');
    const stopped = assert.rejects(first.done, /规则已收紧/);
    service.saveBot({ id: a.id, accessOverrides: { workspaceRead: 'deny' } });
    await stopped;
    assert.equal(channel.pending(a.id).length, 0);
    assert.equal(connections[0].alive, false);
    assert.equal(connections[1].alive, true);
    const preparing = start(service.bots.get(a.id));
    const failedStartup = assert.rejects(preparing, /规则已收紧/);
    const stoppedGlobally = assert.rejects(unaffected.done, /规则已收紧/);
    service.policy({ mode: original.mode, rules: { network: 'deny' } });
    await Promise.all([failedStartup, stoppedGlobally]);
    assert.equal(connections.length, 2, 'starting with stale settings does not launch the engine');
    assert.equal(effectivePolicy({ accessOverrides: { network: 'allow' } }).rules.network, 'deny');
    assert.equal(service.policy({ mode: 'ask' }).rules.network, 'deny', 'changing just the mode keeps explicit blocks');
    service.policy({ mode: 'review', rules: { network: 'ask' } });
    assert.equal(service.policy().rules.network, 'ask', 'explicitly clearing the block restores automatic review');
  } finally {
    globalPolicy({ mode: 'ask', rules: original.rules });
    globalPolicy(original);
    channel.stop();
  }
});

test('scheduled tool approval is visible on the running task and resumes that same run', async () => {
  updateSettings({ authMode: 'account' });
  const legacy = new EventEmitter();
  legacy.state = { status: 'stopped' };
  const { channel, connections } = approvalChannel();
  const scheduler = new Automations({ engine: legacy, botChannel: channel, notify() {}, isWorkspace: () => false });
  const bot = scheduler.saveBot({ name: 'Approval QA', model: 'deepseek-test', accessMode: 'ask' });
  const task = scheduler.save({ botId: bot.id, name: 'Review a file', prompt: 'Read file', schedule: { type: 'event', event: 'approval.test' } });
  await scheduler.run(task.id, 'event');
  const [fake] = connections;
  fake.ask(5);
  const [approval] = channel.pending();
  assert.equal(approval.taskId, task.id);
  assert.equal(scheduler.list().find(({ id }) => id === task.id).waitingForApproval, true);
  assert.equal(task.runs.length, 1);
  channel.resolve(bot.id, approval.id, true);
  assert.equal(fake.answer.result.outcome.optionId, 'yes');
  assert.deepEqual(channel.pending(), []);
  fake.emit('notification', 'session/update', { sessionId: fake.sessionId, update:
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } });
  fake.finish({ stopReason: 'end_turn' });
  await new Promise(setImmediate);
  assert.equal(task.runs[0].status, 'completed');
  assert.equal(task.runs.length, 1);
});

test('run now is acknowledged before startup, keeps the next interval and can be deleted during startup', async () => {
  updateSettings({ authMode: 'account' });
  const engine = new EventEmitter();
  const channel = new EventEmitter();
  let startup;
  let signal;
  channel.start = (options) => {
    signal = options.signal;
    return new Promise((resolve) => { startup = resolve; });
  };
  const notices = [];
  const scheduler = new Automations({ engine, botChannel: channel, notify: (...args) => notices.push(args), isWorkspace: () => false });
  const bot = scheduler.saveBot({ name: 'Run Now QA', model: 'deepseek-test' });
  const task = scheduler.save({ botId: bot.id, name: 'Interval job', prompt: 'Run now', schedule: { type: 'interval', hours: 1 } });
  const next = task.nextRunAt;
  const accepted = scheduler.runNow(task.id);
  assert.equal(accepted.runId, task.runs[0].id);
  assert.equal(task.nextRunAt, next);
  assert.equal(task.lastThreadId, null);
  assert.throws(() => scheduler.runNow(task.id), /正在运行/);
  await new Promise(setImmediate);
  scheduler.remove(task.id);
  assert.equal(signal.aborted, true);
  assert.equal(scheduler.bots.isWorking(bot.id), false);
  assert.equal(task.runs[0].status, 'interrupted');
  assert.equal(scheduler.list().some(({ id }) => id === task.id), false);
  startup({ sessionId: 'late-start', done: Promise.resolve({ text: 'Late reply' }) });
  await new Promise(setImmediate);
  assert.equal(scheduler.running.has('late-start'), false);
  assert.equal(task.runs[0].result, undefined);
  assert.deepEqual(notices, []);
});

test('deleting a task waiting on approval cancels only that task and persists the removal', async () => {
  updateSettings({ authMode: 'account' });
  const engine = new EventEmitter();
  const { channel, connections } = approvalChannel();
  const scheduler = new Automations({ engine, botChannel: channel, notify() {}, isWorkspace: () => false });
  const bot = scheduler.saveBot({ name: 'Cancellation QA', model: 'deepseek-test', accessMode: 'ask' });
  const makeTask = (name) => scheduler.save({ botId: bot.id, name, prompt: 'Read file', schedule: { type: 'event', event: 'cancel.test' } });
  const first = makeTask('Remove'), second = makeTask('Keep');
  await scheduler.run(first.id, 'event');
  await scheduler.run(second.id, 'event');
  connections[0].ask(5);
  connections[1].ask(5);
  assert.equal(channel.pending().length, 2);
  scheduler.remove(first.id);
  scheduler.remove(first.id);
  assert.equal(connections[0].alive, false);
  assert.equal(connections[1].alive, true);
  assert.deepEqual(channel.pending().map(({ taskId }) => taskId), [second.id]);
  assert.equal(scheduler.list().find(({ id }) => id === second.id).running, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'automations.json'))).some(({ id }) => id === first.id), false);
  scheduler.remove(second.id);
  await new Promise(setImmediate);
  assert.equal(scheduler.bots.isWorking(bot.id), false);
});

test('the desktop can archive a running group task without discarding its history', async () => {
  updateSettings({ authMode: 'account' });
  const engine = new EventEmitter();
  const { channel, connections } = approvalChannel();
  const scheduler = new Automations({ engine, botChannel: channel, notify() {}, isWorkspace: () => false });
  const owner = scheduler.saveBot({ name: 'Archive Owner QA', model: 'deepseek-test' });
  const peer = scheduler.saveBot({ name: 'Archive Peer QA', model: 'deepseek-test' });
  const group = scheduler.bots.createGroup('Archive room', [owner.id, peer.id]);
  const task = scheduler.save({ botId: owner.id, groupId: group.id, prompt: 'Read file', schedule: { type: 'daily', time: '08:00' } });
  await scheduler.run(task.id);
  await assert.rejects(scheduler.botTaskAction(task, 'archive'), /正在运行/);
  assert.equal(connections[0].alive, true);
  await scheduler.archive(task.id);
  assert.equal(task.archived, true);
  assert.equal(task.nextRunAt, null);
  assert.equal(task.runs[0].status, 'interrupted');
  assert.equal(connections[0].alive, false);
  assert.ok(!scheduler.list().some(({ id }) => id === task.id));
  await scheduler.botTaskAction(task, 'restore');
  assert.equal(task.enabled, false);
  assert.equal(task.runs[0].status, 'interrupted');
});

test('A matching event starts an event-only task and records replies without native Agent threads', async () => {
  updateSettings({ authMode: 'account' });
  const legacy = new EventEmitter();
  legacy.state = { status: 'stopped' };
  const channel = new EventEmitter();
  const calls = [];
  channel.start = async (options) => {
    calls.push(options);
    return { sessionId: 'qc-session', done: Promise.resolve({ text: 'Task finished', files: [] }) };
  };
  const scheduler = new Automations({ engine: legacy, botChannel: channel, notify() {}, isWorkspace: () => false });
  const bot = scheduler.saveBot({ name: 'Event QA', persona: 'Pinned persona', model: 'gpt-test' });
  const task = scheduler.save({ botId: bot.id, name: 'Ingest', prompt: 'Pinned task', schedule: { type: 'event', event: 'inbox.received' } });
  assert.equal(computeNext(task), null);
  const change = once(scheduler, 'changed');
  assert.deepEqual(await scheduler.wake('not.the.event'), { matched: 0, accepted: [] });
  assert.deepEqual(await scheduler.wake('inbox.received'), { matched: 1, accepted: [task.id] });
  await change;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].interactive, false);
  assert.match(calls[0].text, /Pinned task/);
  assert.match(calls[0].instructions, /Pinned persona/);
  assert.doesNotMatch(calls[0].instructions, /Pinned task/, 'task-specific content should not invalidate the stable prefix');
  assert.equal(scheduler.list().find((item) => item.id === task.id).runs[0].result.text, 'Task finished');
  channel.pending = () => [];
  const messages = (await scheduler.bots.history(bot.id)).messages;
  assert.deepEqual(messages.filter((entry) => entry.kind === 'taskRun').map(({ status }) => status), ['running', 'completed']);
  assert.deepEqual(messages.filter((entry) => entry.role === 'assistant').map(({ text }) => text), ['Task finished']);
});

test('Scheduler catches up once without a renderer and rejects a revoked workspace', async () => {
  updateSettings({ authMode: 'account' });
  const legacy = new EventEmitter();
  legacy.state = { status: 'stopped' };
  const channel = new EventEmitter();
  const starts = [];
  channel.start = async (options) => {
    starts.push(options);
    return { sessionId: `background-${starts.length}`, done: Promise.resolve({ text: 'Background finished', files: [] }) };
  };
  const workspace = path.join(home, 'registered-workspace');
  fs.mkdirSync(workspace);
  let available = true;
  const notices = [];
  const scheduler = new Automations({ engine: legacy, botChannel: channel,
    notify: (...notice) => notices.push(notice), isWorkspace: (dir) => available && dir === workspace });
  scheduler.tasks = [];
  const schedule = () => ({ type: 'once', at: Date.now() + 60000 });
  const botId = scheduler.saveBot({ name: 'Scheduler QA', model: 'gpt-test' }).id;
  const past = scheduler.save({ botId, prompt: 'Too old', schedule: schedule() });
  const recent = scheduler.save({ botId, prompt: 'Within grace period', schedule: schedule() });
  past.nextRunAt = past.schedule.at = Date.now() - 7 * 3600 * 1000;
  recent.nextRunAt = recent.schedule.at = Date.now() - 1000;
  scheduler.tick();
  scheduler.tick();
  await new Promise(setImmediate);
  assert.equal(past.enabled, false);
  assert.equal(past.runs.length, 0);
  assert.equal(recent.enabled, false);
  assert.equal(recent.runs.length, 1);
  assert.equal(recent.runs[0].result.text, 'Background finished');
  assert.equal(starts[0].interactive, false);
  assert.match(starts[0].text, /Within grace period/);
  assert.match(starts[0].instructions, /应用会显示审批/);
  assert.equal(notices.length, 1);

  const revoked = scheduler.save({ prompt: 'Revoked project', schedule: schedule(), cwd: workspace });
  available = false;
  await assert.rejects(scheduler.run(revoked.id, 'scheduled'), /工作文件夹/);
  assert.equal(starts.length, 1, 'never uses another workspace as a fallback');
  assert.equal(revoked.runs[0].status, 'failed');
});

test('Wake endpoint rejects invalid signatures and replays', async () => {
  const events = [];
  const wake = new CoBotWake((event) => { events.push(event); return { accepted: [] }; });
  wake.config = { ...wake.config, enabled: true, lan: false, port: 0 };
  await wake.start();
  try {
    const url = `http://127.0.0.1:${wake.server.address().port}/cobot/events`;
    const timestamp = String(Date.now());
    const body = JSON.stringify({ event: 'inbox.received', id: 'unique-event-id' });
    const signature = createHmac('sha256', wake.config.key).update(`${timestamp}.${body}`).digest('hex');
    const send = (value) => fetch(url, { method: 'POST', headers: { 'X-CoBot-Time': timestamp, 'X-CoBot-Signature': value }, body });
    assert.equal((await send('0'.repeat(64))).status, 401);
    assert.equal((await send(signature)).status, 202);
    assert.equal((await send(signature)).status, 409);
    assert.deepEqual(events, ['inbox.received']);
  } finally { await wake.stop(); }
});

test('Bot tools create enabled tasks, edit and restore only their own, and wake only their own events', async () => {
  updateSettings({ authMode: 'account' });
  const legacy = new EventEmitter();
  legacy.state = { status: 'stopped' };
  const channel = new EventEmitter();
  const starts = [];
  channel.start = async (options) => {
    starts.push(options);
    return { sessionId: `bot-trigger-${starts.length}`, done: Promise.resolve({ text: 'Finished', files: [] }) };
  };
  const scheduler = new Automations({ engine: legacy, botChannel: channel,
    botModels: () => [{ id: 'gpt-test', displayName: 'GPT test' }], notify() {}, isWorkspace: () => false });
  const owner = scheduler.saveBot({ name: 'Task owner', model: 'gpt-test' });
  const outsider = scheduler.saveBot({ name: 'Other owner', model: 'gpt-test' });
  const run = async (bot, tool, args, lease = {}) => JSON.parse(await scheduler.bots._runTool(bot.id, lease, { tool, arguments: args }));
  const own = await run(owner, 'cobot_create_task', { name: 'Own event', prompt: 'Local event', event: 'shared.check' });
  const other = await run(outsider, 'cobot_create_task', { name: 'Other event', prompt: 'Other event', event: 'shared.check' });
  assert.equal(own.enabled, true);
  assert.ok(scheduler.hasEnabled());
  await assert.rejects(run(owner, 'cobot_task_action', { id: other.id, action: 'pause' }), /任务不存在/);
  await run(owner, 'cobot_task_action', { id: own.id, action: 'pause' });
  await run(owner, 'cobot_task_action', { id: own.id, action: 'enable' });
  const lease = { canLaunch: true };
  assert.deepEqual((await run(owner, 'cobot_wake_event', { event: 'shared.check' }, lease)).accepted, [own.id]);
  await assert.rejects(run(owner, 'cobot_wake_event', { event: 'shared.check' }, lease), /最多发起一次/);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].botId, owner.id);
  await run(owner, 'cobot_task_action', { id: own.id, action: 'archive' });
  assert.ok(!scheduler.list().find(({ id }) => id === own.id), 'archive hides the task');
  const archived = await run(owner, 'cobot_tasks', { id: own.id });
  assert.equal(archived.archived, true);
  assert.equal(archived.runs[0].result.text, 'Finished');
  assert.equal((await run(owner, 'cobot_task_action', { id: own.id, action: 'restore' })).enabled, false);
  assert.deepEqual(await run(owner, 'cobot_models', {}), [{ id: 'gpt-test', name: 'GPT test' }]);
  assert.ok(TOOLS.every(({ name }) => Object.hasOwn(TOOL_SCOPES, name)));
  await assert.rejects(run(owner, 'cobot_save_global_rules', {}), /没有 CoBot 工具权限/);
});

test('Private consultation uses the recipient model, memory and restricted messaging; group reads and writes require membership', async () => {
  const legacy = new EventEmitter();
  const channel = new EventEmitter();
  channel.pending = () => [];
  let done;
  const started = new Promise((resolve) => {
    channel.start = async (options) => {
      if (options.groupId || JSON.parse(options.text.startsWith('{') ? options.text : '{}').route === 'invited') {
        return { sessionId: 'group-invitation', done: Promise.resolve({ text: '[[NO_REPLY]]' }) };
      }
      const reply = new Promise((complete) => { done = complete; });
      resolve(options);
      return { sessionId: 'new-private', done: reply };
    };
  });
  const bots = new CoBots({ engine: legacy, channel, changed() {}, isWorkspace: () => false });
  const first = bots.save({ name: 'Sender', model: 'gpt-test' });
  const second = bots.save({ name: 'Receiver', model: 'claude-test', memoryEntries: ['receiver private memory'] });
  const stranger = bots.save({ name: 'Stranger', model: 'gpt-test' });
  const call = (bot, tool, args) => bots._runTool(bot.id, {}, { tool, arguments: args });
  const group = JSON.parse(await call(first, 'cobot_group_create', { name: 'Ops', botIds: [second.id] }));
  assert.deepEqual(group.members, [first.id, second.id]);
  await assert.rejects(call(stranger, 'cobot_group_read', { groupId: group.id }), /不是该群的成员/);
  await assert.rejects(call(stranger, 'cobot_group_post', { groupId: group.id, text: 'out of scope' }), /不是该群的成员/);
  await call(first, 'cobot_group_post', { groupId: group.id, text: 'Inside the group' });
  const room = JSON.parse(await call(second, 'cobot_group_read', { groupId: group.id }));
  assert.deepEqual(room.members.map(({ id }) => id), [first.id, second.id]);
  assert.equal(room.messages[0].senderId, first.id);
  assert.equal(bots.activity.group(group.id).messages.length, 1);

  const { chatId } = JSON.parse(await call(first, 'cobot_private_chat', { botId: second.id, text: 'Can you verify this?' }));
  const privateOptions = await started;
  assert.equal(privateOptions.model, second.model);
  assert.equal(privateOptions.restrictedTools, true);
  assert.deepEqual(privateOptions.tools.map(({ name }) => name).sort(), ['cobot_private_chat', 'cobot_recall', 'cobot_user_message']);
  assert.ok(!privateOptions.instructions.includes('receiver private memory'));
  assert.ok(privateOptions.memoryContext.includes('receiver private memory'));
  assert.equal(bots.activity.privateChat(first.id, chatId).status, 'pending');
  await assert.rejects(call(stranger, 'cobot_private_records', { chatId }), /不在该私聊中/);
  done({ text: 'Verified', files: [] });
  await new Promise(setImmediate);
  assert.equal(JSON.parse(await call(first, 'cobot_private_records', { chatId })).messages.at(-1).text, 'Verified');
  assert.equal(JSON.parse(await call(second, 'cobot_private_records', { chatId })).status, 'completed');
  assert.equal(JSON.parse(await call(stranger, 'cobot_private_records', {})).length, 0);
});

test('Real local MCP bridge: ask once before communication, reject safely, allow direct or automatic without a second prompt', async () => {
  class Fake extends EventEmitter {
    alive = true;
    request(method) {
      if (method === 'session/new') return Promise.resolve({ sessionId: 'mcp-approval' });
      if (method === 'session/prompt') return new Promise((resolve) => { this.finish = resolve; });
      return Promise.resolve({});
    }
    kill() { this.alive = false; this.emit('exit'); }
  }
  for (const [mode, allowRule, answer, interactive, expected] of [
    ['ask', false, true, true, true], ['ask', false, false, true, false], ['ask', true, null, true, true],
    ['review', false, null, true, true], ['ask', false, null, false, false]
  ]) {
    const fake = new Fake();
    let bridge, calls = 0;
    const engine = new CoBotEngine({ binary: () => 'local', endpoint: () => ({ baseURL: 'local', apiKey: 'local' }),
      baseEnv: () => ({}), shell: () => undefined, connect: ({ env }) => {
        bridge = JSON.parse(env.OPENCODE_CONFIG_CONTENT).mcp.cobot; return fake;
      } });
    const run = await engine.start({ model: 'test', botId: 'tester', text: 'communication test', instructions: '',
      interactive, policy: { mode, rules: { communication: allowRule ? 'allow' : 'ask' } }, tools: TOOLS, callTool: () => ++calls });
    for (const [name, target, ask] of [
      ['cobot_private_chat', { botId: 'teammate' }, true],
      ['cobot_private_chat', { botId: 'teammate' }, false],
      ['cobot_group_post', { groupId: 'room' }, true]
    ]) {
      const changed = answer !== null && ask && once(engine, 'changed');
      const response = fetch(bridge.url, { method: 'POST', headers: bridge.headers, body: JSON.stringify({ id: 1,
        jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: { ...target, text: 'test' } } }) }).then((r) => r.json());
      if (changed) {
        await changed;
        const [approval] = engine.pending('tester');
        assert.ok(approval);
        engine.resolve('tester', approval.id, answer);
        assert.throws(() => engine.resolve('tester', approval.id, true));
      }
      assert.equal(!((await response).result.isError), expected);
      assert.equal(engine.pending('tester').length, 0);
    }
    assert.equal(calls, expected ? 3 : 0);
    fake.emit('notification', 'session/update', { sessionId: 'mcp-approval', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
    fake.finish({ stopReason: 'end_turn' });
    await run.done;
  }
});

test('Shared directory follows names and groups; private Markdown edits survive reload; only explicit group mentions notify', async () => {
  const { SHARED, botHome } = require('../src/main/cobot-files.cjs');
  const engine = new EventEmitter(), channel = new EventEmitter();
  channel.pending = () => [];
  const starts = [];
  channel.start = async (options) => { starts.push(options); return { sessionId: 'group-one', done: Promise.resolve({ text: '@用户 已核对。' }) }; };
  const deps = { engine, channel, changed() {}, isWorkspace: () => true };
  const bots = new CoBots(deps);
  const a = bots.save({ name: 'Primary', persona: 'Original', memoryEntries: ['Not public'], model: 'test' });
  const b = bots.save({ name: 'Secondary', model: 'test' });
  const group = bots.createGroup('Test group', [a.id, b.id]);
  bots.save({ id: a.id, name: 'Renamed' });
  const contacts = fs.readFileSync(SHARED, 'utf8');
  assert.ok(contacts.includes('Renamed') && contacts.includes(group.id) && contacts.includes('PROFILE.md'));
  assert.ok(!contacts.includes('Not public'));
  fs.writeFileSync(path.join(botHome(a.id), 'SOUL.md'), 'Edited outside the app');
  assert.equal(new CoBots(deps).get(a.id).persona, 'Edited outside the app');
  const card = JSON.parse(await bots._runTool(b.id, {}, { tool: 'cobot_profile', arguments: { botId: a.id, file: 'SOUL.md' } }));
  assert.equal(card.content, 'Edited outside the app');
  assert.equal(card.state, 'idle');
  await assert.rejects(bots._runTool(b.id, {}, { tool: 'cobot_profile', arguments: { botId: a.id, file: '../../account.json' } }));
  const lease = { open: true, progress: { phase: 'starting', steps: [] } };
  const status = (summary) => bots._runTool(a.id, lease, { tool: 'cobot_status', arguments: { kind: 'read', summary } });
  await status('正在核对表中两条记录');
  assert.equal(lease.progress.summary, '正在核对表中两条记录');
  for (const privateText of ['密码是不能发出的内容', 'curl https://test.invalid', '/Users/person/private.txt', 'my reasoning: hidden']) {
    await status(privateText);
    assert.equal(lease.progress.summary, '正在阅读资料');
  }
  bots.postGroup(group, null, '@Secondary 请核对');
  await new Promise(setImmediate);
  assert.deepEqual(starts.map((run) => run.botId), [b.id]);
  assert.ok(starts[0].tools.some(({ name }) => name === 'cobot_user_message'));
  assert.equal(bots.group(group.id).lastMention.seq, 1);
  assert.deepEqual(bots.activity.groups().find(({ id }) => id === group.id).lastMention, bots.group(group.id).lastMention);
});

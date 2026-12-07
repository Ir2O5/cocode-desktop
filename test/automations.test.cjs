'use strict';

/* 自动化（定时任务）：调度计算、保存校验、无人值守运行参数、状态与通知。 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-automations-'));
process.env.CODEX_AGENT_HOME = temp;
fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
  version: 2, authMode: 'account', model: 'test-model', reasoningEffort: 'medium', permissionMode: 'default'
}));
fs.writeFileSync(path.join(temp, 'cobot-policy.json'), JSON.stringify({ mode: 'authorized', rules: {} }));

const { Automations, computeNext } = require('../src/main/automations.cjs');
const { updateSettings } = require('../src/main/settings.cjs');

const WS = path.join(temp, 'workspace');
const OTHER = path.join(temp, 'not-a-workspace');
fs.mkdirSync(WS, { recursive: true });
fs.mkdirSync(OTHER, { recursive: true });

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}: ${err.stack}`);
  }
}

function makeEngine(threadId = 'thr_auto_1') {
  const engine = new EventEmitter();
  engine.state = { status: 'ready' };
  engine.calls = [];
  engine.request = async (method, params) => {
    engine.calls.push({ method, params });
    if (method === 'thread/start') return { thread: { id: threadId } };
    if (method === 'thread/name/set') return {};
    if (method === 'turn/start') return {};
    throw new Error(`unexpected request ${method}`);
  };
  return engine;
}

function make(engine, notes = []) {
  const a = new Automations({
    engine,
    notify: (title, body, threadId) => notes.push({ title, body, threadId }),
    isWorkspace: (dir) => path.resolve(dir) === path.resolve(WS)
  });
  a.tasks = [];
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

(async () => {
  await test('daily: 今天还没到点就在今天，过了点就是明天', () => {
    const from = at(2026, 11, 9, 8, 0);
    assert.strictEqual(computeNext({ schedule: { type: 'daily', time: '09:00' } }, from), at(2026, 11, 9, 9, 0));
    const later = at(2026, 11, 9, 10, 0);
    assert.strictEqual(computeNext({ schedule: { type: 'daily', time: '09:00' } }, later), at(2026, 11, 10, 9, 0));
  });

  await test('weekly: 只在选中的星期运行', () => {
    const wed = at(2026, 11, 11, 12, 0); // 周三
    assert.strictEqual(
      computeNext({ schedule: { type: 'weekly', weekdays: [5], time: '17:00' } }, wed),
      at(2026, 11, 13, 17, 0)
    );
    assert.strictEqual(computeNext({ schedule: { type: 'weekly', weekdays: [], time: '17:00' } }, wed), null);
  });

  await test('interval: 从上次运行推进到严格未来的一刻', () => {
    const now = at(2026, 11, 9, 12, 0);
    const last = now - 3 * 3600 * 1000;
    const next = computeNext({ schedule: { type: 'interval', hours: 2 }, lastRunAt: last }, now);
    assert.strictEqual(next, last + 4 * 3600 * 1000);
  });

  await test('once: 过去的时间不再调度', () => {
    assert.strictEqual(computeNext({ schedule: { type: 'once', at: Date.now() - 1000 } }), null);
    assert.ok(computeNext({ schedule: { type: 'once', at: Date.now() + 60000 } }) > Date.now());
  });

  await test('save: 拒绝空提示词、非工作区和过期的一次性任务', () => {
    const a = make(makeEngine());
    assert.throws(() => a.save({ name: 'x', prompt: '  ', cwd: WS, schedule: { type: 'daily', time: '09:00' } }), /填写要做的事/);
    assert.throws(() => a.save({ prompt: 'x', cwd: OTHER, schedule: { type: 'daily', time: '09:00' } }), /工作文件夹/);
    assert.throws(() => a.save({ prompt: 'x', cwd: WS, schedule: { type: 'once', at: Date.now() - 1000 } }), /时间已经过去/);
  });

  await test('save: 默认联网、启用，并算出下一次运行时间', () => {
    const a = make(makeEngine());
    const t = a.save({ name: '每日简报', prompt: '写简报', cwd: WS, schedule: { type: 'daily', time: '09:00' } });
    assert.strictEqual(t.network, true);
    assert.strictEqual(t.enabled, true);
    assert.ok(t.nextRunAt > Date.now());
    assert.strictEqual(a.list().length, 1);
  });

  await test('run: 无人值守参数（不审批、工作区沙箱、联网开关）', async () => {
    const engine = makeEngine();
    const a = make(engine);
    const t = a.save({ name: '离线任务', prompt: '做点事', cwd: WS, network: false, schedule: { type: 'daily', time: '09:00' } });
    await a.run(t.id);
    const start = engine.calls.find((c) => c.method === 'thread/start');
    assert.strictEqual(start.params.cwd, WS);
    assert.strictEqual(start.params.approvalPolicy, 'never');
    assert.strictEqual(start.params.sandbox, 'workspace-write');
    assert.match(start.params.developerInstructions, /用户此时不在电脑前/);
    const turn = engine.calls.find((c) => c.method === 'turn/start');
    assert.strictEqual(turn.params.approvalPolicy, 'never');
    assert.strictEqual(turn.params.sandboxPolicy.type, 'workspaceWrite');
    assert.strictEqual(turn.params.sandboxPolicy.networkAccess, false);
    assert.ok(turn.params.sandboxPolicy.writableRoots.length >= 1, '至少包含输出队列目录');
    const name = engine.calls.find((c) => c.method === 'thread/name/set');
    assert.match(name.params.name, /^定时 · 离线任务 · /);
  });

  await test('save/run: 任务可以指定模型、思考强度和只读权限', async () => {
    const engine = makeEngine('thr_custom');
    const a = make(engine);
    const t = a.save({
      name: '定制', prompt: 'x', cwd: WS,
      model: 'gpt-test', effort: 'high', permissionMode: 'readOnly',
      network: true, schedule: { type: 'daily', time: '09:00' }
    });
    assert.strictEqual(t.model, 'gpt-test');
    assert.strictEqual(t.effort, 'high');
    assert.strictEqual(t.permissionMode, 'readOnly');
    assert.deepStrictEqual(t.threadIds, []);
    await a.run(t.id);
    const start = engine.calls.find((c) => c.method === 'thread/start');
    assert.strictEqual(start.params.model, 'gpt-test');
    assert.strictEqual(start.params.sandbox, 'read-only');
    const turn = engine.calls.find((c) => c.method === 'turn/start');
    assert.strictEqual(turn.params.model, 'gpt-test');
    assert.strictEqual(turn.params.effort, 'high');
    assert.strictEqual(turn.params.sandboxPolicy.type, 'readOnly');
    assert.strictEqual(turn.params.sandboxPolicy.networkAccess, true);
    assert.deepStrictEqual(a.list()[0].threadIds, ['thr_custom']);
  });

  await test('save: 未知权限回落到默认，旧任务没有新字段也能运行', async () => {
    const a = make(makeEngine());
    const t = a.save({ prompt: 'x', cwd: WS, permissionMode: 'bogus', schedule: { type: 'daily', time: '09:00' } });
    assert.strictEqual(t.permissionMode, 'default');
    assert.strictEqual(t.model, '');
    assert.strictEqual(t.effort, '');
  });

  await test('run: 完全访问使用 dangerFullAccess', async () => {
    const engine = makeEngine('thr_full');
    const a = make(engine);
    const t = a.save({ prompt: 'x', cwd: WS, permissionMode: 'fullAccess', schedule: { type: 'daily', time: '09:00' } });
    assert.deepStrictEqual(await a.run(t.id), { approvalRequired: true });
    assert.strictEqual(engine.calls.length, 0);
    await a.resolveApproval(t.id, a.list()[0].pendingApproval.id, 'approve');
    const start = engine.calls.find((c) => c.method === 'thread/start');
    assert.strictEqual(start.params.sandbox, 'danger-full-access');
    const turn = engine.calls.find((c) => c.method === 'turn/start');
    assert.deepStrictEqual(turn.params.sandboxPolicy, { type: 'dangerFullAccess' });
  });

  await test('run: 运行中标记、完成后状态与通知、自动化去重窗口', async () => {
    const engine = makeEngine('thr_ok');
    const notes = [];
    const a = make(engine, notes);
    const t = a.save({ name: '成功任务', prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' } });
    await a.run(t.id);
    assert.strictEqual(a.list()[0].running, true);
    engine.emit('notification', 'turn/completed', { threadId: 'thr_ok', turn: { status: 'completed' } });
    assert.strictEqual(a.list()[0].lastStatus, 'completed');
    assert.strictEqual(a.list()[0].running, false);
    assert.strictEqual(notes.length, 1);
    assert.match(notes[0].title, /自动化「成功任务」已完成/);
    assert.strictEqual(notes[0].threadId, 'thr_ok');
    assert.strictEqual(a.wasAutomation('thr_ok'), true);
    assert.strictEqual(a.wasAutomation('thr_other'), false);
    a.stop();
  });

  await test('run: 失败时记录原因并通知', async () => {
    const engine = makeEngine('thr_bad');
    const notes = [];
    const a = make(engine, notes);
    const t = a.save({ name: '失败任务', prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' } });
    await a.run(t.id);
    engine.emit('notification', 'turn/completed', { threadId: 'thr_bad', turn: { status: 'failed', error: { message: '模型断开' } } });
    assert.strictEqual(a.list()[0].lastStatus, 'failed');
    assert.strictEqual(a.list()[0].lastError, '模型断开');
    assert.match(notes[0].title, /未完成/);
    assert.strictEqual(notes[0].body, '模型断开');
  });

  await test('run: 同一任务不会被并发启动两次', async () => {
    const engine = makeEngine('thr_dup');
    const a = make(engine);
    const t = a.save({ name: '并发', prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' } });
    await a.run(t.id);
    await assert.rejects(() => a.run(t.id), /正在运行/);
  });

  await test('run: 创建会话尚未返回时也不能重复启动，编辑不影响当前运行快照', async () => {
    const engine = makeEngine('thr_pending');
    const request = engine.request;
    let resolveStart;
    engine.request = async (method, params) => {
      if (method === 'thread/start') {
        engine.calls.push({ method, params });
        return new Promise((resolve) => { resolveStart = resolve; });
      }
      return request(method, params);
    };
    const a = make(engine);
    const t = a.save({ prompt: 'original', cwd: WS, network: false, schedule: { type: 'interval', hours: 1 } });
    const first = a.run(t.id);
    assert.strictEqual(a.list()[0].running, true);
    await assert.rejects(a.run(t.id), /正在运行/);
    a.save({ ...t, prompt: 'edited', network: true });
    resolveStart({ thread: { id: 'thr_pending' } });
    await first;
    const turn = engine.calls.find((c) => c.method === 'turn/start').params;
    assert.strictEqual(turn.input[0].text, 'original');
    assert.strictEqual(turn.sandboxPolicy.networkAccess, false);
    assert.ok(turn.sandboxPolicy.writableRoots.includes(require('../src/main/claude-engine/runtime.cjs').BACKGROUND_DIR));
  });

  await test('run: 启动失败释放会话与任务锁，允许重试且清除旧错误', async () => {
    for (const failure of ['thread/start', 'turn/start']) {
      const engine = makeEngine('thr_retry');
      const request = engine.request;
      engine.request = async (method, params) => {
        if (method === failure) throw new Error('start failed');
        return request(method, params);
      };
      const a = make(engine);
      const t = a.save({ prompt: 'x', cwd: WS, schedule: { type: 'interval', hours: 1 } });
      await assert.rejects(a.run(t.id), /start failed/);
      assert.strictEqual(a.running.size, 0);
      assert.strictEqual(a.starting.size, 0);
      assert.strictEqual(a.list()[0].running, false);
      engine.request = request;
      await a.run(t.id);
      assert.strictEqual(t.lastStatus, 'running');
      assert.strictEqual(t.lastError, null);
    }
  });

  await test('run: 工作文件夹失效时不启动；引擎退出会清除运行标记', async () => {
    const engine = makeEngine('thr_exit');
    const a = make(engine);
    const t = a.save({ prompt: 'x', cwd: WS, schedule: { type: 'interval', hours: 1 } });
    a.isWorkspace = () => false;
    await assert.rejects(a.run(t.id), /工作文件夹/);
    assert.strictEqual(engine.calls.length, 0);
    a.isWorkspace = () => true;
    await a.run(t.id);
    engine.emit('state', { status: 'error', error: 'engine exited' });
    assert.strictEqual(a.list()[0].running, false);
    assert.strictEqual(t.lastStatus, 'failed');
    assert.strictEqual(t.lastError, 'engine exited');
    engine.emit('notification', 'turn/completed', {});
    engine.emit('notification', 'turn/completed', null);
  });

  await test('schedule: 非有限间隔被拒绝，长时间离线可直接计算下一次运行', () => {
    const a = make(makeEngine());
    for (const hours of [Infinity, NaN, -1, 0]) {
      assert.throws(() => a.save({ prompt: 'x', cwd: WS, schedule: { type: 'interval', hours } }), /有效/);
    }
    const from = Date.now();
    const next = computeNext({ schedule: { type: 'interval', hours: 0.25 }, createdAt: 1 }, from);
    assert.ok(next > from && next <= from + 900000);
  });

  await test('start/stop: 重复启动只保留一套定时器，停止取消启动补跑', () => {
    const a = make(makeEngine());
    a.start();
    const first = a.timer;
    const startup = a.startupTimer;
    a.start();
    assert.strictEqual(first._destroyed, true);
    assert.strictEqual(startup._destroyed, true);
    const latest = a.startupTimer;
    a.stop();
    assert.strictEqual(latest._destroyed, true);
    assert.strictEqual(a.timer, null);
  });

  await test('run: 一次性任务运行后自动停用，不再调度', async () => {
    const engine = makeEngine('thr_once');
    const a = make(engine);
    const t = a.save({ name: '一次', prompt: 'x', cwd: WS, schedule: { type: 'once', at: Date.now() + 3600 * 1000 } });
    assert.strictEqual(t.enabled, true);
    await a.run(t.id);
    assert.strictEqual(a.list()[0].enabled, false);
    assert.strictEqual(a.list()[0].nextRunAt, null);
  });

  await test('tick: 到点才运行；引擎未就绪或未登录时不动', async () => {
    const engine = makeEngine('thr_tick');
    const a = make(engine);
    const t = a.save({ name: '定时', prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' } });
    a.tasks[0].nextRunAt = Date.now() + 3600 * 1000;
    a.tick();
    await sleep(20);
    assert.strictEqual(engine.calls.length, 0, '未到点不运行');

    a.tasks[0].nextRunAt = Date.now() - 1000;
    engine.state.status = 'starting';
    a.tick();
    await sleep(20);
    assert.strictEqual(engine.calls.length, 0, '引擎未就绪不运行');

    engine.state.status = 'ready';
    updateSettings({ authMode: null });
    a.tick();
    await sleep(20);
    assert.strictEqual(engine.calls.length, 0, '未登录不运行');

    updateSettings({ authMode: 'account' });
    a.tick();
    await sleep(50);
    assert.ok(engine.calls.some((c) => c.method === 'thread/start'), '到点且就绪时运行');
  });

  await test('start: 上次运行中被关闭记为失败，错过的任务按 6 小时规则补跑或跳过', () => {
    const now = Date.now();
    const engine = makeEngine();
    const a = make(engine);
    a.tasks = [
      { id: 'a1', name: '中断', prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' }, enabled: true, lastStatus: 'running', nextRunAt: now + 3600 * 1000 },
      { id: 'a2', name: '刚错过', prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' }, enabled: true, lastStatus: 'completed', nextRunAt: now - 2 * 3600 * 1000 },
      { id: 'a3', name: '错过很久', prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' }, enabled: true, lastStatus: 'completed', nextRunAt: now - 12 * 3600 * 1000 }
    ];
    a._write();
    a.start();
    a.stop();
    const byId = Object.fromEntries(a.tasks.map((t) => [t.id, t]));
    assert.strictEqual(byId.a1.lastStatus, 'failed');
    assert.match(byId.a1.lastError, /应用被关闭/);
    assert.ok(byId.a2.nextRunAt <= now, '6 小时内错过的保持到期，启动后会补跑');
    assert.ok(byId.a3.nextRunAt > now, '超过 6 小时错过的跳到下一次');
  });

  await test('CoBot: 保留旧任务历史，重开后只补跑一次并关联结果', async () => {
    const stored = make(makeEngine());
    const task = stored.save({
      name: '项目周报草稿', prompt: '整理只读周报', cwd: WS, network: false,
      permissionMode: 'readOnly', schedule: { type: 'weekly', weekdays: [5], time: '17:00' }
    });
    Object.assign(stored.tasks[0], {
      nextRunAt: Date.now() - 60000, lastStatus: 'completed', lastThreadId: 'thr_previous', threadIds: ['thr_previous']
    });
    stored._write();

    const engine = makeEngine('thr_weekly_report');
    const notes = [];
    const resumed = new Automations({ engine, notify: (...args) => notes.push(args), isWorkspace: (dir) => dir === WS });
    resumed.start();
    try {
      assert.strictEqual(resumed.list()[0].id, task.id);
      assert.deepStrictEqual(resumed.list()[0].threadIds, ['thr_previous']);
      resumed.tick();
      resumed.tick();
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(engine.calls.filter(({ method }) => method === 'thread/start').length, 1);
      const turn = engine.calls.find(({ method }) => method === 'turn/start');
      assert.deepStrictEqual(turn.params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
      engine.emit('notification', 'turn/completed', { threadId: 'thr_weekly_report', turn: { status: 'completed' } });
      resumed.tick();
      assert.strictEqual(engine.calls.filter(({ method }) => method === 'thread/start').length, 1);
      assert.deepStrictEqual(resumed.list()[0].threadIds, ['thr_previous', 'thr_weekly_report']);
      assert.strictEqual(resumed.list()[0].lastStatus, 'completed');
      assert.strictEqual(notes.length, 1);
      assert.strictEqual(notes[0][2], 'thr_weekly_report');
    } finally {
      resumed.stop();
    }
  });

  await test('CoBot: 超过三个到期任务也会启动，同一任务不重复运行', async () => {
    const engine = makeEngine();
    const request = engine.request;
    let sequence = 0;
    engine.request = (method, params) => {
      if (method !== 'thread/start') return request(method, params);
      engine.calls.push({ method, params });
      return Promise.resolve({ thread: { id: `thr_queue_${++sequence}` } });
    };
    const scheduler = make(engine);
    const tasks = Array.from({ length: 4 }, (_, index) => scheduler.save({
      name: `任务 ${index}`, prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' }
    }));
    tasks.forEach((task, index) => { task.nextRunAt = Date.now() - 1000 - index * 1000; });
    scheduler.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(scheduler.runtime().active, 4);
    assert.strictEqual(tasks[3].lastThreadId, 'thr_queue_1');
    assert.ok(tasks[0].nextRunAt > Date.now());
    await assert.rejects(scheduler.run(tasks[0].id), /正在运行/);
    assert.throws(() => scheduler.remove(tasks[3].id), /正在运行/);
    engine.emit('notification', 'turn/completed', { threadId: 'thr_queue_1', turn: { status: 'completed' } });
    scheduler.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(tasks[0].runs[0].trigger, 'scheduled');
    assert.strictEqual(tasks[0].lastThreadId, 'thr_queue_4');
    assert.strictEqual(engine.calls.filter(({ method }) => method === 'thread/start').length, 4);
  });

  await test('CoBot: 记录真实子智能体状态，草稿确认持久化且不会再次执行', async () => {
    const engine = makeEngine('thr_review');
    const scheduler = make(engine);
    const task = scheduler.save({
      name: '草稿', prompt: '写周报', cwd: WS, schedule: { type: 'daily', time: '09:00' },
      collaboration: true, reviewDraft: true, permissionMode: 'fullAccess', network: true
    });
    await scheduler.run(task.id);
    const record = task.runs[0];
    assert.throws(() => scheduler.confirmReview(task.id, record.id), /没有待确认/);
    assert.match(engine.calls[0].params.developerInstructions, /CoBot 运行的负责人/);
    assert.deepStrictEqual(engine.calls.find(({ method }) => method === 'turn/start').params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    const workerEvent = (threadId, status) => engine.emit('notification', 'item/completed', { threadId, item: {
      type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['worker'], agentsStates: { worker: { status } }
    } });
    workerEvent('unrelated', 'running');
    assert.deepStrictEqual(record.workers, []);
    workerEvent('thr_review', 'running');
    workerEvent('thr_review', 'completed');
    workerEvent('thr_review', 'running');
    engine.emit('notification', 'turn/completed', { threadId: 'thr_review', turn: { status: 'completed' } });
    assert.deepStrictEqual(record.workers, [{ id: 'worker', status: 'completed' }]);
    assert.strictEqual(record.review, 'pending');
    const priorCalls = engine.calls.length;
    scheduler.confirmReview(task.id, record.id);
    assert.throws(() => scheduler.confirmReview(task.id, record.id), /没有待确认/);
    assert.strictEqual(engine.calls.length, priorCalls);
    const reopened = new Automations({ engine: makeEngine(), notify: () => {}, isWorkspace: () => true });
    assert.strictEqual(reopened.list()[0].runs[0].review, 'confirmed');
  });

  await test('CoBot: 重启将未结束的运行记为中断，不重发已开始的一次性任务', async () => {
    const scheduler = make(makeEngine());
    const task = scheduler.save({ name: '仅一次', prompt: 'x', cwd: WS, schedule: { type: 'once', at: Date.now() + 60000 } });
    await scheduler.run(task.id);
    const engine = makeEngine();
    const reopened = new Automations({ engine, notify: () => {}, isWorkspace: () => true });
    reopened.start();
    try {
      reopened.tick();
      assert.strictEqual(reopened.list()[0].runs[0].status, 'interrupted');
      assert.ok(reopened.list()[0].runs[0].finishedAt);
      assert.strictEqual(reopened.list()[0].enabled, false);
      assert.strictEqual(engine.calls.length, 0);
    } finally {
      reopened.stop();
    }
  });

  await test('CoBot: 自动审核在启动前拦截，重启保留请求，审批只对一次运行有效', async () => {
    const engine = makeEngine('thr_approval');
    const scheduler = make(engine);
    scheduler.policy({ mode: 'review', rules: { workspaceWrite: 'allow', network: 'ask' } });
    try {
      const task = scheduler.save({ prompt: 'x', cwd: WS, schedule: { type: 'daily', time: '09:00' } });
      task.nextRunAt = Date.now() - 10;
      scheduler.tick();
      scheduler.tick();
      const approval = task.pendingApproval;
      assert.deepStrictEqual(approval.scopes, ['network']);
      assert.strictEqual(engine.calls.length, 0);
      const reopened = new Automations({ engine, notify: () => {}, isWorkspace: () => true });
      assert.strictEqual(reopened.list()[0].pendingApproval.id, approval.id);
      await reopened.resolveApproval(task.id, approval.id, 'approve');
      assert.ok(reopened.list()[0].runs[0].approvedAt);
      await assert.rejects(reopened.resolveApproval(task.id, approval.id, 'approve'), /失效/);
      engine.emit('notification', 'turn/completed', { threadId: 'thr_approval', turn: { status: 'completed' } });
      assert.deepStrictEqual(await reopened.run(task.id), { approvalRequired: true });
      const secondApproval = reopened.list()[0].pendingApproval;
      reopened.save({ ...reopened.list()[0], prompt: 'changed' });
      await assert.rejects(reopened.resolveApproval(task.id, secondApproval.id, 'approve'), /失效/);
    } finally {
      scheduler.policy({ mode: 'authorized' });
    }
  });

  await test('CoBot: 即使自动运行，始终询问优先；拒绝的一次性计划不再触发', async () => {
    const engine = makeEngine();
    const scheduler = make(engine);
    scheduler.policy({ mode: 'authorized', rules: { workspaceWrite: 'ask' } });
    try {
      const task = scheduler.save({ prompt: 'x', cwd: WS, network: false, schedule: { type: 'once', at: Date.now() + 60000 } });
      task.nextRunAt = Date.now() - 10;
      scheduler.tick();
      const approval = task.pendingApproval;
      assert.deepStrictEqual(approval.scopes, ['workspaceWrite']);
      await scheduler.resolveApproval(task.id, approval.id, 'reject');
      scheduler.tick();
      assert.strictEqual(task.enabled, false);
      assert.strictEqual(task.nextRunAt, null);
      assert.strictEqual(engine.calls.length, 0);
    } finally {
      scheduler.policy({ mode: 'authorized' });
    }
  });

  await test('CoBot: 独立会话、记忆、人设和上下文跨重启保留', async () => {
    const engine = makeEngine();
    const request = engine.request;
    let sequence = 0;
    engine.request = async (method, params) => {
      if (method === 'thread/start' || method === 'thread/read' || method === 'thread/resume') {
        engine.calls.push({ method, params });
        if (method === 'thread/start') return { thread: { id: `bot_thread_${++sequence}` } };
        return { thread: { turns: [] } };
      }
      return request(method, params);
    };
    const scheduler = make(engine);
    const first = scheduler.saveBot({ name: '周报助手', avatar: '🐱', cwd: WS, persona: '只写周报', memory: '项目甲', contextWindow: 16000 });
    const second = scheduler.saveBot({ name: '阅读助手', cwd: WS, persona: '整理笔记', memory: '笔记乙' });
    const firstThread = await scheduler.bots.send(first.id, '开始');
    await assert.rejects(scheduler.bots.send(first.id, '重复'), /等待当前回复/);
    assert.throws(() => scheduler.bots.reset(first.id), /等待当前回复/);
    const secondThread = await scheduler.bots.send(second.id, '开始');
    assert.notStrictEqual(firstThread, secondThread);
    const starts = engine.calls.filter(({ method }) => method === 'thread/start');
    assert.match(starts[0].params.developerInstructions, /只写周报/);
    assert.doesNotMatch(starts[0].params.developerInstructions, /项目甲/);
    const sent = engine.calls.find(({ method }) => method === 'turn/start').params.input;
    assert.ok(sent.some((p) => p.text.includes('项目甲')) && sent.every((p) => !p.text.includes('笔记乙')));
    assert.doesNotMatch(starts[0].params.developerInstructions, /笔记乙/);
    assert.strictEqual(starts[0].params.config.model_context_window, 16000);
    assert.deepStrictEqual(engine.calls.find(({ method }) => method === 'turn/start').params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    await assert.rejects(scheduler.bots.history(first.id, secondThread), /不属于/);
    engine.emit('notification', 'turn/completed', { threadId: firstThread });
    scheduler.bots.reset(first.id);
    const reopened = new Automations({ engine: makeEngine(), notify: () => {}, isWorkspace: () => true });
    assert.strictEqual(reopened.bots.get(first.id).currentThreadId, null);
    assert.strictEqual(reopened.bots.get(first.id).contexts[0].id, firstThread);
    assert.strictEqual(reopened.bots.get(first.id).avatar, '🐱');
    assert.strictEqual(reopened.bots.get(second.id).currentThreadId, secondThread);
  });

  await test('CoBot: 旧任务归默认 Bot，新任务不得超出所属 Bot 权限', async () => {
    const engine = makeEngine('bot_task_thread');
    const scheduler = make(engine);
    const legacy = scheduler.save({ prompt: '旧任务', cwd: WS, schedule: { type: 'daily', time: '09:00' } });
    assert.strictEqual(scheduler.list().find(({ id }) => id === legacy.id).botId, 'cobot_default');
    const bot = scheduler.saveBot({ name: '项目助理', cwd: WS, persona: '编写周报', memory: '只用项目记录' });
    const input = { botId: bot.id, prompt: '新任务', cwd: WS, schedule: { type: 'daily', time: '09:00' }, permissionMode: 'readOnly', network: false };
    assert.throws(() => scheduler.save({ ...input, network: true }), /不能超出/);
    assert.throws(() => scheduler.save({ ...input, permissionMode: 'fullAccess' }), /不能超出/);
    const task = scheduler.save(input);
    await scheduler.run(task.id);
    assert.match(engine.calls[0].params.developerInstructions, /编写周报/);
    assert.doesNotMatch(engine.calls[0].params.developerInstructions, /只用项目记录/);
    assert.ok(engine.calls.find(({ method }) => method === 'turn/start').params.input.some((p) => p.text.includes('只用项目记录')));
    assert.strictEqual(scheduler.ownsBotThread('bot_task_thread'), true);
    engine.emit('notification', 'turn/completed', { threadId: 'bot_task_thread', turn: { status: 'completed' } });
    scheduler.remove(task.id);
    assert.strictEqual(scheduler.ownsBotThread('bot_task_thread'), true);
  });

  await test('CoBot: 私聊、群聊和工具事件由运行时按 Bot 身份记录', async () => {
    const engine = makeEngine();
    const request = engine.request;
    let sequence = 0;
    engine.request = async (method, params) => {
      if (method === 'thread/start') {
        engine.calls.push({ method, params });
        return { thread: { id: `activity_thread_${++sequence}` } };
      }
      if (method === 'thread/read') return { thread: { turns: [{ id: 'turn', items: [
        { type: 'userMessage', content: [{ type: 'text', text: '创建提醒' }] },
        { type: 'agentMessage', text: '已处理' }
      ] }] } };
      return request(method, params);
    };
    const scheduler = make(engine);
    const bots = scheduler.bots;
    const first = scheduler.saveBot({ name: '发起助手', cwd: WS });
    const second = scheduler.saveBot({ name: '接收助手', cwd: WS, memory: '仅接收方知道' });
    const outsider = scheduler.saveBot({ name: '非成员', cwd: WS });
    const group = bots.createGroup('协作群', [first.id, second.id]);
    assert.throws(() => bots.activity.postGroup(group, outsider, '不该投递'), /不是该群/);
    const threadId = await bots.send(first.id, '创建提醒');
    const call = (tool, args) => bots.runTool({ threadId, turnId: 'turn', tool, arguments: args });
    await call('cobot_create_task', { name: '每日提醒', prompt: '整理摘要', time: '09:00' });
    assert.strictEqual(scheduler.list()[0].botId, first.id);
    assert.strictEqual(scheduler.list()[0].enabled, true);
    assert.ok(scheduler.list()[0].nextRunAt > Date.now());
    await call('cobot_update_memory', { text: '用户偏好短摘要' });
    assert.match(bots.get(first.id).memory, /用户偏好短摘要/);
    await call('cobot_group_post', { groupId: group.id, text: '已准备好' });
    assert.match(await call('cobot_group_read', { groupId: group.id }), /已准备好/);
    await call('cobot_private_chat', { botId: second.id, text: '能否帮忙复核？' });
    await assert.rejects(call('cobot_private_chat', { botId: second.id, text: '重复' }), /最多/);
    const privateStart = engine.calls.filter(({ method }) => method === 'thread/start').at(-1);
    assert.deepStrictEqual(privateStart.params.environments, []);
    assert.doesNotMatch(privateStart.params.developerInstructions, /仅接收方知道/);
    assert.strictEqual(privateStart.params.dynamicTools, undefined);
    await new Promise((resolve) => setImmediate(resolve));
    engine.emit('notification', 'turn/completed', { threadId: 'activity_thread_2', turn: {
      status: 'completed', items: [{ type: 'agentMessage', text: '可以复核' }]
    } });
    for (let index = 0; index < 2; index++) {
      engine.emit('notification', 'item/completed', { threadId, turnId: 'turn', item: { type: 'contextCompaction', id: 'compact' } });
    }
    const { messages } = await bots.history(first.id);
    assert.deepStrictEqual(messages.map((entry) => entry.kind || entry.role), ['user', 'task', 'memory', 'privateChat', 'compact', 'assistant']);
    assert.strictEqual(messages.find((entry) => entry.kind === 'task').paused, false);
    const card = messages.find((entry) => entry.kind === 'privateChat');
    assert.strictEqual(card.text, undefined);
    assert.throws(() => bots.activity.privateChat(outsider.id, card.chatId), /不在该私聊/);
    const restarted = new Automations({ engine: makeEngine(), notify: () => {}, isWorkspace: () => true });
    assert.deepStrictEqual(restarted.bots.activity.privateChat(second.id, card.chatId).messages.map(({ text }) => text), ['能否帮忙复核？', '可以复核']);
    assert.strictEqual(restarted.bots.activity.group(group.id).messages.length, 1);
  });

  console.log(`\n${passed}/${passed + failed} tests passed`);
  process.exit(failed ? 1 : 0);
})();

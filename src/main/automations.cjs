'use strict';

const fs = require('fs');
const { forCodex } = require('./effort.cjs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { CONFIG_DIR, writeFileAtomic, ensureAppDirs } = require('./paths.cjs');
const { loadSettings } = require('./settings.cjs');
const { QUEUE_DIR } = require('./render-queue.cjs');
const { BACKGROUND_DIR } = require('./claude-engine/runtime.cjs');
const contextWindows = require('./context-windows.cjs');
const { CoBots, DEFAULT_BOT, instructionsFor, canSaveDuringRun, hasConfiguredModel } = require('./cobot.cjs');
const { globalPolicy } = require('./cobot-policy.cjs');
const { t: translate } = require('./i18n.cjs');

/*
 * Scheduled tasks ("自动化"): run a prompt in a workspace folder on a schedule.
 *
 * schedule: { type: 'daily', time: 'HH:MM' }
 *         | { type: 'weekly', weekdays: [0-6, Sunday = 0], time: 'HH:MM' }
 *         | { type: 'interval', hours: n }
 *         | { type: 'once', at: <ms epoch> }
 *
 * Runs are unattended, so they use the workspace sandbox with approvals turned
 * off: anything outside the sandbox fails instead of waiting for a click.
 * Times are the computer's local time.
 */

const FILE = path.join(CONFIG_DIR, 'automations.json');
const POLICY_FILE = path.join(CONFIG_DIR, 'cobot-policy.json');
const RULE_SCOPES = ['workspaceWrite', 'network'];
const TICK_MS = 30 * 1000;
const CATCH_UP_MS = 6 * 60 * 60 * 1000; // missed while the app was closed: run if within 6h
const RUN_HISTORY_LIMIT = 25;
const WORKER_LIMIT = 16;

const UNATTENDED_NOTE = '这是一个按计划自动运行的任务，用户此时不在电脑前：不要提问或等待确认，按最合理的理解完成任务；遇到无法完成的步骤就跳过并在最后说明。最后用几句话总结做了什么、生成了哪些文件。';
const COORDINATOR_NOTE = '你是本次 CoBot 运行的负责人。若子智能体工具可用，仅把能独立执行的取证或核对工作并行委派，给出明确范围，不扩大当前任务权限；你负责核对结果并在主会话统一交付。如不能派发，直接完成可完成的部分。';

function parseTime(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? { h, min } : null;
}

/** Next run time (ms) strictly after `from`, or null when the task will not run again. */
function computeNext(task, from = Date.now()) {
  const s = task.schedule || {};
  if (s.type === 'event') return null;
  if (s.type === 'once') return s.at && s.at > from ? s.at : null;
  if (s.type === 'interval') {
    const hours = Number(s.hours ?? 24);
    if (!Number.isFinite(hours) || hours <= 0) return null;
    const period = Math.max(0.25, hours) * 3600 * 1000;
    const base = task.lastRunAt || task.createdAt || from;
    const next = base + Math.max(1, Math.floor((from - base) / period) + 1) * period;
    return Number.isFinite(next) && next > from ? next : null;
  }
  const t = parseTime(s.time);
  if (!t) return null;
  const days = s.type === 'weekly' ? (s.weekdays || []).filter((d) => d >= 0 && d <= 6) : [0, 1, 2, 3, 4, 5, 6];
  if (!days.length) return null;
  for (let i = 0; i <= 7; i++) {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    d.setHours(t.h, t.min, 0, 0);
    if (d.getTime() > from && days.includes(d.getDay())) return d.getTime();
  }
  return null;
}

/** The sandbox an unattended run gets for a permission level (approval is always off). */
function sandboxFor(permissionMode, networkAccess) {
  if (permissionMode === 'fullAccess') {
    return { sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
  }
  if (permissionMode === 'readOnly') {
    return { sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess } };
  }
  return {
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [QUEUE_DIR, BACKGROUND_DIR], networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  };
}

function normalizeSchedule(s) {
  s = s && typeof s === 'object' ? s : {};
  switch (s.type) {
    case 'event': return { type: 'event', event: typeof s.event === 'string' ? s.event.trim() : '' };
    case 'weekly': return { type: 'weekly', time: String(s.time || '09:00'), weekdays: [...new Set((Array.isArray(s.weekdays) ? s.weekdays : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() };
    case 'interval': return { type: 'interval', hours: Number(s.hours ?? 24) };
    case 'once': return { type: 'once', at: Number(s.at) || 0 };
    default: return { type: 'daily', time: String(s.time || '09:00') };
  }
}

class Automations extends EventEmitter {
  constructor({ engine, botChannel, botModels, notify, isWorkspace }) {
    super();
    this.engine = engine;
    this.botChannel = botChannel;
    this.notify = notify; // (title, body, threadId) => void
    this.isWorkspace = isWorkspace;
    this.tasks = this._read();
    this.bots = new CoBots({ engine, channel: botChannel, listModels: botModels, isWorkspace: (dir) => this._validWorkspace(dir), sandboxFor,
      changed: () => this.emit('changed', this.list()), createTask: (input, anchor) => this.save(input, anchor),
      listTasks: (id) => this.tasks.filter((task) => (task.botId || DEFAULT_BOT) === id),
      listGroupTasks: (id) => this.tasks.filter((task) => task.groupId === id),
      taskAction: (task, action) => this.botTaskAction(task, action), taskBusy: (id) => this._isActive(id),
      notifyUser: (bot, text) => this.notify?.(bot.name, text, `cobot:${bot.id}`), wakeOwn: (event, id) => this.wake(event, id) });
    this.timer = null;
    this.startupTimer = null;
    this.starting = new Set();
    this.running = new Map(); // threadId -> taskId
    this.taskControllers = new Map();
    // Threads whose last turn was an automation run. The renderer also reports
    // finished turns; without this the user would get two notifications for one
    // automation (a generic "task completed" plus the specific one below).
    this.recent = new Map(); // threadId -> timeout
    engine.on('notification', (method, params) => this._onNotification(method, params));
    engine.on('state', (state) => {
      if (state.status !== 'error' && state.status !== 'stopped') return;
      if (this.botChannel) return;
      for (const threadId of [...this.running.keys()]) {
        this._onNotification('turn/completed', {
          threadId, turn: { status: 'failed', error: { message: state.error || '引擎已停止' } }
        });
      }
    });
  }

  /** True for a short while after an automation turn finished. */
  wasAutomation(threadId) {
    return Boolean(threadId) && this.recent.has(threadId);
  }

  _markAutomation(threadId) {
    if (!threadId) return;
    const prev = this.recent.get(threadId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => this.recent.delete(threadId), 60000);
    if (timer.unref) timer.unref();
    this.recent.set(threadId, timer);
  }

  _read() {
    try {
      const list = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  _write() {
    ensureAppDirs();
    writeFileAtomic(FILE, JSON.stringify(this.tasks, null, 2));
    this.emit('changed', this.list());
  }

  list() {
    const approvals = this.botChannel?.pending?.() || [];
    return this.tasks.filter((task) => !task.archived).map((t) => ({ ...t, botId: t.botId || DEFAULT_BOT, running: this._isActive(t.id),
      waitingForApproval: approvals.some((approval) => approval.taskId === t.id),
      ...(this.botChannel && t.runs?.[0]?.status === 'running' && this.bots?.taskProgress(t.runs[0].id)
        ? { progress: this.bots.taskProgress(t.runs[0].id) } : {}) }));
  }

  ownsBotThread(threadId) {
    return this.bots.ownsThread(threadId) || this.tasks.some((task) => task.botId && task.threadIds?.includes(threadId));
  }

  runtime() {
    const ready = Boolean(this.botChannel) || this.engine.state.status === 'ready';
    return {
      status: !loadSettings().authMode ? 'signedOut' : ready ? 'ready' : 'waiting',
      active: this._activeCount()
    };
  }

  policy(input) {
    if (this.botChannel) {
      const policy = globalPolicy(input);
      if (input !== undefined) this.botChannel.policyChanged?.();
      return policy;
    }
    if (input !== undefined) {
      const rules = {};
      for (const scope of RULE_SCOPES) {
        const value = input?.rules?.[scope];
        if (value === 'ask' || value === 'allow') rules[scope] = value;
      }
      const result = { mode: input?.mode === 'authorized' ? 'authorized' : 'review', rules };
      ensureAppDirs();
      writeFileAtomic(POLICY_FILE, JSON.stringify(result, null, 2));
      return result;
    }
    try {
      const saved = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
      return { mode: saved.mode === 'authorized' ? 'authorized' : 'review', rules: saved.rules || {} };
    } catch (_) {
      return { mode: 'review', rules: {} };
    }
  }

  _approvalScopes(task) {
    if (this.botChannel) return [];
    if (task.reviewDraft) return [];
    if (task.permissionMode === 'fullAccess') return ['fullAccess'];
    const scopes = [];
    if (task.permissionMode !== 'readOnly') scopes.push('workspaceWrite');
    if (task.network !== false) scopes.push('network');
    const { mode, rules } = this.policy();
    if (task.botId && this.bots.get(task.botId).approvalMode === 'review') return scopes;
    return scopes.filter((scope) => rules[scope] === 'ask' || (mode === 'review' && rules[scope] !== 'allow'));
  }

  _notifyTask(task, title, body, threadId) {
    if (task.groupId) return;
    if (this.botChannel) {
      try { if (this.bots.get(task.botId || DEFAULT_BOT).notifyEnabled === false) return; }
      catch (_) { return; }
    }
    this.notify?.(title, body, threadId);
  }

  async resolveApproval(taskId, approvalId, decision) {
    const task = this.tasks.find((entry) => entry.id === taskId);
    const approval = task?.pendingApproval;
    if (!approval || approval.id !== approvalId) throw new Error(translate('这项审批已经失效'));
    if (decision === 'approve') return this.run(taskId, approval.trigger, approval.id);
    if (decision !== 'reject') throw new Error(translate('无效的审批操作'));
    task.pendingApproval = null;
    if (approval.trigger === 'scheduled') {
      if (task.schedule.type === 'once') task.enabled = false;
      task.nextRunAt = task.enabled ? computeNext(task, Date.now()) : null;
    }
    this._write();
    return null;
  }

  confirmReview(taskId, runId) {
    const record = this.tasks.find((task) => task.id === taskId)?.runs?.find((entry) => entry.id === runId);
    if (!record || record.status !== 'completed' || record.review !== 'pending') throw new Error(translate('这次运行没有待确认的草稿'));
    record.review = 'confirmed';
    record.reviewedAt = Date.now();
    this._write();
  }

  hasEnabled() {
    return this.tasks.some((t) => t.enabled && !t.archived);
  }

  save(input, anchor = {}) {
    const now = Date.now();
    const existing = this.tasks.find((t) => t.id === input.id);
    if (existing?.archived) throw new Error(translate('请先恢复已归档的任务'));
    if (existing && input.groupId !== undefined && (input.groupId || null) !== (existing.groupId || null)) {
      throw new Error(translate('不能改变任务所属的会话'));
    }
    const groupId = existing?.groupId || (!existing && input.groupId);
    const groupOwner = groupId ? input.botId || existing?.botId : null;
    if (groupId) {
      this.bots.activity.groupFor(groupOwner, groupId);
      if (existing && (this._isActive(existing.id) || existing.pendingApproval)) throw new Error(translate('这个任务正在运行'));
    }
    const task = {
      id: existing ? existing.id : `auto_${crypto.randomBytes(6).toString('hex')}`,
      createdAt: existing ? existing.createdAt : now,
      lastRunAt: existing ? existing.lastRunAt : null,
      lastThreadId: existing ? existing.lastThreadId : null,
      lastStatus: existing ? existing.lastStatus : null,
      lastError: existing ? existing.lastError : null,
      name: String(input.name || '').trim().slice(0, 60) || '未命名任务',
      prompt: String(input.prompt || '').trim(),
      cwd: String(input.cwd || ''),
      schedule: normalizeSchedule(input.schedule),
      network: input.network !== false,
      // Empty means "use the model / level in settings when the task runs".
      model: String(input.model || '').trim().slice(0, 200),
      effort: String(input.effort || '').trim().slice(0, 40),
      permissionMode: ['readOnly', 'default', 'fullAccess'].includes(input.permissionMode) ? input.permissionMode : 'default',
      // Conversations this task has produced, so the sidebar can mark them.
      threadIds: existing && Array.isArray(existing.threadIds) ? existing.threadIds : [],
      runs: existing && Array.isArray(existing.runs) ? existing.runs : [],
      collaboration: input.collaboration === true,
      reviewDraft: input.reviewDraft === true,
      pendingApproval: null,
      ...(existing?.botId || (!existing && input.botId) ? { botId: existing?.botId || input.botId } : {}),
      ...(groupId ? { groupId, botId: groupOwner, taskScope: (input.taskScope ?? existing?.taskScope) === 'all' ? 'all' : 'member' } : {}),
      enabled: input.enabled !== false
    };
    if (!task.prompt) throw new Error(translate('请填写要做的事'));
    if ((!this.botChannel || task.cwd) && !this._validWorkspace(task.cwd)) throw new Error(translate('请选择一个已添加的工作文件夹'));
    this._botForTask(task);
    if (task.schedule.type === 'event' ? !validEvent(task.schedule.event) : task.schedule.type === 'once'
      ? !Number.isFinite(task.schedule.at) || task.schedule.at <= 0 : !computeNext(task, now)) {
      throw new Error(translate('请填写有效的运行时间或间隔'));
    }
    task.nextRunAt = task.enabled ? computeNext(task, now) : null;
    if (task.enabled && task.schedule.type !== 'event' && !task.nextRunAt) throw new Error(translate('这个时间已经过去了，请重新选择'));
    if (existing) Object.assign(existing, task);
    else this.tasks.push(task);
    this._write();
    if (!existing && task.botId) this.bots.activity.event(task.botId, 'task', { ...anchor, ...(groupId ? { groupId } : {}), taskId: task.id, name: task.name, paused: !task.enabled });
    return task;
  }

  remove(id) {
    const task = this.tasks.find((entry) => entry.id === id);
    if (!task) return;
    this._cancelTask(task);
    this.tasks = this.tasks.filter((entry) => entry !== task);
    this._write();
  }

  _cancelTask(task) {
    const controller = this.taskControllers.get(task.id);
    if (!controller) {
      if (this._isActive(task.id)) throw new Error(translate('这个任务正在运行'));
      return;
    }
    const record = task.runs?.[0];
    const error = translate('任务已被用户停止');
    this.taskControllers.delete(task.id);
    this.starting.delete(task.id);
    if (record?.threadId && this.running.get(record.threadId) === task.id) {
      this.running.delete(record.threadId);
      this._markAutomation(record.threadId);
    }
    if (record?.status === 'running') {
      this._finishRecord(record, 'interrupted', error);
      Object.assign(task, { lastStatus: 'interrupted', lastError: error });
    }
    controller.abort(new Error(error));
    this.bots.activity.taskResult(task.botId || DEFAULT_BOT, task, record);
  }

  archive(id) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error(translate('任务不存在'));
    return this.botTaskAction(task, 'archive', true);
  }

  setEnabled(id, enabled) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) return;
    if (t.archived) throw new Error(translate('请先恢复已归档的任务'));
    t.nextRunAt = enabled ? computeNext(t) : null;
    if (enabled && t.schedule.type !== 'event' && !t.nextRunAt) throw new Error(translate('这个时间已经过去了，请编辑任务重新选择'));
    t.enabled = Boolean(enabled);
    if (!enabled && t.pendingApproval?.trigger === 'scheduled') t.pendingApproval = null;
    this._write();
  }

  async botTaskAction(task, action, cancelRunning = false) {
    if (action === 'run') return { sessionId: await this.run(task.id, 'bot') };
    if (action === 'enable' || action === 'pause') this.setEnabled(task.id, action === 'enable');
    else if (action === 'archive' || action === 'restore') {
      const archived = action === 'archive';
      if (Boolean(task.archived) !== archived) {
        if (archived && cancelRunning) this._cancelTask(task);
        else if (this._isActive(task.id)) throw new Error(translate('这个任务正在运行'));
        Object.assign(task, { archived, enabled: false, nextRunAt: null, pendingApproval: null });
        this._write();
      }
    } else {
      throw new Error(translate('不支持此任务操作'));
    }
    return { id: task.id, enabled: task.enabled, archived: Boolean(task.archived) };
  }

  start() {
    this.stop();
    const now = Date.now();
    for (const t of this.tasks) {
      this._supersedeReviews(t);
      if (t.lastStatus === 'running' && !this._isActive(t.id)) {
        const error = '运行时应用被关闭';
        Object.assign(t, { lastStatus: 'failed', lastError: error });
        const record = t.runs?.[0];
        if (record?.status === 'running') this._finishRecord(record, 'interrupted', error, now);
      }
      if (!t.enabled || t.archived || t.pendingApproval) continue;
      if (!t.nextRunAt) t.nextRunAt = computeNext(t, now);
      if (!t.nextRunAt && t.schedule.type === 'once') t.enabled = false;
    }
    this._advanceOverdue(now);
    this._write();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    if (this.timer.unref) this.timer.unref();
    this.startupTimer = setTimeout(() => this.tick(), 5000);
    if (this.startupTimer.unref) this.startupTimer.unref();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.startupTimer);
    this.timer = null;
    this.startupTimer = null;
  }

  _isActive(id) {
    return this.starting.has(id) || [...this.running.values()].includes(id);
  }

  _activeCount() {
    return new Set([...this.starting, ...this.running.values()]).size;
  }

  _validWorkspace(cwd) {
    try { return Boolean(cwd && fs.statSync(cwd).isDirectory() && this.isWorkspace(cwd)); } catch (_) { return false; }
  }

  _botForTask(task) {
    if (task.groupId) this.bots.activity.groupFor(task.botId, task.groupId);
    if (!task.botId) return this.bots.get(DEFAULT_BOT);
    const bot = this.bots.get(task.botId);
    if (this.botChannel) return bot;
    if ((task.botId !== DEFAULT_BOT || bot.cwd) && (!bot.cwd || path.resolve(bot.cwd) !== path.resolve(task.cwd))) throw new Error(translate('任务必须使用所属 CoBot 的工作文件夹'));
    if (!task.reviewDraft && (task.permissionMode === 'fullAccess'
      || (bot.permissionMode === 'readOnly' && task.permissionMode !== 'readOnly')
      || (!bot.network && task.network !== false))) throw new Error(translate('任务权限不能超出所属 CoBot 的权限'));
    return bot;
  }

  saveBot(input, { grantOnCreate = false, greet = false } = {}) {
    if (input.id && !canSaveDuringRun(input) &&
        this.tasks.some((task) => (task.botId || DEFAULT_BOT) === input.id && this._isActive(task.id))) {
      throw new Error(translate('请等待此 CoBot 的定时任务结束'));
    }
    const wasConfigured = this.botChannel && input.id && hasConfiguredModel(this.bots.get(input.id));
    const bot = this.bots.save(input, { grantOnCreate });
    if (greet && this.botChannel && !wasConfigured && bot.hasConfiguredModel && bot.greetOnCreate !== false) {
      void Promise.resolve().then(() => this.bots.greet(bot.id)).catch((err) => console.warn('[CoBot] greeting could not start:', err.message));
    }
    return bot;
  }

  removeBot(id) {
    const bot = this.bots.get(id);
    if (id === DEFAULT_BOT) throw new Error(translate('不能移除内置 CoBot'));
    const tasks = this.tasks.filter((task) => task.botId === id);
    const activity = this.bots.activity;
    if (this.bots.isWorking(id) || this.botChannel?.pending?.(id)?.length ||
        tasks.some((task) => this._isActive(task.id)) || activity.data.privateChats.some((chat) =>
          chat.status === 'pending' && [chat.from.id, chat.to.id].includes(id))) {
      throw new Error(translate('请等待此 CoBot 的工作结束后再移除'));
    }
    // Save a recovery record before detaching anything. History and profile files stay on disk.
    const groups = activity.data.groups.filter((group) => group.members.includes(id));
    const dir = path.join(CONFIG_DIR, 'cobot-archive');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path.join(dir, `${crypto.randomUUID()}.json`), JSON.stringify({
      archivedAt: Date.now(), bot, groups: groups.map(({ id }) => id), tasks
    }), 0o600);
    for (const task of tasks) Object.assign(task, { archived: true, enabled: false, nextRunAt: null, pendingApproval: null });
    this._write();
    for (const group of groups) group.members = group.members.filter((member) => member !== id);
    if (groups.length) activity.write();
    this.bots.bots.delete(id);
    this.bots.write();
    return { id };
  }

  /** Dissolve a group: archive its tasks, keep its record and history on disk, leave the members alone. */
  archiveGroup(id) {
    const activity = this.bots.activity;
    const group = activity.group(id);
    const tasks = this.tasks.filter((task) => task.groupId === id);
    if (this.bots.groupRuns.has(id) || this.bots.groupWork.get(id)?.size || this.bots.routingGroups?.has(id) ||
        [...(this.bots.assignments?.values() || [])].some((entry) => entry.groupId === id) ||
        (this.botChannel?.pending?.() || []).some((entry) => entry.groupId === id) || tasks.some((task) => this._isActive(task.id))) {
      throw new Error(translate('请等待群里的工作结束后再解散'));
    }
    const dir = path.join(CONFIG_DIR, 'cobot-archive');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path.join(dir, `${crypto.randomUUID()}.json`), JSON.stringify({ archivedAt: Date.now(), group, tasks }), 0o600);
    for (const task of tasks) Object.assign(task, { archived: true, enabled: false, nextRunAt: null, pendingApproval: null });
    if (tasks.length) this._write();
    this.bots.groupQueue = this.bots.groupQueue.filter((round) => round.group.id !== id);
    activity.data.groups = activity.data.groups.filter((entry) => entry.id !== id);
    (activity.data.archivedGroups ||= []).push({ ...group, archivedAt: Date.now() });
    activity.write();
    if (this.botChannel) this.bots.syncDirectory();
    return { id };
  }

  _advanceOverdue(now) {
    let changed = false;
    for (const task of this.tasks) {
      if (!task.enabled || task.archived || task.pendingApproval || !task.nextRunAt || now - task.nextRunAt <= CATCH_UP_MS) continue;
      task.nextRunAt = computeNext(task, now);
      if (!task.nextRunAt && task.schedule.type === 'once') task.enabled = false;
      changed = true;
    }
    return changed;
  }

  tick() {
    // Skip clock and settings reads on idle ticks, including event-only plans.
    if (!this.tasks.some((t) => t.enabled && t.nextRunAt)) return;
    const now = Date.now();
    // The same catch-up policy applies after sleep or sign-in, not just restart.
    if (this._advanceOverdue(now)) this._write();
    const due = this.tasks.filter((task) => !task.pendingApproval && task.enabled && !task.archived &&
      task.nextRunAt && task.nextRunAt <= now).sort((left, right) => left.nextRunAt - right.nextRunAt);
    if (!due.length) return;
    if ((!this.botChannel && this.engine.state.status !== 'ready') || !loadSettings().authMode) return;
    for (const task of due) {
      if (this._isActive(task.id)) continue;
      this.run(task.id, 'scheduled').catch((err) => console.error('[automations] run failed:', err.message));
    }
  }

  async wake(event, botId = null) {
    if (!validEvent(event)) throw new Error(translate('事件名称无效'));
    const matched = this.tasks.filter((task) => task.enabled && !task.archived && task.schedule.type === 'event' && task.schedule.event === event &&
      (!botId || (task.botId || DEFAULT_BOT) === botId));
    const results = await Promise.all(matched.map(async (task) => {
      if (this._isActive(task.id)) return null;
      try {
        const result = await this.run(task.id, 'event');
        return typeof result === 'string' || result?.approvalRequired ? task.id : null;
      } catch (_) { /* The run record tracks the failure. */ }
      return null;
    }));
    return { matched: matched.length, accepted: results.filter(Boolean) };
  }

  /** Start a run now. Resolves with the thread id. */
  async run(id, trigger = 'manual', approvalId = null) {
    const prepared = this._prepareRun(id, trigger, approvalId);
    return prepared.approvalRequired ? prepared : this._executeRun(prepared);
  }

  /** Accept a manual run without making the workbench wait for the engine. */
  runNow(id) {
    const prepared = this._prepareRun(id, 'manual');
    if (prepared.approvalRequired) return prepared;
    this._executeRun(prepared).catch((err) => console.error('[automations] manual run failed:', err.code || 'error'));
    return { runId: prepared.record.id };
  }

  _prepareRun(id, trigger, approvalId) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error(translate('任务不存在'));
    if (task.archived) throw new Error(translate('请先恢复已归档的任务'));
    const settings = loadSettings();
    if (!settings.authMode) throw new Error(translate('请先登录'));
    if (!this.botChannel && this.engine.state.status !== 'ready') throw new Error(translate('引擎正在启动，请稍后再试'));
    if (this._isActive(task.id)) throw new Error(translate('这个任务正在运行'));
    if (trigger === 'manual' && (!this.botChannel || task.cwd) && !this._validWorkspace(task.cwd)) throw new Error(translate('请选择一个已添加的工作文件夹'));
    if (approvalId && task.pendingApproval?.id !== approvalId) throw new Error(translate('这项审批已经失效'));
    if (!approvalId && task.pendingApproval) return { approvalRequired: true };
    if (!approvalId) {
      const scopes = this._approvalScopes(task);
      if (scopes.length) {
        task.pendingApproval = { id: crypto.randomUUID(), trigger, scopes, createdAt: Date.now() };
        this._write();
        this._notifyTask(task, translate('CoBot「{0}」', [task.name]), translate('任务需要审批后才能启动'), null);
        return { approvalRequired: true };
      }
    }
    // Lock before thread/start yields; a second click can arrive before it returns.
    this.starting.add(task.id);
    const controller = this.botChannel && new AbortController();
    if (controller) this.taskControllers.set(task.id, controller);
    const run = { ...task };
    const record = {
      id: crypto.randomUUID(), status: 'running', trigger, scheduledAt: trigger === 'scheduled' ? task.nextRunAt : null,
      startedAt: Date.now(), threadId: null, finishedAt: null, error: null, workers: [], review: run.reviewDraft ? 'requested' : null
    };
    try {
      task.lastRunAt = record.startedAt;
      // A one-shot task is spent the moment it starts: disable it before computing
      // the next run, otherwise the list keeps showing a time that will never fire.
      if (task.schedule.type === 'once') task.enabled = false;
      task.nextRunAt = task.enabled
        ? (trigger !== 'scheduled' && run.nextRunAt != null ? run.nextRunAt : computeNext(task, task.lastRunAt)) : null;
      task.lastStatus = 'running';
      task.lastError = null;
      task.pendingApproval = null;
      if (approvalId) record.approvedAt = record.startedAt;
      task.runs = [record, ...(task.runs || [])].slice(0, RUN_HISTORY_LIMIT);
      this._write();
      return { task, run, record, settings, controller };
    } catch (err) {
      Object.assign(task, run);
      this.starting.delete(task.id);
      this.taskControllers.delete(task.id);
      throw err;
    }
  }

  async _executeRun({ task, run, record, settings, controller }) {
    let threadId = null;
    try {
      controller?.signal.throwIfAborted();
      const bot = this._botForTask(run);
      if (this.botChannel) {
        this.bots.activity.event(bot.id, 'taskRun', { ...(task.groupId ? { groupId: task.groupId } : {}), taskId: task.id, runId: record.id, name: task.name, status: 'running' });
        if (run.cwd && !this._validWorkspace(run.cwd)) throw new Error(translate('请选择一个已添加的工作文件夹'));
        const active = await this.bots.startTask(bot, run, record.id, record.trigger === 'manual', controller);
        if (controller.signal.aborted) {
          active.done.catch(() => {});
          return null;
        }
        threadId = active.sessionId;
        this.running.set(threadId, task.id);
        task.lastThreadId = record.threadId = threadId;
        task.threadIds = [...new Set([...(task.threadIds || []), threadId])].slice(-50);
        active.done.then((result) => {
          if (controller.signal.aborted) return;
          const { progress, ...delivered } = result;
          record.result = delivered;
          if (progress) record.progress = progress;
          this._onNotification('turn/completed', { threadId, turn: { status: 'completed' } });
        }, (err) => {
          if (controller.signal.aborted) return;
          if (err?.progress) record.progress = err.progress;
          this._onNotification('turn/completed', { threadId, turn: { status: 'failed', error: { message: err.message } } });
        }).catch((err) => console.error('[cobot] failed to record task result:', err.code || 'error'));
        this._write();
        return threadId;
      }
      if (!this._validWorkspace(run.cwd)) throw new Error(translate('请选择一个已添加的工作文件夹'));
      const model = run.model || settings.model || null;
      const sandboxSpec = run.reviewDraft ? sandboxFor('readOnly', false) : sandboxFor(run.permissionMode, run.network !== false);
      const instructions = [UNATTENDED_NOTE];
      instructions.push(instructionsFor(bot));
      if (run.collaboration && settings.multiAgent !== false) instructions.push(COORDINATOR_NOTE);
      if (run.reviewDraft) instructions.push('只在主会话中交付供人工确认的草稿；不得调用外部连接器、发消息、上传内容或修改文件。草稿确认不会执行任何外部动作。');
      const res = await this.engine.request('thread/start', {
        cwd: run.cwd,
        model,
        approvalPolicy: 'never',
        sandbox: sandboxSpec.sandbox,
        // The user's standing instructions already ride in the system prompt;
        // repeating them here would duplicate the block.
        developerInstructions: instructions.join('\n'),
        // Same window and compaction point as an interactive thread (Gemini cap,
        // windows learned from the provider).
        config: task.botId ? contextWindows.threadConfig({
          ...settings, contextWindow: bot.contextWindow || settings.contextWindow, autoCompactPercent: bot.autoCompactPercent
        }, model) : contextWindows.threadConfig(settings, model)
      }, 60000);
      threadId = res.thread.id;
      this.running.set(threadId, task.id);
      if (task.botId) this.bots.trackTaskThread(bot.id, threadId);
      record.threadId = threadId;
      task.lastThreadId = threadId;
      task.threadIds = [...new Set([...(task.threadIds || []), threadId])].slice(-50);
      this._write();
      const d = new Date();
      await this.engine.request('thread/name/set', { threadId, name: `定时 · ${run.name} · ${d.getMonth() + 1}月${d.getDate()}日` }, 10000).catch(() => {});
      if (record.status !== 'running') throw new Error(record.error || translate('运行中断'));
      await this.engine.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: run.prompt, text_elements: [] }],
        model,
        effort: forCodex(run.effort || settings.reasoningEffort) || null,
        summary: 'auto',
        approvalPolicy: 'never',
        sandboxPolicy: sandboxSpec.sandboxPolicy
      }, 60000);
      return threadId;
    } catch (err) {
      if (controller?.signal.aborted) return null;
      if (threadId) this.running.delete(threadId);
      this.starting.delete(task.id);
      if (controller) {
        this.taskControllers.delete(task.id);
        controller.abort(err);
      }
      if (record.status === 'running') {
        this._finishRecord(record, 'failed', err.message);
        task.lastStatus = 'failed';
        task.lastError = err.message;
        if (this.botChannel) this.bots.activity.taskResult(task.botId || DEFAULT_BOT, task, record);
        this._write();
        this._notifyTask(task, translate('自动化「{0}」没能启动', [task.name]), err.message,
          this.botChannel ? `cobot:${task.botId || DEFAULT_BOT}` : threadId);
      }
      throw err;
    } finally {
      if (!controller || !controller.signal.aborted) this.starting.delete(task.id);
    }
  }

  _onNotification(method, params) {
    if (!params || !this.running.has(params.threadId)) return;
    const task = this.tasks.find((t) => t.id === this.running.get(params.threadId));
    const record = task?.runs?.[0];
    if (method === 'item/started' || method === 'item/completed') {
      if (record && this._trackWorkers(record, params.item)) this._write();
      return;
    }
    if (method !== 'turn/completed') return;
    this.running.delete(params.threadId);
    if (task) {
      this.starting.delete(task.id);
      this.taskControllers.delete(task.id);
    }
    this._markAutomation(params.threadId);
    if (!task) return;
    const status = params.turn && params.turn.status;
    task.lastStatus = status === 'completed' ? 'completed' : 'failed';
    task.lastError = status === 'completed' ? null : ((params.turn?.error && params.turn.error.message) || translate('运行中断'));
    if (record) this._finishRecord(record, task.lastStatus, task.lastError);
    this._supersedeReviews(task);
    if (this.botChannel) this.bots.activity.taskResult(task.botId || DEFAULT_BOT, task, record);
    this._write();
    this._notifyTask(task,
      translate(task.lastStatus === 'completed' ? '自动化「{0}」已完成' : '自动化「{0}」未完成', [task.name]),
      task.lastStatus === 'completed' ? translate(record?.review === 'pending' ? '草稿待确认，点击查看' : '点击查看结果') : task.lastError,
      this.botChannel ? `cobot:${task.botId || DEFAULT_BOT}` : params.threadId
    );
  }

  _finishRecord(record, status, error, now = Date.now()) {
    Object.assign(record, { status, error, finishedAt: now });
    if (record.review === 'requested') record.review = status === 'completed' ? 'pending' : null;
    for (const worker of record.workers) {
      if (worker.status === 'running') worker.status = 'unconfirmed';
    }
  }

  /**
   * Only the newest finished draft is waiting for the user. Older unconfirmed drafts
   * of the same task are outdated by it; leaving them pending kept a task that
   * had long since finished again stuck on "to confirm" forever.
   */
  _supersedeReviews(task) {
    let changed = false;
    let kept = false;
    for (const run of task.runs || []) {
      if (run.review !== 'pending') continue;
      if (!kept) { kept = true; continue; }
      run.review = 'superseded';
      changed = true;
    }
    return changed;
  }

  _trackWorkers(record, item) {
    if (!item) return false;
    const states = { pendingInit: 'running', running: 'running', completed: 'completed', errored: 'failed', interrupted: 'interrupted', shutdown: 'interrupted', notFound: 'unconfirmed' };
    const activities = { started: 'running', completed: 'completed', interrupted: 'interrupted' };
    let changed = false;
    const update = (id, status) => {
      if (typeof id !== 'string' || !id || !status) return;
      const worker = record.workers.find((entry) => entry.id === id);
      if (worker && worker.status !== status && !(worker.status !== 'running' && status === 'running')) {
        worker.status = status;
        changed = true;
      } else if (!worker && record.workers.length < WORKER_LIMIT) {
        record.workers.push({ id, status });
        changed = true;
      }
    };
    if (item.type === 'collabAgentToolCall') {
      const agentStates = item.agentsStates || {};
      for (const id of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
        update(id, states[agentStates[id]?.status] || (item.tool === 'spawnAgent' && item.status !== 'failed' ? 'running' : null));
      }
    } else if (item.type === 'subAgentActivity') {
      update(item.agentThreadId, activities[item.kind]);
    }
    return changed;
  }
}

function validEvent(value) {
  return typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._:/-]{0,79}$/u.test(value);
}

module.exports = { Automations, computeNext, validEvent };

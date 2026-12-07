'use strict';

/*
 * What CoCode offers a DeepSeek Harness plugin's back-end, as capabilities.
 *
 * DSH plugins ask their host for services by name (`inject = ['tools', …]`,
 * `ctx.get('llm')`, `ctx.systemPrompt.section(…)`). Each capability below is a
 * group of those service names that CoCode implements (or will implement)
 * together, with the words the user sees for it. The same table drives:
 *
 *   - the install-time compatibility report (plugin-compat.cjs),
 *   - which services the sandboxed runner exposes (runner.mjs gets `services`),
 *   - which accesses the runner reports as "wanted but missing",
 *   - the generic call protocol: runner → {t:'call', id, cap, method, args},
 *     answered with {t:'result', id, ok, value | error} by the handler a
 *     capability registers here.
 *
 * `ready: true` means the runner already provides the services. Adding a DSH
 * service is one entry here plus its handler; the protocol does not change.
 */

const CAPABILITIES = [
  // `connection.requestRejection(req)`: DSH's trust check for web routes. Here the
  // only client is CoCode's own plugin page, so nothing is rejected.
  { id: 'web', label: '网页路由', services: ['webServer', 'connection'], ready: true },
  { id: 'settings', label: '插件设置', services: ['settings'], ready: true },
  { id: 'logger', label: '日志', services: ['logger'], ready: true },
  { id: 'timer', label: '定时器', services: ['timer'], ready: true },
  // DSH plugins inject `sessions` to receive `session/event`; list / get answer
  // from that stream. `sessions.create(…)` is the session capability below
  // (plugin-compat counts it there; the runner forwards it as a call).
  { id: 'events', label: '会话事件（只读）', services: ['sessions'], ready: true },
  { id: 'tools', label: '给智能体添加工具', services: ['tools'], modules: ['@deepseek-ai/dsh-tools'], ready: true },
  // section / context are rendered once, when a conversation starts (codex and
  // Claude engines); the Gemini engine does not take per-conversation instructions yet.
  { id: 'prompt', label: '写入系统提示词（人设、记忆）', services: ['systemPrompt'], ready: true },
  { id: 'promptModule', label: 'DSH 提示词模板模块', services: [], modules: ['@deepseek-ai/dsh-system-prompt'] },
  // Billed to the user's account / API key through the same gateway as the
  // agent, metered per plugin with a daily limit (plugin-llm.cjs).
  { id: 'llm', label: '自己调用模型', services: ['llm', 'agentDefaultModel'], ready: true },
  // Read-only view of conversations as DSH agents: list / get, per-agent prompt
  // sections and events, titles. Text only with the "read the conversation" grant.
  { id: 'agents', label: '查看会话（只读）', services: ['agents', 'sessionTitle'], ready: true },
  // Inside the plugin's own folder only, limited per hour (plugin-sessions.cjs).
  { id: 'session', label: '自己开会话、发消息', services: ['sessionController', 'workspaceRegistry', 'workspaceController'], ready: true },
  // Reading half only: stat / list / open('read'); writing a log is DSH's own runtime.
  { id: 'persistence', label: '读取会话记录（只读）', services: ['sessionPersistence'], ready: true },
  {
    id: 'dshRuntime',
    label: 'DSH 自身的会话存储与 agent 运行时',
    services: [],
    modules: ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-scope']
  },
  // Per plugin, encrypted with the OS keychain, in the app's folder (plugin-credentials.cjs).
  { id: 'credentials', label: '保存账号凭据', services: ['credentials'], ready: true },
  // The question card in the conversation, or a dialog (plugin-questions.cjs).
  { id: 'questions', label: '在会话里向你提问（选项卡）', services: ['userQuestions'], ready: true },
  // One preset, CoCode's own agent; serviceFor reads the agent's own services.
  { id: 'presets', label: '智能体预设', services: ['agentPresets'], ready: true },
  // `/name input` in the composer, outside the conversation (plugin-bridge.cjs).
  { id: 'slashCommands', label: '斜杠命令', services: ['commands'], ready: true },
  // Images a plugin saves, in its own folder; usable in llm messages (QQ photos, screenshots).
  { id: 'attachments', label: '图片附件', services: ['attachments'], ready: true },
  // Text files inside the plugin's own data folder (dsh-companion's memories).
  // Deliberately not the user's workspace: the sandbox lets a plug-in write only there.
  { id: 'files', label: '读写插件自己的数据文件（文本）', services: ['fs'], ready: true },
  // Passing a workspace path to the agent as a reference; dsh-wechat uses it.
  { id: 'fileReferences', label: '引用工作区文件', services: ['fileReferences'] },
  // The read-only folds DSH publishes per session: the model a conversation is
  // using and its title (dsh-fish / dsh-aurabot ask before sending an image).
  { id: 'projections', label: '读取会话的模型与标题', services: ['sessionProjections'], ready: true },
  { id: 'commands', label: '后台任务与技能目录', services: ['jobs', 'skills', 'sessionSkillCatalog', 'sessionReferenceResolver'] },
  // The Typert RPC surface IM plugins call to drive conversations
  // (plugin-gateway.cjs): session/*, workspace/*, permissionPresets, commands.
  { id: 'gateway', label: 'IM 插件驱动会话（会话网关）', services: ['typertGateway'], ready: true },
  { id: 'speech', label: '语音识别', services: ['speechToText'] }
];

/**
 * Defaults for what one plugin may spend (agreed 2026-11-05): model tokens per
 * day for its own llm calls, and conversation turns per hour it may start (C3).
 * The user can change the token limit per plugin in Settings.
 */
const LIMITS = { dailyTokens: 200000, hourlyTurns: 6 };

/** Needs that are not a DSH service. */
const REQUIREMENTS = {
  // Per plugin, granted in Settings; the sandbox allows all hosts or none.
  network: { label: '联网', ready: true },
  node22: { label: 'Node 22 运行时（node:sqlite 等）', ready: true }
};

const BY_SERVICE = new Map();
for (const cap of CAPABILITIES) for (const s of cap.services) BY_SERVICE.set(s, cap);

const BY_MODULE = new Map();
for (const cap of CAPABILITIES) for (const m of cap.modules || []) BY_MODULE.set(m, cap);

/** Service names the runner provides now. */
function readyServices() {
  return CAPABILITIES.filter((c) => c.ready).flatMap((c) => c.services);
}

/** Every DSH service name CoCode knows about, provided or not. */
function knownServices() {
  return [...BY_SERVICE.keys()];
}

const capabilityOf = (service) => BY_SERVICE.get(service) || null;
// `@deepseek-ai/dsh-session/fork` belongs to the package `@deepseek-ai/dsh-session`.
const capabilityOfModule = (mod) => BY_MODULE.get(mod) || BY_MODULE.get(String(mod).split('/').slice(0, 2).join('/')) || null;
const isReady = (service) => Boolean(capabilityOf(service) && capabilityOf(service).ready);

/**
 * Service names → what the user reads, one line per capability:
 * ['给智能体添加工具', '其他 DSH 服务（foo）'].
 */
function describe(services) {
  const caps = [];
  const other = [];
  for (const s of services || []) {
    const cap = capabilityOf(s) || capabilityOfModule(s);
    if (cap) { if (!caps.includes(cap)) caps.push(cap); } else if (!other.includes(s)) other.push(s);
  }
  const out = caps.map((c) => c.label);
  if (other.length) out.push(`其他 DSH 服务（${other.join('、')}）`);
  return out;
}

// ---- call protocol ------------------------------------------------------------

const handlers = new Map(); // capability id -> (ctx, method, args) => value | Promise

/**
 * Give a capability its main-process side. `fn(ctx, method, args)` receives
 * `{ dir, meta }` of the calling plugin. Returns an unregister function.
 */
function register(id, fn) {
  if (!CAPABILITIES.some((c) => c.id === id)) throw new Error(`unknown capability ${id}`);
  handlers.set(id, fn);
  return () => { if (handlers.get(id) === fn) handlers.delete(id); };
}

/** One `{t:'call'}` from a runner → the `{t:'result'}` to send back. */
async function call(ctx, msg) {
  const id = msg && msg.id;
  const capId = String((msg && msg.cap) || '');
  const fn = handlers.get(capId);
  if (!fn) {
    const cap = CAPABILITIES.find((c) => c.id === capId);
    return { t: 'result', id, ok: false, error: { code: 'ENOCAP', message: cap ? `CoCode 还没有提供「${cap.label}」` : `未知的能力：${capId}` } };
  }
  try {
    const value = await fn(ctx, String(msg.method || ''), Array.isArray(msg.args) ? msg.args : []);
    return { t: 'result', id, ok: true, value: value === undefined ? null : value };
  } catch (err) {
    return { t: 'result', id, ok: false, error: { code: (err && err.code) || 'EFAIL', message: String((err && err.message) || err).slice(0, 500) } };
  }
}

module.exports = { CAPABILITIES, REQUIREMENTS, LIMITS, readyServices, knownServices, capabilityOf, capabilityOfModule, isReady, describe, register, call };

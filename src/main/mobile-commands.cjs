'use strict';

const path = require('path');
const projects = require('./projects.cjs');
const { loadSettings } = require('./settings.cjs');
const { SHAPES, COLORS } = require('../shared/cobot-avatar.js');
const { buildInputs } = require('./mobile-attachments.cjs');
const { withoutCompactionSummary } = require('./cobot-context.cjs');
const handoff = require('../renderer/handoff.js');
const { createMobileFiles, fileCommands, projectFileLink } = require('./mobile-files.cjs');
const { threadConfig } = require('./context-windows.cjs');

const MAX_TEXT = 20000;
const RECEIPT_TTL = 3 * 60_000;
const MESSAGE_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// The phone never gets more than the normal sandbox: a chat message must not be
// a path to full access on the desktop.
const SAFE_POLICY = { approvalPolicy: 'on-request', sandbox: 'workspace-write' };

/**
 * turn/start permissions for a phone message. A thread opened on the desktop
 * with full access keeps that policy for desktop turns only; the phone is
 * clamped to workspace-write (or stays read-only when the desktop is).
 */
function phoneTurnPolicy(settings = {}) {
  const networkAccess = settings.allowNetwork !== false;
  if (settings.permissionMode === 'readOnly') {
    return { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess } };
  }
  return {
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  };
}

function reasoningText(item) {
  const parts = [];
  for (const list of [item.summary, item.content]) {
    for (const part of Array.isArray(list) ? list : []) {
      const text = typeof part === 'string' ? part : part && part.text;
      if (text) parts.push(String(text));
    }
  }
  return parts.length ? parts.join('\n\n') : String(item.text || '');
}

function compactThread(t) {
  return {
    id: t.id,
    name: t.name || t.preview || '新对话',
    preview: t.preview || '',
    cwd: t.cwd || '',
    model: t.model || '',
    updatedAt: t.updatedAt || 0,
    status: (typeof t.status === 'string' ? t.status : t.status?.type) || '',
    engine: t.engine || 'general'
  };
}

const TOOL_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch']);
const visibleUserText = (text) => text.replace(handoff.BLOCK_RE, '')
  .replace(/<(auto_continue|annotations|workdir_note)>[\s\S]*?<\/\1>\s*/g, '').trimStart();
const isUnmaterialized = (error) => /rollout\b.*\bis empty\b|thread (?:is not yet materialized|has no rollout)|no rollout (?:path|found)/i.test(error?.message || '');

/** Only the parts a phone can render: text, tool name and status. */
function compactItem(item) {
  if (!item || !['userMessage', 'agentMessage', 'reasoning'].includes(item.type) && !TOOL_TYPES.has(item.type)) return null;
  const out = { id: item.id, type: item.type, status: item.status || '' };
  if (item.type === 'userMessage') {
    out.text = visibleUserText((Array.isArray(item.content) ? item.content : [])
      .filter((c) => c && c.type === 'text')
      .map((c) => c.text || '')
      .join('\n')).slice(0, MAX_TEXT);
  } else if (item.type === 'agentMessage') {
    out.text = String(item.text || '').slice(0, MAX_TEXT);
  } else if (item.type === 'reasoning') {
    out.text = reasoningText(item).slice(0, MAX_TEXT);
  } else if (item.type === 'commandExecution') {
    out.command = String(item.command || '').slice(0, 2000);
    out.exitCode = item.exitCode;
    out.output = String(item.aggregatedOutput || '').slice(-8000);
  } else if (item.type === 'fileChange') {
    out.files = Array.isArray(item.changes) ? item.changes.map((c) => c.path).filter(Boolean).slice(0, 20) : [];
  } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall' || item.type === 'webSearch') {
    out.text = String(item.tool || item.query || '').slice(0, 300);
  }
  return out;
}

/** Every folder the phone is allowed to start a conversation in. */
function allowedRoots() {
  const roots = [];
  for (const p of projects.listProjects()) {
    if (p.path) roots.push(path.resolve(p.path));
    for (const f of p.folders || []) roots.push(path.resolve(f));
  }
  return roots;
}

function isAllowedCwd(dir, roots) {
  if (!dir) return false;
  const target = path.resolve(dir);
  const list = Array.isArray(roots) ? roots : allowedRoots();
  return list.some((root) => target === root || target.startsWith(path.resolve(root) + path.sep));
}

/**
 * The command vocabulary shared by the LAN bridge and the account relay.
 * Both transports parse the same payloads, so a phone switches between them
 * without a second implementation.
 */
function createCommandRunner({ routeRpc, roots, bots, onWatch, onThread, listModels, readLive, cursor, source, suggestTitle,
  projectsFor = projects.listProjects, settingsFor = loadSettings, filePreview, onUploaded }) {
  const checkCwd = (dir) => isAllowedCwd(dir, typeof roots === 'function' ? roots() : roots);
  const fresh = new Map();
  // Both transports share this runner. Only short-lived turn identifiers
  // survive a missing response, never the message, path or attachment data.
  const receipts = new Map();
  let catalog;
  let fetching;
  async function models(sync = false) {
    if (!listModels) return [];
    if (!sync && catalog && Date.now() - catalog.at < 120_000) return catalog.models;
    fetching ??= Promise.resolve().then(() => listModels(sync)).then((items) => {
      catalog = { models: items, at: Date.now() };
      return items;
    }).finally(() => { fetching = null; });
    return fetching;
  }
  const startParams = (cwd, model, settings) => ({
    cwd, model, ...SAFE_POLICY,
    ...(settings.permissionMode === 'readOnly' ? { sandbox: 'read-only' } : {}),
    config: threadConfig(settings, model)
  });
  const files = createMobileFiles({ projects: projectsFor, settings: settingsFor, preview: filePreview, onUploaded });
  const activeTurn = (turn) => ['inProgress', 'running'].includes(turn?.status);
  const position = () => ({ eventCursor: cursor?.(), eventSource: source?.() });
  const loadPage = (threadId, limit) => routeRpc('thread/turns/list', {
    threadId, limit, sortDirection: 'desc', itemsView: 'full'
  });
  function remember(res, model) {
    const thread = compactThread({ ...res.thread, model: res.model || res.thread.model || model });
    if (fresh.size >= 64) fresh.delete(fresh.keys().next().value);
    fresh.set(thread.id, { thread, at: Date.now(), firstTurn: !res.thread.name });
    onThread?.(thread);
    return thread;
  }
  async function nameFirstTurn(threadId, text, model) {
    const { title } = await suggestTitle({ text: text.slice(0, 4000), model });
    if (!title?.trim() || settingsFor().autoTitle === false) return;
    // Read the raw name. compactThread also uses the first line as a preview.
    const { thread } = await routeRpc('thread/read', { threadId, includeTurns: false });
    if (!thread || thread.id !== threadId || thread.name || thread.archived) return;
    await routeRpc('thread/name/set', { threadId, name: title.trim() });
    const cached = fresh.get(threadId);
    if (cached) cached.thread.name = title.trim();
  }
  async function selection(p, settings) {
    const model = typeof p.model === 'string' && p.model ? p.model : '';
    const effort = typeof p.effort === 'string' && p.effort ? p.effort : '';
    if (!model && !effort) return {};
    const id = model || settings.model;
    const entry = (await models()).find((m) => m.id === id);
    if (!entry) throw new Error('这个模型不在桌面端的可用列表里，请刷新模型目录');
    if (effort && !entry.efforts?.includes(effort)) throw new Error('这个模型不支持所选的思考等级');
    return { model: id, ...(effort ? { effort } : {}) };
  }
  async function execute(type, payload, client) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const settings = settingsFor();
    const model = settings.model || null;
    if (['file_stat', 'file_preview', 'file_download'].includes(type) && typeof p.reference === 'string') {
      const id = String(p.threadId || '');
      if (!id || bots?.ownsThread?.(id)) throw new Error('这个会话不支持桌面文件预览');
      const meta = fresh.get(id)?.thread || (await routeRpc('thread/read', { threadId: id, includeTurns: false })).thread;
      const target = projectFileLink(p.reference, meta?.cwd, projectsFor());
      return files(type, { ...target, offset: p.offset, version: p.version, page: p.page, chunk: p.chunk }, client);
    }
    if (fileCommands.has(type)) return files(type, p, client);

    switch (type) {
      case 'bot_list': {
        if (!bots) throw new Error('此桌面端未启用 CoBot');
        return {
          bots: bots.list().map(({ id, name, avatar, look, busy, cwd, approvalMode }) => ({
            id, name, avatar, look, busy, configured: Boolean(cwd), canSend: approvalMode !== 'authorized',
            silhouette: SHAPES[look.shape], palette: COLORS[look.color],
          })),
          groups: bots.activity.groups(),
        };
      }
      case 'bot_history': {
        if (!bots) throw new Error('此桌面端未启用 CoBot');
        const history = await bots.history(String(p.id || ''));
        const messages = history.messages.flatMap(({ id, role, text, at }) => {
          if (role !== 'user' && role !== 'assistant') return [];
          const visible = role === 'assistant' ? withoutCompactionSummary(text) : visibleUserText(String(text || ''));
          return visible ? [{ id, role, at, text: visible.slice(0, MAX_TEXT) }] : [];
        });
        const pending = (history.pending || []).map(({ id, title, action }) => ({ id, title: title || action }));
        return { busy: history.busy, messages: messages.slice(-50), pending };
      }
      case 'bot_send': {
        if (!bots) throw new Error('此桌面端未启用 CoBot');
        const id = String(p.id || '');
        if (bots.get(id).approvalMode === 'authorized') throw new Error('已授权操作的 Bot 仅可在桌面端发送消息');
        const threadId = await bots.send(id, String(p.text || '').slice(0, MAX_TEXT));
        onWatch?.(threadId);
        return { threadId };
      }
      case 'bot_group': {
        if (!bots) throw new Error('此桌面端未启用 CoBot');
        const group = bots.activity.group(String(p.id || ''));
        return { id: group.id, name: group.name, messages: group.messages.slice(-50) };
      }
      case 'bot_group_post': {
        if (!bots) throw new Error('此桌面端未启用 CoBot');
        bots.postGroup(bots.activity.group(String(p.id || '')), null, String(p.text || '').slice(0, 8000));
        return { ok: true };
      }
      case 'ping':
        return { pong: true, at: Date.now() };
      case 'list_models': {
        if (!listModels) throw new Error('此桌面端未提供模型目录');
        return { models: await models(true), defaultModel: model, defaultEffort: settings.reasoningEffort };
      }
      case 'list_projects':
        return {
          projects: projectsFor().map((x) => ({
            id: x.id,
            name: x.name,
            path: x.path,
            folders: x.folders,
            exists: x.exists
          }))
        };
      case 'list_threads': {
        const cwd = typeof p.cwd === 'string' ? p.cwd : '';
        if (cwd && !checkCwd(cwd)) throw new Error('这个目录不在已登记的项目里');
        const res = await routeRpc('thread/list', {
          limit: 50,
          sortKey: 'updated_at',
          modelProviders: [],
          ...(cwd ? { cwd } : {})
        });
        const threads = (res.data || []).filter((thread) => !bots?.ownsThread?.(thread.id)).map(compactThread);
        for (const thread of threads) onThread?.(thread);
        return { threads };
      }
      case 'read_thread': {
        const threadId = String(p.threadId || '');
        if (!threadId) throw new Error('缺少会话 ID');
        if (bots?.ownsThread?.(threadId)) throw new Error('这是 Bot 的会话，请在 Bot 页查看');
        onWatch?.(threadId);
        let meta, page;
        const cached = fresh.get(threadId);
        try {
          // Reading history must never resume/reconfigure a running desktop session.
          meta = await routeRpc('thread/read', { threadId, includeTurns: false });
          page = await loadPage(threadId, Math.min(Math.max(Number(p.limit) || 20, 1), 60));
        } catch (err) {
          const live = readLive?.(threadId);
          if (isUnmaterialized(err) && (live || cached && Date.now() - cached.at < 120_000)) {
            if (!live && !cursor) return { thread: cached.thread, turns: [], pendingHistory: true };
            return { thread: cached?.thread || compactThread({ id: threadId }), turns: live ? [live] : [],
              pendingHistory: true, liveTurnId: activeTurn(live) ? live.id : '', ...position() };
          }
          if (isUnmaterialized(err)) throw new Error('这段会话的历史暂未写入，请稍后重试');
          throw err;
        }
        const turns = (page.data || []).slice().reverse().map((t) => ({
          id: t.id,
          status: t.status || '',
          startedAt: t.startedAt || 0,
          completedAt: t.completedAt || 0,
          items: (t.items || []).map(compactItem).filter(Boolean)
        }));
        const live = readLive?.(threadId);
        const useLive = live && !turns.some((turn) => turn.id === live.id && !activeTurn(turn));
        if (useLive) {
          const previous = turns.findIndex((turn) => turn.id === live.id);
          if (previous >= 0) {
            const extra = new Set(live.items.map((item) => item.id));
            turns[previous] = { ...turns[previous], ...live, items: [...turns[previous].items.filter((item) => !extra.has(item.id)), ...live.items] };
          } else turns.push(live);
        }
        return {
          thread: compactThread({ ...meta.thread, model: meta.thread?.model || meta.model || cached?.thread.model }),
          turns,
          liveTurnId: useLive && activeTurn(live) ? live.id : (!readLive && activeTurn(turns.at(-1)) ? turns.at(-1).id : ''),
          ...position()
        };
      }
      case 'new_thread': {
        const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : undefined;
        if (cwd && !checkCwd(cwd)) throw new Error('这个目录不在已登记的项目里');
        const chosen = await selection(p, settings);
        const res = await routeRpc('thread/start', startParams(cwd, chosen.model || model, settings));
        return { threadId: res.thread.id, thread: remember(res, chosen.model || model) };
      }
      case 'send_message': {
        const text = String(p.text || '').slice(0, MAX_TEXT);
        let threadId = String(p.threadId || '');
        const originId = threadId;
        let cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : undefined;
        if (!threadId && !cwd) throw new Error('新建对话需要先选一个项目');
        if (!threadId && !checkCwd(cwd)) throw new Error('这个目录不在已登记的项目里');
        // Bot conversations go through bot_send, which enforces the Bot's own
        // rules (an authorized-mode Bot only takes messages on the desktop).
        if (threadId && bots && typeof bots.ownsThread === 'function' && bots.ownsThread(threadId)) {
          throw new Error('这是 Bot 的会话，请在 Bot 页发送消息');
        }
        const chosen = await selection(p, settings);
        let input = await buildInputs(text, p.attachments);
        let context;
        let direction;
        if (threadId && chosen.model) {
          const cached = fresh.get(threadId);
          const meta = await routeRpc('thread/read', { threadId, includeTurns: false }).catch((err) => {
            if (cached && Date.now() - cached.at < 120_000 && isUnmaterialized(err)) return { thread: cached.thread };
            throw err;
          });
          direction = handoff.needsHandoff(meta.thread, chosen.model, settings.claudeNative);
          if (direction) {
            cwd = meta.thread?.cwd;
            if (!checkCwd(cwd)) throw new Error('切换引擎需要在已登记的项目目录里继续');
            const page = await loadPage(threadId, 20);
            context = handoff.digest({ turns: (page.data || []).slice().reverse() }, (text) => ({ text: visibleUserText(text) }));
            threadId = '';
          }
        }
        let thread;
        if (!threadId) {
          const res = await routeRpc('thread/start', {
            ...startParams(cwd, chosen.model || model, settings),
            ...(handoff.forcesGeneral(direction) ? { cocodeEngine: 'general' } : {})
          });
          thread = remember(res, chosen.model || model);
          threadId = res.thread.id;
          if (context) input = handoff.withContext(input, context);
        }
        // Register before turn/start so the first deltas reach the phone.
        onWatch?.(threadId);
        const params = {
          threadId,
          input,
          ...(!originId && model ? { model } : {}),
          ...(!originId && !chosen.effort && settings.reasoningEffort ? { effort: settings.reasoningEffort } : {}),
          ...chosen,
          summary: 'auto',
          ...phoneTurnPolicy(settings)
        };
        let result;
        try {
          result = await routeRpc('turn/start', params);
        } catch (err) {
          // Resume only after the engine explicitly says the thread is not loaded.
          // A timeout or any failure after accepting a turn must never resend it.
          const message = String(err?.message || '');
          const hit = /(?:^|:\s)thread not (?:found|loaded)(?::\s*([^\s]+))?$/i.exec(message);
          const missing = /^(?:thread is not loaded\b|no active thread\b)/i.test(message)
            || Boolean(hit && (!hit[1] || hit[1] === threadId));
          if (thread || !missing) throw err;
          const meta = await routeRpc('thread/read', { threadId, includeTurns: false });
          const pinned = meta.thread?.model || meta.model || null;
          await routeRpc('thread/resume', { threadId, excludeTurns: true, model: pinned, config: threadConfig(settings, pinned) });
          result = await routeRpc('turn/start', params);
        }
        const cached = fresh.get(threadId);
        if (chosen.model && cached) cached.thread.model = chosen.model;
        if (cached?.firstTurn) {
          cached.firstTurn = false;
          if (suggestTitle && !direction && settings.autoTitle !== false && text.trim().length >= 2) {
            // The command response and the actual reply never wait for naming.
            void nameFirstTurn(threadId, text.trim(), chosen.model || cached.thread.model || model).catch(() => {});
          }
        }
        return { threadId, thread, turnId: result.turn?.id, status: result.turn?.status, created: Boolean(thread), handedOff: Boolean(direction) };
      }
      case 'interrupt_turn': {
        const threadId = String(p.threadId || '');
        const turnId = String(p.turnId || '');
        if (!threadId || !turnId) throw new Error('缺少会话或回合 ID');
        await routeRpc('turn/interrupt', { threadId, turnId });
        return { ok: true };
      }
      case 'set_thread_name': {
        const threadId = String(p.threadId || '');
        const name = String(p.name || '').slice(0, 120);
        if (!threadId || !name.trim()) throw new Error('缺少会话 ID 或名称');
        await routeRpc('thread/name/set', { threadId, name: name.trim() });
        return { ok: true };
      }
      default:
        throw new Error(`不支持的命令：${type}`);
    }
  }
  return async function run(type, payload, client = '') {
    const id = payload?.clientMessageId;
    if ((type !== 'send_message' && type !== 'ping') || typeof id !== 'string' || !MESSAGE_ID.test(id)) {
      return execute(type, payload, client);
    }
    const now = Date.now();
    for (const [key, entry] of receipts) {
      if (entry.expires <= now) receipts.delete(key);
    }
    const previous = receipts.get(id);
    if (type === 'ping') return { pong: true, at: now, receipt: previous?.result || null, pending: Boolean(previous && !previous.result) };
    if (previous) return previous.result || previous.pending;
    if (receipts.size >= 128) {
      const settled = [...receipts].find(([, row]) => row.result);
      if (!settled) throw new Error('正在处理的消息太多，请稍后再试');
      receipts.delete(settled[0]);
    }
    const entry = { expires: now + RECEIPT_TTL };
    receipts.set(id, entry);
    try {
      entry.pending = execute(type, payload, client);
      const result = await entry.pending;
      const { threadId, turnId, status, created, handedOff } = result;
      entry.result = { threadId, turnId, status, created, handedOff };
      entry.expires = Date.now() + RECEIPT_TTL;
      return result;
    } catch (error) {
      if (receipts.get(id) === entry) receipts.delete(id);
      throw error;
    } finally {
      delete entry.pending;
    }
  };
}

module.exports = {
  createCommandRunner,
  compactThread,
  compactItem,
  isAllowedCwd,
  allowedRoots,
  phoneTurnPolicy,
  SAFE_POLICY
};

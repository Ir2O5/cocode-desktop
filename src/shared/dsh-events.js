'use strict';

/*
 * codex app-server notifications → DeepSeek Harness (DSH) `session/event` shape.
 *
 * DSH plugins (desktop pets, ambience themes) drive their state machines from
 * `session/event` with `{type, seq, time, data}`; CoCode already receives the
 * equivalent codex notifications. This module is the one translation table, so
 * the renderer (pets now, plugin iframes later) and the main process (host-side
 * plugins later) see the same stream.
 *
 * Also exports createActivity(): the agent's overall state for a pet, reduced
 * from that stream (idle / thinking / working / waiting, plus short success and
 * error pulses), with the same priorities the DSH companion plugins use.
 *
 * Browser global: window.DshEvents. Node: module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DshEvents = api;
})(typeof self !== 'undefined' ? self : this, function () {
  /** codex item types that are tool calls, and the DSH tool name for each. */
  function toolName(item) {
    switch (item.type) {
      case 'commandExecution': return 'bash';
      case 'fileChange': return 'edit';
      case 'mcpToolCall': return `${item.server || 'mcp'}.${item.tool || 'tool'}`;
      case 'dynamicToolCall': return String(item.tool || 'tool');
      case 'collabAgentToolCall': return 'task';
      case 'webSearch': return 'web_search';
      case 'imageGeneration': return 'image_generation';
      case 'imageView': return 'read_image';
      default: return null;
    }
  }

  function toolArguments(item) {
    switch (item.type) {
      case 'commandExecution': return { command: item.command || '' };
      case 'fileChange': return { paths: (item.changes || []).map((c) => c && c.path).filter(Boolean) };
      case 'webSearch': return { query: item.query || '' };
      default: return item.arguments && typeof item.arguments === 'object' ? item.arguments : {};
    }
  }

  function toolError(item) {
    if (item.status === 'failed' || item.status === 'declined') {
      return { name: 'ToolError', code: item.status, reason: item.error ? String(item.error.message || item.error) : undefined };
    }
    if (item.type === 'commandExecution' && Number.isInteger(item.exitCode) && item.exitCode !== 0) {
      return { name: 'ExitCode', code: String(item.exitCode) };
    }
    return undefined;
  }

  /** codex turn status → DSH `turn/end` reason.kind */
  function endReason(turn) {
    const status = turn && turn.status;
    if (status === 'interrupted') return 'interrupted';
    if (status === 'failed' || (turn && turn.error)) return 'error';
    return 'completed';
  }

  const PLAN_STATUS = { pending: 'pending', inProgress: 'in_progress', completed: 'completed' };

  /**
   * A stateful translator: sequence numbers per session, and which items were
   * already announced (codex can send item/started and item/completed for the
   * same item, or only one of them).
   */
  function createTranslator(opts) {
    const now = (opts && opts.now) || (() => Date.now());
    const sessions = new Map(); // threadId -> { seq, header, announced:Set, turn }

    function session(id) {
      let s = sessions.get(id);
      if (!s) {
        s = { seq: 0, header: { id, origin: 'cocode', delegationDepth: 0, cwd: '', title: '' }, announced: new Set(), turn: null };
        sessions.set(id, s);
      }
      return s;
    }

    function ev(id, type, data) {
      const s = session(id);
      s.seq += 1;
      return { sessionId: id, header: s.header, event: { type, seq: s.seq, time: now(), data } };
    }

    /** One codex notification → zero or more DSH events. */
    function notification(method, params) {
      const p = params || {};
      const id = p.threadId || (p.thread && p.thread.id);
      if (!id) return [];
      const s = session(id);
      const turnId = p.turnId || (p.turn && p.turn.id) || s.turn;

      switch (method) {
        case 'thread/started': {
          const t = p.thread || {};
          s.header.delegationDepth = t.parentThreadId ? 1 : 0;
          s.header.cwd = t.cwd || '';
          s.header.title = t.name || t.preview || '';
          return [];
        }
        case 'thread/name/updated':
          if (p.threadName) s.header.title = p.threadName;
          return [];
        case 'thread/archived':
        case 'thread/deleted':
          sessions.delete(id);
          return [{ sessionId: id, disposed: true }];
        case 'turn/started':
          s.turn = turnId;
          s.announced.clear();
          return [ev(id, 'turn/start', { turn: turnId })];
        case 'turn/completed': {
          s.turn = null;
          s.announced.clear();
          return [ev(id, 'turn/end', { turn: turnId, reason: { kind: endReason(p.turn) } })];
        }
        case 'turn/plan/updated':
          return [ev(id, 'todo/write', {
            turn: turnId,
            todos: (p.plan || []).map((x) => ({ content: String(x.step || ''), status: PLAN_STATUS[x.status] || 'pending' }))
          })];
        case 'item/agentMessage/delta':
          return [ev(id, 'assistant/chunk', { turn: turnId, text: String(p.delta || '') })];
        case 'serverRequest/resolved':
          return resolved(p);
        case 'item/started':
        case 'item/completed':
          return item(id, s, turnId, method === 'item/completed', p.item || {});
        default:
          return [];
      }
    }

    function item(id, s, turnId, done, it) {
      const out = [];
      const key = it.id || '';
      const name = toolName(it);
      if (name) {
        if (!s.announced.has(`call:${key}`)) {
          s.announced.add(`call:${key}`);
          out.push(ev(id, 'tool/call', { turn: turnId, callId: key, name, arguments: toolArguments(it) }));
        }
        if (done && !s.announced.has(`result:${key}`)) {
          s.announced.add(`result:${key}`);
          const error = toolError(it);
          out.push(ev(id, 'tool/result', { turn: turnId, callId: key, name, ...(error ? { error } : {}) }));
        }
        return out;
      }
      switch (it.type) {
        case 'reasoning':
          if (!done && !s.announced.has(`step:${key}`)) {
            s.announced.add(`step:${key}`);
            out.push(ev(id, 'step/start', { turn: turnId, step: key }));
          }
          break;
        case 'agentMessage':
          if (done && !s.announced.has(`msg:${key}`)) {
            s.announced.add(`msg:${key}`);
            out.push(ev(id, 'assistant/message', { turn: turnId, text: String(it.text || '') }));
          }
          break;
        case 'userMessage':
          if (!s.announced.has(`user:${key}`)) {
            s.announced.add(`user:${key}`);
            // The text a plugin may read (plugin-host.cjs strips it unless the user allowed
            // that plugin to read the conversation); CoCode's own injected context is not part of it.
            const said = (it.content || []).filter((c) => c && c.type === 'text').map((c) => String(c.text || '')).join('\n')
              .replace(/<(plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g, '');
            out.push(ev(id, 'user/message', { turn: turnId, text: said }));
          }
          break;
        default:
          break;
      }
      return out;
    }

    /** A codex server request (approvals, questions) → `approval/asked`. */
    function request(method, params, requestId) {
      const p = params || {};
      if (!p.threadId || !/requestApproval$|requestUserInput$/.test(String(method))) return [];
      const kind = /UserInput$/.test(method) ? 'question' : 'approval';
      return [ev(p.threadId, 'approval/asked', { turn: p.turnId, callId: p.itemId, requestId: String(requestId), kind })];
    }

    /** `serverRequest/resolved` → `approval/decided`. */
    function resolved(params) {
      const p = params || {};
      if (!p.threadId) return [];
      return [ev(p.threadId, 'approval/decided', { requestId: String(p.requestId) })];
    }

    return { notification, request, resolved, header: (id) => session(id).header };
  }

  // ---------------------------------------------------------------------------
  // Activity: what a pet shows
  // ---------------------------------------------------------------------------

  // Higher wins when several conversations run at once (same order as the
  // dsh-dafeiyu companion reducer: someone waiting on you beats everything).
  const PRIORITY = { waiting: 60, error: 50, working: 30, thinking: 20, success: 10, idle: 0 };
  const SUCCESS_MS = 2200;
  const ERROR_MS = 4000;

  /**
   * @param {object} [opts]
   * @param {boolean} [opts.includeSubagents=false]
   */
  function createActivity(opts) {
    const includeSubagents = Boolean(opts && opts.includeSubagents);
    const sessions = new Map(); // id -> { running, tools:Set, asks:Set, pulse:{kind, until} }

    function get(id) {
      let s = sessions.get(id);
      if (!s) {
        s = { running: false, tools: new Set(), asks: new Set(), pulse: null, lastTool: '' };
        sessions.set(id, s);
      }
      return s;
    }

    /** Feed one translated record ({sessionId, header, event} or {disposed}). */
    function apply(rec) {
      if (!rec || !rec.sessionId) return;
      if (rec.disposed) {
        sessions.delete(rec.sessionId);
        return;
      }
      if (!includeSubagents && rec.header && rec.header.delegationDepth > 0) return;
      const s = get(rec.sessionId);
      const { type, data, time } = rec.event;
      const d = data || {};
      switch (type) {
        case 'turn/start':
          s.running = true;
          s.tools.clear();
          s.pulse = null;
          break;
        case 'turn/end':
          s.running = false;
          s.tools.clear();
          s.asks.clear();
          if (d.reason && d.reason.kind === 'error') s.pulse = { kind: 'error', until: time + ERROR_MS };
          else if (d.reason && d.reason.kind === 'completed') s.pulse = { kind: 'success', until: time + SUCCESS_MS };
          else s.pulse = null;
          break;
        case 'tool/call':
          s.tools.add(d.callId);
          s.lastTool = d.name || '';
          break;
        case 'tool/result':
          s.tools.delete(d.callId);
          break;
        case 'approval/asked':
          s.asks.add(d.requestId);
          break;
        case 'approval/decided':
          s.asks.delete(d.requestId);
          break;
        default:
          break;
      }
    }

    function stateOf(s, now) {
      if (s.asks.size) return 'waiting';
      if (s.pulse && s.pulse.until > now) return s.pulse.kind;
      if (s.running) return s.tools.size ? 'working' : 'thinking';
      return 'idle';
    }

    /** { state, running, tool } across every conversation, at time `now`. */
    function snapshot(now) {
      const t = now == null ? Date.now() : now;
      let best = 'idle';
      let running = 0;
      let tool = '';
      for (const s of sessions.values()) {
        const st = stateOf(s, t);
        if (s.running) running += 1;
        if (PRIORITY[st] > PRIORITY[best]) {
          best = st;
          tool = st === 'working' ? s.lastTool : '';
        }
      }
      return { state: best, running, tool };
    }

    /** When the current answer can next change without a new event (pulse expiry). */
    function nextChange(now) {
      let next = null;
      for (const s of sessions.values()) {
        if (s.pulse && s.pulse.until > now && (next === null || s.pulse.until < next)) next = s.pulse.until;
      }
      return next;
    }

    return { apply, snapshot, nextChange };
  }

  return { createTranslator, createActivity, toolName, PRIORITY };
});

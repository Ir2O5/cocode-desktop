'use strict';

const { randomUUID } = require('node:crypto');

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request'
]);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function mcpNeedsDesktop(params) {
  if (params._meta?.codex_approval_kind === 'mcp_tool_call') return false;
  if (params.mode != null && params.mode !== 'form') return true;
  const schema = params.requestedSchema;
  if (schema == null) return false;
  return schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object'
    || Array.isArray(schema.properties) || Object.keys(schema.properties).length > 0
    || (schema.required != null && (!Array.isArray(schema.required) || schema.required.length > 0));
}

function approvalView(id, method, params, extra = {}) {
  const p = params || {};
  const common = { id, method, threadId: extra.threadId || p.threadId || '', createdAt: Date.now() };
  if (method === 'item/commandExecution/requestApproval') {
    return {
      ...common,
      kind: 'command',
      title: p.reason || '是否允许运行此命令？',
      detail: [p.command ? `$ ${p.command}` : '', p.cwd ? `目录：${p.cwd}` : ''].filter(Boolean).join('\n'),
      command: String(p.command || ''),
      cwd: String(p.cwd || ''),
      actions: [
        { key: 'accept', label: '运行', style: 'primary' },
        { key: 'acceptForSession', label: '本会话内总是允许', style: 'default' },
        { key: 'decline', label: '拒绝', style: 'default' },
        { key: 'cancel', label: '拒绝并停止', style: 'danger' }
      ]
    };
  }
  if (method === 'item/fileChange/requestApproval') {
    return {
      ...common,
      kind: 'file',
      title: p.reason || '是否允许修改文件？',
      detail: p.grantRoot ? `申请写入目录：${p.grantRoot}` : '',
      grantRoot: String(p.grantRoot || ''),
      actions: [
        { key: 'accept', label: '允许修改', style: 'primary' },
        { key: 'acceptForSession', label: '本会话内总是允许', style: 'default' },
        { key: 'decline', label: '拒绝', style: 'default' },
        { key: 'cancel', label: '拒绝并停止', style: 'danger' }
      ]
    };
  }
  if (method === 'item/permissions/requestApproval') {
    return {
      ...common,
      kind: 'permissions',
      title: p.reason || '申请额外权限',
      detail: JSON.stringify(p.permissions || {}, null, 2),
      permissions: p.permissions || {},
      actions: [
        { key: 'accept', label: '仅本轮允许', style: 'primary' },
        { key: 'session', label: '本会话内允许', style: 'default' },
        { key: 'decline', label: '拒绝', style: 'danger' }
      ]
    };
  }
  // MCP elicitation: only the approval-shaped form can be answered from a phone.
  const meta = p._meta || {};
  const needsDesktop = mcpNeedsDesktop(p);
  return {
    ...common,
    kind: 'mcp',
    title: `${p.serverName || 'MCP'}：${p.message || '请求确认'}`,
    detail: needsDesktop ? '请在电脑端填写表单或打开链接。'
      : (meta.tool_params_display || []).map((x) => `${x.display_name || x.name} = ${typeof x.value === 'string' ? x.value : JSON.stringify(x.value)}`).join('\n'),
    actions: needsDesktop ? [
      { key: 'decline', label: '拒绝', style: 'default' },
      { key: 'cancel', label: '取消', style: 'danger' }
    ] : [
      { key: 'accept', label: '允许', style: 'primary' },
      { key: 'decline', label: '拒绝', style: 'danger' }
    ]
  };
}

/** Decision key → the exact result codex expects for this request method. */
function approvalResult(method, params, decision) {
  const p = params || {};
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    const allowed = new Set(['accept', 'acceptForSession', 'decline', 'cancel']);
    if (!allowed.has(decision)) throw new HttpError(400, 'bad_decision', '不支持的审批选项');
    return { decision };
  }
  if (method === 'item/permissions/requestApproval') {
    if (decision === 'accept') return { permissions: p.permissions || {}, scope: 'turn' };
    if (decision === 'session') return { permissions: p.permissions || {}, scope: 'session' };
    if (decision === 'decline') return { permissions: {}, scope: 'turn' };
    throw new HttpError(400, 'bad_decision', '不支持的审批选项');
  }
  if (method === 'mcpServer/elicitation/request') {
    if (decision === 'accept') {
      if (mcpNeedsDesktop(p)) throw new HttpError(400, 'not_approvable', '这种请求需要在电脑上回答');
      return { action: 'accept', content: {}, _meta: null };
    }
    if (decision === 'decline') return { action: 'decline', content: null, _meta: null };
    if (decision === 'cancel') return { action: 'cancel', content: null, _meta: null };
    throw new HttpError(400, 'bad_decision', '不支持的审批选项');
  }
  throw new HttpError(400, 'not_approvable', '这种请求需要在电脑上回答');
}



const APPROVAL_TTL = 30 * 60 * 1000;

/**
 * Pending approvals shared by both transports. A codex request id can be
 * answered once; whichever side (desktop or phone) answers first wins, and the
 * loser gets an explicit "already handled" instead of a dead request error.
 */
class ApprovalHub {
  constructor({ respondRequest, notify }) {
    this.respondRequest = respondRequest;
    this.notify = notify || (() => {});
    this.pending = new Map();
    this.resolved = new Map();
  }

  onServerRequest(id, method, params, extra = {}) {
    // codex sends numeric JSON-RPC ids while the phone and the desktop IPC send
    // strings, so every lookup uses the string key and the engine gets `raw` back.
    const key = String(id);
    // Ids are only unique per engine process (the Claude engine's are `acp:<mode>:<n>`
    // with n restarting at 1), so a new request must not inherit the "already
    // handled" record of an older one: the desktop's answer was dropped as a
    // duplicate and the agent waited forever. Question cards share the same id
    // space but are not approvals, so this has to run before the method check.
    this.resolved.delete(key);
    if (!APPROVAL_METHODS.has(method)) return false;
    const view = approvalView(key, method, params, extra);
    // Engine request numbers can be reissued after a restart. A delayed tap
    // from the phone must apply only to the card the user actually saw.
    view.requestKey = randomUUID();
    this.pending.set(key, { raw: id, view, method, params, at: Date.now() });
    this.notify('approval_request', view);
    this.sweep();
    return true;
  }

  sweep() {
    const now = Date.now();
    for (const [id, row] of this.pending) {
      if (now - row.at > APPROVAL_TTL) {
        this.pending.delete(id);
        this.resolved.set(id, { by: 'timeout', at: now });
      }
    }
    if (this.resolved.size > 200) {
      for (const key of [...this.resolved.keys()].slice(0, this.resolved.size - 100)) this.resolved.delete(key);
    }
  }

  list() {
    this.sweep();
    return [...this.pending.values()].map((x) => x.view);
  }

  /** True when another side already answered. A phone-side timeout is not an answer: the desktop card is still live. */
  isResolved(id) {
    const row = this.resolved.get(String(id));
    return Boolean(row) && row.by !== 'timeout';
  }

  markResolved(id, by) {
    if (id === undefined || id === null || id === '') return;
    const key = String(id);
    // Only requests this hub actually handed to a phone belong here; a desktop
    // answer to some other server request must not create a phantom record.
    if (!this.pending.has(key) && !this.resolved.has(key)) return;
    this.resolved.set(key, { by, at: Date.now() });
    if (this.pending.delete(key)) this.notify('approval_resolved', { id: key, by });
  }

  respond(id, decision, by, requestKey) {
    const key = String(id);
    this.sweep();
    const row = this.pending.get(key);
    if (!row) {
      if (this.resolved.has(key)) throw new HttpError(409, 'already_resolved', '这个请求已经在电脑上处理了');
      throw new HttpError(404, 'not_found', '这个审批已经过期');
    }
    if (requestKey !== undefined && requestKey !== row.view.requestKey) {
      throw new HttpError(409, 'approval_replaced', '审批内容已更新，请重新查看');
    }
    const result = approvalResult(row.method, row.params, decision);
    this.pending.delete(key);
    let delivered;
    try {
      delivered = this.respondRequest(row.raw, result, by);
    } catch (err) {
      this.notify('approval_resolved', { id: key, by: 'engine' });
      throw new HttpError(500, 'respond_failed', err.message);
    }
    if (delivered === false) {
      // The turn ended or the engine restarted: the agent no longer waits for it.
      this.resolved.set(key, { by: 'engine', at: Date.now() });
      this.notify('approval_resolved', { id: key, by: 'engine' });
      throw new HttpError(410, 'request_gone', '这个请求已失效，任务可能已经结束');
    }
    this.resolved.set(key, { by, at: Date.now() });
    this.notify('approval_resolved', { id: key, requestKey: row.view.requestKey, by, decision });
    return { ok: true, id: key, decision };
  }

  clear() {
    this.pending.clear();
    this.resolved.clear();
  }
}

module.exports = { APPROVAL_METHODS, approvalView, approvalResult, HttpError, ApprovalHub };

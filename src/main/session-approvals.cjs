'use strict';

const SESSION_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval'
]);

class SessionApprovals {
  constructor() {
    this.pending = new Map();
    this.allowed = new Map();
  }

  register(id, method, params) {
    this.forgetRequest(id);
    if (!SESSION_METHODS.has(method) || typeof params?.threadId !== 'string' || !params.threadId) return false;
    const grant = { threadId: params.threadId, method };
    this.pending.set(String(id), grant);
    return this.allowed.get(grant.threadId)?.has(method) === true;
  }

  take(id) {
    const request = this.pending.get(String(id));
    this.forgetRequest(id);
    return request;
  }

  remember(request, result, delivered) {
    if (!request || delivered !== true || result?.decision !== 'acceptForSession') return;
    const methods = this.allowed.get(request.threadId) || new Set();
    methods.add(request.method);
    this.allowed.set(request.threadId, methods);
  }

  forgetRequest(id) {
    this.pending.delete(String(id));
  }

  notification(method, params) {
    if (method === 'serverRequest/resolved') this.forgetRequest(params?.requestId);
    if (method === 'turn/completed' || method === 'thread/deleted') {
      for (const [id, request] of this.pending) {
        if (request.threadId === params?.threadId) this.pending.delete(id);
      }
    }
    if (method === 'thread/deleted') this.allowed.delete(params?.threadId);
  }
}

module.exports = { SessionApprovals };

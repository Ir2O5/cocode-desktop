'use strict';

const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const RECEIPT_HEADER = 'x-cocode-cost-receipt';
const SESSION_HEADER = 'x-cocode-cost-session';
const PARENT_HEADER = 'x-cocode-cost-parent';
const MAX_RECEIPTS = 1000;

class TurnCosts {
  constructor({ scope, lookup, publish, delays = [0, 500, 1500, 3000, 6000, 10000, 15000, 20000, 30000, 45000, 60000] }) {
    Object.assign(this, { scope, lookup, publish, delays });
    this.active = new Map();
  }

  start(engine, threadId, turnId, sessionId = threadId) {
    const scope = this.scope();
    if (scope && sessionId && turnId && !turnId.startsWith('compact-')) {
      this.active.set(`${engine}:${sessionId}`, { engine, threadId, turnId, scope, ids: new Set() });
    }
  }

  request(route, headers) {
    let turn;
    if (/^\/v1\/(?:chat\/completions|messages)$/.test(route)) {
      turn = this.active.get(`claude:${headers[SESSION_HEADER]}`) || this.active.get(`claude:${headers[PARENT_HEADER]}`);
    } else if (/^\/v1(?:beta|alpha)?\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(route)) {
      turn = this.active.get(`gemini:${headers[SESSION_HEADER]}`);
    } else if (route === '/v1/responses') {
      const thread = headers['thread_id'] || headers['thread-id'] || headers['session_id'];
      const parent = headers['x-codex-parent-thread-id'];
      turn = (parent && this.active.get(`codex:${parent}`)) || this.active.get(`codex:${thread}`);
      if (turn && turn.threadId === thread && headers['x-codex-turn-metadata']) {
        try {
          const { turn_id } = JSON.parse(headers['x-codex-turn-metadata']);
          if (turn_id && turn_id !== turn.turnId) return null;
        } catch (_) { return null; }
      }
    }
    if (!turn || turn.scope !== this.scope()) return null;
    const currentScope = this.scope;
    return {
      next() {
        if (turn.scope !== currentScope()) {
          turn.incomplete = true;
          return null;
        }
        if (turn.ids.size >= MAX_RECEIPTS) {
          turn.incomplete = true;
          return null;
        }
        const id = randomBytes(16).toString('hex');
        turn.ids.add(id);
        return id;
      },
      unauthorized(id) { turn.ids.delete(id); }
    };
  }

  async finish(engine, threadId, { id, status }, sessionId = threadId) {
    const key = `${engine}:${sessionId}`;
    const turn = this.active.get(key);
    if (!turn || turn.turnId !== id) return;
    this.active.delete(key);
    if (status !== 'completed' || (!turn.ids.size && !turn.incomplete) || turn.scope !== this.scope()) return;
    const result = { threadId, turnId: id, scope: turn.scope };
    if (!turn.incomplete) this.publish({ ...result, state: 'pending' });
    for (const ms of this.delays) {
      if (turn.incomplete || !turn.ids.size) break;
      if (ms) await delay(ms, undefined, { ref: false });
      if (turn.scope !== this.scope()) return;
      const ids = [...turn.ids];
      if (turn.incomplete || !ids.length) break;
      let cost;
      let partial = false;
      try {
        const settled = await this.lookup(turn.scope, ids);
        cost = settled?.cost;
        partial = Boolean(settled?.partial);
      } catch (err) {
        if ([400, 401, 403, 404, 405].includes(err.status)) break;
        continue;
      }
      if (turn.scope !== this.scope()) return;
      if (turn.incomplete) break;
      if (ids.length !== turn.ids.size || ids.some((x) => !turn.ids.has(x))) continue;
      if (Number.isFinite(cost) && cost >= 0) {
        this.publish({ ...result, cost, ...(partial ? { partial: true } : {}) });
        return;
      }
    }
    if (turn.scope === this.scope()) this.publish({ ...result, state: 'unavailable' });
  }

  notification(engine, method, params, sessionId) {
    if (!params?.threadId || !params.turn) return;
    if (method === 'turn/started') this.start(engine, params.threadId, params.turn.id, sessionId);
    if (method === 'turn/completed') return this.finish(engine, params.threadId, params.turn, sessionId);
  }
}

module.exports = { TurnCosts, RECEIPT_HEADER, SESSION_HEADER, PARENT_HEADER };

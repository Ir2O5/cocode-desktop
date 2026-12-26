'use strict';

const { EventEmitter } = require('events');
const { t } = require('./i18n.cjs');

/*
 * Silence watchdog for a running turn.
 *
 * A turn can die without ever emitting an error: the sampling request stalls
 * somewhere between the gateway and the provider, nothing is retried, and the
 * rollout simply stops. RetryGuard only counts `error(willRetry)` events, so a
 * turn that goes quiet is never stopped — the UI keeps showing it as running
 * until the user restarts the app.
 *
 * This guard watches for exactly that shape: a turn that is active but has
 * emitted no notification for `retry.stallTimeoutSec` seconds, with no tool
 * call left open, gets interrupted so the UI can show a clear failure.
 */

const STALL_CODE = 'E_TURN_STALLED';
const DEFAULT_SEC = 600;

// Item types that represent work in flight. While one is open the turn is
// legitimately silent (a long build emits nothing), so the watchdog stands down.
const TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  // Codex reports custom/MCP-backed tools as dynamicToolCall. It was missing
  // here, so a long-running dynamic tool looked like a silent turn and the
  // watchdog interrupted healthy work after ten minutes.
  'dynamicToolCall',
  'webSearch',
  'imageGeneration',
  'collabToolCall',
  // The current app-server reports sub-agent tool calls as collabAgentToolCall.
  // Its `wait` item stays inProgress while a child runs, so it counts as work.
  'collabAgentToolCall'
]);

class StallGuard extends EventEmitter {
  /** @param {{engine: object, getSettings: () => object}} opts */
  constructor({ engine, getSettings }) {
    super();
    this.engine = engine;
    this.getSettings = getSettings;
    this.turns = new Map(); // threadId -> { turnId, timer, open:Set<string>, lastAt }
    engine.on('notification', (method, params) => this._onNotification(method, params));
  }

  _timeoutSec() {
    const r = (this.getSettings() || {}).retry || {};
    const v = Number(r.stallTimeoutSec);
    return Number.isFinite(v) ? Math.min(3600, Math.max(120, Math.round(v))) : DEFAULT_SEC;
  }

  _clear(threadId) {
    const rec = this.turns.get(threadId);
    if (rec && rec.timer) clearTimeout(rec.timer);
    this.turns.delete(threadId);
  }

  clearAll() {
    for (const id of [...this.turns.keys()]) this._clear(id);
  }

  _arm(threadId, rec) {
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = setTimeout(() => this._check(threadId), this._timeoutSec() * 1000);
    if (rec.timer.unref) rec.timer.unref();
  }

  _onNotification(method, params) {
    if (!params || !params.threadId) return;
    const threadId = params.threadId;

    if (method === 'turn/completed') {
      this._clear(threadId);
      return;
    }
    if (method === 'turn/started') {
      this._clear(threadId);
      const rec = { turnId: (params.turn && params.turn.id) || null, timer: null, open: new Set(), lastAt: Date.now() };
      this.turns.set(threadId, rec);
      this._arm(threadId, rec);
      return;
    }

    const rec = this.turns.get(threadId);
    if (!rec) return;
    rec.lastAt = Date.now();
    const item = params.item || {};
    // app-server carries the id on `item` (item/started has no `itemId` field);
    // some older notifications put it on the params instead.
    const itemId = item.id || params.itemId;
    const type = item.type;
    if (method === 'item/started' && itemId && TOOL_ITEM_TYPES.has(type)) rec.open.add(itemId);
    if (method === 'item/completed' && itemId) rec.open.delete(itemId);
    this._arm(threadId, rec);
  }

  _check(threadId) {
    const rec = this.turns.get(threadId);
    if (!rec) return;
    // The engine dropped the turn (restart, user stop) — nothing to interrupt.
    const active = this.engine.activeTurns && this.engine.activeTurns.get(threadId);
    if (!active) {
      this._clear(threadId);
      return;
    }
    // The engine reuses a thread id across turns. A timer armed for an older
    // turn must never interrupt the one that just started.
    if (rec.turnId && active !== rec.turnId) {
      this._clear(threadId);
      return;
    }
    // A stale or early timer is not evidence of silence; re-arm it instead.
    const silentMs = Date.now() - rec.lastAt;
    if (silentMs + 1000 < this._timeoutSec() * 1000) {
      this._arm(threadId, rec);
      return;
    }
    if (rec.open.size) {
      // A tool is still running; keep waiting but re-check later.
      this._arm(threadId, rec);
      return;
    }
    const silentSec = Math.round(silentMs / 1000);
    this._clear(threadId);
    this._stop(threadId, rec.turnId || active, silentSec);
  }

  async _stop(threadId, turnId, silentSec) {
    const minutes = Math.max(1, Math.round(silentSec / 60));
    this.emit('stalled', {
      threadId,
      turnId,
      code: STALL_CODE,
      silentSec,
      message: `${t('{0} 分钟未回复已自动终止', [minutes])}（${STALL_CODE}）`
    });
    try {
      await this.engine.request('turn/interrupt', { threadId, turnId }, 15000);
    } catch (err) {
      console.error('[stall-guard] interrupt failed:', err.message);
    }
    // A wedged turn may ignore the first interrupt; ask once more.
    const again = setTimeout(() => {
      const active = this.engine.activeTurns && this.engine.activeTurns.get(threadId);
      if (active) this.engine.request('turn/interrupt', { threadId, turnId }, 15000).catch(() => {});
    }, 5000);
    if (again.unref) again.unref();
  }

  static get code() {
    return STALL_CODE;
  }
}

module.exports = { StallGuard, STALL_CODE };

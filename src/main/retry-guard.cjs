'use strict';

const { EventEmitter } = require('events');
const { t } = require('./i18n.cjs');

/*
 * Disconnect retries are decided inside the codex engine: it keeps retrying a
 * dropped stream, and with a slow provider that can mean minutes of "Reconnecting"
 * before the user sees anything. This guard watches those retry events and stops
 * the turn as soon as the configured budget is used up, so the app can show a
 * clear error (and a notification) instead of spinning forever.
 *
 * The budget is per reconnect episode: attempts and the wall clock both restart
 * as soon as the engine streams an item again. Only a retry that never recovers
 * spends the budget.
 */

const ERROR_CODE = 'E_RETRY_EXHAUSTED';

// A retry budget belongs to one reconnect, not to the whole turn. The moment the
// engine emits an item again the stream is alive, so the episode is over and the
// budget is refunded. Without this a single 200ms blip in the first minute kills
// a healthy turn ten minutes later: the deadline was armed once at the first
// retry and never disarmed, so `elapsed >= totalTimeoutSec` was guaranteed to
// come true on any turn that outlived it (observed 2026-10-25 23:33 on
// a routed model — one dropped stream at 23:23, ten minutes of
// successful tool calls, then "重试超时（600 秒）" and an interrupt).
const RECOVERED_METHODS = new Set([
  'item/started',
  'item/updated',
  'item/completed',
  'turn/diff/updated',
  'turn/plan/updated',
  'thread/tokenUsage/updated'
]);

// Streaming text is proof of life too. A retried request that starts producing
// reasoning or answer tokens has recovered, even if codex never re-sent the
// `item/started` for the item it resumed. Leaving these out was the 2026-10-26
// 00:08 failure: five `willRetry` events inside 88 seconds exhausted the budget
// while the model was still streaming, so the guard interrupted a healthy turn
// and the user saw "连接中断，重试 5 次仍未恢复" over a reply that was arriving.
const LIVENESS_PREFIXES = ['item/agentMessage/delta', 'item/reasoning/', 'item/commandExecution/outputDelta'];

// A turn that emitted anything this recently is not dead, whatever the retry
// counter says. The counter is a budget for silence, not a death sentence.
const RECENT_PROGRESS_MS = 30000;

class RetryGuard extends EventEmitter {
  /** @param {{engine: object, getSettings: () => object}} opts */
  constructor({ engine, getSettings }) {
    super();
    this.engine = engine;
    this.getSettings = getSettings;
    this.turns = new Map(); // threadId -> { count, firstAt, turnId, lastError, stopped, timer }
    engine.on('notification', (method, params) => this._onNotification(method, params));
  }

  _config() {
    const r = (this.getSettings() || {}).retry || {};
    const maxAttempts = Number.isFinite(Number(r.maxAttempts)) ? Math.min(20, Math.max(1, Math.round(Number(r.maxAttempts)))) : 5;
    const totalTimeoutSec = Number.isFinite(Number(r.totalTimeoutSec)) ? Math.min(1800, Math.max(15, Math.round(Number(r.totalTimeoutSec)))) : 240;
    return { maxAttempts, totalTimeoutSec };
  }

  _clear(threadId) {
    const rec = this.turns.get(threadId);
    if (rec && rec.timer) clearTimeout(rec.timer);
    this.turns.delete(threadId);
  }

  _onNotification(method, params) {
    if (!params || !params.threadId) return;
    const threadId = params.threadId;
    if (method === 'turn/started' || method === 'turn/completed') {
      this._clear(threadId);
      return;
    }
    // Forward progress: the reconnect worked, so this episode is over. A later
    // drop starts a fresh budget instead of inheriting the first one's clock.
    if (RECOVERED_METHODS.has(method)) {
      if (this.turns.has(threadId)) {
        this._clear(threadId);
        this.emit('recovered', { threadId });
      }
      return;
    }
    // Streamed text is liveness, but it does not reset the attempt counter: a
    // provider that alternates a token and a disconnect would otherwise never
    // exhaust its budget. It does refresh the clock, so a turn that keeps
    // producing output is never declared dead.
    if (LIVENESS_PREFIXES.some((p) => method.startsWith(p))) {
      if (typeof params.delta !== 'string' || !params.delta.length) return;
      const live = this.turns.get(threadId);
      if (live) {
        live.lastProgressAt = Date.now();
        if (live.timer) clearTimeout(live.timer);
        live.timer = null;
        this._armDeadline(threadId, live);
      }
      return;
    }
    if (method !== 'error' || !params.willRetry) return;

    const cfg = this._config();
    // `lastProgressAt: 0` means "nothing has arrived yet": the attempt budget
    // applies from the first failure. Only a real streamed delta proves the turn
    // is alive and pushes it forward.
    const rec = this.turns.get(threadId) || { count: 0, firstAt: Date.now(), turnId: params.turnId, lastError: null, stopped: false, timer: null, lastProgressAt: 0 };
    if (rec.stopped) return;
    rec.count += 1;
    rec.lastRetryAt = Date.now();
    rec.turnId = params.turnId || rec.turnId;
    rec.lastError = (params.error && params.error.message) || rec.lastError;
    if (!rec.timer) {
      // A stalled attempt emits no further events, so the deadline is enforced by timer too.
      this._armDeadline(threadId, rec);
    }
    this.turns.set(threadId, rec);

    // A turn that is retrying against a gateway address that no longer exists will
    // never recover on its own; fix the address and restart the engine so the
    // user's next message goes through instead of spinning to E_RETRY_EXHAUSTED.
    if (rec.count === 1 && typeof this.engine.heal === 'function') {
      Promise.resolve(this.engine.heal({ restartIfFixed: true })).catch(() => {});
    }

    this.emit('retry', {
      threadId,
      turnId: rec.turnId,
      attempt: rec.count,
      maxAttempts: cfg.maxAttempts,
      message: rec.lastError || ''
    });

    this._check(threadId);
  }

  _check(threadId) {
    const rec = this.turns.get(threadId);
    if (!rec || rec.stopped) return;
    const cfg = this._config();
    // A resumed item may emit deltas without another item/started. Its first
    // retry can be hours old; only silence since the last output is a timeout.
    const elapsedSec = Math.floor((Date.now() - (rec.lastProgressAt || rec.firstAt)) / 1000);
    const alive = Boolean(rec.lastProgressAt) && Date.now() - rec.lastProgressAt < RECENT_PROGRESS_MS;
    // The attempt budget only means something while the stream is silent. A turn
    // that is still emitting tokens is working, so the counter waits; the hard
    // ceiling below keeps a provider that flips between a token and a disconnect
    // from retrying forever.
    //
    // Reaching the budget is not an instant death sentence either: the retry
    // events can arrive a moment before the tokens do, which is exactly how the
    // 00:08 turn died. The last attempt gets a grace window to prove itself, and
    // only silence through that window stops the turn.
    const overBudget = rec.count >= cfg.maxAttempts;
    const graceLeft = RECENT_PROGRESS_MS - (Date.now() - (rec.lastRetryAt || rec.firstAt));
    const tooMany = overBudget && !alive && graceLeft <= 0;
    const runaway = rec.count >= cfg.maxAttempts * 4;
    const tooSlow = elapsedSec >= cfg.totalTimeoutSec;
    if (!tooMany && !tooSlow && !runaway) {
      // Over budget but not yet proven dead: look again when the grace lapses.
      if (overBudget) this._armDeadline(threadId, rec, Math.max(1000, graceLeft));
      return;
    }
    rec.stopped = true;
    this._stop(threadId, rec, { tooSlow: tooSlow && !alive, elapsedSec, maxAttempts: cfg.maxAttempts });
  }

  /** Arm (or re-arm) the deadline that calls _check after `delayMs`. */
  _armDeadline(threadId, rec, delayMs) {
    if (rec.timer) clearTimeout(rec.timer);
    const cfg = this._config();
    const ms = delayMs != null ? delayMs : cfg.totalTimeoutSec * 1000;
    rec.timer = setTimeout(() => this._check(threadId), ms);
    if (rec.timer.unref) rec.timer.unref();
  }

  async _stop(threadId, rec, { tooSlow, elapsedSec, maxAttempts }) {
    if (rec.timer) clearTimeout(rec.timer);
    const message = tooSlow
      ? t('重试超时（{0} 秒），已停止本次请求', [elapsedSec])
      : t('连接中断，重试 {0} 次仍未恢复，已停止本次请求', [rec.count]);
    this.emit('exhausted', {
      threadId,
      turnId: rec.turnId,
      code: ERROR_CODE,
      attempts: rec.count,
      elapsedSec,
      maxAttempts,
      message: `${message}（${ERROR_CODE}）`
    });
    if (!rec.turnId) return;
    try {
      await this.engine.request('turn/interrupt', { threadId, turnId: rec.turnId }, 15000);
    } catch (err) {
      console.error('[retry-guard] interrupt failed:', err.message);
    }
    // A turn that is sleeping between retries may miss the first interrupt; ask again.
    const again = setTimeout(() => {
      const active = this.engine.activeTurns && this.engine.activeTurns.get(threadId);
      if (active === rec.turnId && this.turns.get(threadId) === rec) {
        this.engine.request('turn/interrupt', { threadId, turnId: rec.turnId }, 15000).catch(() => {});
      }
    }, 5000);
    if (again.unref) again.unref();
  }

  /** A turn the guard stopped leaves no error of its own; the renderer uses this. */
  static get code() {
    return ERROR_CODE;
  }
}

module.exports = { RetryGuard, RETRY_ERROR_CODE: ERROR_CODE };

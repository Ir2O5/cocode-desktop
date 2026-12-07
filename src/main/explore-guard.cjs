'use strict';

const { EventEmitter } = require('events');
const { ToolBudget, PROFILES, LOOP_NUDGE_PROMPT, fromItem, stopError } = require('./tool-budget.cjs');

/*
 * Exploration budget for codex turns (GPT, DeepSeek, GLM, Qwen, Kimi).
 *
 * The Claude and Gemini engines own their turns and count tool calls
 * themselves. codex runs the turn loop inside app-server, so this guard watches
 * its notifications instead: every tool item that starts is fed to the shared
 * ToolBudget. A model that keeps reading and searching without producing
 * anything gets one steer (the same `turn/steer` a user's follow-up uses), then
 * the turn is interrupted with a `tool_loop` error that names the last calls.
 *
 * Not to be confused with account/loop-guard.cjs: that one runs in the gateway
 * and catches the *same failing call* repeated inside one request (Gemini over
 * the Responses API). This one counts a whole turn and catches drift: many
 * different reads and searches with no output.
 *
 * Events: 'notice' { threadId, message }, 'stopped' { threadId, turnId, code, message, additionalDetails? }
 */

class ExploreGuard extends EventEmitter {
  /** @param {{engine: object, limits?: object}} opts */
  constructor({ engine, limits = PROFILES.codex }) {
    super();
    this.engine = engine;
    this.limits = limits;
    this.turns = new Map(); // threadId -> { turnId, budget, stopped }
    engine.on('notification', (method, params) => this._onNotification(method, params));
  }

  _onNotification(method, params) {
    if (!params || !params.threadId) return;
    const threadId = params.threadId;
    if (method === 'turn/started') {
      this.turns.set(threadId, { turnId: (params.turn && params.turn.id) || null, budget: new ToolBudget(this.limits), stopped: false });
      return;
    }
    if (method === 'turn/completed') {
      this.turns.delete(threadId);
      return;
    }
    if (method !== 'item/started') return;
    const rec = this.turns.get(threadId);
    if (!rec || rec.stopped || (params.turnId && params.turnId !== rec.turnId)) return;
    const call = fromItem(params.item);
    if (!call) return;
    const verdict = rec.budget.note(call);
    if (verdict.action === 'steer') this._steer(threadId, rec, verdict);
    else if (verdict.action === 'stop') this._stop(threadId, rec, verdict);
  }

  _steer(threadId, rec, verdict) {
    this.emit('notice', {
      threadId, turnId: rec.turnId, kind: 'exploration',
      message: verdict.reason === 'repeat'
        ? '检测到本轮在重复读取同一处内容，已提醒模型停止重复并开始交付。'
        : `检测到本轮连续检索/读取 ${verdict.count} 次仍没有产出，已提醒模型停止搜索并开始交付。`
    });
    const params = {
      threadId,
      input: [{ type: 'text', text: LOOP_NUDGE_PROMPT(verdict.count), text_elements: [] }],
      ...(rec.turnId ? { expectedTurnId: rec.turnId } : {})
    };
    // The nudge is advisory: a turn that cannot be steered keeps running and
    // the stop below still bounds it.
    Promise.resolve()
      .then(() => this.engine.request('turn/steer', params, 15000))
      .catch((err) => console.warn('[explore-guard] nudge failed:', err && err.message));
  }

  _stop(threadId, rec, verdict) {
    rec.stopped = true;
    const turnId = rec.turnId || (this.engine.activeTurns && this.engine.activeTurns.get(threadId)) || null;
    this.emit('stopped', { threadId, turnId, ...stopError(verdict, rec.budget.recentCalls()) });
    const interrupt = () => this.engine.request('turn/interrupt', { threadId, turnId }, 15000);
    Promise.resolve().then(interrupt).catch((err) => console.error('[explore-guard] interrupt failed:', err && err.message));
    // A busy turn may ignore the first interrupt; ask once more (as StallGuard does).
    const again = setTimeout(() => {
      const active = this.engine.activeTurns && this.engine.activeTurns.get(threadId);
      if (active && active === turnId) interrupt().catch(() => {});
    }, 5000);
    if (again.unref) again.unref();
  }
}

module.exports = { ExploreGuard };

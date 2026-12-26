'use strict';

/*
 * Who may drive the screen right now.
 *
 * The renderer used to keep the choice per conversation while the relay only
 * read a process-wide mode file: the two disagreed for a moment, and a tool
 * call could land after its conversation had already turned screen control
 * off. This session is the single authority the main process writes and the
 * relay reads.
 *
 * Three things are deliberately separate:
 *   mode   — what the user granted for this conversation (off/window/takeover)
 *   state  — what the current task is doing (idle/running/yielded/stopped/…)
 *   revision — bumped on every grant, pause, stop or target change, so a late
 *              tool call can be told apart from one issued under this grant.
 */

const MODES = new Set(['off', 'window', 'takeover']);
const STATES = new Set(['idle', 'running', 'yielded', 'awaiting_confirmation', 'stopped', 'completed']);

// Owners that stand for a conversation the engine has not created yet: the
// composer's draft, and a takeover session nobody has spoken to so far.
const PENDING_OWNERS = new Set(['draft', 'takeover-draft']);

function normalizeMode(value) {
  return MODES.has(value) ? value : 'off';
}

function nowMs() {
  return Date.now();
}

class ScreenSession {
  constructor({ clock = nowMs } = {}) {
    this.clock = clock;
    this.mode = 'off';
    this.state = 'idle';
    this.revision = 0;
    this.engine = null;
    this.threadId = null;
    this.takeoverOwner = null; // threadId (or 'draft') that owns the single takeover
    this.turnId = null;
    this.target = null;
    this.reason = null;
    this.startedAt = 0;
    this.updatedAt = 0;
  }

  _bump(patch) {
    Object.assign(this, patch);
    this.revision += 1;
    this.updatedAt = this.clock();
    if (this.state === 'running' && !this.startedAt) this.startedAt = this.updatedAt;
    if (this.state !== 'running') this.startedAt = 0;
    return this.snapshot();
  }

  /**
   * Only one conversation may be in takeover at a time. A real thread may
   * adopt a takeover started before it existed; nothing else can steal it.
   */
  claimTakeover(threadId = null) {
    const owner = threadId || 'draft';
    if (this.takeoverOwner && this.takeoverOwner !== owner && !PENDING_OWNERS.has(this.takeoverOwner)) return false;
    this.takeoverOwner = owner;
    return true;
  }

  /** Takeover is running for a conversation other than this one. */
  heldByOther(threadId = null) {
    return Boolean(this.takeoverOwner) && this.takeoverOwner !== (threadId || 'draft');
  }

  releaseTakeover() {
    this.takeoverOwner = null;
  }

  /** The user granted screen control for this conversation. */
  grant({ mode, engine = null, threadId = null, turnId = null } = {}) {
    const next = normalizeMode(mode);
    if (next === 'takeover') {
      if (!this.claimTakeover(threadId)) return this.snapshot();
    } else {
      this.releaseTakeover();
    }
    return this._bump({
      mode: next,
      state: next === 'off' ? 'idle' : 'running',
      engine,
      threadId,
      turnId,
      target: null,
      reason: null
    });
  }

  /** A tool call started under this grant: record who and where it drives. */
  beginTurn({ engine = null, threadId = null, turnId = null, target = null } = {}) {
    if (this.mode === 'off') return null;
    const patch = { state: 'running', reason: null };
    if (engine !== null) patch.engine = engine;
    if (threadId !== null) patch.threadId = threadId;
    if (turnId !== null) patch.turnId = turnId;
    if (target !== null) patch.target = target;
    return this._bump(patch);
  }

  /** The user took over (physical input in the target window). */
  yield(reason = 'user_input') {
    if (this.mode === 'off' || this.state === 'stopped') return this.snapshot();
    // Window-level work runs beside the person; it has no live takeover that
    // their input could take back. Only a takeover yields.
    if (this.mode !== 'takeover') return this.snapshot();
    return this._bump({ state: 'yielded', reason });
  }

  /**
   * The agent may continue: after the user stopped touching the window, or
   * after an explicit stop the user chose to lift ("继续屏幕操作"). Only an
   * off grant refuses, because there is nothing to resume.
   */
  resume() {
    if (this.mode === 'off') return this.snapshot();
    return this._bump({ state: 'running', reason: null });
  }

  /** Explicit stop: the grant stays, the task does not. */
  stop(reason = 'stopped_by_user') {
    return this._bump({ state: 'stopped', reason, target: null });
  }

  /** The user withdrew screen control for this conversation. */
  revoke(reason = 'revoked') {
    this.releaseTakeover();
    return this._bump({ mode: 'off', state: 'idle', reason, target: null });
  }

  snapshot() {
    return {
      mode: this.mode,
      state: this.state,
      revision: this.revision,
      engine: this.engine,
      threadId: this.threadId,
      takeoverOwner: this.takeoverOwner,
      turnId: this.turnId,
      target: this.target,
      reason: this.reason,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt
    };
  }

  /**
   * Whether a category of tool may run now.
   *   read    — get_window_state / list_windows / verify_state …
   *   write   — click / type_text / paste / press_key …
   *   desktop — get_desktop_state and desktop-scope coordinates
   */
  allows(kind) {
    if (this.mode === 'off') return { allowed: false, reason: 'screen control is off for this conversation' };
    if (this.state === 'stopped') return { allowed: false, reason: 'the screen task was stopped' };
    if (kind === 'desktop' && this.mode !== 'takeover') {
      return { allowed: false, reason: 'desktop scope needs takeover' };
    }
    if (this.state === 'yielded' && this.mode === 'takeover' && kind !== 'read') {
      return { allowed: false, reason: 'the user took over; screen control is disconnected until they resume' };
    }
    return { allowed: true };
  }
}

module.exports = { ScreenSession, normalizeMode, MODES, STATES };

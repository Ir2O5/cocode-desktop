'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
process.env.CODEX_AGENT_HOME = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'retry-lifecycle-'));
const { RetryGuard } = require('../src/main/retry-guard.cjs');

(async () => {
  const realSet = global.setTimeout;
  const realClear = global.clearTimeout;
  try {
    for (const nextTurn of [null, 'new-turn', 'old-turn']) {
      const timers = [];
      global.setTimeout = (cb) => {
        const timer = { cb };
        timers.push(timer);
        return timer;
      };
      global.clearTimeout = () => {};
      const engine = new EventEmitter();
      engine.activeTurns = new Map([['thread', 'old-turn']]);
      const interrupts = [];
      engine.request = async (_method, params) => { interrupts.push(params.turnId); };
      const guard = new RetryGuard({ engine, getSettings: () => ({}) });
      const rec = { turnId: 'old-turn', count: 5, stopped: true };
      guard.turns.set('thread', rec);
      await guard._stop('thread', rec, { tooSlow: false, elapsedSec: 30, maxAttempts: 5 });
      assert.deepStrictEqual(interrupts, ['old-turn']);
      if (nextTurn) {
        engine.activeTurns.set('thread', nextTurn);
        if (nextTurn !== 'old-turn') {
          engine.emit('notification', 'turn/started', { threadId: 'thread', turn: { id: nextTurn } });
        }
      } else {
        engine.activeTurns.delete('thread');
        engine.emit('notification', 'turn/completed', { threadId: 'thread', turn: { id: 'old-turn' } });
      }
      assert.strictEqual(timers.length, 1);
      timers[0].cb();
      assert.deepStrictEqual(interrupts, nextTurn === 'old-turn' ? ['old-turn', 'old-turn'] : ['old-turn'],
        'a delayed retry interrupt belongs only to the original still-active turn');
    }
    console.log('3 passed: delayed interrupts cannot target a completed or replacement turn');
  } finally {
    global.setTimeout = realSet;
    global.clearTimeout = realClear;
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

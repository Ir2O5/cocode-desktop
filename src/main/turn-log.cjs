'use strict';

const eventLog = require('./event-log.cjs');

/*
 * Turn start/finish trail for engines that do not write their own events.
 *
 * Two lines per turn, with ids, engine name, status and duration only: no
 * message text, tool arguments or token counts. The event log itself is capped
 * at 4 MB/day and 7 days, so this stays a few MB even on a heavy machine.
 */
function observeTurns(engineName, provider, record = eventLog.log) {
  const startedAt = new Map();
  const onNotification = (method, params) => {
    const threadId = params && params.threadId;
    if (!threadId) return;
    if (method === 'turn/started') {
      startedAt.set(threadId, Date.now());
      record('turn', 'start', { thread: threadId, engine: engineName, turn: params.turn && params.turn.id });
    } else if (method === 'turn/completed') {
      const started = startedAt.get(threadId);
      startedAt.delete(threadId);
      const turn = params.turn || {};
      const err = turn.error;
      record('turn', 'finish', {
        thread: threadId,
        engine: engineName,
        turn: turn.id,
        status: turn.status || 'completed',
        ...(started ? { durationMs: Date.now() - started } : {}),
        ...(err ? { error: typeof err === 'string' ? err : (err.code || err.message) } : {})
      });
    }
  };
  provider.on('notification', onNotification);
  return () => provider.off('notification', onNotification);
}

module.exports = { observeTurns };

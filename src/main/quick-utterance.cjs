'use strict';

/*
 * One spoken utterance maps to at most one screen shortcut.
 *
 * The renderer sends the same utterance id with its live-preview attempt and
 * with the final transcript; both can arrive at the same moment, and a
 * changing preview can also propose a second phrase. Calls carrying the same
 * id are serialised here: the first one that actually acts (handled: true)
 * owns the utterance and every later call just receives that reply marked
 * `deduped: true`. Attempts that did not act (no grant, no window, stopped)
 * leave the utterance open so the final transcript may still try.
 */
function createUtteranceGate(execute, { max = 32 } = {}) {
  const entries = new Map();

  function trim(keep) {
    while (entries.size > max) {
      const oldest = entries.keys().next().value;
      if (oldest === keep) break;
      entries.delete(oldest);
    }
  }

  async function run(id, cmd) {
    if (!id) return execute(cmd);
    let entry = entries.get(id);
    if (!entry) {
      entry = { tail: Promise.resolve(), result: null };
      entries.set(id, entry);
      trim(id);
    }
    const turn = entry.tail.catch(() => {}).then(async () => {
      if (entry.result) return { ...entry.result, deduped: true };
      const res = await execute(cmd);
      if (res && res.handled) entry.result = res;
      return res;
    });
    entry.tail = turn;
    return turn;
  }

  return { run, size: () => entries.size };
}

module.exports = { createUtteranceGate };

'use strict';

/**
 * Refresh the live model list around user turns without slowing down sending.
 *
 * Sub-agent choices are built from a local catalog: Codex reads it once at
 * process start (list_agent_models / spawn_agent overrides), and the Claude
 * and Gemini engines read the offered list when they build their agent config.
 * The provider's list can change at any time, across the account server, its
 * gateway fallback and a user's own OpenAI-compatible API (all reached through
 * AuthService).
 *
 * - `prefetch()` runs right after `turn/start` is accepted, in parallel with
 *   the model's reply. It only fetches the list; it never restarts an engine,
 *   so it cannot interrupt the turn in progress.
 * - `refresh()` runs when a turn finishes (idle) and at the next turn
 *   boundary. A fresh, synced list returns immediately. A fresh unsynced list
 *   is synced without a network request. A stale list is fetched again,
 *   waiting at most `timeoutMs` (2.5s by default); a slower endpoint keeps
 *   running in the background and the message goes out with the catalog
 *   already on disk.
 */
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_FRESH_MS = 60_000;
const DEFAULT_COOLDOWN_MS = 5_000;

function createModelRefresher({
  auth,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  freshMs = DEFAULT_FRESH_MS,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  log = console.warn,
  now = Date.now
}) {
  let inflight = null;
  let syncing = null;
  let last = null; // { at, models, synced, epoch }: epoch is the provider it came from
  let lastFailureAt = 0;

  const fresh = () => Boolean(last && last.epoch === auth.modelsEpoch && now() - last.at < freshMs);
  const cooling = () => lastFailureAt > 0 && now() - lastFailureAt < cooldownMs;

  const fetchOnce = () => {
    const epoch = auth.modelsEpoch;
    if (inflight && inflight.epoch === epoch) return inflight.promise;
    const entry = { epoch };
    entry.promise = Promise.resolve()
      .then(() => auth.fetchModels({ maxAgeMs: freshMs }))
      .then((models) => {
        if (Array.isArray(models) && models.length) last = { at: now(), models, synced: false, epoch: auth.modelsEpoch };
        return models;
      })
      .catch((err) => {
        lastFailureAt = now();
        log(`[models] refresh failed: ${err && err.message ? err.message : err}`);
        return null;
      })
      .finally(() => { if (inflight === entry) inflight = null; });
    inflight = entry;
    return entry.promise;
  };

  const sync = (models) => {
    if (syncing && syncing.models === models) return syncing.promise;
    const entry = { models };
    entry.promise = Promise.resolve()
      .then(() => auth.syncModels(models))
      .then(() => {
        if (last && last.models === models) last.synced = true;
        return models;
      })
      .catch((err) => {
        log(`[models] catalog sync failed: ${err && err.message ? err.message : err}`);
        return null;
      })
      .finally(() => { if (syncing === entry) syncing = null; });
    syncing = entry;
    return entry.promise;
  };

  const timeoutAfter = (ms) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    if (timer.unref) timer.unref();
  });

  /**
   * Fetch while the model is replying; never syncs or restarts an engine.
   * All conversations share `last` and the in-flight request, so a busy
   * multi-chat session still makes at most one request per fresh window.
   */
  const prefetch = () => {
    if (inflight || fresh() || cooling()) return;
    fetchOnce();
  };

  /** Prepare the catalog before sending a turn. Returns null when it had to give up waiting. */
  const refresh = async () => {
    if (fresh()) {
      if (!last.synced) await sync(last.models);
      return last.models;
    }
    if (cooling()) return null;
    const work = fetchOnce();
    const models = timeoutMs > 0 ? await Promise.race([work, timeoutAfter(timeoutMs)]) : await work;
    if (!models) return null; // the fetch continues in the background for the next turn
    return sync(models);
  };

  return { refresh, prefetch };
}

module.exports = { createModelRefresher, DEFAULT_TIMEOUT_MS, DEFAULT_FRESH_MS, DEFAULT_COOLDOWN_MS };

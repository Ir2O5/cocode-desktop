'use strict';

const TASK_RPCS = new Set(['turn/start', 'review/start', 'thread/compact/start']);

function hasActiveWork({ engine, claude, gemini, automations, backgroundShells }) {
  if (engine?.activeTurns?.size || claude?.state?.size || gemini?.state?.size) return true;
  if (automations?.tasks?.some((task) => task.lastStatus === 'running')) return true;
  if (automations?.bots?.active?.size || automations?.bots?.backgroundWork?.size) return true;
  return Boolean(backgroundShells?.list().some((job) => job.status === 'running'));
}

function createSleepBlocker({ blocker, type, active, onError }) {
  let id = null;
  let disposed = false;

  function sync() {
    try {
      if (!disposed && active()) {
        if (id === null || !blocker.isStarted(id)) id = blocker.start(type);
      } else if (id !== null) {
        blocker.stop(id);
        id = null;
      }
    } catch (err) {
      onError?.(err);
    }
  }

  function dispose() {
    disposed = true;
    sync();
  }

  return { sync, dispose };
}

function createRequestPower({ blocker, enabled, active, onError }) {
  let pending = 0;
  let disposed = false;
  const sleep = createSleepBlocker({
    blocker, type: 'prevent-display-sleep', active: () => enabled() && (pending > 0 || active()), onError
  });

  return {
    sync: sleep.sync,
    begin(method) {
      if (disposed || !TASK_RPCS.has(method)) return null;
      pending++;
      sleep.sync();
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        pending--;
        sleep.sync();
      };
    },
    dispose() {
      disposed = true;
      sleep.dispose();
    }
  };
}

function createRemotePower({ blocker, supported, enabled, online, isOnBatteryPower, onError }) {
  return createSleepBlocker({
    blocker,
    type: 'prevent-app-suspension',
    active: () => supported && enabled() && online() && isOnBatteryPower() === false,
    onError
  });
}

module.exports = { createRequestPower, createRemotePower, hasActiveWork };

'use strict';

/** Fail closed: unknown idle state must not cause an unattended restart. */
function isUpdateIdle({ powerMonitor, engine, claude, gemini, automations, backgroundShells,
  pluginLlm, pluginQuestions, nativeTools, renderQueue, pluginInstaller, requests = 0,
  lastActivityAt = 0, quitting = false }) {
  if (quitting || requests) return false;
  try {
    const idleMs = 10 * 60 * 1000;
    if (lastActivityAt) {
      if (Date.now() - lastActivityAt < idleMs) return false;
    } else if (powerMonitor && powerMonitor.getSystemIdleTime() < idleMs / 1000) {
      return false;
    }
    if (engine?.activeTurns?.size || engine?.client?.pending?.size || engine?.starting || engine?.requestsInFlight) return false;
    for (const native of [claude, gemini]) {
      if (native?.state?.size || native?.requests?.size || native?.starting?.size || native?.loading?.size) return false;
      if (native?.conns && [...native.conns.values()].some((c) => c.busy > 0)) return false;
    }
    if (automations?.tasks?.some((task) => task.lastStatus === 'running')) return false;
    if (backgroundShells?.hasRunning?.() ?? backgroundShells?.list().some((job) => job.status === 'running')) return false;
    if (pluginLlm?.inflight && [...pluginLlm.inflight.values()].some((n) => n > 0)) return false;
    if (pluginQuestions?.pending?.size || nativeTools?.installing?.size || nativeTools?.ensuring?.size) return false;
    return !renderQueue?.busy && !pluginInstaller?.busy;
  } catch (_) { return false; }
}

module.exports = { isUpdateIdle };

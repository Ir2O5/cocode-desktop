'use strict';

const RETRY_DELAY_MS = 300;
const STABLE_MS = 10000;
const MAX_RETRIES = 3;

/** Keep recovery tied to this BrowserWindow, not whichever window is current later. */
function installWindowRecovery(win, { file, isQuitting, report, onLoaded, onExhausted, now = Date.now, defer = setTimeout }) {
  let failed = false;
  let attempts = 0;
  let queued = false;
  let loadedAt = null;
  let generation = 0;
  const usable = () => !isQuitting() && !win.isDestroyed() && !win.webContents.isDestroyed();

  function schedule() {
    if (!usable() || queued || attempts >= MAX_RETRIES) return;
    queued = true;
    defer(() => {
      queued = false;
      if (!usable() || !failed) return;
      attempts++;
      report('retry', { attempt: attempts });
      void load();
    }, RETRY_DELAY_MS);
  }

  function fail() {
    if (loadedAt !== null && now() - loadedAt >= STABLE_MS) attempts = 0;
    loadedAt = null;
    failed = true;
    if (attempts >= MAX_RETRIES) onExhausted?.();
    else schedule();
  }

  async function load() {
    const current = ++generation;
    failed = false;
    try {
      await win.loadFile(file);
      if (generation !== current || !usable()) return;
      failed = false;
      loadedAt = now();
      if (attempts) report('recovered', { attempt: attempts });
      onLoaded?.();
    } catch (err) {
      if (generation !== current || !usable()) return;
      report('load-failed', { errno: Number.isInteger(err?.errno) ? err.errno : null });
      fail();
    }
  }

  win.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (!usable()) return;
    generation++; // The interrupted load may still resolve/reject after this event.
    report('renderer-gone', { reason, exitCode });
    fail();
  });

  return {
    load,
    reopen() {
      if (!usable() || !failed || attempts < MAX_RETRIES || queued) return;
      // A new explicit open is allowed to try again, even after auto recovery stopped.
      attempts = 0;
      schedule();
    }
  };
}

module.exports = { installWindowRecovery };

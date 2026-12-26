'use strict';

/**
 * The system-wide key that starts and ends takeover. One accelerator at a time;
 * another program may already own it, so the result says whether it took.
 */
function createTakeoverHotkey({ globalShortcut, onPress }) {
  let current = '';
  function release() {
    if (!current) return;
    try { globalShortcut.unregister(current); } catch (_) {}
    current = '';
  }
  return {
    apply({ enabled = true, accelerator = '' } = {}) {
      const next = enabled ? String(accelerator || '') : '';
      if (next !== current) {
        release();
        if (next) {
          try { if (globalShortcut.register(next, onPress)) current = next; } catch (_) {}
        }
      }
      return { accelerator: next, active: Boolean(next) && current === next };
    },
    release
  };
}

module.exports = { createTakeoverHotkey };

'use strict';

/*
 * CSS viewport of an in-app browser guest, independent of the size it is shown at.
 *
 * The page is laid out at `viewWidth × viewHeight` and drawn at `width × height`
 * through the `scale` of Emulation.setDeviceMetricsOverride. Shrinking the
 * device scale factor instead looks identical but leaves the user's pointer
 * unscaled: in a 400px panel a click at page x=1000 arrived at x=312. With
 * `scale` Chromium maps real pointer input itself, and only CDP Input.* events,
 * which are addressed in frame coordinates, have to be converted (toInput).
 *
 * Metrics are per target, unlike webContents.setZoomFactor, which is shared by
 * every tab of the same origin.
 */

const MIN_VIEW = 200;
const MAX_VIEW = 8000;

const clampSize = (value, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.max(MIN_VIEW, Math.min(MAX_VIEW, n)) : fallback;
};

function metricsFor({ viewWidth, viewHeight, scale }) {
  return {
    width: viewWidth,
    height: viewHeight,
    deviceScaleFactor: 0,
    scale,
    mobile: false,
    screenWidth: viewWidth,
    screenHeight: viewHeight
  };
}

class GuestViewports {
  constructor() {
    this.records = new Map(); // guest id -> { viewWidth, viewHeight, scale, cropped }
    this.queues = new Map(); // guest id -> tail of the work that must not interleave
  }

  get(guestId) {
    return this.records.get(guestId) || null;
  }

  /** Frame coordinates for a point in the page's CSS viewport. */
  toInput(guestId, x, y) {
    const scale = this.records.get(guestId)?.scale || 1;
    return { x: x * scale, y: y * scale };
  }

  /**
   * Run `work` alone for this guest. A resize between measuring an element and
   * pressing on it would send the click to where the element used to be.
   */
  exclusive(guestId, work) {
    const run = (this.queues.get(guestId) || Promise.resolve()).then(work);
    const tail = run.catch(() => {});
    this.queues.set(guestId, tail);
    tail.then(() => { if (this.queues.get(guestId) === tail) this.queues.delete(guestId); });
    return run;
  }

  async attach(guest) {
    try {
      const dbg = guest.debugger;
      if (!dbg) return null;
      if (!dbg.isAttached()) {
        dbg.attach('1.3');
        // Chromium drops the override with the session that set it.
        const record = this.records.get(guest.id);
        if (record) await dbg.sendCommand('Emulation.setDeviceMetricsOverride', metricsFor(record));
      }
      return dbg;
    } catch (_) {
      return null;
    }
  }

  /**
   * @param {object} payload width/height: frame size; viewWidth/viewHeight: page
   *   size; natural: the page simply uses its frame; cropped: part of the frame
   *   is scrolled out of sight.
   */
  apply(guest, payload) {
    const p = payload || {};
    return this.exclusive(guest.id, async () => {
      if (p.natural || p.mobile) {
        if (!this.records.has(guest.id)) return true;
        const dbg = await this.attach(guest);
        if (!dbg) return false;
        await dbg.sendCommand('Emulation.clearDeviceMetricsOverride');
        this.records.delete(guest.id);
        return true;
      }
      const width = Math.max(1, Number(p.width) || 1280);
      const height = Math.max(1, Number(p.height) || 800);
      const viewWidth = p.fixed ? 1280 : clampSize(p.viewWidth, 1280);
      const viewHeight = p.fixed ? 800 : clampSize(p.viewHeight, 800);
      // Explicit frames are rounded by frameFor, which uses the width as
      // its scale reference. Older callers only supply the available box.
      const scale = p.viewHeight ? width / viewWidth : Math.min(width / viewWidth, height / viewHeight);
      const record = {
        viewWidth, viewHeight, fixed: Boolean(p.fixed), cropped: Boolean(p.cropped),
        scale: Math.max(1 / viewWidth, Math.min(8, scale))
      };
      const dbg = await this.attach(guest);
      if (!dbg) return false;
      await dbg.sendCommand('Emulation.setDeviceMetricsOverride', metricsFor(record));
      if (!this.records.has(guest.id) && typeof guest.once === 'function') {
        guest.once('destroyed', () => this.records.delete(guest.id));
      }
      this.records.set(guest.id, record);
      return true;
    }).catch(() => false);
  }
}

module.exports = { GuestViewports, metricsFor };

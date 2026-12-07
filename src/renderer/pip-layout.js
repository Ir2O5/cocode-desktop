'use strict';

/*
 * Where the picture-in-picture sits.
 *
 * It is a small square tied to one corner of the conversation area, a fixed
 * distance from the edges, and it steps out of the way of anything that would be
 * covered (the composer, the conversation rail, the "back to latest" button): it
 * tries the free spots around each obstacle and takes the one that costs least —
 * overlap counts most, then how far it moved from its corner.
 *
 * Pure functions, no DOM: the same file runs in the page and in the tests.
 */
(function (root) {
  const SIZE = 250;
  const MARGIN = 24;
  const GAP = 12;
  const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
  const MAX_STEPS = 6;

  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

  /** Keep a rectangle of the same size inside the host, MARGIN from its edges. */
  function inside(r, host) {
    return rect(
      clamp(r.left, host.left + MARGIN, host.right - r.width - MARGIN),
      clamp(r.top, host.top + MARGIN, host.bottom - r.height - MARGIN),
      r.width, r.height
    );
  }

  function overlap(a, b) {
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return w <= 0 || h <= 0 ? 0 : w * h;
  }

  /** The square in its own corner of the host. */
  function cornerRect(corner, host, size = SIZE) {
    const left = corner.endsWith('left') ? host.left + MARGIN : host.right - size - MARGIN;
    const top = corner.startsWith('top') ? host.top + MARGIN : host.bottom - size - MARGIN;
    return inside(rect(left, top, size, size), host);
  }

  /** Free spots next to an obstacle, best first for the corner we started from. */
  function around(corner, r, o) {
    const below = rect(r.left, o.bottom, r.width, r.height);
    const above = rect(r.left, o.top - r.height, r.width, r.height);
    const right = rect(o.right, r.top, r.width, r.height);
    const left = rect(o.left - r.width, r.top, r.width, r.height);
    const order = corner.startsWith('top') ? [below, left, right, above] : [above, left, right, below];
    return order.map((rc, priority) => ({ rc, priority }));
  }

  /**
   * @param {{left:number,top:number,right:number,bottom:number}} host   the conversation area
   * @param {Array<{left:number,top:number,right:number,bottom:number}>} obstacles  things not to cover
   * @param {string} corner  one of CORNERS
   * @returns {{left:number,top:number,width:number,height:number}}
   */
  function place(host, obstacles, corner = 'top-right', size = SIZE) {
    const c = CORNERS.includes(corner) ? corner : 'top-right';
    const h = rect(host.left, host.top, host.right - host.left, host.bottom - host.top);
    const home = cornerRect(c, h, size);
    // Obstacles that are not inside the host cannot be covered by anything in it.
    const blocks = (obstacles || [])
      .map((o) => rect(o.left - GAP, o.top - GAP, (o.right - o.left) + 2 * GAP, (o.bottom - o.top) + 2 * GAP))
      .filter((o) => overlap(o, h) > 0);
    let cur = home;
    for (let i = 0; i < MAX_STEPS; i++) {
      const hit = blocks.find((o) => overlap(cur, o) > 0);
      if (!hit) break;
      let best = null;
      for (const cand of around(c, cur, hit)) {
        const rc = inside(cand.rc, h);
        const covered = blocks.reduce((sum, o) => sum + overlap(rc, o), 0);
        const dx = rc.left - home.left;
        const dy = rc.top - home.top;
        const cost = (covered > 0 ? 1e9 : 0) + covered * 1e4 + cand.priority * 1e6 + dx * dx + dy * dy;
        if (!best || cost < best.cost) best = { rc, cost };
      }
      if (!best || (best.rc.left === cur.left && best.rc.top === cur.top)) break;
      cur = best.rc;
    }
    return { left: cur.left, top: cur.top, width: size, height: size };
  }

  /** The next corner clockwise, for the "move" button. */
  function nextCorner(corner) {
    const order = ['top-right', 'bottom-right', 'bottom-left', 'top-left'];
    const i = order.indexOf(corner);
    return order[(i + 1) % order.length];
  }

  /**
   * Where the agent's pointer is, inside a square stage that shows a picture of
   * `w` x `h` pixels fitted whole (letterboxed). Returns null when the point is
   * not on the picture.
   */
  function pointOnStage(x, y, w, h, stage = SIZE) {
    if (![x, y, w, h].every((n) => Number.isFinite(n)) || w <= 0 || h <= 0) return null;
    if (x < 0 || y < 0 || x > w * 1.02 || y > h * 1.02) return null;
    const scale = Math.min(stage / w, stage / h);
    return { left: (stage - w * scale) / 2 + Math.min(x, w) * scale, top: (stage - h * scale) / 2 + Math.min(y, h) * scale };
  }

  const api = { SIZE, MARGIN, GAP, CORNERS, place, nextCorner, cornerRect, pointOnStage, overlap };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PipLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);

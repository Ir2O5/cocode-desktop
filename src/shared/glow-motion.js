'use strict';

/*
 * Motion of the screen glow (src/renderer/glow.html): the rainbow's colours
 * travelling round the edge, and a slow breath in which the band gathers
 * towards the screen edge, dims, and opens again.
 *
 * Everything here is a pure function of the wall clock and a small "clock"
 * object that the main process (screen-indicator.cjs) keeps and hands to every
 * glow window. The full-display window and the macOS menu-bar strip therefore
 * draw the same frame at the same moment without talking to each other, a
 * window created in the middle of a run joins in step, and sending the state
 * again never moves the light. (The CSS animations this replaces were aligned
 * through a negative animation-delay recomputed on every update, which snapped
 * the breath to another phase each time the notice cleared or the model paused.)
 *
 * While the model is only thinking between two actions the colours slow down
 * and the breath turns slower and shallower; the next action eases both back.
 * Every change is an exponential approach, so nothing starts or stops
 * abruptly, and its integral is exact, so positions stay deterministic.
 *
 * Browser global: window.GlowMotion. Node: module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GlowMotion = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // One breath. Drawing in takes the shorter part, letting go the longer one,
  // as in a calm resting breath, but quick enough that the light reads alive.
  const BREATH_MS = 4200;
  const INHALE = 0.4;
  // The band widens a moment after it brightens, so the light seems to well up
  // and then spread rather than pulse as one block.
  const SPREAD_LAG_MS = 200;
  // One trip of the colours round a strip.
  const FLOW_MS = 9000;
  // Time constant of every change between working and thinking (about 95% of
  // the way after three of them).
  const EASE_MS = 800;
  // While thinking: the breath runs at 85% speed and swings 70% as far, and the
  // colours keep half their speed — the light rests, it never freezes.
  const REST_SLOWER = 0.15;
  const REST_SHALLOWER = 0.3;
  const REST_FLOW = 0.5;

  const mod = (a, b) => ((a % b) + b) % b;

  /** A fresh clock for a light that comes on at `now` (ms since the epoch). */
  function begin(now, idle = false) {
    return { at: now, idle: Boolean(idle), rest: idle ? 1 : 0, flow: 0, breath: 0 };
  }

  /**
   * The clock at `t`. `rest` eases from 0 (working) to 1 (thinking); the flow
   * advances at 1 - (1 - REST_FLOW) * rest and the breath at
   * 1 - REST_SLOWER * rest, so both positions are the exact integral of an
   * exponential approach.
   */
  function sample(clock, t) {
    const dt = Math.max(0, t - clock.at);
    const to = clock.idle ? 1 : 0;
    const k = Math.exp(-dt / EASE_MS);
    const rest = to + (clock.rest - to) * k;
    const rested = to * dt + (clock.rest - to) * EASE_MS * (1 - k);
    return {
      rest,
      flow: clock.flow + dt - (1 - REST_FLOW) * rested,
      breath: clock.breath + dt - REST_SLOWER * rested
    };
  }

  /** The clock after the model starts or stops thinking at `now`; unchanged if it already was. */
  function turn(clock, idle, now) {
    if (!clock || Boolean(idle) === clock.idle) return clock;
    const at = Math.max(now, clock.at);
    const s = sample(clock, at);
    return { at, idle: Boolean(idle), rest: s.rest, flow: s.flow, breath: s.breath };
  }

  /** 0 (gathered) .. 1 (open) along one breath; still for a moment at both turns. */
  function breathe(position) {
    const u = mod(position / BREATH_MS, 1);
    const x = u < INHALE ? u / INHALE : (1 - u) / (1 - INHALE);
    return (1 - Math.cos(Math.PI * x)) / 2;
  }

  /**
   * What to draw at `t`: `flow` is the share of the colour loop travelled
   * (0..1), `glow` the brightness and `spread` the width of the band, both 0..1
   * and mapped to real values by the page.
   */
  function frame(clock, t) {
    const s = sample(clock, t);
    const depth = 1 - REST_SHALLOWER * s.rest;
    const level = (position) => 0.5 + (breathe(position) - 0.5) * depth;
    return {
      flow: mod(s.flow / FLOW_MS, 1),
      glow: level(s.breath),
      spread: level(s.breath - SPREAD_LAG_MS)
    };
  }

  return { BREATH_MS, FLOW_MS, EASE_MS, begin, sample, turn, breathe, frame };
});

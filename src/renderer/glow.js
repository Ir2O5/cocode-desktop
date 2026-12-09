'use strict';

/*
 * Band width of the glow (glow.html). The light is four edge strips, each
 * FADE px wide; nothing is drawn in the middle of the screen. The page used to
 * build a full-screen alpha bitmap here as the mask for a rotating gradient;
 * the strips carry their own small CSS masks, so that is no longer needed.
 */

(function () {
  // Follow the screen, not a fixed pixel count: 60px is a wide band on a small
  // laptop and barely visible on a 4K display. 4.5% of the short edge, held
  // between 28 and 56px, keeps the same visual weight everywhere. innerWidth is
  // in CSS pixels, so Retina and scaled displays land in the same range.
  function updateGlowFade() {
    const root = document.documentElement;
    const displayHeight = root.dataset.topbar ? parseFloat(root.style.getPropertyValue('--screen-h')) : 0;
    const short = displayHeight ? Math.min(window.innerWidth, displayHeight) : Math.min(window.innerWidth, window.innerHeight);
    const FADE = Math.max(28, Math.min(56, Math.round(short * 0.045)));
    root.style.setProperty('--fade', `${FADE}px`);
  }
  window.updateGlowFade = updateGlowFade;
  window.addEventListener('resize', updateGlowFade);
  updateGlowFade();
})();

/*
 * The light's motion: the breath of both looks and the rainbow's flow. The
 * main process sends a clock (../shared/glow-motion.js) with every update;
 * each frame is computed from it and the wall clock, so the menu-bar strip and
 * the full-display window stay in step and a repeated update changes nothing.
 * Frames are written at most about 30 times a second, only while the light is
 * on (and through its fade-out), and never with reduced motion, where the
 * stylesheet's still band stays.
 */
(function () {
  const WAIT_MS = 25; // then the next vsync: about 30 frames a second
  const FADE_OUT_MS = 800; // a little longer than the fade in glow.html
  // Brightness and band width (a scale of --fade) from gathered to open. Orange
  // is the quieter look, so its band moves less.
  const LOOKS = {
    rainbow: { opacity: [0.55, 0.98], spread: [0.64, 1] },
    orange: { opacity: [0.52, 0.94], spread: [0.76, 1] }
  };
  const SIDES = ['top', 'right', 'bottom', 'left'];

  let clock = null;
  let reduce = null;
  let edges = null;
  let timer = 0;
  let raf = 0;
  let offAt = 0;

  function parts() {
    if (edges) return edges;
    edges = {};
    for (const look of Object.keys(LOOKS)) {
      edges[look] = Array.from(document.querySelectorAll(`#${look} .edge`), (el) => {
        const side = SIDES.find((s) => el.classList.contains(s));
        return { el, band: el.querySelector('i'), across: side === 'top' || side === 'bottom', side, last: {} };
      });
    }
    return edges;
  }

  function write(part, el, prop, value) {
    const key = el === part.el ? prop : `band-${prop}`;
    if (part.last[key] === value) return;
    part.last[key] = value;
    el.style[prop] = value;
  }

  // The colours travel clockwise: each band is twice its strip and slides by half.
  function bandShift(side, flow) {
    if (side === 'top') return `translateX(${(-50 + 50 * flow).toFixed(3)}%)`;
    if (side === 'right') return `translateY(${(-50 + 50 * flow).toFixed(3)}%)`;
    if (side === 'bottom') return `translateX(${(-50 * flow).toFixed(3)}%)`;
    return `translateY(${(-50 * flow).toFixed(3)}%)`;
  }

  function draw(now) {
    const look = document.documentElement.dataset.style === 'orange' ? 'orange' : 'rainbow';
    const range = LOOKS[look];
    const f = window.GlowMotion.frame(clock, now);
    const opacity = (range.opacity[0] + (range.opacity[1] - range.opacity[0]) * f.glow).toFixed(3);
    const scale = (range.spread[0] + (range.spread[1] - range.spread[0]) * f.spread).toFixed(4);
    for (const part of parts()[look]) {
      write(part, part.el, 'opacity', opacity);
      // Scaled from the strip's outer edge (transform-origin in glow.html), so
      // the band narrows towards the border instead of shrinking in place.
      write(part, part.el, 'transform', part.across ? `scaleY(${scale})` : `scaleX(${scale})`);
      if (part.band) write(part, part.band, 'transform', bandShift(part.side, f.flow));
    }
  }

  function still() {
    for (const list of Object.values(parts())) {
      for (const part of list) {
        part.el.style.opacity = '';
        part.el.style.transform = '';
        if (part.band) part.band.style.transform = '';
        part.last = {};
      }
    }
  }

  function moving() {
    const root = document.documentElement;
    if (!clock || !window.GlowMotion || reduce.matches || root.classList.contains('calm')) return false;
    if (root.classList.contains('on')) {
      offAt = 0;
      return true;
    }
    // Keep breathing while the light fades out instead of freezing mid-breath.
    if (!offAt) offAt = Date.now();
    return Date.now() - offAt < FADE_OUT_MS;
  }

  function tick() {
    timer = 0;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!moving()) return;
      draw(Date.now());
      timer = setTimeout(tick, WAIT_MS);
    });
  }

  function refresh() {
    if (reduce.matches) {
      clearTimeout(timer);
      cancelAnimationFrame(raf);
      timer = raf = 0;
      still();
      return;
    }
    if (!moving()) return;
    // The first frame goes out with the update itself, so a light that is just
    // coming on never shows the stylesheet's resting band first.
    draw(Date.now());
    if (!timer && !raf) timer = setTimeout(tick, WAIT_MS);
  }

  /** Called by the main process with every update (screen-indicator.cjs). */
  window.setGlowClock = function (next) {
    if (next) clock = next;
    if (!reduce) {
      reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
      reduce.addEventListener('change', refresh);
    }
    refresh();
  };
})();

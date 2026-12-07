'use strict';

/*
 * CoBot avatars: a flat body shape in one colour with two plain eyes. Users pick
 * the shape and the colour; the eyes are animated (blink, expressions and a
 * pseudo-3D turn) by the renderer. Bots without a saved look get a stable
 * default derived from their id.
 *
 * The 3D effect has no shading at all: the silhouette never changes, and the
 * eyes ride on an imaginary sphere behind it, sliding sideways and narrowing as
 * the head turns, disappearing past the edge on a full spin.
 *
 * Loaded by the renderer as a plain <script> (window.CobotLook) and by the main
 * process through require(), so validation and drawing share one catalogue.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CobotLook = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Each body lives in a 64×64 box. `face` is the eye line, `dx` half the eye
  // spacing, `turn` the radius of the sphere the eyes ride on when turning.
  const SHAPES = {
    round: { label: '圆圆', face: 34, dx: 9.8, turn: 21, d: 'M32 10a24 24 0 1 1 0 48a24 24 0 1 1 0-48Z' },
    squircle: { label: '软方', face: 34, dx: 10.3, turn: 21, d: 'M32 9C50 9 56 15 56 33.5S50 58 32 58 8 52 8 33.5 14 9 32 9Z' },
    capsule: { label: '胶囊', face: 34, dx: 11.3, turn: 22, d: 'M25 14h14a20 20 0 0 1 0 40H25a20 20 0 0 1 0-40Z' },
    drop: { label: '水滴', face: 41, dx: 9.3, turn: 18.5, d: 'M32 7C40 18 54 26 54 39.5a22 22 0 0 1-44 0C10 26 24 18 32 7Z' },
    cat: { label: '猫猫', face: 37, dx: 10.3, turn: 21, d: 'M10 23 12.5 7 26 15.5Q32 14 38 15.5L51.5 7 54 23Q58 30 57 39C56 52 45 58 32 58S8 52 7 39Q6 30 10 23Z' },
    ghost: { label: '幽灵', face: 32, dx: 9.8, turn: 19, d: 'M10 32a22 22 0 0 1 44 0v24l-5.5-4-5.5 4-5.5-4-5.5 4-5.5-4-5.5 4-5.5-4-5.5 4Z' },
    cloud: { label: '云朵', face: 39, dx: 10.3, turn: 19, d: 'M18 54a12 12 0 0 1-3.2-23.6A14 14 0 0 1 32 17a14 14 0 0 1 17.2 13.4A12 12 0 0 1 46 54Z' },
    hex: { label: '六边', face: 34, dx: 9.8, turn: 18, d: 'M32 9 53.7 21.5v25L32 59 10.3 46.5v-25Z' },
    screen: { label: '屏幕', face: 36, dx: 11.3, turn: 22, d: 'M13 15h38a7 7 0 0 1 7 7v28a7 7 0 0 1-7 7H13a7 7 0 0 1-7-7V22a7 7 0 0 1 7-7Z' },
    dome: { label: '饭团', face: 39, dx: 10.8, turn: 20, d: 'M8 50C8 26 18 12 32 12S56 26 56 50a5 5 0 0 1-5 5H13a5 5 0 0 1-5-5Z' },
    heart: { label: '爱心', face: 32, dx: 10.3, turn: 19, d: 'M32 57C17 47 7 38.5 7 26A13 13 0 0 1 32 20 13 13 0 0 1 57 26C57 38.5 47 47 32 57Z' }
  };

  // Saturated fills so white eyes read clearly; only the lightest body takes dark eyes.
  const COLORS = {
    mint: { label: '薄荷', fill: '#3fbf86', eye: '#fff', ink: '#0f2a1d' },
    teal: { label: '湖蓝', fill: '#21aaa6', eye: '#fff', ink: '#082524' },
    sky: { label: '天蓝', fill: '#3d9fe6', eye: '#fff', ink: '#0a2030' },
    indigo: { label: '靛青', fill: '#6670e8', eye: '#fff', ink: '#fff' },
    violet: { label: '葡萄', fill: '#9a62e6', eye: '#fff', ink: '#fff' },
    pink: { label: '樱花', fill: '#ea5f9c', eye: '#fff', ink: '#fff' },
    coral: { label: '珊瑚', fill: '#ec6a4f', eye: '#fff', ink: '#fff' },
    orange: { label: '橘子', fill: '#f08a23', eye: '#fff', ink: '#2b1705' },
    lemon: { label: '柠檬', fill: '#e9b416', eye: '#fff', ink: '#2a2104' },
    lime: { label: '青柠', fill: '#7cbb35', eye: '#fff', ink: '#16240a' },
    snow: { label: '雪白', fill: '#e6e4dd', eye: '#2b2e33', ink: '#22252a' },
    graphite: { label: '石墨', fill: '#3d424b', eye: '#fff', ink: '#fff' }
  };

  const MODES = ['character', 'text', 'image'];
  const DEFAULT_ID = 'cobot_default';
  const EYE_W = 4.4;
  const EYE_H = 6.6;
  const REST = { yaw: 0, pitch: 0, lookX: 0, lookY: 0, blink: 0, happy: 0 };
  // How far the eyes slide across the face for a full look sideways / up or down.
  const LOOK_X = 3.4;
  const LOOK_Y = 4.6;
  // Both eyes share width, height and baseline offset, even during a smile.
  const EXPRESSIONS = {
    neutral: [1, 1, 0], focused: [.96, .68, .7], curious: [1.04, 1.09, -.5],
    waiting: [1.04, .78, -.6], notice: [1.13, 1.19, -1.4],
    rest: [1.04, .24, 1.6], done: [1.06, .88, -.7]
  };

  function hash(text) {
    let h = 0x811c9dc5;
    for (const ch of String(text)) {
      h ^= ch.codePointAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  }

  const pick = (list, seed) => list[seed % list.length];
  const own = (table, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? key : null);

  function defaultLook(id) {
    if (id === DEFAULT_ID) return { mode: 'character', shape: 'round', color: 'mint', image: null };
    const seed = hash(id || 'cobot');
    return { mode: 'character', shape: pick(Object.keys(SHAPES), seed), color: pick(Object.keys(COLORS), seed >>> 7), image: null };
  }

  function randomLook(random = Math.random) {
    const any = (table) => pick(Object.keys(table), Math.floor(random() * 1e9));
    return { mode: 'character', shape: any(SHAPES), color: any(COLORS), image: null };
  }

  /**
   * Fill every missing or unknown field from the bot's default. `legacyText` is
   * the free-text avatar older CoBots saved; such bots keep showing it.
   */
  function normalizeLook(input, id, legacyText) {
    const base = defaultLook(id);
    const look = input && typeof input === 'object' ? input : {};
    const image = typeof look.image === 'string' && /^[\w.-]{1,40}$/.test(look.image) ? look.image : null;
    let mode = MODES.includes(look.mode) ? look.mode : (!input && String(legacyText || '').trim() ? 'text' : base.mode);
    if (mode === 'image' && !image) mode = 'character';
    return { mode, shape: own(SHAPES, look.shape) || base.shape, color: own(COLORS, look.color) || base.color, image };
  }

  const f = (n) => Math.round(n * 100) / 100;

  /**
   * One eye as a closed path: two cubic arcs between (x-w, y) and (x+w, y).
   * `top` and `bottom` are how far each arc bulges; a negative bottom pulls the
   * lower lid up into a ^ shape.
   */
  function eyePath(x, y, w, top, bottom) {
    const k = 4 / 3;
    return `M${f(x - w)} ${f(y)}C${f(x - w)} ${f(y - k * top)} ${f(x + w)} ${f(y - k * top)} ${f(x + w)} ${f(y)}`
      + `C${f(x + w)} ${f(y + k * bottom)} ${f(x - w)} ${f(y + k * bottom)} ${f(x - w)} ${f(y)}Z`;
  }

  /**
   * Both eyes for a pose. `yaw` and `pitch` are radians (a full turn is 2π);
   * `lookX` and `lookY` (-1 to 1) slide the eyes across the face towards
   * where the bot is looking; `blink` and `happy` go from 0 to 1. An eye on the
   * far side of the head returns an empty path.
   */
  function eyePaths(shapeId, pose = REST) {
    const shape = SHAPES[own(SHAPES, shapeId) || 'round'];
    const p = { ...REST, ...pose };
    const base = Math.asin(Math.min(1, shape.dx / shape.turn));
    const open = 1 - 0.9 * Math.min(1, Math.max(0, p.blink));
    const happy = Math.min(1, Math.max(0, p.happy));
    const tall = EYE_H * Math.cos(p.pitch);
    const lookX = Math.min(1, Math.max(-1, p.lookX));
    const lookY = Math.min(1, Math.max(-1, p.lookY));
    const travel = Math.max(0, Math.min(1.7, p.travel ?? 1));
    const [wide, high, lift] = EXPRESSIONS[own(EXPRESSIONS, p.expression) || 'neutral'];
    const amount = Math.min(1, Math.max(0, p.intensity ?? 1));
    const y = shape.face + Math.sin(p.pitch) * 10 + lookY * LOOK_Y * travel + amount * lift;
    const height = tall * (1 + (high - 1) * amount);
    const smile = Math.max(happy, p.expression === 'done' ? amount : 0);
    const top = Math.max(.5, height * (1 - .2 * smile) * open);
    const bottom = height * (1 - 1.2 * smile) * open;
    return [-1, 1].map((side) => {
      const angle = side * base + p.yaw;
      const facing = Math.cos(angle);
      if (facing <= 0.04) return '';
      const x = 32 + shape.turn * Math.sin(angle) + lookX * LOOK_X * travel;
      return eyePath(x, y, EYE_W * facing * (1 + (wide - 1) * amount), top, bottom);
    });
  }

  const escapeXml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  /**
   * SVG markup for a character or text look. Images are drawn by the caller
   * (an <img>), because they live on disk rather than in the look itself.
   */
  function svg(input, opts = {}) {
    const look = normalizeLook(input, opts.id, opts.text);
    const shape = SHAPES[look.shape];
    const color = COLORS[look.color];
    let face;
    if (look.mode === 'text') {
      const glyph = [...String(opts.text || '').trim()].slice(0, 2).join('') || '✦';
      const size = [...glyph].length > 1 ? 21 : 30;
      face = `<text x="32" y="${shape.face + 1}" text-anchor="middle" dominant-baseline="central" font-size="${size}" font-weight="650" fill="${color.ink}" font-family="-apple-system, 'PingFang SC', 'Segoe UI', sans-serif">${escapeXml(glyph)}</text>`;
    } else {
      face = eyePaths(look.shape, opts.pose).map((d) => `<path class="cobot-eye" d="${d}" fill="${color.eye}"/>`).join('');
    }
    const title = opts.title ? `<title>${escapeXml(opts.title)}</title>` : '';
    const a11y = opts.title ? 'role="img"' : 'aria-hidden="true"';
    return `<svg class="cobot-look" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" ${a11y} focusable="false">${title}`
      + `<path d="${shape.d}" fill="${color.fill}" stroke="${color.fill}" stroke-width="3" stroke-linejoin="round"/>${face}</svg>`;
  }

  return { SHAPES, COLORS, MODES, DEFAULT_ID, REST, defaultLook, randomLook, normalizeLook, eyePaths, svg, hash };
});

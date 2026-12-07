'use strict';

/*
 * Petdex / Codex pet packages: `<dir>/pet.json` + a spritesheet.
 *
 * Standard (Codex "hatch-pet" contract, also petdex.dev):
 *   { "id", "displayName", "description", "spritesheetPath": "spritesheet.webp" }
 *   8 columns × 9 rows of 192×208 cells; `"spriteVersionNumber": 2` adds rows 9–10
 *   (look directions, unused here). Row order and frame timings are fixed below.
 *
 * Variant used by deepseek-harness-pets:
 *   { "name", "slug", "frame": {width, height, columns, rows}, "states": {idle:{row, fps}}, … }
 *   on a magenta #FF00FF background that has to be keyed out.
 *
 * normalize() accepts both and returns one shape, or throws with a reason the
 * user can act on. Browser global: window.Petdex. Node: module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Petdex = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const repeat = (n, ms, last) => Array.from({ length: n }, (_, i) => (i === n - 1 ? last : ms));

  /** Standard rows: name → { row, durations (ms per frame) }. */
  const STANDARD_ROWS = {
    idle: { row: 0, frames: [280, 110, 110, 140, 140, 320] },
    'running-right': { row: 1, frames: repeat(8, 120, 220) },
    'running-left': { row: 2, frames: repeat(8, 120, 220) },
    waving: { row: 3, frames: repeat(4, 140, 280) },
    jumping: { row: 4, frames: repeat(5, 140, 280) },
    failed: { row: 5, frames: repeat(8, 140, 240) },
    waiting: { row: 6, frames: repeat(6, 150, 260) },
    running: { row: 7, frames: repeat(6, 120, 220) },
    review: { row: 8, frames: repeat(6, 150, 280) }
  };

  /** Agent activity (dsh-events createActivity) → pet row. */
  const ACTIVITY_ROW = {
    idle: 'idle',
    thinking: 'review',
    working: 'running',
    waiting: 'waiting',
    error: 'failed',
    success: 'jumping'
  };

  const IMAGE_EXT = /\.(png|webp)$/i;
  const MAX_CELL = 1024;

  function text(v, max) {
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  }

  /** A relative path inside the package folder, or throw. */
  function safeImagePath(p) {
    const s = text(p, 200).replace(/\\/g, '/');
    if (!s) throw new Error('pet.json 没有写精灵图文件（spritesheetPath）');
    if (s.startsWith('/') || /^[a-z]:/i.test(s) || s.split('/').includes('..')) throw new Error('精灵图路径必须在宠物文件夹内');
    if (!IMAGE_EXT.test(s)) throw new Error('精灵图只支持 PNG 或 WebP');
    return s;
  }

  function intIn(v, min, max) {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  }

  /**
   * @param {object} manifest parsed pet.json
   * @param {string} fallbackId folder name, used when the manifest has no id
   */
  function normalize(manifest, fallbackId) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('pet.json 不是一个 JSON 对象');
    const id = (text(manifest.id, 64) || text(manifest.slug, 64) || text(fallbackId, 64)).replace(/[^\w.-]/g, '-');
    if (!id) throw new Error('pet.json 缺少 id');
    const name = text(manifest.displayName, 60) || text(manifest.name, 60) || id;
    const description = text(manifest.description, 200);

    // deepseek-harness-pets variant: explicit frame grid and per-state rows.
    if (manifest.frame && typeof manifest.frame === 'object') {
      const f = manifest.frame;
      const w = intIn(f.width, 8, MAX_CELL);
      const h = intIn(f.height, 8, MAX_CELL);
      const cols = intIn(f.columns, 1, 32);
      const rows = intIn(f.rows, 1, 32);
      if (!w || !h || !cols || !rows) throw new Error('pet.json 的 frame 网格不完整（width / height / columns / rows）');
      const states = {};
      const given = manifest.states && typeof manifest.states === 'object' ? manifest.states : {};
      for (const [key, st] of Object.entries(given)) {
        if (!STANDARD_ROWS[key] || !st || typeof st !== 'object') continue;
        const row = intIn(st.row, 0, rows - 1);
        if (row === null) continue;
        const count = intIn(st.frames, 1, cols) || cols;
        const fps = Number(st.fps) > 0 && Number(st.fps) <= 60 ? Number(st.fps) : 8;
        states[key] = { row, frames: repeat(count, Math.round(1000 / fps), Math.round(1000 / fps)) };
      }
      if (!states.idle) throw new Error('pet.json 至少要有 idle 状态');
      return {
        id, name, description,
        image: safeImagePath(manifest.spritesheetPath || manifest.spritesheet || 'spritesheet.png'),
        cell: { w, h }, cols, rows, states,
        chromaKey: '#ff00ff',
        format: 'dsh-pets'
      };
    }

    // Standard Codex / Petdex contract.
    const version = manifest.spriteVersionNumber === 2 ? 2 : 1;
    return {
      id, name, description,
      image: safeImagePath(manifest.spritesheetPath),
      cell: { w: 192, h: 208 },
      cols: 8,
      rows: version === 2 ? 11 : 9,
      states: STANDARD_ROWS,
      chromaKey: null,
      format: version === 2 ? 'petdex-v2' : 'petdex-v1'
    };
  }

  /** Row for an activity state, falling back to idle when the pet lacks it. */
  function rowFor(pet, activity) {
    const key = ACTIVITY_ROW[activity] || activity;
    return pet.states[key] ? key : 'idle';
  }

  /** Expected spritesheet size in pixels, for a sanity check on load. */
  function sheetSize(pet) {
    return { width: pet.cell.w * pet.cols, height: pet.cell.h * pet.rows };
  }

  return { normalize, rowFor, sheetSize, STANDARD_ROWS, ACTIVITY_ROW };
});

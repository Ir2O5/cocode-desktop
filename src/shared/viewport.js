'use strict';

/*
 * Zoom and viewport geometry shared by the in-app browser, the standalone
 * browser window, file previews and the image viewer.
 *
 * A "view" is the size the content is laid out at; a "frame" is the size it is
 * shown at. Zooming only changes the frame, so a page never reflows because the
 * user looked closer; a frame larger than its box is cropped and can be panned.
 *
 * Loaded by the renderer as a plain <script> and by tests through require().
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ViewportMath = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MIN_ZOOM = 0.1;
  const MAX_ZOOM = 4;
  const MIN_VIEW = 240;
  const MAX_VIEW = 3840;
  const STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
  const PRESETS = [
    { id: 'desktop', label: '桌面 16:10', width: 1280, height: 800 },
    { id: 'wide', label: '宽屏 16:9', width: 1600, height: 900 },
    { id: 'fullhd', label: '全高清 16:9', width: 1920, height: 1080 },
    { id: 'classic', label: '传统 4:3', width: 1024, height: 768 },
    { id: 'tablet', label: '平板竖屏', width: 820, height: 1180 },
    { id: 'phone', label: '手机竖屏', width: 390, height: 844 }
  ];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const clampZoom = (zoom, min = MIN_ZOOM, max = MAX_ZOOM) => {
    const n = Number(zoom);
    return Number.isFinite(n) ? clamp(n, min, max) : 1;
  };
  const clampView = (size) => clamp(Math.round(Number(size) || 0), MIN_VIEW, MAX_VIEW);

  /** The next preset step above (dir > 0) or below the current zoom. */
  function stepZoom(zoom, dir, min = MIN_ZOOM, max = MAX_ZOOM) {
    const now = clampZoom(zoom, min, max);
    const next = dir > 0
      ? STEPS.find((s) => s > now + 0.005)
      : [...STEPS].reverse().find((s) => s < now - 0.005);
    return clampZoom(next === undefined ? now : next, min, max);
  }

  /** Largest scale at which the whole view is visible in the box. */
  function fitScale(view, box) {
    if (!(view.width > 0) || !(view.height > 0) || !(box.width > 0) || !(box.height > 0)) return 1;
    return Math.min(box.width / view.width, box.height / view.height);
  }

  /** @param {{ view: {width,height}, box: {width,height}, zoom: 'fit'|number, maxFit?: number }} opts */
  function frameFor({ view, box, zoom, maxFit = Infinity }) {
    const wanted = zoom === 'fit' ? Math.min(maxFit, fitScale(view, box)) : clampZoom(zoom);
    const width = Math.max(1, Math.round(view.width * wanted));
    const height = Math.max(1, Math.round(view.height * wanted));
    return {
      width,
      height,
      scale: width / view.width,
      cropped: width > box.width + 1 || height > box.height + 1
    };
  }

  /** Scroll offset that keeps the content under `point` (box coordinates) in place. */
  function anchoredScroll({ scroll, point, before, after }) {
    if (!(before > 0) || !(after > 0)) return Math.max(0, scroll);
    return Math.max(0, ((scroll + point) / before) * after - point);
  }

  return { MIN_ZOOM, MAX_ZOOM, STEPS, PRESETS, clamp, clampZoom, clampView, stepZoom, fitScale, frameFor, anchoredScroll };
});

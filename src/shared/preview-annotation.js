'use strict';

/*
 * Geometry and wording for a preview annotation.
 *
 * The renderer draws the marquee, but the rectangle that is sent to the model
 * and the sentence that explains it are pure functions here: both the preview
 * UI and the tests use the same definition, so a screenshot can never be taken
 * from a different area than the one the text describes.
 *
 * Loaded by the renderer as a plain <script> and by the main process through
 * require(), like shared/file-paths.js.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PreviewAnnotation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MIN_SIZE = 12;

  const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /**
   * Turn two drag points (client coordinates) into a clamped, integer rectangle.
   * Returns null when the drag is too small to be an intentional selection — a
   * stray Ctrl-click must not attach a 1x1 screenshot.
   */
  function normalizeRect(start, end, viewport, minSize = MIN_SIZE) {
    const vw = num(viewport && viewport.width, 0);
    const vh = num(viewport && viewport.height, 0);
    if (vw <= 0 || vh <= 0) return null;
    const x1 = clamp(num(start && start.x), 0, vw);
    const y1 = clamp(num(start && start.y), 0, vh);
    const x2 = clamp(num(end && end.x), 0, vw);
    const y2 = clamp(num(end && end.y), 0, vh);
    const x = Math.round(Math.min(x1, x2));
    const y = Math.round(Math.min(y1, y2));
    const width = Math.round(Math.abs(x2 - x1));
    const height = Math.round(Math.abs(y2 - y1));
    if (width < minSize || height < minSize) return null;
    return { x, y, width: Math.min(width, vw - x), height: Math.min(height, vh - y) };
  }

  // Self-contained: the browser guest receives this function, not the host API.
  function placeBubble(r, width, height, b) {
    const gap = 8;
    const fit = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const points = [
      [r.x + r.width + gap, r.y], [r.x - width - gap, r.y],
      [r.x, r.y + r.height + gap], [r.x, r.y - height - gap]
    ];
    let best;
    for (const [x, y] of points) {
      const left = fit(x, b.left, b.right - width);
      const top = fit(y, b.top, b.bottom - height);
      const overlap = Math.max(0, Math.min(r.x + r.width, left + width) - Math.max(r.x, left)) *
        Math.max(0, Math.min(r.y + r.height, top + height) - Math.max(r.y, top));
      if (!best || overlap < best.overlap) best = { left, top, overlap };
    }
    return best;
  }

  /** Percentages with one decimal, for a note a human can also read. */
  function percentages(rect, viewport) {
    const vw = num(viewport && viewport.width, 0);
    const vh = num(viewport && viewport.height, 0);
    const pct = (v, total) => (total > 0 ? Math.round((v / total) * 1000) / 10 : 0);
    return { x: pct(rect.x, vw), y: pct(rect.y, vh), w: pct(rect.width, vw), h: pct(rect.height, vh) };
  }

  /**
   * Where a box sits in a paginated document. Pixels alone mean nothing to a
   * model reading a long PDF; the page number and the position inside that page
   * are what let it find the same paragraph again. `t` is the renderer's tr().
   */
  function describeLocation(loc, t = null) {
    if (!loc || loc.page === null || loc.page === undefined || !Number.isFinite(Number(loc.page))) return '';
    const val = (s, a) => (typeof t === 'function' ? t(s, a) : s.replace(/\{(\d)\}/g, (m, i) => String(a[Number(i)])));
    const args = [loc.page, loc.total, loc.x, loc.y, loc.w, loc.h];
    return loc.kind === 'pdf'
      ? val('位置：第 {0} 页，共 {1} 页；页内左 {2}%、上 {3}%、宽 {4}%、高 {5}%', args)
      : val('位置：第 {0} 张幻灯片，共 {1} 张；页内左 {2}%、上 {3}%、宽 {4}%、高 {5}%', args);
  }

  /**
   * The message that goes into the composer together with the cropped PNG.
   * It names the file, the exact region and the user's request, so the model
   * does not have to guess which part of a long document the picture shows.
   */
  function formatNote({ file, rect, viewport, note, imagePath, loc }) {
    const p = percentages(rect, viewport);
    const lines = [
      `【预览批注】文件：${file}`,
      `框选区域：x=${rect.x}, y=${rect.y}, ${rect.width}×${rect.height} 像素（左 ${p.x}%、上 ${p.y}%、宽 ${p.w}%、高 ${p.h}%）`
    ];
    const where = describeLocation(loc);
    if (where) lines.push(where);
    if (imagePath) lines.push(`区域截图：${imagePath}（已作为图片附件随本条消息发送）`);
    lines.push('说明：这是该文件预览中的局部，不是原文件的完整内容；需要完整上下文时请打开上面的文件路径。');
    lines.push(`修改要求：${String(note || '').trim()}`);
    return lines.join('\n');
  }

  /** A stable, filesystem-safe name; the thread id keeps annotations traceable. */
  function fileName(threadId, at) {
    // Thread ids are UUID-ish; dropping dots too keeps `..` out of a file name.
    const id = String(threadId || 'thread').replace(/[^\w-]+/g, '').slice(-24) || 'thread';
    const ts = new Date(num(at, Date.now()));
    const pad = (n) => String(n).padStart(2, '0');
    return `ann-${id}-${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}-${String(ts.getMilliseconds()).padStart(3, '0')}.png`;
  }

  return { MIN_SIZE, normalizeRect, placeBubble, percentages, describeLocation, formatNote, fileName };
});

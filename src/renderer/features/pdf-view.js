'use strict';

/*
 * PDF pages drawn with pdf.js.
 *
 * The old preview put the file in an <iframe> and let Chromium's PDF plugin
 * draw it: its own grey toolbar, its own scrollbar inside the frame, and no way
 * to tell which page a Ctrl+drag box belongs to. Drawing the pages here gives
 * one scroll container, theme-coloured controls, crisp text at any window size,
 * and a page number plus in-page percentages for the annotation note.
 *
 * Pages are rendered lazily (the visible page and its neighbours) so a 100-page
 * report opens as fast as a one-page one. A small LRU keeps at most a handful of
 * canvases alive; the rest fall back to their measured placeholder.
 */
(function () {
  const features = (window.Features = window.Features || {});

  const MAX_PAGES = 300;
  const MAX_CANVASES = 14;
  const MAX_PIXELS = 16 * 1024 * 1024; // 64 MiB of RGBA; keep visible pages even if they alone exceed it.
  const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 2);

  // This file is a classic script, so import.meta is unavailable; the script's
  // own URL gives the vendor path regardless of where the preview page lives.
  const SCRIPT_URL = (document.currentScript && document.currentScript.src) || location.href;
  const vendor = (name) => new URL(`../vendor/pdfjs/${name}`, SCRIPT_URL).href;

  let libPromise = null;
  function loadLib() {
    if (!libPromise) {
      libPromise = import('../vendor/pdfjs/pdf.mjs').then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = vendor('pdf.worker.mjs');
        return lib;
      });
    }
    return libPromise;
  }

  const pct = (v, total) => (total > 0 ? Math.round((v / total) * 1000) / 10 : 0);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /**
   * `externalZoom` leaves the zoom buttons to the caller, which drives the view
   * through setZoom() instead.
   * @param {HTMLElement} host empty container inside the preview document
   * @param {{ file: string, read: (file: string) => Promise<Uint8Array>, externalZoom?: boolean }} opts
   */
  features.pdfView = function ({ h, tr }) {
  async function mount(host, opts) {
    host.textContent = '';
    const loading = h('div.fp-pdf-loading', { text: tr('正在加载 PDF…') });
    host.appendChild(loading);
    const lib = await loadLib();
    const bytes = await opts.read(opts.file);
    if (!(bytes && bytes.length)) throw new Error(tr('PDF 文件为空'));
    const task = lib.getDocument({
      data: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
      cMapUrl: vendor('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: vendor('standard_fonts/'),
      isEvalSupported: false
    });
    let doc;
    try {
      doc = await task.promise;
    } catch (err) {
      if (err && err.name === 'PasswordException') throw new Error(tr('这个 PDF 有密码，无法预览'));
      throw err;
    }

    const pageCount = Math.min(doc.numPages, MAX_PAGES);
    const pages = [];

    const root = h('div.fp-pdf');
    const bar = h('div.fp-pdf-bar');
    const prev = h('button.fp-pdf-btn', { type: 'button', title: tr('上一页'), html: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M10 3 L5 8 L10 13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' });
    const next = h('button.fp-pdf-btn', { type: 'button', title: tr('下一页'), html: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M6 3 L11 8 L6 13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' });
    const pageInput = h('input.fp-pdf-page-input', { type: 'text', inputmode: 'numeric', value: '1', 'aria-label': tr('页码') });
    const pageTotal = h('span.fp-pdf-page-total', { text: `/ ${pageCount}` });
    const zoomOut = h('button.fp-pdf-btn', { type: 'button', title: tr('缩小'), text: '−' });
    const zoomIn = h('button.fp-pdf-btn', { type: 'button', title: tr('放大'), text: '+' });
    const zoomLabel = h('button.fp-pdf-btn.fp-pdf-fit', { type: 'button', title: tr('适合宽度'), text: '100%' });
    bar.append(prev, pageInput, pageTotal, next);
    if (!opts.externalZoom) bar.append(h('span.fp-pdf-spacer'), zoomOut, zoomLabel, zoomIn);

    const scroll = h('div.fp-pdf-scroll');
    const pagesBox = h('div.fp-pdf-pages');
    scroll.appendChild(pagesBox);
    root.append(bar, scroll);
    host.appendChild(root);

    for (let i = 1; i <= pageCount; i++) {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const el = h('div.fp-pdf-page', { 'data-page': String(i) });
      const no = h('div.fp-pdf-no', { text: String(i) });
      el.appendChild(no);
      pagesBox.appendChild(el);
      pages.push({ no: i, page, base, el, canvas: null, task: null, seen: 0 });
    }
    loading.remove();

    let zoom = 1; // This view's own buttons: a multiple of the automatic width.
    let sizing = 'auto'; // setZoom(): 'auto' | 'width' | 'page' | a scale of the page's own size.
    let onZoom = null;
    let pageWidth = 0;
    let dpr = pixelRatio();
    let resizeFrame = 0;
    let current = 1;
    let destroyed = false;
    const visible = new Set();
    let access = 0;

    const natural = pages[0]?.base.width > 0 ? pages[0].base : { width: 900, height: 1200 };

    function widthFor() {
      if (typeof sizing === 'number') return Math.round(natural.width * sizing);
      const avail = Math.max(240, scroll.clientWidth - 48);
      if (sizing === 'width') return avail;
      if (sizing === 'page') return clamp(Math.floor((scroll.clientHeight - 24) * natural.width / natural.height), 1, avail);
      return Math.round(Math.min(avail, Math.round(natural.width)) * zoom);
    }

    /** Device pixels per CSS pixel, lowered when one enlarged page would exceed the cache on its own. */
    const rasterRatio = (p) => Math.min(dpr, Math.sqrt(MAX_PIXELS / (pageWidth * pageWidth * p.base.height / p.base.width)));

    function drawVisible() {
      resizeFrame = 0;
      for (const no of visible) draw(pages[no - 1]);
      trimCache();
    }

    function layout(resizing = false) {
      const w = widthFor();
      const changed = pageWidth !== w;
      pageWidth = w;
      dpr = pixelRatio();
      for (const p of pages) {
        if (changed) {
          p.el.style.width = `${w}px`;
          p.el.style.height = `${Math.round(w * (p.base.height / p.base.width))}px`;
        }
        if (p.canvas && (p.width !== w || p.dpr !== rasterRatio(p)) && !visible.has(p.no)) release(p);
      }
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      // Keep the last bitmap scaled to its page while a splitter or window is
      // moving. One quiet layout frame separates a resize burst from a redraw.
      if (resizing) {
        resizeFrame = requestAnimationFrame(() => { resizeFrame = requestAnimationFrame(drawVisible); });
      } else {
        drawVisible();
        zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
      }
      if (changed) onZoom?.(pageWidth / natural.width);
    }

    function release(p) {
      if (!p.task && !p.canvas) return;
      if (p.task) { p.task.cancel(); p.task = null; }
      if (p.canvas) {
        p.canvas.width = p.canvas.height = 0;
        p.canvas.remove();
        p.canvas = null;
      }
      p.el.classList.remove('drawn');
      p.page.cleanup();
    }

    function trimCache() {
      const alive = pages.filter((p) => p.canvas);
      let count = alive.length;
      let pixels = alive.reduce((sum, p) => sum + p.canvas.width * p.canvas.height, 0);
      if (count <= MAX_CANVASES && pixels <= MAX_PIXELS) return;
      // The observer won't fire again for a page that stays in view.
      const idle = alive.filter((p) => !visible.has(p.no)).sort((a, b) => a.seen - b.seen);
      for (const p of idle) {
        if (count <= MAX_CANVASES && pixels <= MAX_PIXELS) break;
        pixels -= p.canvas.width * p.canvas.height;
        count--;
        release(p);
      }
    }

    async function draw(p) {
      if (destroyed) return;
      p.seen = ++access;
      const w = pageWidth, ratio = rasterRatio(p);
      if (!w || (resizeFrame && p.canvas)) return;
      if (p.task && p.pendingWidth === w && p.pendingDpr === ratio) return;
      if (p.task) { p.task.cancel(); p.task = null; }
      if (p.canvas && p.width === w && p.dpr === ratio) return;
      const viewport = p.page.getViewport({ scale: w / p.base.width * ratio });
      // Width/height assignments clear a canvas. Swap only after the new
      // surface is complete so the page never flashes white during a redraw.
      const canvas = h('canvas.fp-pdf-canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport });
      p.pendingWidth = w;
      p.pendingDpr = ratio;
      p.task = task;
      try {
        await task.promise;
        if (destroyed || p.task !== task) return;
        if (p.canvas) {
          p.canvas.replaceWith(canvas);
          p.canvas.width = p.canvas.height = 0;
        } else p.el.appendChild(canvas);
        p.canvas = canvas;
        p.width = w;
        p.dpr = ratio;
        p.el.classList.remove('failed');
        p.el.classList.add('drawn');
        trimCache();
      } catch (err) {
        if (p.task === task && err?.name !== 'RenderingCancelledException') p.el.classList.add('failed');
      } finally {
        if (p.canvas !== canvas) canvas.width = canvas.height = 0;
        if (p.task === task) p.task = null;
      }
    }

    // Place every page before observing: zero-height placeholders all sit in
    // the viewport at once, which would start rendering the whole document.
    layout();

    const io = new IntersectionObserver((entries) => {
      if (destroyed) return;
      for (const entry of entries) {
        const no = Number(entry.target.dataset.page);
        const p = pages[no - 1];
        if (!p) continue;
        if (entry.isIntersecting) {
          visible.add(no);
          draw(p);
        } else {
          visible.delete(no);
          if (p.task) release(p);
        }
      }
      trimCache();
    }, { root: scroll, rootMargin: '320px 0px' });
    for (const p of pages) io.observe(p.el);

    function scrollToPage(no) {
      const p = pages[clamp(no, 1, pageCount) - 1];
      if (!p) return;
      scroll.scrollTop = p.el.offsetTop - 10;
      setCurrent(no);
    }

    function setCurrent(no) {
      current = clamp(no, 1, pageCount);
      pageInput.value = String(current);
      prev.disabled = current <= 1;
      next.disabled = current >= pageCount;
    }

    let raf = 0;
    scroll.addEventListener('scroll', () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const top = scroll.scrollTop + 80;
        let hit = 1, last = pages.length;
        while (hit < last) {
          const mid = Math.ceil((hit + last) / 2);
          if (pages[mid - 1].el.offsetTop <= top) hit = mid;
          else last = mid - 1;
        }
        if (hit !== current) setCurrent(hit);
      });
    });

    prev.addEventListener('click', () => scrollToPage(current - 1));
    next.addEventListener('click', () => scrollToPage(current + 1));
    pageInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const n = Number(pageInput.value);
      if (Number.isFinite(n)) scrollToPage(n);
      else pageInput.value = String(current);
      pageInput.blur();
    });
    pageInput.addEventListener('blur', () => { pageInput.value = String(current); });
    const setOwnZoom = (v) => {
      const nextZoom = clamp(Math.round(v * 100) / 100, 0.4, 3);
      if (nextZoom === zoom) return;
      zoom = nextZoom;
      layout();
    };
    zoomOut.addEventListener('click', () => setOwnZoom(zoom - 0.15));
    zoomIn.addEventListener('click', () => setOwnZoom(zoom + 0.15));
    zoomLabel.addEventListener('click', () => setOwnZoom(1));

    function resize() {
      if (destroyed || !scroll.clientWidth) return;
      if (widthFor() !== pageWidth || dpr !== pixelRatio()) layout(true);
    }
    const ro = window.ResizeObserver ? new ResizeObserver(resize) : null;
    if (ro) ro.observe(scroll);
    // A monitor change can keep exactly the same CSS width.
    let resolution;
    function watchResolution() {
      resolution?.removeEventListener('change', watchResolution);
      if (destroyed) return;
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution.addEventListener('change', watchResolution);
      resize();
    }
    watchResolution();

    setCurrent(1);

    /** Which page the client rectangle sits on, with percentages inside it. */
    function pageAt(rect) {
      let best = null;
      let bestArea = 0;
      for (const p of pages) {
        const r = p.el.getBoundingClientRect();
        const ix = Math.max(0, Math.min(r.right, rect.x + rect.width) - Math.max(r.left, rect.x));
        const iy = Math.max(0, Math.min(r.bottom, rect.y + rect.height) - Math.max(r.top, rect.y));
        const area = ix * iy;
        if (area > bestArea) { bestArea = area; best = p; }
      }
      if (!best) return null;
      const r = best.el.getBoundingClientRect();
      return {
        kind: 'pdf',
        page: best.no,
        total: pageCount,
        x: pct(clamp(rect.x - r.left, 0, r.width), r.width),
        y: pct(clamp(rect.y - r.top, 0, r.height), r.height),
        w: pct(Math.min(rect.width, r.width), r.width),
        h: pct(Math.min(rect.height, r.height), r.height)
      };
    }

    function destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      resolution?.removeEventListener('change', watchResolution);
      io.disconnect();
      if (ro) ro.disconnect();
      for (const p of pages) release(p);
      try { task.destroy(); } catch (_) {}
    }

    return {
      pageAt,
      destroy,
      pageCount,
      /** Shown size relative to the page's own size; 1 is 100%. */
      zoom: () => pageWidth / natural.width,
      /** Redraws like a resize does: the last bitmap stretches until the zoom settles. */
      setZoom: (value) => {
        sizing = value;
        layout(true);
      },
      onZoom: (fn) => { onZoom = fn; },
      scrollTop: () => scroll.scrollTop,
      scrollTo: (top) => { scroll.scrollTop = Number(top) || 0; }
    };
  }

  return { mount };
  };
})();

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
  const DPR = Math.min(window.devicePixelRatio || 1, 2);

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
   * @param {HTMLElement} host empty container inside the preview document
   * @param {{ file: string, read: (file: string) => Promise<Uint8Array>, h: Function, tr: Function }} opts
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
    const pages = []; // { no, page, base, el, canvas, task, drawn, seen }

    const root = h('div.fp-pdf');
    const bar = h('div.fp-pdf-bar');
    const prev = h('button.fp-pdf-btn', { type: 'button', title: tr('上一页'), html: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M10 3 L5 8 L10 13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' });
    const next = h('button.fp-pdf-btn', { type: 'button', title: tr('下一页'), html: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M6 3 L11 8 L6 13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' });
    const pageInput = h('input.fp-pdf-page-input', { type: 'text', inputmode: 'numeric', value: '1', 'aria-label': tr('页码') });
    const pageTotal = h('span.fp-pdf-page-total', { text: `/ ${pageCount}` });
    const zoomOut = h('button.fp-pdf-btn', { type: 'button', title: tr('缩小'), text: '−' });
    const zoomIn = h('button.fp-pdf-btn', { type: 'button', title: tr('放大'), text: '+' });
    const zoomLabel = h('button.fp-pdf-btn.fp-pdf-fit', { type: 'button', title: tr('适合宽度'), text: '100%' });
    bar.append(prev, pageInput, pageTotal, next, h('span.fp-pdf-spacer'), zoomOut, zoomLabel, zoomIn);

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
      pages.push({ no: i, page, base, el, canvas: null, task: null, drawn: false, seen: 0 });
    }
    loading.remove();

    let zoom = 1; // 1 = fit width
    let fitWidth = 0;
    let current = 1;
    let destroyed = false;

    function widthFor() {
      const avail = Math.max(240, scroll.clientWidth - 48);
      return Math.min(avail, Math.round(pages[0] && pages[0].base.width ? pages[0].base.width : 900));
    }

    function layout() {
      fitWidth = widthFor();
      for (const p of pages) {
        const w = Math.round(fitWidth * zoom);
        p.el.style.width = `${w}px`;
        p.el.style.height = `${Math.round(w * (p.base.height / p.base.width))}px`;
        if (p.drawn) draw(p); // resized: redraw at the new pixel size
      }
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    }

    function lru() {
      const alive = pages.filter((p) => p.canvas);
      if (alive.length <= MAX_CANVASES) return;
      // Never evict a page the user is looking at: its observer event has
      // already fired, so it would stay blank until scrolled away and back.
      const idle = alive.filter((p) => !visible.has(p.no));
      const pool = idle.length ? idle : alive;
      pool.sort((a, b) => a.seen - b.seen);
      for (const p of pool.slice(0, Math.max(0, alive.length - MAX_CANVASES))) {
        if (p.task) { try { p.task.cancel(); } catch (_) {} p.task = null; }
        if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; p.canvas.remove(); }
        p.canvas = null;
        p.drawn = false;
      }
    }

    async function draw(p) {
      if (destroyed) return;
      const my = (p.token = (p.token || 0) + 1);
      p.seen = Date.now();
      const w = Math.round(fitWidth * zoom);
      if (!w) return;
      const scale = w / p.base.width;
      const viewport = p.page.getViewport({ scale: scale * DPR });
      if (!p.canvas) {
        p.canvas = h('canvas.fp-pdf-canvas');
        p.el.appendChild(p.canvas);
      }
      p.canvas.width = Math.max(1, Math.round(viewport.width));
      p.canvas.height = Math.max(1, Math.round(viewport.height));
      p.canvas.style.width = `${w}px`;
      p.canvas.style.height = `${Math.round(w * (p.base.height / p.base.width))}px`;
      if (p.task) { try { p.task.cancel(); } catch (_) {} }
      const task = p.page.render({ canvasContext: p.canvas.getContext('2d'), viewport });
      p.task = task;
      try {
        await task.promise;
        if (destroyed || my !== p.token) return;
        p.drawn = true;
        p.el.classList.add('drawn');
        lru();
      } catch (err) {
        if (!(err && err.name === 'RenderingCancelledException')) p.el.classList.add('failed');
      }
    }

    // Place every page before observing: zero-height placeholders all sit in
    // the viewport at once, which would start rendering the whole document.
    layout();

    const visible = new Set();
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const no = Number(entry.target.dataset.page);
        const p = pages[no - 1];
        if (!p) continue;
        if (entry.isIntersecting) {
          visible.add(no);
          draw(p);
        } else {
          visible.delete(no);
        }
      }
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
        let hit = 1;
        for (const p of pages) {
          if (p.el.offsetTop <= top) hit = p.no;
          else break;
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
    const setZoom = (v) => {
      const nextZoom = clamp(Math.round(v * 100) / 100, 0.4, 3);
      if (nextZoom === zoom) return;
      zoom = nextZoom;
      for (const p of pages) { p.drawn = false; p.el.classList.remove('drawn'); }
      layout();
      for (const no of visible) draw(pages[no - 1]);
    };
    zoomOut.addEventListener('click', () => setZoom(zoom - 0.15));
    zoomIn.addEventListener('click', () => setZoom(zoom + 0.15));
    zoomLabel.addEventListener('click', () => setZoom(1));

    const ro = window.ResizeObserver ? new ResizeObserver(() => {
      const w = widthFor();
      if (Math.abs(w - fitWidth) > 2) layout();
    }) : null;
    if (ro) ro.observe(scroll);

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
      io.disconnect();
      if (ro) ro.disconnect();
      for (const p of pages) {
        if (p.task) { try { p.task.cancel(); } catch (_) {} }
        if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; }
      }
      try { task.destroy(); } catch (_) {}
    }

    return {
      pageAt,
      destroy,
      pageCount,
      scrollTop: () => scroll.scrollTop,
      scrollTo: (top) => { scroll.scrollTop = Number(top) || 0; }
    };
  }

  return { mount };
  };
})();

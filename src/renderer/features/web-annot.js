'use strict';

/*
 * Box annotations inside the in-app browser.
 *
 * The page owns the boxes: they live in a shadow root, are fixed to the
 * viewport and follow the element under them through inner scrolls, window
 * scrolls and layout changes. The panel only mirrors their state into the
 * composer annotation strip and takes the crop.
 *
 * `page` is injected with Function.prototype.toString(), so it must not use
 * anything from this file's scope. Everything it needs is declared inside.
 */
(function () {
  const features = (window.Features = window.Features || {});

  function page(labels, placeBubble) {
    const VERSION = 3;
    if (window.__cocodeAnnot && window.__cocodeAnnot.version >= VERSION) return true;

    const MAX = 8;
    const MIN = 12;
    const HOST_ATTR = 'data-cocode-annot';
    const anns = [];
    let seq = 0;
    let version = 1;
    let waiter = null;
    let bumpTimer = 0;
    let captureDepth = 0;
    let marquee = null;
    let select = null;
    const epoch = 'e_' + Date.now() + '_' + Math.random().toString(36).slice(2);

    const host = document.createElement('div');
    host.setAttribute(HOST_ATTR, '');
    host.style.cssText = 'position:fixed;inset:0;width:0;height:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    const css = `
      :host { all: initial; }
      .wrap { position: fixed; inset: 0; pointer-events: none;
        font: 12.5px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
        color: #1d1d1f; }
      .box { position: fixed; left: 0; top: 0; box-sizing: border-box; border: 1.5px dashed #5b7fa6;
        border-radius: 5px; background: rgba(91,127,166,.10); pointer-events: auto;
        cursor: move; touch-action: none; }
      .box.active { border-style: solid; background: rgba(91,127,166,.16); }
      .box .x, .bubble .x { position: absolute; border: 0; padding: 0; margin: 0;
        display: inline-flex; align-items: center; justify-content: center;
        border-radius: 50%; background: rgba(255,255,255,.9); color: #6f6559;
        font: 13px/1 -apple-system, "PingFang SC", sans-serif; cursor: pointer; }
      .box .x { right: 3px; top: 3px; width: 18px; height: 18px; opacity: .75; }
      .box .x:hover, .bubble .x:hover { opacity: 1; background: #fff; }
      .h { position: absolute; width: 9px; height: 9px; box-sizing: border-box;
        border-radius: 2px; background: #fff; border: 1.5px solid #5b7fa6; }
      .h.nw { left: -5px; top: -5px; cursor: nwse-resize; }
      .h.ne { right: -5px; top: -5px; cursor: nesw-resize; }
      .h.sw { left: -5px; bottom: -5px; cursor: nesw-resize; }
      .h.se { right: -5px; bottom: -5px; cursor: nwse-resize; }
      .bubble { position: fixed; left: 0; top: 0; box-sizing: border-box; width: 260px;
        max-width: calc(100vw - 24px); padding: 9px 10px; pointer-events: auto;
        background: #fff; border: 1px solid #c9c9cf; border-radius: 10px;
        box-shadow: 0 10px 28px rgba(0,0,0,.18); }
      .head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
      .idx { font-size: 10.5px; font-weight: 600; color: #a8794f; }
      .bubble .x { position: static; margin-left: auto; width: 18px; height: 18px;
        background: transparent; color: #8a8a8e; font-size: 13px; }
      .note { display: block; width: 100%; box-sizing: border-box; min-height: 46px;
        max-height: 120px; resize: vertical; padding: 6px 8px; border-radius: 7px;
        border: 1px solid #d6d6da; background: #fff; color: #1d1d1f;
        font: inherit; font-size: 12px; line-height: 1.5; outline: none; }
      .note:focus { border-color: #9a9aa2; }
      .foot { min-height: 15px; margin-top: 5px; font-size: 10px; color: #8a8a8e; }
      .marquee { position: fixed; box-sizing: border-box; display: none;
        border: 1.5px solid #5b7fa6; border-radius: 4px;
        background: rgba(91,127,166,.12); pointer-events: none; }
      .toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
        padding: 7px 12px; border-radius: 999px; background: rgba(32,32,35,.92);
        color: #fff; font-size: 11.5px; opacity: 0; transition: opacity .15s ease; }
      .toast.show { opacity: 1; }
      .wrap.capturing .box, .wrap.capturing .bubble, .wrap.capturing .marquee {
        visibility: hidden !important; }
      .wrap.dragging .bubble { visibility: hidden !important; }
      .bubble.folded { width: auto; padding: 2px 6px; }
      .bubble.folded .head { margin: 0; }
      .bubble.folded .note, .bubble.folded .foot { display: none; }
      .box.folded { pointer-events: none; background: transparent; }
      .box.folded > *, .box.folded::before { pointer-events: auto; }
      .box.folded::before { content: ''; position: absolute; top: -3px; left: 5px; right: 5px; height: 7px; }
      .fold { margin-left: auto; border: 0; background: transparent; color: inherit; cursor: pointer; }
      @media (prefers-color-scheme: dark) {
        .wrap { color: #f5f5f7; }
        .bubble { background: #2c2c2e; border-color: #48484a; }
        .note { background: #1c1c1e; color: #f5f5f7; border-color: #48484a; }
        .box .x { background: rgba(44,44,46,.92); color: #d1d1d6; }
      }
    `;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    // A constructed stylesheet is not blocked by a page's style-src (strict CSP
    // is common); older engines get a plain style element.
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    } catch (_) {
      const style = document.createElement('style');
      style.textContent = css;
      shadow.appendChild(style);
    }
    shadow.appendChild(wrap);
    marquee = document.createElement('div');
    marquee.className = 'marquee';
    wrap.appendChild(marquee);
    (document.documentElement || document.body).appendChild(host);

    const mod = () => ((navigator.platform || '').indexOf('Mac') >= 0 ? 'meta' : 'ctrl');
    const isMod = (e) => (mod() === 'meta' ? e.metaKey : e.ctrlKey);
    const inside = (e) => {
      const path = e.composedPath ? e.composedPath() : [];
      return path.indexOf(host) >= 0 || (e.target && e.target.closest && e.target.closest('[' + HOST_ATTR + ']'));
    };
    const find = (id) => anns.find((a) => a.id === id);

    function notify(now) {
      clearTimeout(bumpTimer);
      const fire = () => {
        version += 1;
        const w = waiter;
        waiter = null;
        if (w) w();
      };
      if (now) fire();
      else bumpTimer = setTimeout(fire, 140);
    }

    function snapshot() {
      return anns.map((a) => ({
        id: a.id,
        note: a.note,
        rev: a.rev || 1,
        rect: {
          x: Math.round(a.rect.x), y: Math.round(a.rect.y),
          width: Math.round(a.rect.width), height: Math.round(a.rect.height)
        },
        page: {
          x: Math.round(a.rect.x + window.scrollX), y: Math.round(a.rect.y + window.scrollY),
          w: Math.round(a.rect.width), h: Math.round(a.rect.height),
          scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY)
        },
        url: location.href
      }));
    }

    function nextChange(since) {
      if (Number(since) !== version) return Promise.resolve({ version, epoch, list: snapshot() });
      const old = waiter;
      return new Promise((resolve) => {
        waiter = () => resolve({ version, epoch, list: snapshot() });
        if (old) old();
      });
    }

    function pick(x, y) {
      if (!(x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight)) return document.body || document.documentElement;
      const list = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [document.elementFromPoint(x, y)];
      for (const el of list) {
        if (!el || el === host || (el.hasAttribute && el.hasAttribute(HOST_ATTR))) continue;
        if (el === document.body) continue;
        return el;
      }
      return document.documentElement;
    }

    function resolveRect(a) {
      if (a.dragging) return a.rect;
      const el = a.anchor;
      if (el && el.isConnected !== false && document.documentElement.contains(el)) {
        const r = el.getBoundingClientRect();
        return { x: r.left + a.off.x, y: r.top + a.off.y, width: a.size.w, height: a.size.h };
      }
      return { x: a.page.x - window.scrollX, y: a.page.y - window.scrollY, width: a.size.w, height: a.size.h };
    }

    function measure(a) {
      a._bw = a.bubble.offsetWidth || 260;
      a._bh = a.bubble.offsetHeight || 148;
      a._dirty = true;
    }

    function paint(a) {
      const r = a.rect;
      // Transform, not left/top: scrolling moves the box every frame, and the
      // compositor can follow a transform without a layout pass.
      a.box.style.transform = `translate3d(${r.x}px, ${r.y}px, 0)`;
      const width = Math.max(1, Math.round(r.width)) + 'px';
      const height = Math.max(1, Math.round(r.height)) + 'px';
      if (a.box.style.width !== width) a.box.style.width = width;
      if (a.box.style.height !== height) a.box.style.height = height;
      const bw = a._bw || 260;
      const bh = a._bh || 148;
      const { left, top } = placeBubble(r, bw, bh, {
        left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight
      });
      a.bubble.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      const visible = r.x + r.width > 0 && r.x < window.innerWidth && r.y + r.height > 0 && r.y < window.innerHeight;
      a.bubble.style.visibility = visible ? 'visible' : 'hidden';
      a.box.style.visibility = visible ? 'visible' : 'hidden';
      a._dirty = false;
    }

    function layout() {
      let changed = false;
      for (const a of anns) {
        const r = resolveRect(a);
        if (Math.abs(r.x - a.rect.x) > 0.5 || Math.abs(r.y - a.rect.y) > 0.5 ||
            Math.abs(r.width - a.rect.width) > 0.5 || Math.abs(r.height - a.rect.height) > 0.5) changed = true;
        a.rect = r;
        a.size = { w: r.width, h: r.height };
        if (changed || a._dirty) paint(a);
      }
      return changed;
    }

    function reanchor(a) {
      a.size = { w: a.rect.width, h: a.rect.height };
      const el = pick(a.rect.x + a.rect.width / 2, a.rect.y + a.rect.height / 2) ||
        pick(a.rect.x + 2, a.rect.y + 2);
      a.page = { x: a.rect.x + window.scrollX, y: a.rect.y + window.scrollY };
      if (el) {
        const r = el.getBoundingClientRect();
        a.anchor = el;
        a.off = { x: a.rect.x - r.left, y: a.rect.y - r.top };
      } else {
        a.anchor = null;
        a.off = null;
      }
    }

    function rename() {
      anns.forEach((a, i) => { a.idx.textContent = labels.index.replace('{0}', String(i + 1)); });
    }

    function foot(a) {
      if (!a.foot) return;
      a.foot.textContent = labels.foot;
    }

    function remove(a) {
      const at = anns.indexOf(a);
      if (at < 0) return;
      anns.splice(at, 1);
      a.box.remove();
      a.bubble.remove();
      if (a._ro) a._ro.disconnect();
      rename();
      notify(true);
    }

    function startDrag(a, mode, ev, handle) {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      const start = { x: ev.clientX, y: ev.clientY };
      const base = { ...a.rect };
      a.dragging = true;
      wrap.classList.add('dragging');
      a.box.classList.add('active');
      try { ev.target.setPointerCapture && ev.target.setPointerCapture(ev.pointerId); } catch (_) {}
      const move = (e) => {
        if (e.pointerId !== ev.pointerId) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        let r;
        if (mode === 'move') {
          r = { x: base.x + dx, y: base.y + dy, width: base.width, height: base.height };
        } else {
          let left = base.x, top = base.y, right = base.x + base.width, bottom = base.y + base.height;
          if (handle.indexOf('w') >= 0) left += dx;
          if (handle.indexOf('e') >= 0) right += dx;
          if (handle.indexOf('n') >= 0) top += dy;
          if (handle.indexOf('s') >= 0) bottom += dy;
          if (right - left < 24) { if (handle.indexOf('w') >= 0) left = right - 24; else right = left + 24; }
          if (bottom - top < 24) { if (handle.indexOf('n') >= 0) top = bottom - 24; else bottom = top + 24; }
          r = { x: left, y: top, width: right - left, height: bottom - top };
        }
        a.rect = clamp(r);
        paint(a);
      };
      const up = (e) => {
        if (e.pointerId !== undefined && e.pointerId !== ev.pointerId) return;
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', up, true);
        window.removeEventListener('pointercancel', up, true);
        window.removeEventListener('blur', up);
        if (e.type !== 'pointerup') a.rect = base;
        wrap.classList.remove('dragging');
        a.dragging = false;
        a.box.classList.remove('active');
        reanchor(a);
        paint(a);
        a.rev = (a.rev || 1) + 1;
        layout();
        notify(true);
      };
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', up, true);
      window.addEventListener('pointercancel', up, true);
      window.addEventListener('blur', up);
    }

    function clamp(r) {
      const width = Math.max(24, Math.min(window.innerWidth, Math.round(r.width)));
      const height = Math.max(24, Math.min(window.innerHeight, Math.round(r.height)));
      return {
        x: Math.max(0, Math.min(window.innerWidth - width, Math.round(r.x))),
        y: Math.max(0, Math.min(window.innerHeight - height, Math.round(r.y))),
        width, height
      };
    }

    function build(a) {
      const box = document.createElement('div');
      box.className = 'box';
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'x';
      del.title = labels.remove;
      del.textContent = '×';
      del.addEventListener('pointerdown', (e) => e.stopPropagation());
      del.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); remove(a); });
      box.appendChild(del);
      ['nw', 'ne', 'sw', 'se'].forEach((pos) => {
        const h = document.createElement('i');
        h.className = 'h ' + pos;
        h.addEventListener('pointerdown', (e) => {
          e.preventDefault(); e.stopPropagation();
          startDrag(a, 'resize', e, pos);
        });
        box.appendChild(h);
      });
      box.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.x') || e.target.closest('.h')) return;
        e.preventDefault(); e.stopPropagation();
        startDrag(a, 'move', e, '');
      });

      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      const head = document.createElement('div');
      head.className = 'head';
      const idx = document.createElement('span');
      idx.className = 'idx';
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'x';
      x.title = labels.remove;
      x.textContent = '×';
      x.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); remove(a); });
      const fold = document.createElement('button');
      fold.type = 'button';
      fold.className = 'fold';
      const setFold = (collapsed) => {
        bubble.classList.toggle('folded', collapsed);
        box.classList.toggle('folded', collapsed);
        fold.textContent = collapsed ? '+' : '−';
        fold.title = collapsed ? labels.expand : labels.collapse;
        fold.setAttribute('aria-label', fold.title);
        fold.setAttribute('aria-expanded', String(!collapsed));
      };
      setFold(false);
      fold.addEventListener('click', () => {
        setFold(!bubble.classList.contains('folded'));
        measure(a);
        paint(a);
      });
      head.append(idx, fold, x);
      const ta = document.createElement('textarea');
      ta.className = 'note';
      ta.rows = 2;
      ta.placeholder = labels.placeholder;
      ta.spellcheck = false;
      ta.addEventListener('input', () => { a.note = ta.value; foot(a); notify(false); });
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ta.blur(); }
        else if (e.key === 'Escape') { e.preventDefault(); ta.blur(); }
      });
      const state = document.createElement('div');
      state.className = 'foot';
      bubble.append(head, ta, state);
      bubble.addEventListener('pointerdown', (e) => e.stopPropagation());

      a.box = box;
      a.bubble = bubble;
      a.idx = idx;
      a.ta = ta;
      a.foot = state;
      ta.value = a.note || '';
      foot(a);
      wrap.append(box, bubble);
      measure(a);
      if (window.ResizeObserver) {
        a._ro = new ResizeObserver(() => { measure(a); scheduleLayout(); });
        a._ro.observe(bubble);
      }
    }

    function create(r, anchorEl, opts = {}) {
      if (!opts.restore && anns.length >= MAX) {
        const t = document.createElement('div');
        t.className = 'toast show';
        t.textContent = labels.limit;
        wrap.appendChild(t);
        setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 200); }, 1800);
        return null;
      }
      const rect = opts.restore ? { x: r.x, y: r.y, width: r.width, height: r.height } : clamp(r);
      const a = {
        id: opts.id || ('a_' + Date.now() + '_' + (++seq)),
        note: opts.note || '',
        rev: opts.rev || 1,
        rect,
        size: { w: rect.width, h: rect.height },
        anchor: null,
        off: null,
        page: { x: rect.x + window.scrollX, y: rect.y + window.scrollY },
        dragging: false
      };
      build(a);
      anns.push(a);
      if (opts.restore) {
        const pr = opts.page || { x: rect.x + window.scrollX, y: rect.y + window.scrollY, w: rect.width, h: rect.height };
        a.page = { x: pr.x, y: pr.y };
        a.rect = { x: pr.x - window.scrollX, y: pr.y - window.scrollY, width: pr.w, height: pr.h };
        a.size = { w: a.rect.width, h: a.rect.height };
      } else if (anchorEl && anchorEl !== host && !(anchorEl.hasAttribute && anchorEl.hasAttribute(HOST_ATTR))) {
        const ar = anchorEl.getBoundingClientRect();
        a.anchor = anchorEl;
        a.off = { x: a.rect.x - ar.left, y: a.rect.y - ar.top };
      } else {
        reanchor(a);
      }
      layout();
      rename();
      scheduleLayout();
      notify(true);
      if (!opts.restore) setTimeout(() => { try { a.ta.focus(); } catch (_) {} }, 0);
      return a;
    }

    function normalize(start, end, min) {
      const x = Math.min(start.x, end.x);
      const y = Math.min(start.y, end.y);
      const width = Math.abs(end.x - start.x);
      const height = Math.abs(end.y - start.y);
      if (width < min || height < min) return null;
      return { x, y, width, height };
    }

    function showMarquee(r) {
      marquee.style.left = Math.round(r.x) + 'px';
      marquee.style.top = Math.round(r.y) + 'px';
      marquee.style.width = Math.max(1, Math.round(r.width)) + 'px';
      marquee.style.height = Math.max(1, Math.round(r.height)) + 'px';
      marquee.style.display = 'block';
    }

    function hideMarquee() {
      marquee.style.display = 'none';
    }

    let layoutFrame = 0;
    function scheduleLayout() {
      if (layoutFrame) return;
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = 0;
        if (layout()) notify(false);
      });
    }

    // ---- page events -------------------------------------------------------
    const onDown = (e) => {
      if (!isMod(e) || e.button !== 0 || inside(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const start = { x: e.clientX, y: e.clientY };
      select = { start, anchor: pick(start.x, start.y) };
      showMarquee({ x: start.x, y: start.y, width: 0, height: 0 });
    };
    const onMove = (e) => {
      if (!select) return;
      e.preventDefault();
      e.stopPropagation();
      const r = normalize(select.start, { x: e.clientX, y: e.clientY }, 0);
      if (r) showMarquee(r);
    };
    const onUp = (e) => {
      if (!select) return;
      e.preventDefault();
      e.stopPropagation();
      const r = normalize(select.start, { x: e.clientX, y: e.clientY }, MIN);
      const anchorEl = select.anchor;
      select = null;
      hideMarquee();
      if (r) create(r, anchorEl);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', () => { select = null; hideMarquee(); }, true);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && select) {
        e.preventDefault(); e.stopPropagation();
        select = null; hideMarquee();
      }
    }, true);
    window.addEventListener('scroll', scheduleLayout, true);
    window.addEventListener('resize', scheduleLayout);

    window.__cocodeAnnot = {
      version: VERSION,
      nextChange,
      snapshot: () => ({ version, epoch, list: snapshot() }),
      previewRect: (id) => { const a = find(id); return a ? { ...a.rect } : null; },
      captureMode(enabled) {
        captureDepth = Math.max(0, captureDepth + (enabled ? 1 : -1));
        wrap.classList.toggle('capturing', captureDepth > 0);
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      },
      remove: (id) => { const a = find(id); if (a) remove(a); },
      restore(list) {
        let changed = false;
        for (const w of Array.isArray(list) ? list : []) {
          if (!w || !w.id || find(w.id)) continue;
          const pr = w.page || { x: w.rect.x + window.scrollX, y: w.rect.y + window.scrollY, w: w.rect.width, h: w.rect.height };
          create({ x: pr.x, y: pr.y, width: pr.w, height: pr.h }, null, {
            id: w.id, note: w.note || '', rev: w.rev || 1, page: pr, restore: true
          });
          changed = true;
        }
        if (changed) notify(true);
        return changed;
      },
      clear() {
        select = null;
        hideMarquee();
        for (const a of anns.slice()) {
          if (a._ro) a._ro.disconnect();
          a.box.remove(); a.bubble.remove();
        }
        anns.length = 0;
        notify(true);
      },
      hide() {},
      count: () => anns.length
    };
    return true;
  }

  function inject(view) {
    if (!view || typeof view.executeJavaScript !== 'function') return Promise.resolve(false);
    // The page function is idempotent, so two activations of the same tab may
    // both call it; a shared promise would make the second tab wait for the
    // first and never inject at all.
    const tr = window.I18N?.t || ((key) => key);
    const labels = {
      index: tr('批注 {0}'), remove: tr('删除批注'), foot: tr('会随下一条消息一起发出'),
      placeholder: tr('在这里添加批注'), limit: tr('最多同时放 8 条批注，先删掉一条再框选'),
      collapse: tr('收起批注'), expand: tr('展开批注')
    };
    return view.executeJavaScript(`(${page.toString()})(${JSON.stringify(labels)}, ${window.PreviewAnnotation.placeBubble.toString()})`, true)
      .then((ok) => Boolean(ok))
      .catch(() => false);
  }

  // No app.js helpers are needed: the page function is self-contained and the
  // panel only calls inject(). Kept as a factory so renderer-features.test.cjs
  // can hold every feature to the same dependency rule.
  // The factory takes no dependencies; the empty pattern keeps the shared
  // feature signature that renderer-features.test.cjs enforces.
  // oxlint-disable-next-line no-empty-pattern
  features.webAnnot = function ({}) {
    return { page, inject };
  };
})();

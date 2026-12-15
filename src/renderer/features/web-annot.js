'use strict';

/*
 * Box annotations inside the in-app browser.
 *
 * The page owns the boxes: they live in a shadow root, are fixed to the
 * viewport and follow the element under them through inner scrolls, window
 * scrolls and layout changes. The panel only mirrors their state into the
 * composer annotation strip and takes the crop.
 *
 * Annotation mode is entered from the browser toolbar (panel calls setMode).
 * Hovering highlights the element under the pointer; a click selects that
 * element and attaches its (non-sensitive) metadata to the annotation, while
 * dragging draws a region marquee. Escape leaves the mode.
 *
 * `page` is injected with Function.prototype.toString(), so it must not use
 * anything from this file's scope. Everything it needs is declared inside.
 */
(function () {
  const features = (window.Features = window.Features || {});

  function page(labels, placeBubble) {
    const VERSION = 4;
    if (window.__cocodeAnnot && window.__cocodeAnnot.version >= VERSION) return true;

    const MAX = 8;
    const MIN = 12;
    const DRAG_THRESHOLD = 4;
    const HOST_ATTR = 'data-cocode-annot';
    const anns = [];
    let seq = 0;
    let version = 1;
    let waiter = null;
    let bumpTimer = 0;
    let captureDepth = 0;
    let marquee = null;
    let select = null;
    let annotMode = false;
    let hoverTarget = null;
    let cursorSheet = null;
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
      .box.element { border-style: solid; border-color: #0069FB; background: rgba(0,105,251,.06); }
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
      .hover-box { position: fixed; left: 0; top: 0; box-sizing: border-box; display: none;
        border: 2px solid #0069FB; border-radius: 2px; background: rgba(0,105,251,.06);
        pointer-events: none; }
      .marquee { position: fixed; box-sizing: border-box; display: none;
        border: 1.5px dashed #0069FB; border-radius: 4px;
        background: rgba(0,105,251,.08); pointer-events: none; }
      .mode-hint { position: fixed; left: 50%; top: 12px; transform: translateX(-50%);
        display: none; padding: 6px 12px; border-radius: 999px; white-space: nowrap;
        background: rgba(32,32,35,.92); color: #fff; font-size: 11.5px;
        pointer-events: none; box-shadow: 0 4px 14px rgba(0,0,0,.18); }
      .wrap.mode .mode-hint { display: block; }
      .toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
        padding: 7px 12px; border-radius: 999px; background: rgba(32,32,35,.92);
        color: #fff; font-size: 11.5px; opacity: 0; transition: opacity .15s ease; }
      .toast.show { opacity: 1; }
      .wrap.capturing .box, .wrap.capturing .bubble, .wrap.capturing .marquee,
      .wrap.capturing .hover-box, .wrap.capturing .mode-hint {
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
    const hoverBox = document.createElement('div');
    hoverBox.className = 'hover-box';
    wrap.appendChild(hoverBox);
    const modeHint = document.createElement('div');
    modeHint.className = 'mode-hint';
    modeHint.textContent = labels.modeHint || '';
    wrap.appendChild(modeHint);
    marquee = document.createElement('div');
    marquee.className = 'marquee';
    wrap.appendChild(marquee);
    (document.documentElement || document.body).appendChild(host);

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
        kind: a.kind,
        element: a.element || null,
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
      if (Number(since) !== version) return Promise.resolve({ version, epoch, mode: annotMode, list: snapshot() });
      const old = waiter;
      return new Promise((resolve) => {
        waiter = () => resolve({ version, epoch, mode: annotMode, list: snapshot() });
        if (old) old();
      });
    }

    // ---- Element picking ---------------------------------------------------

    /*
     * Finds the deepest element at a point, descending through open shadow
     * roots. Our own overlay and the page background (html/body) are skipped so
     * a click on empty space does not create a full-page box.
     */
    function pickElementAt(x, y) {
      if (!(x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight)) return null;
      let root = document;
      let chosen = null;
      for (let depth = 0; depth < 12; depth++) {
        let list = [];
        try {
          list = root.elementsFromPoint ? root.elementsFromPoint(x, y) : [root.elementFromPoint(x, y)];
        } catch (_) { list = []; }
        let found = null;
        let fallback = null;
        for (const node of list) {
          if (!node || node.nodeType !== 1) continue;
          if (node === host || (node.hasAttribute && node.hasAttribute(HOST_ATTR))) continue;
          if (node === document.body || node === document.documentElement) {
            if (!fallback) fallback = node;
            continue;
          }
          found = node;
          break;
        }
        const nextEl = found || (chosen ? null : fallback);
        if (!nextEl) break;
        chosen = nextEl;
        if (nextEl.shadowRoot && typeof nextEl.shadowRoot.elementFromPoint === 'function') {
          root = nextEl.shadowRoot;
          continue;
        }
        break;
      }
      if (!chosen || chosen === document.body || chosen === document.documentElement) return null;
      return chosen;
    }

    function pick(x, y) {
      return pickElementAt(x, y) || document.body || document.documentElement;
    }

    // ---- Element metadata --------------------------------------------------

    function squash(v) {
      return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    }

    function cut(v, n) {
      const s = squash(v);
      return s.length > n ? s.slice(0, n - 1) + '…' : s;
    }

    function escapeSel(v) {
      const s = String(v == null ? '' : v);
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
      return s.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
    }

    function escapeAttr(v) {
      return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }

    function tagOf(el) {
      return String(el && el.tagName || '').toLowerCase() || 'div';
    }

    function simpleClasses(el) {
      const out = [];
      const raw = String((el.getAttribute && el.getAttribute('class')) || '');
      for (const c of raw.split(/\s+/)) {
        if (!c || c.length > 32 || !/^[a-zA-Z_]/.test(c) || /[^a-zA-Z0-9_-]/.test(c)) continue;
        if (out.indexOf(c) < 0) out.push(c);
        if (out.length >= 2) break;
      }
      return out;
    }

    function isUniqueIn(scope, sel) {
      if (!sel || !scope || typeof scope.querySelectorAll !== 'function') return false;
      try { return scope.querySelectorAll(sel).length === 1; } catch (_) { return false; }
    }

    function stableAttrSelector(el, scope) {
      const id = el.id ? String(el.id) : '';
      if (id) {
        const sel = '#' + escapeSel(id);
        if (isUniqueIn(scope, sel)) return sel;
      }
      const attrs = ['data-testid', 'data-test', 'data-qa', 'aria-label', 'name'];
      for (const name of attrs) {
        const val = el.getAttribute && el.getAttribute(name);
        if (!val) continue;
        const sel = `[${name}="${escapeAttr(val)}"]`;
        if (isUniqueIn(scope, sel)) return sel;
      }
      return '';
    }

    function selectorWithin(el, scope) {
      if (!el || el.nodeType !== 1 || el === scope) return '';
      const stable = stableAttrSelector(el, scope);
      if (stable) return stable.slice(0, 300);
      const parts = [];
      let cur = el;
      for (let depth = 0; depth < 5 && cur && cur.nodeType === 1 && cur !== scope; depth++) {
        if (cur === document.body || cur === document.documentElement) break;
        let part = tagOf(cur);
        const id = cur.id ? String(cur.id) : '';
        if (id) {
          const unique = '#' + escapeSel(id);
          if (isUniqueIn(scope, unique)) { parts.unshift(unique); break; }
          part += '#' + escapeSel(id);
        } else {
          const classes = simpleClasses(cur);
          if (classes.length) part += '.' + classes.join('.');
        }
        const parent = cur.parentElement;
        if (parent && !isUniqueIn(scope, part)) {
          let same = 0;
          let index = 1;
          for (const child of parent.children) {
            if (child.tagName === cur.tagName) {
              same += 1;
              if (child === cur) index = same;
            }
          }
          if (same > 1) part += `:nth-of-type(${index})`;
        }
        parts.unshift(part);
        const joined = parts.join(' > ');
        if (isUniqueIn(scope, joined)) return joined.slice(0, 300);
        cur = parent;
      }
      return parts.join(' > ').slice(0, 300);
    }

    function selectorFor(el) {
      const chain = [];
      let cur = el;
      let root = cur.getRootNode ? cur.getRootNode() : document;
      let shadow = false;
      for (let guard = 0; guard < 8; guard++) {
        if (root && root.host) {
          shadow = true;
          chain.unshift(selectorWithin(cur, root));
          cur = root.host;
          root = cur.getRootNode ? cur.getRootNode() : document;
        } else break;
      }
      const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
      chain.unshift(selectorWithin(cur, scope));
      return { selector: chain.filter(Boolean).join(' >>> ').slice(0, 300), shadow };
    }

    function pathFor(el) {
      const parts = [];
      let cur = el;
      for (let guard = 0; cur && cur.nodeType === 1 && guard < 10; guard++) {
        if (cur === document.body || cur === document.documentElement) break;
        let part = tagOf(cur);
        if (cur.id) part += '#' + cur.id;
        else {
          const classes = simpleClasses(cur);
          if (classes.length) part += '.' + classes[0];
        }
        parts.unshift(part);
        const root = cur.getRootNode ? cur.getRootNode() : null;
        cur = root && root.host ? root.host : cur.parentElement;
      }
      return parts.join(' > ').slice(0, 300);
    }

    function roleOf(el) {
      const explicit = el.getAttribute && el.getAttribute('role');
      if (explicit && squash(explicit)) return squash(explicit).split(' ')[0].slice(0, 40);
      const tag = tagOf(el);
      if (tag === 'a') return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'select') return 'select';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        const t = String((el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase();
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'range') return 'slider';
        if (t === 'file') return 'file';
        if (t === 'search') return 'searchbox';
        if (t === 'number') return 'spinbutton';
        return 'textbox';
      }
      if (tag.length === 2 && tag.charAt(0) === 'h' && tag.charAt(1) >= '1' && tag.charAt(1) <= '6') return 'heading';
      if (tag === 'img') return 'img';
      if (tag === 'nav') return 'navigation';
      if (tag === 'main') return 'main';
      if (tag === 'header') return 'banner';
      if (tag === 'footer') return 'contentinfo';
      if (tag === 'aside') return 'complementary';
      if (tag === 'form') return 'form';
      if (tag === 'table') return 'table';
      if (tag === 'ul' || tag === 'ol') return 'list';
      if (tag === 'li') return 'listitem';
      if (tag === 'p') return 'paragraph';
      if (tag === 'label') return 'label';
      return 'generic';
    }

    // Name for humans/agents. Never reads input.value or textarea.value.
    function nameOf(el) {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      if (aria && squash(aria)) return cut(aria, 100);
      if (el.labels && el.labels.length) {
        const labelsText = Array.from(el.labels).map((l) => l.textContent || '').join(' ');
        if (squash(labelsText)) return cut(labelsText, 100);
      }
      const attr = el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title'));
      if (attr && squash(attr)) return cut(attr, 100);
      const txt = squash(el.textContent);
      if (txt) return cut(txt, 100);
      const nm = el.getAttribute && el.getAttribute('name');
      if (nm && squash(nm)) return cut(nm, 100);
      return '';
    }

    // Metadata attached to an element annotation. Deliberately omits form
    // values: only labels, text and stable selectors are shared with the model.
    function describeElement(el, point) {
      const tag = tagOf(el);
      const r = el.getBoundingClientRect();
      const sel = selectorFor(el);
      const meta = {
        tag,
        role: roleOf(el),
        name: nameOf(el),
        selector: sel.selector.slice(0, 300),
        path: pathFor(el),
        text: cut(el.textContent, 160),
        rect: {
          x: Math.round(r.left), y: Math.round(r.top),
          width: Math.round(r.width), height: Math.round(r.height)
        },
        point: {
          x: Math.round(point ? point.x : 0),
          y: Math.round(point ? point.y : 0)
        },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        pageUrl: location.href
      };
      const aria = el.getAttribute && el.getAttribute('aria-label');
      if (aria && squash(aria)) meta.ariaLabel = cut(aria, 100);
      const href = el.getAttribute && el.getAttribute('href');
      if (tag === 'a' && href) meta.href = cut(href, 200);
      const type = el.getAttribute && el.getAttribute('type');
      if (type) meta.type = cut(type, 40);
      if (sel.shadow) meta.shadow = true;
      return meta;
    }

    // ---- Layout / rendering ------------------------------------------------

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

    function clamp(r, min) {
      const floor = Math.max(1, typeof min === 'number' ? min : 24);
      const width = Math.max(floor, Math.min(window.innerWidth, Math.round(r.width)));
      const height = Math.max(floor, Math.min(window.innerHeight, Math.round(r.height)));
      return {
        x: Math.max(0, Math.min(window.innerWidth - width, Math.round(r.x))),
        y: Math.max(0, Math.min(window.innerHeight - height, Math.round(r.y))),
        width, height
      };
    }

    function build(a) {
      const box = document.createElement('div');
      box.className = 'box' + (a.kind === 'element' ? ' element' : '');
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
      const kind = opts.kind === 'element' && opts.element ? 'element' : 'region';
      const element = kind === 'element' ? opts.element : null;
      const rect = opts.restore ? { x: r.x, y: r.y, width: r.width, height: r.height } : clamp(r, kind === 'element' ? 1 : 24);
      const a = {
        id: opts.id || ('a_' + Date.now() + '_' + (++seq)),
        note: opts.note || '',
        rev: opts.rev || 1,
        kind,
        element,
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

    // ---- Hover highlight + annotation mode ---------------------------------

    function showHover(el) {
      if (!el || !el.getBoundingClientRect) { hideHover(); return; }
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) { hideHover(); return; }
      hoverTarget = el;
      hoverBox.style.transform = `translate3d(${Math.round(r.left)}px, ${Math.round(r.top)}px, 0)`;
      hoverBox.style.width = Math.max(1, Math.round(r.width)) + 'px';
      hoverBox.style.height = Math.max(1, Math.round(r.height)) + 'px';
      hoverBox.style.display = 'block';
    }

    function hideHover() {
      hoverTarget = null;
      if (hoverBox) hoverBox.style.display = 'none';
    }

    function syncCursor() {
      try {
        if (annotMode) {
          if (!cursorSheet) {
            cursorSheet = new CSSStyleSheet();
            cursorSheet.replaceSync('*, *::before, *::after { cursor: crosshair !important; }');
          }
          const list = Array.from(document.adoptedStyleSheets || []);
          if (list.indexOf(cursorSheet) < 0) document.adoptedStyleSheets = list.concat(cursorSheet);
        } else if (cursorSheet) {
          document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets || []).filter((s) => s !== cursorSheet);
        }
      } catch (_) {
        // Older engines: the cursor cue is cosmetic.
      }
    }

    function cancelSelect() {
      select = null;
      hideMarquee();
    }

    function setMode(enabled) {
      const next = Boolean(enabled);
      const changed = next !== annotMode;
      annotMode = next;
      wrap.classList.toggle('mode', annotMode);
      syncCursor();
      if (!annotMode) {
        cancelSelect();
        hideHover();
      }
      if (changed) notify(true);
      return annotMode;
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
      if (!annotMode) return;
      if (inside(e)) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();
      const start = { x: e.clientX, y: e.clientY };
      select = { start, anchor: pickElementAt(start.x, start.y), dragging: false, pointerId: e.pointerId };
      hideHover();
    };
    const onMove = (e) => {
      if (select) {
        if (e.pointerId !== undefined && select.pointerId !== undefined && e.pointerId !== select.pointerId) return;
        e.preventDefault();
        e.stopPropagation();
        const dx = e.clientX - select.start.x;
        const dy = e.clientY - select.start.y;
        if (!select.dragging && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
          select.dragging = true;
          hideHover();
        }
        if (select.dragging) {
          const r = normalize(select.start, { x: e.clientX, y: e.clientY }, 0);
          if (r) showMarquee(r);
        }
        return;
      }
      if (!annotMode) return;
      if (inside(e)) { hideHover(); return; }
      const el = pickElementAt(e.clientX, e.clientY);
      if (el) showHover(el);
      else hideHover();
    };
    const onUp = (e) => {
      if (!select) return;
      if (e.pointerId !== undefined && select.pointerId !== undefined && e.pointerId !== select.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      const s = select;
      select = null;
      hideMarquee();
      const dx = e.clientX - s.start.x;
      const dy = e.clientY - s.start.y;
      const moved = s.dragging || Math.hypot(dx, dy) > DRAG_THRESHOLD;
      if (moved) {
        const r = normalize(s.start, { x: e.clientX, y: e.clientY }, MIN);
        if (!r) return;
        create(r, s.anchor, { kind: 'region', element: null });
        return;
      }
      // A click selects the element under the pointer.
      const el = pickElementAt(e.clientX, e.clientY) || s.anchor;
      if (!el) return;
      const raw = el.getBoundingClientRect();
      const left = Math.max(0, raw.left);
      const top = Math.max(0, raw.top);
      const right = Math.min(window.innerWidth, raw.right);
      const bottom = Math.min(window.innerHeight, raw.bottom);
      const rect = { x: left, y: top, width: right - left, height: bottom - top };
      if (rect.width < 2 || rect.height < 2) return;
      const meta = describeElement(el, { x: e.clientX, y: e.clientY });
      create(rect, el, { kind: 'element', element: meta });
    };

    // In annotation mode the page must not react to clicks (buttons, links,
    // focus), while our own overlay inside the shadow root keeps working.
    const guard = (e) => {
      if (!annotMode || inside(e)) return;
      e.preventDefault();
      e.stopPropagation();
    };

    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', () => { cancelSelect(); hideHover(); }, true);
    window.addEventListener('mousedown', guard, true);
    window.addEventListener('mouseup', guard, true);
    window.addEventListener('click', guard, true);
    window.addEventListener('dblclick', guard, true);
    window.addEventListener('pointerleave', () => { if (!select) hideHover(); }, true);
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (inside(e)) return;
      if (select) {
        e.preventDefault(); e.stopPropagation();
        cancelSelect();
        return;
      }
      if (annotMode) {
        e.preventDefault(); e.stopPropagation();
        setMode(false);
      }
    }, true);
    window.addEventListener('scroll', scheduleLayout, true);
    window.addEventListener('resize', scheduleLayout);
    window.addEventListener('blur', () => { cancelSelect(); hideHover(); });

    window.__cocodeAnnot = {
      version: VERSION,
      nextChange,
      snapshot: () => ({ version, epoch, mode: annotMode, list: snapshot() }),
      setMode,
      mode: () => annotMode,
      getMode: () => annotMode,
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
          const kind = w.kind === 'element' && w.element ? 'element' : 'region';
          create({ x: pr.x, y: pr.y, width: pr.w, height: pr.h }, null, {
            id: w.id, note: w.note || '', rev: w.rev || 1, page: pr, restore: true,
            kind, element: kind === 'element' ? w.element : null
          });
          changed = true;
        }
        if (changed) notify(true);
        return changed;
      },
      clear() {
        cancelSelect();
        hideHover();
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
      collapse: tr('收起批注'), expand: tr('展开批注'),
      modeHint: tr('点击元素或拖动框选 · Esc 退出')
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

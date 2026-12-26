'use strict';

/*
 * Size, zoom and pan of one in-app browser page.
 *
 * Used by the side panel's web tabs (folded into the panel or enlarged over the
 * window) and by the standalone browser window. The <webview> is resized to the
 * frame the page is shown at and the main process lays the page out at the
 * chosen viewport (main/guest-viewport.cjs). It is never CSS-transformed and
 * never re-parented: the first misroutes the pointer, the second reloads it.
 */
(function () {
  const M = window.ViewportMath;
  const desktop = M.PRESETS.find((p) => p.id === 'desktop');

  /**
   * @param {object} o
   * @param {HTMLElement} o.holder  scroll container the page is shown in
   * @param {HTMLElement} o.view    the <webview>
   * @param {() => object|null} [o.fixedView]  page layout independent of the selected display bounds
   * @param {() => boolean} [o.suspended]    true while something else owns the size (phone mode)
   * @param {() => boolean} [o.forceFit]     true while the whole page must be visible
   * @param {() => void} [o.onLayout]        the frame changed; re-place anything positioned by locate()
   * @param {(payload: object) => Promise<any>} o.report  applies the viewport in the main process
   */
  function create({ h, tr, holder, view, fixedView = () => null, suspended = () => false, forceFit = () => false, onLayout = null, report }) {
    const fresh = () => ({ preset: desktop.id, width: desktop.width, height: desktop.height, zoom: 'fit', hand: false });
    const slots = { default: fresh() };
    let state = slots.default;
    let frame = null; // { width, height, scale, cropped, viewWidth, viewHeight }
    let lastKey = '';
    let pending = null;
    let sending = false;

    const preset = h('select.bv-preset', { title: tr('网页比例'), 'aria-label': tr('网页比例') },
      h('option', { value: 'auto', text: tr('自适应') }),
      ...M.PRESETS.map((p) => h('option', { value: p.id, text: `${tr(p.label)} · ${p.width}×${p.height}` })),
      h('option', { value: 'custom', text: tr('自定义尺寸') }));
    const sizeInput = (label) => h('input.bv-size', { type: 'text', inputmode: 'numeric', title: tr(label), 'aria-label': tr(label) });
    const widthInput = sizeInput('网页宽度');
    const heightInput = sizeInput('网页高度');
    const zoom = window.PanZoom.controls({
      h, tr,
      onStep: (dir) => setZoom(M.stepZoom(frame ? frame.scale : 1, dir)),
      onReset: () => setZoom('fit'),
      onHand: (on) => { state.hand = on; layout(); }
    });
    const bar = h('div.bv-bar', null, preset,
      h('span.bv-dims', null, widthInput, h('span', { text: '×' }), heightInput), zoom.element);

    // Catches the pointer above the guest while panning; the holder underneath
    // is an ordinary scroll container, so the trackpad pans it as well.
    const shield = h('div.bv-shield', { hidden: true });
    const grip = h('div.bv-grip', { hidden: true, title: tr('拖动调整网页尺寸') });
    holder.append(shield, grip);
    window.PanZoom.bindPan(shield, holder);
    window.PanZoom.bindWheel(holder, (factor, point) => zoomAt((frame ? frame.scale : 1) * factor, point));

    const boxSize = () => ({ width: holder.offsetWidth, height: holder.offsetHeight });

    function push(payload) {
      const key = JSON.stringify(payload);
      if (key === lastKey) return;
      lastKey = key;
      pending = payload;
      if (!sending) flush();
    }

    // One report at a time, always the newest: dragging the splitter would
    // otherwise queue a stale size for every frame.
    async function flush() {
      sending = true;
      while (pending) {
        const payload = pending;
        pending = null;
        let ok = false;
        try { ok = await report(payload); } catch (_) {}
        if (ok === false) lastKey = '';
      }
      sending = false;
    }

    function layout() {
      const box = boxSize();
      if (!box.width || !box.height) return;
      const off = suspended();
      const fixed = fixedView();
      const auto = state.preset === 'auto';
      const display = auto ? box : state;
      const managed = !off && (!auto || state.zoom !== 'fit' || Boolean(fixed));
      holder.classList.toggle('bv-managed', managed);
      if (managed) {
        const size = fixed || display;
        const wanted = forceFit() ? 'fit' : state.zoom;
        // Fit the live desktop inside the selected display without reflowing
        // the page between an agent screenshot and the following click.
        const bounds = M.frameFor({ view: display, box, zoom: 'fit', maxFit: 1 });
        const maxFit = fixed ? M.fitScale(size, bounds) : 1;
        const next = M.frameFor({ view: size, box, zoom: wanted, maxFit });
        frame = { ...next, viewWidth: size.width, viewHeight: size.height };
        view.style.width = `${frame.width}px`;
        view.style.height = `${frame.height}px`;
        push({ width: frame.width, height: frame.height, viewWidth: size.width, viewHeight: size.height, fixed: Boolean(fixed), cropped: frame.cropped });
      } else {
        frame = { width: box.width, height: box.height, scale: 1, cropped: false, viewWidth: box.width, viewHeight: box.height };
        view.style.width = view.style.height = '';
        push({ natural: true });
      }
      const cropped = managed && frame.cropped;
      holder.classList.toggle('bv-cropped', cropped);
      const panning = cropped && state.hand;
      shield.hidden = !panning;
      if (panning) {
        shield.style.width = `${Math.max(frame.width, box.width)}px`;
        shield.style.height = `${Math.max(frame.height, box.height)}px`;
      }
      grip.hidden = !managed || cropped || state.preset === 'auto';
      if (!grip.hidden) {
        grip.style.left = `${(box.width + frame.width) / 2}px`;
        grip.style.top = `${(box.height + frame.height) / 2}px`;
      }
      if (preset.value !== state.preset) preset.value = state.preset;
      if (document.activeElement !== widthInput) widthInput.value = String(display.width);
      if (document.activeElement !== heightInput) heightInput.value = String(display.height);
      zoom.setZoom(frame.scale);
      zoom.setHand(state.hand);
      zoom.setDisabled(off);
      for (const el of [preset, widthInput, heightInput]) el.disabled = off;
      if (onLayout) onLayout();
    }

    function setZoom(value, point) {
      const box = boxSize();
      const at = point || { x: box.width / 2, y: box.height / 2 };
      const before = frame;
      const scroll = { left: holder.scrollLeft, top: holder.scrollTop };
      if (state.preset === 'auto' && value !== 'fit' && !fixedView()) {
        // Magnify the page as it is laid out now instead of letting it reflow.
        state.preset = 'custom';
        state.fromAuto = true;
        state.width = M.clampView(frame ? frame.viewWidth : box.width);
        state.height = M.clampView(frame ? frame.viewHeight : box.height);
      }
      if (value === 'fit' && state.fromAuto) Object.assign(state, { preset: 'auto', fromAuto: false });
      state.zoom = value === 'fit' ? 'fit' : M.clampZoom(value);
      layout();
      if (!before || !frame.cropped) return;
      // Zooming in is how the page gets cropped; offer panning right away.
      if (!before.cropped && !state.hand) { state.hand = true; layout(); }
      holder.scrollLeft = M.anchoredScroll({ scroll: scroll.left, point: at.x, before: before.width, after: frame.width });
      holder.scrollTop = M.anchoredScroll({ scroll: scroll.top, point: at.y, before: before.height, after: frame.height });
    }

    function zoomAt(value, point) {
      if (suspended()) return;
      const r = holder.getBoundingClientRect();
      setZoom(value, { x: point.x - r.left, y: point.y - r.top });
    }

    function setPreset(id) {
      const found = M.PRESETS.find((p) => p.id === id);
      if (found) Object.assign(state, { width: found.width, height: found.height });
      else if (id === 'custom' && state.preset === 'auto') Object.assign(state, { width: M.clampView(holder.offsetWidth), height: M.clampView(holder.offsetHeight) });
      state.preset = found || id === 'custom' ? id : 'auto';
      Object.assign(state, { zoom: 'fit', hand: false, fromAuto: false });
      layout();
    }

    function setSize(width, height) {
      Object.assign(state, { preset: 'custom', fromAuto: false, width: M.clampView(width), height: M.clampView(height) });
      layout();
    }

    preset.addEventListener('change', () => setPreset(preset.value));
    for (const input of [widthInput, heightInput]) {
      input.addEventListener('focus', () => input.select());
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); input.blur(); } });
      input.addEventListener('blur', () => {
        const width = Number(widthInput.value);
        const height = Number(heightInput.value);
        const display = state.preset === 'auto' ? boxSize() : state;
        if (width > 0 && height > 0 && frame && (width !== display.width || height !== display.height)) setSize(width, height);
        else layout();
      });
    }

    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !frame) return;
      e.preventDefault();
      const start = { x: e.clientX, y: e.clientY, width: state.width, height: state.height, scale: frame.scale };
      state.zoom = fixedView() ? 'fit' : start.scale;
      grip.setPointerCapture(e.pointerId);
      const move = (ev) => {
        // The page is centred, so each edge travels half of the size change.
        setSize(start.width + 2 * (ev.clientX - start.x) / start.scale, start.height + 2 * (ev.clientY - start.y) / start.scale);
      };
      const end = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('lostpointercapture', end);
        state.zoom = 'fit';
        layout();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('lostpointercapture', end);
    });

    return {
      bar,
      layout,
      setZoom,
      setPreset,
      setSize,
      get frame() { return frame; },
      /** Keep separate settings for the panel and the enlarged view. */
      use(name) { state = slots[name] || (slots[name] = fresh()); layout(); },
      /** A new document or guest starts without the override: report again. */
      invalidate() { lastKey = ''; },
      /** Holder-content position of a point in the page's CSS viewport. */
      locate(x, y) {
        if (!frame) return null;
        const left = Math.max(0, (holder.offsetWidth - frame.width) / 2);
        const top = Math.max(0, (holder.offsetHeight - frame.height) / 2);
        return { x: left + x * frame.scale, y: top + y * frame.scale };
      }
    };
  }

  window.BrowserViewport = { create };
})();

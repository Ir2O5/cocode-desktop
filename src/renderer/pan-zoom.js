'use strict';

/*
 * The zoom buttons, drag-to-pan and modifier+wheel zoom used by every enlarged
 * view (browser, file preview, image viewer). Geometry lives in
 * shared/viewport.js; this file only owns the DOM wiring.
 */
(function () {
  const HAND = '<svg viewBox="0 0 24 24"><path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11M11 11V4a1.5 1.5 0 0 1 3 0v7M14 11V5.5a1.5 1.5 0 0 1 3 0V13M17 9.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-4.6-2.2L4.3 14.4a1.5 1.5 0 0 1 2.2-2L8 14"/></svg>';

  /**
   * − 100% + and an optional hand toggle.
   * @param {{ h, tr, onStep: (dir: number) => void, onReset: () => void, onHand?: (on: boolean) => void, resetTitle?: string }} opts
   */
  function controls({ h, tr, onStep, onReset, onHand = null, resetTitle = '适应窗口' }) {
    const button = (cls, title, content, onclick) => h(`button.pz-btn${cls}`, {
      type: 'button', title: tr(title), 'aria-label': tr(title), html: content, onclick
    });
    const out = button('.pz-out', '缩小', '−', () => onStep(-1));
    const label = button('.pz-label', resetTitle, '100%', () => onReset());
    const zoomIn = button('.pz-in', '放大', '+', () => onStep(1));
    const hand = onHand ? button('.pz-hand', '拖动画面', HAND, () => onHand(!hand.classList.contains('active'))) : null;
    const element = h('div.pz-controls', { role: 'group', 'aria-label': tr('缩放') }, out, label, zoomIn, hand);
    return {
      element,
      setZoom(scale) { label.textContent = `${Math.round(scale * 100)}%`; },
      setHand(on) {
        if (!hand) return;
        hand.classList.toggle('active', on);
        hand.setAttribute('aria-pressed', String(on));
      },
      setDisabled(off) { for (const b of [out, label, zoomIn, hand]) if (b) b.disabled = off; }
    };
  }

  /**
   * Drag `surface` to scroll `scroller`.
   * `when(event)` decides whether a press starts a pan; `onEnd(moved)` lets the
   * owner tell a drag from a click. Returns an unbind function.
   */
  function bindPan(surface, scroller, { when = () => true, onEnd = null } = {}) {
    let drag = null;
    const target = () => (typeof scroller === 'function' ? scroller() : scroller);
    const down = (e) => {
      if (drag || (e.button !== 0 && e.button !== 1) || !when(e)) return;
      const el = target();
      if (!el) return;
      e.preventDefault();
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, el, moved: false };
      try { surface.setPointerCapture(e.pointerId); } catch (_) {}
      surface.classList.add('panning');
    };
    const move = (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      drag.el.scrollLeft = drag.left - dx;
      drag.el.scrollTop = drag.top - dy;
    };
    const end = (e) => {
      if (!drag || (e.pointerId !== undefined && drag.id !== e.pointerId)) return;
      const { moved } = drag;
      drag = null;
      surface.classList.remove('panning');
      if (onEnd) onEnd(moved);
    };
    const events = [['pointerdown', down], ['pointermove', move], ['pointerup', end], ['pointercancel', end], ['lostpointercapture', end]];
    for (const [name, fn] of events) surface.addEventListener(name, fn);
    return () => { for (const [name, fn] of events) surface.removeEventListener(name, fn); };
  }

  /**
   * Ctrl/Command + wheel, and a trackpad pinch (which Chromium reports as a
   * ctrl+wheel). `onZoom(factor, { x, y })` receives client coordinates.
   */
  function bindWheel(surface, onZoom) {
    const wheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      onZoom(Math.exp(-Math.max(-60, Math.min(60, delta)) / 200), { x: e.clientX, y: e.clientY });
    };
    surface.addEventListener('wheel', wheel, { passive: false });
    return () => surface.removeEventListener('wheel', wheel);
  }

  window.PanZoom = { controls, bindPan, bindWheel };
})();

'use strict';

/*
 * Draggable column boundaries.
 *
 * The three columns (sidebar | conversation | panel) were fixed widths: the
 * sidebar was a CSS variable and the panel a percentage, so a long file path or a
 * wide diff had nowhere to go. Each boundary now has a 6px grip that can be
 * dragged, double-clicked back to its default, and moved with the arrow keys.
 *
 * Widths are persisted in localStorage rather than settings: they are per-window
 * furniture, and writing them through IPC on every pixel of a drag would hammer
 * the settings file for no benefit.
 */
(function () {
  const { h, frames } = window.UI;

  const KEY = 'cocode:split';
  const LIMITS = {
    sidebar: { min: 200, max: 420, fallback: 268 },
    panel: { min: 320, max: 900, fallback: null } // null: the CSS default (46%)
  };

  let sizes = (() => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  })();

  const clamp = (value, { min, max }) => Math.min(max, Math.max(min, Math.round(value)));

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(sizes));
    } catch (_) {
      /* private mode: the drag still works for this window */
    }
  }

  function apply(side) {
    if (side !== 'panel') {
      const root = document.documentElement;
      if (sizes.sidebar) root.style.setProperty('--sidebar-w', `${sizes.sidebar}px`);
      else root.style.removeProperty('--sidebar-w');
    }
    if (side === 'sidebar') return;
    const panel = document.getElementById('diff-panel');
    if (panel) {
      if (sizes.panel) {
        panel.style.width = `${sizes.panel}px`;
        panel.style.maxWidth = 'none';
      } else {
        panel.style.width = '';
        panel.style.maxWidth = '';
      }
    }
  }

  /** One boundary. `side` says which column the drag resizes. */
  function grip(side) {
    const el = h('div.split-grip', {
      'data-side': side,
      role: 'separator',
      'aria-orientation': 'vertical',
      tabindex: '0',
      title: side === 'sidebar' ? window.I18N.t('拖动调整侧边栏宽度，双击恢复默认') : window.I18N.t('拖动调整面板宽度，双击恢复默认')
    });
    let startX = 0;
    let startWidth = 0;
    let pointerId = null;
    let pendingWidth = 0;
    let frame = 0;

    const widthOf = () => {
      if (side === 'sidebar') return document.getElementById('sidebar').getBoundingClientRect().width;
      return document.getElementById('diff-panel').getBoundingClientRect().width;
    };

    const widthAt = (x) => clamp(startWidth + (side === 'sidebar' ? x - startX : startX - x), LIMITS[side]);
    const flush = () => {
      frame = 0;
      if (sizes[side] === pendingWidth) return;
      sizes[side] = pendingWidth;
      apply(side);
    };
    const move = (e) => {
      if (e.pointerId !== pointerId) return;
      pendingWidth = widthAt(e.clientX);
      if (!frame) frame = frames.requestAnimationFrame(flush);
      e.preventDefault();
    };

    const end = (e) => {
      if (pointerId === null || (e.type !== 'blur' && e.pointerId !== pointerId)) return;
      const captured = pointerId;
      pointerId = null;
      if (frame) frames.cancelAnimationFrame(frame);
      if (e.type === 'pointerup' && (pendingWidth || e.clientX !== startX)) pendingWidth = widthAt(e.clientX);
      if (pendingWidth) flush();
      document.body.classList.remove('splitting');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end);
      if (el.hasPointerCapture(captured)) el.releasePointerCapture(captured);
      save();
    };
    el.addEventListener('lostpointercapture', end);

    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.isPrimary === false || pointerId !== null) return;
      // A collapsed sidebar has no width to grow from; opening it is the
      // toggle's job, not the grip's.
      if (side === 'sidebar' && document.getElementById('app').classList.contains('sidebar-hidden')) return;
      if (side === 'panel' && document.getElementById('diff-panel').hidden) return;
      pointerId = e.pointerId;
      pendingWidth = 0;
      startX = e.clientX;
      startWidth = widthOf();
      document.body.classList.add('splitting');
      try { el.setPointerCapture(pointerId); } catch (_) { /* window handlers still receive the drag */ }
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', end);
      window.addEventListener('pointercancel', end);
      window.addEventListener('blur', end);
      e.preventDefault();
    });

    el.addEventListener('dblclick', () => {
      delete sizes[side];
      apply(side);
      save();
    });

    el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const step = (e.shiftKey ? 32 : 8) * (e.key === 'ArrowRight' ? 1 : -1);
      const base = sizes[side] || widthOf();
      sizes[side] = clamp(side === 'sidebar' ? base + step : base - step, LIMITS[side]);
      apply(side);
      save();
      e.preventDefault();
    });

    return el;
  }

  function mount() {
    const app = document.getElementById('app');
    const sidebar = document.getElementById('sidebar');
    const row = document.querySelector('.content-row');
    const panel = document.getElementById('diff-panel');
    if (!app || !sidebar || !row || !panel) return;
    sidebar.after(grip('sidebar'));
    panel.before(grip('panel'));
    apply();
  }

  document.addEventListener('DOMContentLoaded', mount);
  window.Splitter = { apply, reset: () => { sizes = {}; apply(); save(); } };
})();

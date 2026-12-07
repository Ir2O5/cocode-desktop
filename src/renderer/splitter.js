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
  const { h } = window.UI;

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

  function apply() {
    const root = document.documentElement;
    if (sizes.sidebar) root.style.setProperty('--sidebar-w', `${sizes.sidebar}px`);
    else root.style.removeProperty('--sidebar-w');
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
    let dragging = false;

    const widthOf = () => {
      if (side === 'sidebar') return document.getElementById('sidebar').getBoundingClientRect().width;
      return document.getElementById('diff-panel').getBoundingClientRect().width;
    };

    const move = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      // The sidebar grows to the right; the panel grows to the left.
      const next = side === 'sidebar' ? startWidth + dx : startWidth - dx;
      sizes[side] = clamp(next, LIMITS[side]);
      apply();
      e.preventDefault();
    };

    const end = () => {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove('splitting');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      save();
    };

    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      // A collapsed sidebar has no width to grow from; opening it is the
      // toggle's job, not the grip's.
      if (side === 'sidebar' && document.getElementById('app').classList.contains('sidebar-hidden')) return;
      if (side === 'panel' && document.getElementById('diff-panel').hidden) return;
      dragging = true;
      startX = e.clientX;
      startWidth = widthOf();
      document.body.classList.add('splitting');
      el.setPointerCapture(e.pointerId);
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', end);
      e.preventDefault();
    });

    el.addEventListener('dblclick', () => {
      delete sizes[side];
      apply();
      save();
    });

    el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const step = (e.shiftKey ? 32 : 8) * (e.key === 'ArrowRight' ? 1 : -1);
      const base = sizes[side] || widthOf();
      sizes[side] = clamp(side === 'sidebar' ? base + step : base - step, LIMITS[side]);
      apply();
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

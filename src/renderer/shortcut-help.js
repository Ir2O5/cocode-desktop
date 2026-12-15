'use strict';

/*
 * Shortcut cheat sheet (⌘/Ctrl+/).
 *
 * The list is generated from src/shared/shortcuts.js, so a remapped key shows up
 * here with no second table to keep in sync. Editing happens in
 * Settings › 快捷键; this overlay is read-only and closes on Esc or a click
 * outside, which is what people expect from a reference card.
 */
(function () {
  const tr = window.I18N.t;
  const { h, icon } = window.UI;
  const api = window.agent;

  const GROUPS = [
    ['session', tr('会话')],
    ['view', tr('视图')],
    ['run', tr('运行')]
  ];

  let overlay = null;

  function row(action) {
    return h('div.help-row', null,
      h('span.help-label', { text: tr(action.label) }),
      h('kbd.help-key', { text: window.Shortcuts.formatBinding(action.binding, api.platform) }));
  }

  function build() {
    const card = h('div.help-card');
    card.appendChild(h('div.help-head', null,
      h('span', { text: tr('快捷键') }),
      h('button.btn.small', { type: 'button', text: tr('关闭'), onclick: close })));
    const body = h('div.help-body');
    for (const [key, label] of GROUPS) {
      const settings = (window.AppState && window.AppState.settings) || {};
      const items = window.Shortcuts.resolved(settings.shortcuts || {}).filter((a) => a.group === key);
      if (!items.length) continue;
      body.appendChild(h('div.help-group', { text: label }));
      for (const action of items) body.appendChild(row(action));
    }
    card.appendChild(body);
    card.appendChild(h('div.help-foot', null,
      h('span.muted', { text: tr('可以在 设置 › 快捷键 里改成自己的习惯。') }),
      h('button.btn.small', { type: 'button', text: tr('去设置'), onclick: () => { close(); window.Settings.open('shortcuts'); } })));
    return card;
  }

  function open() {
    if (overlay) return;
    overlay = h('div.help-overlay', null, build());
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  }

  function close() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    document.removeEventListener('keydown', onKey);
  }

  window.ShortcutHelp = { open, close };
})();

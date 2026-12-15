'use strict';

(function () {
  const editors = new WeakMap();
  let contextSelection;
  const textData = (data) => data && data.editable !== false && (data.kind === 'text' || data.kind === 'markdown');

  function report(action) {
    return async (...args) => {
      try { return await action(...args); }
      catch (err) { window.UI.toast(err.message, { kind: 'error' }); }
    };
  }

  function quote({ text, file }) {
    if (window.fileWindow) return report(() => window.fileWindow.quote(text))();
    return window.Quotes?.add(text, file);
  }

  function selectionAt(target) {
    const host = target?.closest('[data-preview-source]');
    if (!host) return null;
    const editor = editors.get(host);
    let text;
    if (editor) text = editor.selection();
    else {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !host.contains(selection.anchorNode) || !host.contains(selection.focusNode)) return null;
      text = selection.toString();
    }
    return text?.trim() ? { text, file: host.dataset.previewSource } : null;
  }

  document.addEventListener('mousedown', (event) => {
    contextSelection = null;
    if (event.button === 2 || (event.button === 0 && event.ctrlKey && (window.agent || window.fileWindow)?.platform === 'darwin')) {
      contextSelection = selectionAt(event.target);
    }
  }, true);
  document.addEventListener('contextmenu', (event) => {
    const host = event.target.closest('[data-preview-source]');
    if (!host) { contextSelection = null; return; }
    const result = contextSelection?.file === host.dataset.previewSource ? contextSelection : selectionAt(event.target);
    contextSelection = result && { ...result, at: Date.now() };
  }, true);

  function openMenu(anchor, { file, api, inBrowser }) {
    const { h, icon, popover, closePopover } = window.UI;
    const tr = window.I18N.t;
    // `file` may be a getter (a recovered preview updates the tab path). Resolve
    // it once here: IPC only clones plain values, so a function would make the
    // whole call fail with "An object could not be cloned.".
    const filePath = typeof file === 'function' ? file() : file;
    const body = h('div.preview-app-list');
    const row = (label, action, { glyph = 'openWindow', image, hint } = {}) => h('button.menu-item', {
      type: 'button', onclick: (event) => { event.stopPropagation(); closePopover(); report(action)(); }
    }, image
      ? h('img.preview-app-icon', { src: image, alt: '' })
      : h('span.preview-app-icon', { html: icon(glyph) }),
    h('span.menu-text', null, h('span.menu-label', { text: label }), hint && h('span.menu-sub', { text: hint })));
    const draw = ({ apps, risky }, loading = false) => {
      const primary = apps.find((app) => app.default);
      const items = [];
      if (!risky || primary) items.push(row(primary?.name || tr('系统默认应用'), () => api.preview.openApp(filePath, primary?.id || 'default'),
        { image: primary?.icon, hint: primary ? tr('默认应用') : null }));
      for (const app of apps.filter((entry) => entry !== primary)) {
        items.push(row(app.name, () => api.preview.openApp(filePath, app.id), { image: app.icon }));
      }
      if (inBrowser) items.push(row(tr('CoCode 浏览器'), inBrowser, { glyph: 'globe' }));
      if (loading) items.push(h('div.menu-header', { text: tr('正在查找应用…') }));
      if (risky && !primary) items.push(h('div.menu-header', { text: tr('脚本仅可使用文本编辑器打开') }));
      items.push(h('div.menu-sep'), row(tr('选择其他应用…'), () => api.preview.chooseApp(filePath), { glyph: 'folder' }));
      body.replaceChildren(...items);
    };
    draw({ apps: [], risky: false }, true);
    const menu = popover(anchor, { content: body, align: 'end', width: 236, className: 'preview-app-menu' });
    if (!menu) return;
    Promise.resolve().then(() => api.preview.apps(filePath)).then((result) => {
      if (menu.isConnected) draw(result);
    }).catch((err) => {
      if (menu.isConnected) {
        draw({ apps: [], risky: false });
        body.prepend(h('div.menu-header', { text: err.message }));
      }
    });
  }

  function toolbar({ file, api, edit, detached, inBrowser }) {
    const { h, icon } = window.UI;
    const tr = window.I18N.t;
    // `file` may be a getter: a preview can resolve a bare link to the path the
    // agent actually wrote, and the toolbar must reveal that file, not the
    // original guess.
    const current = () => (typeof file === 'function' ? file() : file);
    const button = (name, glyph, action, extra = {}) => h('button.mini-btn.preview-action', {
      type: 'button', title: tr(name), 'aria-label': tr(name), html: icon(glyph),
      onclick: action && report(action), ...extra
    });
    const editButton = button('编辑', 'edit', null, { disabled: !edit });
    editButton.onclick = edit ? report(edit) : null;
    const open = button('打开', 'external', (event) => openMenu(event.currentTarget, { file, api, inBrowser }), { 'aria-haspopup': 'menu' });
    const element = h('div.preview-actions', null, editButton,
      button('独立窗口', 'openWindow', detached, { disabled: !detached }),
      open, button('在文件夹中显示', 'folder', () => api.showInFolder(current())));
    return {
      element, editButton,
      mode(name, action) {
        editButton.title = tr(name);
        editButton.setAttribute('aria-label', editButton.title);
        editButton.disabled = !action;
        editButton.onclick = action ? report(action) : null;
      }
    };
  }

  window.PreviewActions = { textData, toolbar, quote, registerEditor: (host, editor) => editors.set(host, editor),
    takeSelection() {
      const current = contextSelection;
      contextSelection = null;
      return current?.at && Date.now() - current.at < 1500 ? { text: current.text, file: current.file } : null;
    } };
})();

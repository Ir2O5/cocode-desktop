'use strict';

function editingTemplate(params, t) {
  const flags = params.editFlags || {};
  const item = (role, label, flag) => ({ role, label: t(label), enabled: Boolean(flags[flag]) });
  if (params.isEditable) {
    return [
      item('undo', '撤销', 'canUndo'),
      item('redo', '重做', 'canRedo'),
      { type: 'separator' },
      item('cut', '剪切', 'canCut'),
      item('copy', '复制', 'canCopy'),
      item('paste', '粘贴', 'canPaste'),
      { type: 'separator' },
      item('selectAll', '全选', 'canSelectAll')
    ];
  }
  return params.selectionText && flags.canCopy ? [item('copy', '复制', 'canCopy')] : [];
}

function attachEditingMenu(window, Menu, t) {
  window.webContents.on('context-menu', async (_event, params) => {
    if (params.isEditable && typeof window.webContents.executeJavaScript === 'function') {
      try {
        const selected = await window.webContents.executeJavaScript('window.EditingSelection?.restoreForMenu() ?? null');
        if (typeof selected === 'boolean') {
          const flags = params.editFlags || {};
          params = { ...params, editFlags: { ...flags, canCopy: Boolean(flags.canCopy && selected), canCut: Boolean(flags.canCut && selected) } };
        }
      } catch (_) { /* The document may have navigated or closed while opening. */ }
    }
    // A selection inside a message bubble gets extra actions: quote it into
    // the composer, or carry it into a side chat in the right panel. Both the
    // agent's replies and the user's own messages qualify; tool logs and other
    // transcript chrome do not.
    let quote = '';
    let messageText = '';
    let sourceQuote = null;
    if (typeof window.webContents.executeJavaScript === 'function') {
      try { sourceQuote = await window.webContents.executeJavaScript('window.PreviewActions?.takeSelection() ?? null'); } catch (_) {}
      if (typeof sourceQuote?.text !== 'string' || typeof sourceQuote?.file !== 'string') sourceQuote = null;
    }
    if (!sourceQuote && !params.isEditable && String(params.selectionText || '').trim() && typeof window.webContents.executeJavaScript === 'function') {
      try {
        const inReply = await window.webContents.executeJavaScript(
          "(() => { const s = window.getSelection(); if (!s || s.isCollapsed || !s.rangeCount) return null; const nodeEl = (n) => n && (n.nodeType === 1 ? n : n.parentElement); const inside = (n) => { const el = nodeEl(n); return Boolean(el && el.closest && el.closest('.agent-msg, .user-msg')); }; if (!inside(s.anchorNode) || !inside(s.focusNode)) return null; const host = nodeEl(s.anchorNode).closest('.agent-msg, .user-msg'); return { selected: s.toString(), message: host ? host.innerText : '' }; })()"
        );
        // Older test doubles (and a stale renderer during an update) answer the
        // probe with a bare boolean; treat that as the old "inside a message"
        // signal so quoting keeps working without the extra message text.
        const selected = inReply && typeof inReply === 'object' ? inReply.selected : (inReply === true ? params.selectionText : '');
        if (typeof selected === 'string' && selected.trim()) {
          quote = String(params.selectionText).trim();
          messageText = inReply && typeof inReply.message === 'string' ? inReply.message.trim() : '';
        }
      } catch (_) { /* The document may have navigated or closed while opening. */ }
    }
    if (window.isDestroyed()) return;
    const template = editingTemplate(params, t);
    if ((quote || sourceQuote) && !window.isDestroyed()) {
      if (template.length) template.push({ type: 'separator' });
      template.push({
        label: t('引用'),
        click: () => {
          if (window.isDestroyed()) return;
          // The selection itself may be gone by the time the menu item runs;
          // the text captured when the menu opened is the reliable copy.
          const payload = JSON.stringify(sourceQuote || quote);
          const script = sourceQuote ? `window.PreviewActions?.quote(${payload}); true;` : `window.Quotes && window.Quotes.add(${payload}); true;`;
          window.webContents.executeJavaScript(script).catch(() => {});
        }
      });
      // Only a passage from a message can seed a side chat; a preview selection
      // already has its own file-scoped comment flow.
      if (quote && !sourceQuote) {
        template.push({
          label: t('在侧边栏提问'),
          click: () => {
            if (window.isDestroyed()) return;
            const payload = JSON.stringify({ text: quote, messageText });
            window.webContents.executeJavaScript(`window.SideChat && window.SideChat.open(${payload}); true;`).catch(() => {});
          }
        });
      }
    }
    if (template.length && !window.isDestroyed()) {
      Menu.buildFromTemplate(template).popup({ window, x: params.x, y: params.y });
    }
  });
}

function popupActionMenu(window, Menu, items, point) {
  if (!window || window.isDestroyed()) return Promise.resolve(null);
  if (!Array.isArray(items) || !items.length || items.length > 100) return Promise.resolve(null);
  return new Promise((resolve) => {
    const template = items.map((item, index) => {
      if (item === 'separator') return { type: 'separator' };
      if (!item || typeof item.label !== 'string') throw new Error('Invalid menu item');
      return {
        label: item.label.slice(0, 500),
        enabled: item.enabled !== false,
        click: () => resolve(index)
      };
    });
    const coordinates = {};
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      coordinates.x = Math.round(point.x);
      coordinates.y = Math.round(point.y);
    }
    Menu.buildFromTemplate(template).popup({
      window,
      ...coordinates,
      // Let the click callback win when selecting an item also closes the menu.
      callback: () => setImmediate(() => resolve(null))
    });
  });
}

function attachBrowserMenu(window, guest, Menu, t, clipboard, openDevTools = () => guest.openDevTools({ mode: 'detach' })) {
  const openTab = (url) => {
    if (/^https?:\/\//i.test(url) && !window.isDestroyed()) {
      window.webContents.send('browser:open-tab', { url, guestId: guest.id });
    }
  };
  guest.setWindowOpenHandler(({ url }) => {
    openTab(url);
    return { action: 'deny' };
  });
  guest.on('context-menu', (_event, params) => {
    const items = [];
    if (/^https?:\/\//i.test(params.linkURL || '')) {
      items.push({ label: t('在新标签页中打开链接'), click: () => openTab(params.linkURL) });
      items.push({ label: t('复制链接地址'), click: () => clipboard.writeText(params.linkURL) });
      items.push({ type: 'separator' });
    }
    const editing = editingTemplate(params, t);
    if (editing.length) items.push(...editing, { type: 'separator' });
    items.push({ label: t('后退'), enabled: guest.canGoBack(), click: () => guest.goBack() });
    items.push({ label: t('前进'), enabled: guest.canGoForward(), click: () => guest.goForward() });
    items.push({ label: t('刷新'), click: () => guest.reload() });
    items.push({ type: 'separator' });
    items.push({ label: t('检查'), click: () => {
      openDevTools();
      guest.inspectElement(params.x, params.y);
    } });
    if (!window.isDestroyed() && !guest.isDestroyed()) Menu.buildFromTemplate(items).popup({ window });
  });
  guest.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.alt && input.meta && input.key.toLowerCase() === 'i') || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      event.preventDefault();
      if (guest.isDevToolsOpened()) guest.closeDevTools();
      else openDevTools();
    }
  });
}

module.exports = { editingTemplate, attachEditingMenu, popupActionMenu, attachBrowserMenu };

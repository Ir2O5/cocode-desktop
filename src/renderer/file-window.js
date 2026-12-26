'use strict';

window.fileWindow.load().then(({ file, data, language, theme, palette }) => {
  window.ColorThemes.apply(document, palette);
  if (['light', 'dark', 'system'].includes(theme)) document.documentElement.dataset.theme = theme;
  if (language === 'en') {
    window.__COCODE_LANG__ = 'en';
    // The i18n module was initialized before the payload arrived.
    window.I18N.t = (text, args) => {
      const source = window.I18N_EN[text] || text;
      return String(source).replace(/\{(\d+)\}/g, (m, i) => args && args[i] !== undefined ? args[i] : m);
    };
  }
  document.body.classList.add(`platform-${window.fileWindow.platform}`);
  const { h, esc, icon, toast, basename, shortenPath } = window.UI;
  const tr = window.I18N.t;
  const api = {
    platform: window.fileWindow.platform,
    outputs: { preview: async () => data },
    showInFolder: () => window.fileWindow.reveal(),
    preview: {
      read: () => window.fileWindow.readPdf(), text: () => window.fileWindow.text(),
      saveText: (_file, draft) => window.fileWindow.saveText(draft),
      apps: () => window.fileWindow.apps(), openApp: (_file, id) => window.fileWindow.openApp(id),
      chooseApp: () => window.fileWindow.chooseApp()
    }
  };
  let approved = false;
  let confirming = false;
  const preview = window.Features.filePreview({
    S: { activeThreadId: '', annotations: [] }, api, h, esc, icon, toast, tr, basename, shortenPath,
    pdfView: window.Features.pdfView({ h, tr }), slideView: window.Features.slideView({ h, tr }),
    openBrowser: () => window.fileWindow.openBrowser(),
    readOnly: true, onClose: () => { approved = true; window.close(); }
  });
  window.addEventListener('beforeunload', (event) => {
    if (approved || !preview.dirty()) return;
    event.returnValue = false;
    if (!confirming) {
      confirming = true;
      preview.requestClose().finally(() => { confirming = false; });
    }
  });
  return preview.open(file);
}).catch((err) => {
  document.body.textContent = err.message;
});

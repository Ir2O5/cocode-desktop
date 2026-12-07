'use strict';

// Chromium on macOS expands a right-click to the nearest word before opening
// the menu. Keep the user's caret/selection; the native editing menu still opens.
(function () {
  let saved = null;
  function field(target) {
    const el = target.closest && target.closest('textarea, input');
    return el && typeof el.selectionStart === 'number' ? el : null;
  }
  function restore() {
    if (!saved || !saved.el.isConnected) return;
    saved.el.setSelectionRange(saved.start, saved.end, saved.direction);
  }
  document.addEventListener('mousedown', (e) => {
    saved = null;
    const el = field(e.target);
    const contextClick = e.button === 2 || (e.button === 0 && e.ctrlKey && window.agent?.platform === 'darwin');
    if (!contextClick || !el) return;
    saved = { el, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection, at: Date.now(), context: false };
    e.preventDefault();
    el.focus({ preventScroll: true });
    restore();
  }, true);
  document.addEventListener('contextmenu', (e) => {
    if (saved && field(e.target) === saved.el) {
      restore();
      saved.context = true;
    }
  }, true);
  window.EditingSelection = {
    restoreForMenu() {
      if (!saved || !saved.context || Date.now() - saved.at > 2000 || !saved.el.isConnected) return null;
      // macOS may expand the word after the DOM contextmenu event. The main
      // process calls here after that default action, before opening its menu.
      restore();
      const selected = saved.start !== saved.end;
      saved = null;
      return selected;
    }
  };
})();

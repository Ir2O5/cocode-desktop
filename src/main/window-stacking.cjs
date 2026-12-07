'use strict';

function keepFocusedWindowAboveFloating(win, platform = process.platform) {
  if (platform !== 'win32') return;

  let raised = false;
  const lower = () => {
    if (!raised || win.isDestroyed()) return;
    raised = false;
    win.setAlwaysOnTop(false);
  };
  const sync = () => {
    if (win.isDestroyed()) return;
    if (!win.isVisible() || win.isMinimized() || win.isFullScreen() || !win.isFocused()) return lower();
    if (raised) return;
    // Activation can't cross into the topmost band. Once in that band, move
    // ahead of already-topmost panels instead of just joining behind them.
    raised = true;
    win.setAlwaysOnTop(true, 'floating');
    win.moveTop();
  };
  for (const event of ['focus', 'show', 'restore', 'leave-full-screen']) win.on(event, sync);
  for (const event of ['blur', 'hide', 'minimize', 'enter-full-screen']) win.on(event, lower);
  sync();
}

module.exports = { keepFocusedWindowAboveFloating };

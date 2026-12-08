'use strict';

/*
 * Native dialogs attached to the main window, one at a time.
 *
 * On macOS a dialog with a parent window is a sheet, and a window holds one
 * sheet at a time. A second open / save / message dialog started while one is
 * up never appears and its promise never settles; over IPC the renderer then
 * gets "Error invoking remote method 'projects:add': reply was never sent"
 * once the pending reply is garbage-collected. Reproduced on Electron 33: two
 * folder pickers on one window, the first closes on Esc, the second never shows.
 *
 * The triggers are ordinary: clicking 添加项目 twice, or a plugin asking for
 * permission while a picker is open. So every window dialog waits for the one
 * before it, and a picker that is already open or waiting (same key) is not
 * opened again: the repeat resolves as cancelled and the window comes to the
 * front, where the open one is.
 */

const path = require('path');

const CANCELLED = {
  showOpenDialog: () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: () => ({ canceled: true, filePath: '' })
};

/**
 * @param {{ dialog: object, getWindow: () => (object|null) }} deps
 *   `dialog` is Electron's dialog module; `getWindow` returns the main window.
 */
function createWindowDialogs({ dialog, getWindow }) {
  let tail = Promise.resolve();
  const busy = new Set();
  // Electron 43 stopped letting the OS remember the last-used directory: when
  // defaultPath is absent the dialog now opens in Downloads. Keep the old
  // behaviour by remembering the last choice ourselves and feeding it back.
  let lastDir = '';

  const live = () => {
    const w = getWindow();
    return w && !w.isDestroyed() ? w : null;
  };

  function toFront() {
    const w = live();
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }

  function withRememberedPath(method, opts) {
    if (method === 'showMessageBox') return opts;
    const next = { ...(opts || {}) };
    if (!next.defaultPath && lastDir) next.defaultPath = lastDir;
    return next;
  }

  function remember(method, opts, result) {
    if (!result || result.canceled) return;
    const file = method === 'showSaveDialog' ? result.filePath : (result.filePaths || [])[0];
    if (!file) return;
    const wantsDir = method === 'showOpenDialog'
      && Array.isArray(opts && opts.properties) && opts.properties.includes('openDirectory');
    lastDir = wantsDir ? file : path.dirname(file);
  }

  function run(method, opts, key) {
    if (key && busy.has(key)) {
      toFront();
      return Promise.resolve(CANCELLED[method]());
    }
    if (key) busy.add(key);
    // Without a window there is no sheet to collide with, but keeping the order
    // costs nothing and keeps the rule simple.
    const callOpts = withRememberedPath(method, opts);
    const turn = tail.then(() => {
      const w = live();
      return w ? dialog[method](w, callOpts) : dialog[method](callOpts);
    });
    tail = turn.catch(() => {});
    return turn.then((result) => {
      remember(method, opts, result);
      return result;
    }).finally(() => { if (key) busy.delete(key); });
  }

  return {
    /** dialog.showOpenDialog on the main window. `key` drops a repeat while one is open. */
    open: (opts, key) => run('showOpenDialog', opts, key),
    /** dialog.showSaveDialog on the main window. */
    save: (opts, key) => run('showSaveDialog', opts, key),
    /** dialog.showMessageBox on the main window. Never dropped: every question is asked. */
    message: (opts) => run('showMessageBox', opts, null),
    toFront
  };
}

module.exports = { createWindowDialogs };

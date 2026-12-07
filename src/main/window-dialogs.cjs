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

  function run(method, opts, key) {
    if (key && busy.has(key)) {
      toFront();
      return Promise.resolve(CANCELLED[method]());
    }
    if (key) busy.add(key);
    // Without a window there is no sheet to collide with, but keeping the order
    // costs nothing and keeps the rule simple.
    const turn = tail.then(() => {
      const w = live();
      return w ? dialog[method](w, opts) : dialog[method](opts);
    });
    tail = turn.catch(() => {});
    return turn.finally(() => { if (key) busy.delete(key); });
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

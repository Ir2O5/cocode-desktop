'use strict';

const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { keepFocusedWindowAboveFloating } = require('../src/main/window-stacking.cjs');

class Window extends EventEmitter {
  visible = false;
  focused = false;
  minimized = false;
  fullscreen = false;
  destroyed = false;
  levels = [];

  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  isMinimized() { return this.minimized; }
  isFullScreen() { return this.fullscreen; }
  isDestroyed() { return this.destroyed; }
  setAlwaysOnTop(...args) { this.levels.push(args); }
  moveTop() { this.levels.push('raise'); }

  change(event, state) {
    Object.assign(this, state);
    this.emit(event);
  }
}

test('only a visible, focused Windows window is raised above floating panels', () => {
  const win = new Window();
  keepFocusedWindowAboveFloating(win, 'win32');
  win.change('show', { visible: true });
  assert.deepEqual(win.levels, [], 'showing without focus does not pin the window');
  win.change('focus', { focused: true });
  win.emit('focus');
  assert.deepEqual(win.levels, [[true, 'floating'], 'raise']);
  win.change('blur', { focused: false });
  assert.deepEqual(win.levels.at(-1), [false]);
  win.change('focus', { focused: true });
  win.change('hide', { visible: false });
  assert.deepEqual(win.levels.slice(3), [[true, 'floating'], 'raise', [false]]);
});

test('minimize, fullscreen and destruction do not re-pin the window', () => {
  const win = new Window();
  Object.assign(win, { visible: true, focused: true });
  keepFocusedWindowAboveFloating(win, 'win32');
  win.change('minimize', { minimized: true });
  win.emit('focus');
  win.change('restore', { minimized: false });
  win.change('enter-full-screen', { fullscreen: true });
  win.emit('focus');
  win.change('leave-full-screen', { fullscreen: false });
  win.change('blur', { destroyed: true });
  assert.deepEqual(win.levels, [
    [true, 'floating'], 'raise', [false],
    [true, 'floating'], 'raise', [false],
    [true, 'floating'], 'raise'
  ]);
});

test('other platforms keep the native window order', () => {
  for (const platform of ['darwin', 'linux']) {
    const win = new Window();
    keepFocusedWindowAboveFloating(win, platform);
    win.change('focus', { visible: true, focused: true });
    assert.deepEqual(win.levels, []);
  }
});

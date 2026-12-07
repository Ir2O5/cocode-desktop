'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { attachBrowserMenu } = require('../src/main/context-menu.cjs');

const sent = [];
const window = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
const guest = new EventEmitter();
Object.assign(guest, {
  id: 42, isDestroyed: () => false, canGoBack: () => true, canGoForward: () => false,
  goBack: () => sent.push('back'), goForward() {}, reload: () => sent.push('reload'),
  inspectElement: (x, y) => sent.push(['inspect', x, y]),
  setWindowOpenHandler: (handler) => { guest.openHandler = handler; },
  isDevToolsOpened: () => false, openDevTools: (options) => sent.push(options)
});
let items;
const Menu = { buildFromTemplate: (template) => { items = template; return { popup() {} }; } };
let copied;
attachBrowserMenu(window, guest, Menu, (s) => s, { writeText: (value) => { copied = value; } });
guest.emit('context-menu', {}, { linkURL: 'https://example.com/path', x: 4, y: 9, editFlags: {} });
items.find((item) => item.label === '在新标签页中打开链接').click();
assert.deepStrictEqual(sent.shift(), ['browser:open-tab', { url: 'https://example.com/path', guestId: 42 }]);
items.find((item) => item.label === '复制链接地址').click();
assert.strictEqual(copied, 'https://example.com/path');
assert.strictEqual(items.find((item) => item.label === '前进').enabled, false);
items.find((item) => item.label === '刷新').click();
items.find((item) => item.label === '检查').click();
assert.deepStrictEqual(sent.splice(0), ['reload', { mode: 'detach' }, ['inspect', 4, 9]]);
assert.deepStrictEqual(guest.openHandler({ url: 'javascript:alert(1)' }), { action: 'deny' });
assert.strictEqual(sent.length, 0);
guest.openHandler({ url: 'https://example.com/new' });
assert.strictEqual(sent[0][1].url, 'https://example.com/new');
let prevented = false;
guest.emit('before-input-event', { preventDefault() { prevented = true; } }, { type: 'keyDown', key: 'F12' });
assert.ok(prevented);
assert.deepStrictEqual(sent[1], { mode: 'detach' });
console.log('ok: browser context menu, safe new tabs, navigation and developer tools');

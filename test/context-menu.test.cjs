'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const vm = require('vm');
const { fnBody } = require('./renderer-source.cjs');
const { editingTemplate, attachEditingMenu, popupActionMenu } = require('../src/main/context-menu.cjs');
const t = (text) => text;
const roles = (items) => items.filter((it) => it.role).map((it) => it.role);
const flags = { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: true, canSelectAll: true };

(async () => {
  const input = editingTemplate({ isEditable: true, editFlags: flags }, t);
  assert.deepStrictEqual(roles(input), ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
  assert.strictEqual(input.find((it) => it.role === 'redo').enabled, false);
  const empty = editingTemplate({ isEditable: true, editFlags: { canPaste: true } }, t);
  assert.strictEqual(empty.find((it) => it.role === 'paste').enabled, true);
  assert.strictEqual(empty.find((it) => it.role === 'cut').enabled, false);
  assert.deepStrictEqual(editingTemplate({}, t), []);
  assert.deepStrictEqual(roles(editingTemplate({ selectionText: 'text', editFlags: flags }, t)), ['copy']);
  assert.deepStrictEqual(editingTemplate({ selectionText: 'secret', editFlags: {} }, t), []);
  assert.strictEqual(editingTemplate({ isEditable: true }, (s) => `en:${s}`)[0].label, 'en:撤销');
  console.log('ok: native editing roles, empty fields, capability flags, selection, translations');

  let template, popup;
  const Menu = { buildFromTemplate(items) { template = items; return { popup(opts) { popup = opts; } }; } };
  const window = { isDestroyed: () => false, webContents: new EventEmitter() };
  attachEditingMenu(window, Menu, t);
  window.webContents.emit('context-menu', {}, { isEditable: true, editFlags: flags, x: 12, y: 34 });
  assert.strictEqual(popup.window, window);
  assert.strictEqual(popup.x, 12);
  popup = null;
  window.webContents.emit('context-menu', {}, {});
  assert.strictEqual(popup, null);
  console.log('ok: webContents event opens a native menu only for actionable targets');

  // A selection inside an AI reply offers Copy plus Quote. The quote text is
  // captured while the menu opens, because the selection can be gone by the
  // time the item is clicked.
  popup = null;
  template = null;
  const injected = [];
  window.webContents.executeJavaScript = async (code) => {
    if (String(code).includes('.agent-msg')) return true;
    injected.push(String(code));
    return true;
  };
  window.webContents.emit('context-menu', {}, { selectionText: '一段AI回复', editFlags: flags, x: 5, y: 6 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(Array.isArray(template), 'a native menu must open for a quoted reply selection');
  assert.strictEqual(template.filter((it) => it.label === '引用').length, 1);
  assert.strictEqual(template[0].role, 'copy');
  template.find((it) => it.label === '引用').click();
  assert.ok(injected.some((code) => code.includes('window.Quotes.add') && code.includes('一段AI回复')), 'the captured text reaches the composer');
  console.log('ok: a selection in an AI reply can be quoted from the native menu');

  // The user's own bubble is quotable too: quoting an earlier message is how
  // one follows up on something said before the reply in progress.
  popup = null;
  template = null;
  injected.length = 0;
  let probedUserBubble = false;
  window.webContents.executeJavaScript = async (code) => {
    if (String(code).includes('.user-msg')) probedUserBubble = true;
    injected.push(String(code));
    return true;
  };
  window.webContents.emit('context-menu', {}, { selectionText: '一段用户消息', editFlags: flags, x: 7, y: 8 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(probedUserBubble, 'the selection probe must look at user bubbles');
  const userQuote = template.find((it) => it.label === '引用');
  assert.ok(userQuote, 'a selection in a user message must offer Quote');
  userQuote.click();
  assert.ok(injected.some((code) => code.includes('window.Quotes.add') && code.includes('一段用户消息')), 'the user message text reaches the composer');
  console.log('ok: a selection in a user message can be quoted from the native menu');

  popup = null;
  template = null;
  window.webContents.executeJavaScript = async () => false;
  window.webContents.emit('context-menu', {}, { selectionText: '一段普通文本', editFlags: flags });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(template.filter((it) => it.label === '引用'), [], 'only message bubbles may be quoted');
  console.log('ok: selections outside message bubbles keep the plain copy menu');

  popup = null;
  template = null;
  window.webContents.executeJavaScript = async () => { throw new Error('navigation raced the menu'); };
  window.webContents.emit('context-menu', {}, { selectionText: '一段AI回复', editFlags: flags });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(template.filter((it) => it.label === '引用'), [], 'a failed probe must not break the editing menu');
  console.log('ok: a probe failure still leaves Copy working');

  const result = popupActionMenu(window, Menu, [
    { label: 'Header', enabled: false }, 'separator', { label: 'Copy path' }
  ], { x: 1.4, y: 2.8 });
  assert.strictEqual(template[0].enabled, false);
  assert.strictEqual(template[1].type, 'separator');
  assert.strictEqual(popup.y, 3);
  popup.callback();
  template[2].click();
  assert.strictEqual(await result, 2);
  const cancelled = popupActionMenu(window, Menu, [{ label: 'Action' }], {});
  popup.callback();
  assert.strictEqual(await cancelled, null);
  assert.strictEqual(await popupActionMenu(window, Menu, [], {}), null);
  assert.strictEqual(await popupActionMenu({ isDestroyed: () => true }, Menu, [{}], {}), null);
  await assert.rejects(popupActionMenu(window, Menu, [{}], {}), /Invalid menu item/);
  console.log('ok: native action indices, headers, cancellation, coordinates, payload validation');

  const ui = fs.readFileSync(require.resolve('../src/renderer/ui.js'), 'utf8');
  const calls = [];
  let response = 2, selected = 0;
  const context = vm.createContext({
    window: { agent: { popupMenu: async (...args) => { calls.push(args); return response; } } },
    closePopover() {}, toast(message) { throw new Error(message); }, contextMenuVersion: 0
  });
  vm.runInContext(`${fnBody(ui, 'closeContextMenu')}\n}\n${fnBody(ui, 'contextMenu').replace('function contextMenu', 'async function contextMenu')}\n}`, context);
  context.items = [{ header: 'Open in' }, 'separator', { label: 'Browser', onClick: () => selected++ }];
  await vm.runInContext('contextMenu(10, 20, items)', context);
  assert.strictEqual(selected, 1);
  assert.strictEqual(calls[0][0][0].enabled, false);
  assert.ok(!('onClick' in calls[0][0][2]), 'functions must never cross IPC');
  response = null;
  await vm.runInContext('contextMenu(10, 20, items)', context);
  assert.strictEqual(selected, 1);
  context.window.agent.popupMenu = () => new Promise((resolve) => { context.finish = resolve; });
  const stale = vm.runInContext('contextMenu(10, 20, items)', context);
  vm.runInContext('closeContextMenu()', context);
  context.finish(2);
  await stale;
  assert.strictEqual(selected, 1);
  console.log('ok: renderer dispatch, serialization, cancellation, stale menu suppression');
})().catch((err) => { console.error(err); process.exitCode = 1; });

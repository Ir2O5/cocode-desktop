'use strict';

const assert = require('assert');
const vm = require('vm');
const { appSource, fnBody } = require('./renderer-source.cjs');

const source = appSource();
const elements = {};
for (const id of ['btn-find-in-thread', 'find-bar', 'find-close', 'find-prev', 'find-next', 'find-input']) {
  elements[id] = { hidden: false, listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; } };
}
elements['find-bar'].hidden = true;
let opened = 0;
let closed = 0;
const context = vm.createContext({
  $: (id) => elements[id],
  findOpen() { opened++; elements['find-bar'].hidden = false; },
  findClose() { closed++; elements['find-bar'].hidden = true; },
  findJump() {},
  findRun() {}
});
vm.runInContext(`${fnBody(source, 'bindFind')}\n}`, context);
context.bindFind();
const click = elements['btn-find-in-thread'].listeners.click;
click();
assert.strictEqual(elements['find-bar'].hidden, false);
assert.strictEqual(opened, 1);
click();
assert.strictEqual(elements['find-bar'].hidden, true);
assert.strictEqual(closed, 1);
click();
assert.strictEqual(elements['find-bar'].hidden, false);
assert.strictEqual(opened, 2);
assert.match(source, /case 'find': if \(!S\.activeThreadId\) return false; findOpen\(\); return true;/);
assert.match(source, /\$\('btn-search'\)\.addEventListener\('click', \(\) => \{\s*if \(\$\('sidebar-search'\)\.hidden\) openThreadSearch\(\);\s*else closeThreadSearch\(\);/);
console.log('search buttons toggle; keyboard shortcut still opens: passed');

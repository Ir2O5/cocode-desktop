'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const renderer = path.join(__dirname, '../src/renderer');
const context = vm.createContext({ window: {}, console });
vm.runInContext(fs.readFileSync(path.join(renderer, 'markdown.js'), 'utf8'), context);
const render = context.window.Markdown.render;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('a generated picture on disk renders as an image', () => {
  const file = 'file:///Users/me/Library/Application%20Support/CoCode/generated-images/cocode-abc.png';
  const out = render(`![image](${file})`);
  assert.ok(out.includes(`<img src="${file}"`), out.slice(0, 300));
});

test('a 4K data URL is no longer dropped as too large', () => {
  // 9 MB of base64: past the old 8 MB cap, smaller than a real 4K payload.
  const payload = 'A'.repeat(9 * 1024 * 1024);
  const out = render(`![image](data:image/png;base64,${payload})`);
  assert.ok(out.includes('<img src="data:image/png;base64,'), out.slice(0, 300));
  assert.ok(!out.includes('too large to display'));
});

test('file URLs that are not pictures stay plain text', () => {
  const out = render('![x](file:///etc/passwd)');
  assert.ok(!out.includes('<img'));
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log('ok -', name);
  } catch (err) {
    failed += 1;
    console.error('not ok -', name, '\n', err.message);
  }
}
process.exit(failed ? 1 : 0);

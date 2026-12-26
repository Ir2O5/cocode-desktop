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

test('a bare POSIX picture path renders as a file URL image', () => {
  const out = render('![新版图标预览](/Users/me/Desktop/icons.png)');
  assert.ok(out.includes('<img src="file:///Users/me/Desktop/icons.png"'), out.slice(0, 300));
});

test('a bare Windows picture path renders as a file URL image', () => {
  const out = render('![shot](C:\\Users\\me\\shot.png)');
  assert.ok(out.includes('<img src="file:///C:/Users/me/shot.png"'), out.slice(0, 300));
});

test('a bare picture path with spaces or non-ASCII is encoded', () => {
  const out = render('![shot](/Users/me/My Shots/截图.png)');
  assert.ok(out.includes('src="file:///Users/me/My%20Shots/%E6%88%AA%E5%9B%BE.png"'), out.slice(0, 300));
});

test('bare local paths that are not pictures stay plain text', () => {
  for (const target of ['/etc/passwd', '/Users/me/notes.txt', '//cdn.example.com/a.png',
    'relative/a.png', 'C:\\Users\\me\\secret.txt', '/Users/me/drawing.svg']) {
    const out = render(`![x](${target})`);
    assert.ok(!out.includes('<img'), `${target} -> ${out.slice(0, 200)}`);
  }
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

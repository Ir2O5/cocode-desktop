'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const renderer = path.join(__dirname, '../src/renderer');
const context = vm.createContext({ window: { I18N: { t: (s) => s } }, console });
for (const file of ['vendor/katex.js', 'markdown.js']) {
  vm.runInContext(fs.readFileSync(path.join(renderer, file), 'utf8'), context);
}
const render = context.window.Markdown.render;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('stream checkpoints match a full parse across block boundaries, edits and thread changes', () => {
  const cache = context.window.Markdown.transcript;
  const reply = [
    '# 标题', '', 'A **paragraph**', '', '- a', '', '  - nested', '- b', '',
    'A | B', '---|---', '1 | 2', '', '> quote', '> more', '',
    '$$x^2$$ suffix', '', '```js', 'a < b', '```', '', 'tail'
  ].join('\r\n');
  let reused = false;
  for (let i = 1; i <= reply.length; i++) {
    const frame = {};
    const text = reply.slice(0, i);
    assert.strictEqual(cache.get(text, true, 'item', frame), render(text), `prefix ${i}`);
    if (frame.reuse) reused = true;
  }
  assert.ok(reused, 'completed blocks are reused');
  for (const [text, id] of [[reply.replace('标题', '改动'), 'item'], [reply, 'other']]) {
    const frame = {};
    assert.strictEqual(cache.get(text, true, id, frame), render(text));
    assert.ok(!frame.reuse);
  }
  cache.select('next');
  const fresh = {};
  assert.strictEqual(cache.get(reply + '!', true, 'other', fresh), render(reply + '!'));
  assert.ok(!fresh.reuse);
});

test('the reported price equation renders as offline MathML', () => {
  const out = render('4. 买 3 个日抛号要花：$13 \\times 3 \\approx \\mathbf{¥39 ~ ¥42 \\text{ 元}}$；');
  assert.ok(out.includes('<math'));
  assert.ok(out.includes('×') && out.includes('≈') && out.includes('元'));
  assert.ok(!out.includes('md-math-error'));
});
test('inline and multiline delimiters, fractions and matrices are supported', () => {
  for (const text of [
    '$x_1^2 + y^2$', '\\(\\frac{a}{b}\\)', '$$\\sqrt{x}$$',
    '$$\n\\begin{pmatrix}1 & 2\\\\3 & 4\\end{pmatrix}\n$$',
    '\\[\n\\sum_{i=1}^{n} i\n\\]'
  ]) assert.ok(render(text).includes('<math'), text);
  assert.ok(render('paragraph\n$$x^2$$\nnext').includes('md-math-display'));
});
test('ordinary prices, escaped dollars and code remain text', () => {
  for (const text of ['It costs $5 and $10.', 'Price $5–$10.', '\\$x\\$', '`$x^2$`', '```latex\n$x^2$\n```']) {
    assert.ok(!render(text).includes('<math'), text);
  }
  assert.ok(render('\\$5').includes('$5'));
});
test('math cannot inject HTML or trusted TeX links', () => {
  const out = render('$\\href{javascript:alert(1)}{click}$ $\\text{<script>alert(1)</script>}$');
  assert.ok(!out.includes('<script>'));
  assert.ok(!out.includes('href="javascript:'));
  assert.ok(!out.includes('<img'));
});
test('malformed, unfinished and excessively large formulas have safe fallbacks', () => {
  for (const text of ['$\\unknowncommand{x}$', '$$\n\\frac{a}', '$' + 'x'.repeat(16001) + '$']) {
    assert.ok(render(text).includes('md-math-error'));
  }
  assert.ok(render('$$\n\\frac{a}{b}\n$$').includes('<math'));
});
test('HTML line breaks in table cells render as breaks, not literal tags', () => {
  const out = render('| 项目 | 说明 |\n| --- | --- |\n| **MiniMax**<br>`speech-2.8-hd` | 中文首选<br>生活对话 |');
  assert.ok(out.includes('<br>'), out);
  assert.ok(!out.includes('&lt;br&gt;'), out);
  assert.ok(out.includes('<strong>MiniMax</strong>'), out);
});
test('inline emphasis tags work; other HTML is still escaped', () => {
  const out = render('a <b>bold</b> and <script>alert(1)</script>');
  assert.ok(out.includes('<strong>bold</strong>'), out);
  assert.ok(!out.includes('<script>'), out);
  assert.ok(out.includes('&lt;script&gt;'), out);
});
test('file references are real anchors while commands and foreign schemes are not', () => {
  const out = render('- 报告.pdf：最终稿\n- **另一份报告.docx**\n- `设计 稿.pdf`\n- [`app.js`](src/app.js:42)\n- [表格](<data/本月 (1).xlsx>)\n- `turn/start` / [无效](javascript:alert(1))');
  for (const file of ['报告.pdf', '另一份报告.docx', '设计 稿.pdf', 'src/app.js:42', 'data/本月 (1).xlsx']) {
    assert.ok(out.includes(`data-file="${file}"`), out);
  }
  assert.ok(out.includes('data-file="src/app.js:42"><code>app.js</code></a>'), out);
  assert.ok(out.includes('<code>turn/start</code>') && !out.includes('data-file="javascript:'), out);
  assert.strictEqual((out.match(/data-file=/g) || []).length, 5);
});
test('both new renderer scripts and the local math library are packaged in order', () => {
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  assert.ok(html.indexOf('vendor/katex.js') < html.indexOf('src="markdown.js"'));
  assert.ok(html.indexOf('editing-selection.js') < html.indexOf('src="app.js"'));
  assert.ok(html.indexOf('model-tip.js') < html.indexOf('project-tip.js'));
  assert.ok(html.includes('title="建立新项目" data-i18n-title="建立新项目"'));
  const en = fs.readFileSync(path.join(renderer, 'i18n-en.js'), 'utf8');
  for (const s of ['建立新项目', '在这里建立新项目', '为不同任务建立项目，选择各自的工作文件夹，文件和对话更好整理。']) assert.ok(en.includes(`"${s}"`));
});

let failed = 0;
for (const { name, fn } of tests) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.error(`  FAIL ${name}: ${err.message}`); }
}
console.log(`${tests.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;

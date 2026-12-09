'use strict';

/*
 * Quoting a passage of an AI reply.
 *
 * The same text has to survive three trips: composer strip -> model input ->
 * transcript after a reload. The model-facing shape is therefore fixed and
 * parsed back in thread.js, not kept in memory only.
 *
 * Run: node test/quotes.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const QUOTE = fs.readFileSync(path.join(ROOT, 'src/renderer/quote-text.js'), 'utf-8');
const THREAD = fs.readFileSync(path.join(ROOT, 'src/renderer/thread.js'), 'utf-8');
const APP = require('./renderer-source.cjs').appSource();
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf-8');
const HTML = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf-8');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(QUOTE, sandbox);
const { format, parse } = sandbox.window.QuoteText;
// Values cross a vm realm boundary: compare plain copies, not foreign prototypes.
const plain = (value) => JSON.parse(JSON.stringify(value));

process.stdout.write('\nquotes: model-facing text\n');

test('a source quote keeps its path, indentation, and literal preamble markers', () => {
  const source = { file: 'C:\\项目\\test "quote".java', text: '    int one = 1;\n说明：literal\n用户引用（第 2 段）：literal\n' };
  const sent = format('继续', [source, { text: '普通引用' }]);
  assert.ok(sent.includes('来源文件：'));
  assert.deepStrictEqual(plain(parse(sent)), { quotes: [source, '普通引用'], text: '继续' });
});

test('one passage and its explanation', () => {
  const sent = format('为什么这样写？', [{ text: '先排序，再去重。' }]);
  assert.strictEqual(sent, '用户引用（第 1 段）：\n“先排序，再去重。”\n说明：为什么这样写？');
  assert.deepStrictEqual(plain(parse(sent)), { quotes: ['先排序，再去重。'], text: '为什么这样写？' });
});

test('several passages keep their order', () => {
  const sent = format('继续', [{ text: '第一段' }, { text: '第二段\n第二行' }]);
  assert.deepStrictEqual(plain(parse(sent)), { quotes: ['第一段', '第二段\n第二行'], text: '继续' });
});

test('a quote-only message is still a message', () => {
  assert.deepStrictEqual(plain(parse(format('', [{ text: '只引用，不说话' }]))), {
    quotes: ['只引用，不说话'],
    text: ''
  });
});

test('nothing quoted leaves the message untouched', () => {
  assert.strictEqual(format('普通消息', []), '普通消息');
  assert.deepStrictEqual(plain(parse('普通消息')), { quotes: [], text: '普通消息' });
});

test('a malformed prefix does not swallow the user text', () => {
  const raw = '用户引用（第 1 段）：\n这不是我们发送的格式';
  assert.deepStrictEqual(plain(parse(raw)), { quotes: [], text: raw });
});

test('passages may contain quotation marks and blank lines', () => {
  const quote = '他说：“这样不行。”\n\n然后走了。';
  assert.deepStrictEqual(plain(parse(format('嗯', [{ text: quote }])).quotes), [quote]);
});

process.stdout.write('\nquotes: transcript\n');

function threadParseUserMessage() {
  const context = vm.createContext({
    window: {
      I18N: { t: (s) => s, locale: () => 'zh-CN' },
      UI: {
        h: () => ({}), on() {}, esc: (s) => s, icon: () => '', duration: () => '',
        shortenPath: (p) => p, basename: (p) => p, diffStats: () => ({ add: 0, del: 0 }), renderDiff: () => ''
      },
      QuoteText: sandbox.window.QuoteText
    },
    document: { addEventListener() {} },
    console
  });
  vm.runInContext(THREAD, context);
  return context.window.ThreadRender.parseUserMessage;
}

const parseUserMessage = threadParseUserMessage();

test('a reloaded message shows the quote above the bubble, not the preamble', () => {
  const parsed = parseUserMessage(format('解释一下', [{ text: '引用内容' }]));
  assert.deepStrictEqual(plain(parsed.quotes), ['引用内容']);
  assert.strictEqual(parsed.text, '解释一下');
  assert.ok(!parsed.text.includes('用户引用'), 'the preamble is not the user text');
});

test('quotes and file references can arrive together', () => {
  const raw = `${format('看看这个', [{ text: '一段回复' }])}\n\n附件（本机路径，请按需读取）：\n- /tmp/report.pdf`;
  const parsed = parseUserMessage(raw);
  assert.deepStrictEqual(plain(parsed.quotes), ['一段回复']);
  assert.strictEqual(parsed.text, '看看这个');
  assert.deepStrictEqual(plain(parsed.files), ['/tmp/report.pdf']);
});

test('the English attachment note parses into files, not bubble text', () => {
  const raw = '看看这个\n\nAttachments (local paths, read them as needed):\n- /tmp/report.pdf\n- /tmp/陈凯.docx';
  const parsed = parseUserMessage(raw);
  assert.strictEqual(parsed.text, '看看这个');
  assert.deepStrictEqual(plain(parsed.files), ['/tmp/report.pdf', '/tmp/陈凯.docx']);
  assert.ok(!parsed.text.includes('Attachments'), 'the model-facing note is not user text');
});

test('a box annotation block is model-facing, not shown in the bubble', () => {
  const raw = '看看这个\n\n<annotations>\n批注（第 1 段）：改标题\n对应文件：/tmp/a.docx\n截图：第 1 张图片（框选区域四周各多留 14px，便于定位）\n</annotations>';
  const parsed = parseUserMessage(raw);
  assert.strictEqual(parsed.text, '看看这个');
  assert.ok(!parsed.text.includes('批注'));
});

test('ordinary messages still parse as before', () => {
  assert.deepStrictEqual(plain(parseUserMessage('就一句话')), { text: '就一句话', files: [], quotes: [] });
});

process.stdout.write('\nquotes: wiring\n');

test('quote-card event wiring has the DOM helper in scope', () => {
  assert.ok(/const \{ \$,[^}]*\bon\b[^}]*\} = window\.UI;/.test(APP), 'app.js imports on from UI');
  assert.ok(/on\(remove, 'click'/.test(APP), 'the quote remove button uses it');
});

test('the composer has a strip for staged quotes', () => {
  assert.ok(/<div class="quote-drafts" id="quote-drafts" hidden><\/div>/.test(HTML), 'container exists');
  assert.ok(HTML.indexOf('quote-text.js') > 0 && HTML.indexOf('quote-text.js') < HTML.indexOf('thread.js'), 'loaded before the transcript');
});

test('quote state exists before the first composer edit', () => {
  const state = APP.slice(APP.indexOf('  const S = {'), APP.indexOf('  window.AppState = S;'));
  assert.ok(/^    quotes: \[\],$/m.test(state), 'the composer may render its initial state before any quote is added');
});

test('the send button counts staged quotes', () => {
  const fn = require('./renderer-source.cjs').fnBody(APP, 'updateComposerState');
  assert.ok(/const quoted = S\.quotes\.length;/.test(fn), 'quotes are part of "has content"');
  assert.ok(/\|\| quoted \|\| annotated \|\| resume/.test(fn), 'send is enabled for quote- or annotation-only messages');
  assert.ok(/running && !text && !quoted/.test(fn), 'it stays reachable while a turn runs');
});

test('submit formats the preamble only for non-queued messages', () => {
  const fn = require('./renderer-source.cjs').fnBody(APP, 'submit');
  assert.ok(/const quotesToSend = override \? \[\] : \(S\.quotes \|\| \[\]\)\.slice\(\);/.test(fn));
  assert.ok(/window\.QuoteText\.format\(text, quotesToSend\)/.test(fn), 'the preamble is built at send time');
  assert.ok(/buildInput\(messageText, annotationImages\)/.test(fn), 'quotes and annotations go through the normal input builder');
  assert.ok(/S\.quotes = \[\];/.test(fn), 'sent quotes leave the composer');
});

test('drafts carry quotes between conversations', () => {
  const drafts = fs.readFileSync(path.join(ROOT, 'src/renderer/features/drafts.js'), 'utf-8');
  assert.ok(/const quotes = draftQuotes\(\);/.test(drafts));
  assert.ok(/drafts\[key\] = \{ text, files, quotes, annotations \}/.test(drafts));
  assert.ok(/renderQuotes\(\);/.test(drafts), 'restored quotes are painted');
});

test('the visual language is small, grey and animated', () => {
  assert.ok(/\.quote-draft \{[\s\S]*?font-size: 12px/.test(CSS), 'composer cards are compact');
  assert.ok(/\.user-quote \{[\s\S]*?font-size: 11\.5px/.test(CSS), 'sent quotes are smaller still');
  assert.ok(/@keyframes quote-card-in/.test(CSS) && /@keyframes quote-arrive/.test(CSS), 'both entrances animate');
  assert.ok(/prefers-reduced-motion: reduce\) \{\s*\.quote-draft\.entering/.test(CSS), 'motion can be reduced');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

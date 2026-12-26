'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const SRC = fs.readFileSync(path.join(__dirname, '../src/renderer/markdown.js'), 'utf8');
const HOOK = 'function splitRow(line) {';

function context() {
  assert.equal(SRC.split(HOOK).length, 2, 'the splitRow instrumentation point must stay unique');
  const ctx = { window: { I18N: { t: (s) => s } }, calls: 0 };
  vm.runInNewContext(SRC.replace(HOOK, HOOK + ' globalThis.calls++;'), ctx);
  return ctx;
}

function tableText(rows) {
  return '| 项目 | 说明 |\n|---|---|\n' + rows.map((r) => `| ${r} | 重新核对数据 |\n`).join('');
}

test('list checkpoints keep only sealed siblings and are scoped to the active stream', () => {
  const md = context().window.Markdown;
  const sample = ['## Steps', '', '3. **src/app.js** 正文', '   - [ ] 任务', '',
    '   - [x] 更多', '4. 第二项', '   缩进续行', '', '5. [链接](https://example.org)',
    '', '6. 末尾', '   - 嵌套', '   - 另一项', '', '普通段落', '', '- a', '- b', '- c'].join('\r\n');
  let reused = 0;
  for (let i = 1; i <= sample.length; i++) {
    const text = sample.slice(0, i);
    const p = {};
    assert.equal(md.transcript.get(text, true, 'a', p), md.render(text), `character ${i}`);
    if (p.listTail) {
      reused++;
      assert.ok(p.list.count >= p.reuseList.count);
      assert.equal(p.listTail.replace(/^<[^>]+>/, head => head + p.reuseList.html),
        md.render(text).slice(p.reuse?.html.length || 0));
    }
  }
  assert.ok(reused > 20);
  for (const [id, text] of [['b', sample + '!'], ['b', sample.replace('正文', '修改')], ['b', '- one']]) {
    const p = {};
    assert.equal(md.transcript.get(text, true, id, p), md.render(text));
    assert.equal(p.reuseList, undefined);
  }
  for (const text of ['- x\n'.repeat(4002), '- ' + 'x'.repeat(512 * 1024) + '\n- next']) {
    const p = {};
    assert.equal(md.transcript.get(text, true, 'big', p), md.render(text));
    assert.equal(p.list, undefined, 'the live list respects both row and HTML budgets');
  }
});

test('streaming a 400-row table reuses complete rows and matches full rendering', () => {
  const ctx = context();
  const md = ctx.window.Markdown;
  const text = tableText(Array.from({ length: 400 }, () => '结果'));
  let streamCalls = 0;
  let lastLightCount = 0;
  for (let i = 1; i <= 100; i++) {
    const part = text.slice(0, Math.ceil(i * text.length / 100));
    const start = ctx.calls;
    const progress = {};
    const html = md.transcript.get(part, true, 'm', progress);
    streamCalls += ctx.calls - start;
    assert.equal(html, md.render(part), `frame ${i}`);
    if (progress.light) {
      assert.ok(progress.light.includes('data-md-light-table="0"'));
      assert.equal(progress.lightMetas.length, 1);
      const meta = progress.lightMetas[0];
      assert.ok(meta.count > 0 && meta.stableHtml && meta.stableHtml.length < html.length);
      lastLightCount = Math.max(lastLightCount, meta.count);
    }
  }
  assert.ok(lastLightCount > 50, `stream frames should publish stable table rows (got ${lastLightCount})`);
  const beforeFull = ctx.calls;
  md.render(text);
  assert.equal(ctx.calls - beforeFull, 402, 'a full render still splits only the header, separator and 400 rows');
  assert.ok(streamCalls < 700, `reused rows instead of reparsing the whole table (got ${streamCalls})`);
});

test('character-by-character streaming matches full HTML for tricky table content', () => {
  const ctx = context();
  const md = ctx.window.Markdown;
  const samples = [
    '| A | B |\r\n|---|---|\r\n| 1 | 2 |\r\n| x \\| y | **z** |\r\n\r\npara\r\n\r\nmore\r\n',
    'intro\n\n| A | B |\n|:---|---:|\n' + Array.from({ length: 25 }, (_, i) => `| 第${i}项 | *值* ${i} |`).join('\n') + '\n\nafter\n\nsecond\n\nend',
    '| a | b |\n|---|---|\n| `x|y` | z |\n| q | r |\n\ntext after',
    '| a | b |\n|--|--|\n| 1 | 2 |',
    '| t1 | v |\n|---|---|\n| a | 1 |\n| b | 2 |\n\nmid paragraph\nmore line\n\n| t2 | v |\n|---|---|\n| c | 3 |\n\nend of all text here\n'
  ];
  for (const text of samples) {
    const cm = context().window.Markdown;
    for (let len = 1; len <= text.length; len++) {
      const part = text.slice(0, len);
      assert.equal(cm.transcript.get(part, true, 'x', {}), md.render(part), `length ${len}: ${JSON.stringify(part.slice(-24))}`);
    }
    assert.equal(cm.transcript.get(text, false, 'x', {}), md.render(text));
  }
});

test('stale table caches recover from header, separator, row and column edits', () => {
  const ctx = context();
  const md = ctx.window.Markdown;
  const original = '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |';
  const progress = {};
  assert.equal(md.transcript.get(original, true, 'm', progress), md.render(original));
  assert.ok(progress.table && progress.table.rows.length >= 1, 'the live frame kept completed rows');

  const cases = [
    original.replace('| a | b |', '| a | c |'),
    original.replace('|---|---|', '|:--|---|'),
    original.replace('| 3 | 4 |', '| 9 | 8 |'),
    '| a | b |\n|---|---|\n| 1 | 2 |',
    '| a | b | add |\n|---|---|---|\n| 1 | 2 | x |',
    '| a | b |\n|---|---|\n| 1 | changed longer |\n| 3 | 4 |\n| 5 | 6 |'
  ];
  for (const edited of cases) {
    const p = { table: progress.table };
    const got = md.render(edited, p);
    assert.equal(got, md.render(edited), edited);
  }
});

test('oversized tables fall back to a full parse without keeping a cache', () => {
  const ctx = context();
  const md = ctx.window.Markdown;
  const text = tableText(Array.from({ length: 4005 }, () => '结果'));
  const progress = {};
  const html = md.transcript.get(text, true, 'big', progress);
  assert.equal(html, md.render(text));
  assert.equal(progress.table, null, 'row budget disables table caching');
});

test('table reuse is scoped to the same streaming item and never trusts a non-prefix edit', () => {
  const ctx = context();
  const md = ctx.window.Markdown;
  const text = tableText(['一', '二', '三', '四', '五', '六', '七', '八']);
  const fullParse = 2 + 8; // header, separator and eight rows

  const expected = md.render(text);
  let before = ctx.calls;
  assert.equal(md.transcript.get(text, true, 'm1', {}), expected);
  assert.equal(ctx.calls - before, fullParse, 'first stream parses once');

  before = ctx.calls;
  assert.equal(md.transcript.get(text, true, 'm1', {}), expected);
  assert.equal(ctx.calls - before, 0, 'the identical streaming frame is returned without reparsing');

  // Another item extending the same table starts fresh instead of inheriting
  // the previous live frame's table rows.
  const text2 = text + '| 九 | 新行 |\n';
  before = ctx.calls;
  const second = md.transcript.get(text2, true, 'm2', {});
  assert.equal(ctx.calls - before, fullParse + 1, 'a new streaming item parses the table from scratch');
  assert.equal(second, md.render(text2));

  // An edited reply that is not an extension of the previous source parses fresh.
  const edited = text.replace('| 五 |', '| 伍 |');
  const editedExpected = md.render(edited);
  before = ctx.calls;
  const editedHtml = md.transcript.get(edited, true, 'm2', {});
  assert.equal(ctx.calls - before, fullParse, 'non-prefix edits do not reuse rows from the old stream');
  assert.equal(editedHtml, editedExpected);
});

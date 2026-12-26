'use strict';

/*
 * Thinking steps and the expand/fold motion of activity rows.
 *
 * Measured defects this guards (replaying an engine event stream in Electron and
 * sampling the body every frame):
 *  - A small thought flashed when opened: the finished box painted for one frame,
 *    collapsed to height 0 and grew again (55px -> 0 -> 9 -> 17 ...), because the
 *    body was mounted first and only animated from a later tick.
 *  - The reveal animation ended at the height measured on click; a thought that
 *    kept streaming jumped 55px -> 151px when it ended.
 *  - Folding a row had no animation at all, and only thoughts could animate open.
 *
 * The live tail folds back into the header. Real layout checks, including the
 * latest visible character and fast commands, live in the Electron test.
 *
 * Run: node test/thinking-steps.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const THREAD = fs.readFileSync(path.join(ROOT, 'src/renderer/thread.js'), 'utf-8');
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push({ name, err }); console.log(`  FAIL ${name}`); }
}

function between(from, to) {
  const a = THREAD.indexOf(from);
  const b = THREAD.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `could not slice thread.js between ${JSON.stringify(from)} and ${JSON.stringify(to)}`);
  return THREAD.slice(a, b);
}

const { thinkSections, thinkLead, thoughtTail } = new Function(`
  ${between('  function thoughtTail(', '  /**\n   * One flowing paragraph')}
  ${between('  const STEP_HEAD_RE', '  /**\n   * Share of the remaining distance')}
  return { thinkSections, thinkLead, thoughtTail };
`)();

process.stdout.write('\nthinking steps: splitting a thought into tasks\n');

test('bold or heading lines open a task; the text under them belongs to it', () => {
  const secs = thinkSections('**检查需求**\n\n我先看一下。\n\n**查看代码**\n\n打开文件。\n再核对。');
  assert.deepStrictEqual(secs.map((s) => s.title), ['检查需求', '查看代码']);
  assert.strictEqual(secs[0].text, '我先看一下。');
  assert.strictEqual(secs[1].text, '打开文件。\n再核对。');
  assert.strictEqual(thinkSections('## 第一步\n内容').length, 1);
  assert.strictEqual(thinkSections('## 第一步\n内容')[0].title, '第一步');
});

test('Windows line endings split the same way', () => {
  const secs = thinkSections('**检查需求**\r\n\r\n我先看一下。\r\n\r\n**查看代码**\r\n\r\n打开文件。');
  assert.deepStrictEqual(secs.map((s) => s.title), ['检查需求', '查看代码']);
  assert.strictEqual(secs[0].text, '我先看一下。');
});

test('a thought without headings is one task with no title', () => {
  const secs = thinkSections('先看一下这个问题。再决定怎么做。');
  assert.strictEqual(secs.length, 1);
  assert.strictEqual(secs[0].title, '');
  assert.ok(secs[0].text.includes('再决定'));
});

test('text before the first heading is its own untitled task', () => {
  const secs = thinkSections('开场白。\n\n**正题**\n\n内容');
  assert.deepStrictEqual(secs.map((s) => s.title), ['', '正题']);
});

test('a heading that has just arrived is a task with no sentences yet', () => {
  const secs = thinkSections('**检查需求**');
  assert.deepStrictEqual(secs, [{ title: '检查需求', text: '' }]);
});

test('bold inside a sentence is not a heading', () => {
  assert.strictEqual(thinkSections('这是**重点**内容，请注意。').length, 1);
  assert.strictEqual(thinkSections('这是**重点**内容，请注意。')[0].title, '');
});

test('empty and whitespace-only text yields no tasks', () => {
  assert.deepStrictEqual(thinkSections(''), []);
  assert.deepStrictEqual(thinkSections('  \n \n'), []);
});

test('finished thoughts use the latest section or last sentence, including equal-length corrections', () => {
  const item = {};
  assert.strictEqual(thinkLead(item, '**检查需求**'), '检查需求');
  assert.strictEqual(thinkLead(item, '**调整方案**'), '调整方案');
  assert.strictEqual(thinkLead(item, '**检查需求**\n内容\n**复核结果**'), '复核结果 +1');
  assert.strictEqual(thinkLead(item, '先看。完成。'), '完成。');
});

test('long reasoning is bounded and newest content survives one unbroken paragraph', () => {
  const text = '上一句。'.repeat(8000) + '最后一句。';
  assert.deepStrictEqual(thoughtTail(text), ['上一句。', '上一句。', '最后一句。']);
  const long = thoughtTail('x'.repeat(8000) + '末尾').join(' ');
  assert.ok(long.length <= 512 && long.endsWith('末尾'));
});

test('live text keeps its wrapping origin past 512 characters and releases old blocks', () => {
  const text = '核对每天的记录。'.repeat(95);
  const prefix = thoughtTail(text, true).join(' ');
  assert.ok(prefix.length > 512);
  assert.ok(thoughtTail(text + '继续对比。', true).join(' ').startsWith(prefix));
  const long = thoughtTail('字'.repeat(1023) + '📊' + '段'.repeat(1023) + '结束', true).join(' ');
  assert.ok(long.startsWith('📊') && long.endsWith('结束') && long.length <= 2048);
});

test('the live thought folds to a single summary with the command tail easing', () => {
  assert.match(THREAD, /header\.querySelector\('\.think-label'\)\.after\(liveThought\)/);
  assert.match(CSS, /\.activity-head\.think-head \{[^}]*transition: height 300ms cubic-bezier\(0\.4, 0, 0\.2, 1\)/);
  assert.match(CSS, /\.think-window \{[^}]*max-height: var\(--think-line\)/);
  assert.match(CSS, /\.think-lead \{[^}]*transition: opacity/);
});

const makeFollower = new Function('frames', 'performance', `
  ${between('  function easeShare(', '  // A live thought')}
  ${between('  function followThought(', '  function bodySignature(')}
  return followThought;
`);

for (const hz of [60, 90, 120]) {
  test(`a three-line thought slides one line smoothly at ${hz} Hz`, () => {
    let now = 0, pending = null;
    const follow = makeFollower({
      requestAnimationFrame(fn) { pending = fn; return 1; },
      cancelAnimationFrame() { pending = null; }
    }, { now: () => now });
    const style = {};
    const win = { isConnected: true, clientHeight: 60, scrollHeight: 60, scrollTop: 0, _thinkBox: { style } };
    follow(win, false);
    win.scrollHeight += 20;
    follow(win, false);
    const positions = [0];
    for (let frame = 1; pending && frame <= hz; frame++) {
      now = frame * 1000 / hz;
      const step = pending;
      pending = null;
      step(now);
      const shift = style.translate ? parseFloat(style.translate.split(' ')[1]) : 0;
      positions.push(win.scrollTop - shift);
    }
    assert.ok(positions.every((value, i) => !i || (value > positions[i - 1] && value - positions[i - 1] < 2)));
    assert.strictEqual(positions.at(-1), 20);
    assert.strictEqual(now, 300);
    assert.strictEqual(style.translate, '');
    assert.strictEqual(pending, null);
    win.scrollHeight += 20;
    follow(win, false);
    now += 70;
    pending(now);
    follow(win, true);
    assert.strictEqual(win.scrollTop, 40);
    assert.strictEqual(style.translate, '');
    assert.strictEqual(pending, null);
  });

  test(`integer thought scrolling settles in both directions at ${hz} Hz`, () => {
    let now = 0, top = 0, pending = null;
    const follow = makeFollower({
      requestAnimationFrame(fn) { assert.strictEqual(pending, null); pending = fn; return 1; },
      cancelAnimationFrame(id) { assert.strictEqual(id, 1); pending = null; },
    }, { now: () => now });
    const tick = () => {
      const fn = pending;
      pending = null;
      now += 1000 / hz;
      fn(now);
    };
    const win = {
      isConnected: true, clientHeight: 20, scrollHeight: 40,
      get scrollTop() { return top; },
      set scrollTop(value) { top = Math.round(value); },
    };
    follow(win, false);
    assert.strictEqual(top, 20);
    for (const target of [40, 20]) {
      win.scrollHeight = target + win.clientHeight;
      follow(win, false);
      tick();
      assert.ok(top > 20 && top < 40);
      for (let i = 0; pending && i < hz; i++) tick();
      assert.strictEqual(top, target);
      assert.strictEqual(pending, null);
      assert.strictEqual(win._thinkRaf, 0);
    }
    win.scrollHeight = 60;
    follow(win, false);
    tick();
    follow(win, true);
    assert.strictEqual(top, 40);
    assert.strictEqual(pending, null);
    win.scrollHeight = 80;
    follow(win, false);
    win.isConnected = false;
    tick();
    assert.strictEqual(top, 40);
    assert.strictEqual(pending, null);
    assert.strictEqual(win._thinkRaf, 0);
  });
}

test('collapsed work keeps the thought and the current activity as separate rows', () => {
  const block = between('const buildTrail =', 'const paint =');
  assert.match(block, /thinkWindow\(thought, live\)/);
  assert.ok(/const activity = \[\]/.test(block));
  assert.ok(/work-trail-row/.test(block), 'activity is its own row, not the thought paragraph');
  assert.ok(/for \(const line of uniq\(activity\)\.slice\(-2\)\)/.test(block));
  assert.ok(/\.work-trail-row \{/.test(CSS));
});

process.stdout.write('\nexpand / fold motion\n');

test('a cheap body is filled and revealed in the same task as the click', () => {
  const fn = between('  function openActivity(', '  /** Fold a row');
  const i = fn.indexOf('fillBody(bodyEl, item, body);\n      revealBody(bodyEl, fromH, fromMargin);');
  assert.ok(i > 0, 'fill, then reveal, with nothing in between');
  assert.ok(/if \(!HEAVY_BODY\.has\(item\.type\)\) \{\s*fillBody/.test(fn), 'only cheap bodies take the synchronous path');
  assert.ok(!/requestAnimationFrame/.test(fn.slice(0, i)), 'a frame between mounting and animating is what flashed');
});

test('thoughts are not in the deferred (placeholder) path; command output is', () => {
  const set = /const HEAVY_BODY = new Set\(\[([^\]]*)\]\)/.exec(THREAD);
  assert.ok(set, 'HEAVY_BODY must exist');
  assert.ok(!/reasoning/.test(set[1]));
  assert.ok(/commandExecution/.test(set[1]) && /mcpToolCall/.test(set[1]));
});

test('the reveal starts from what it replaces, margins included', () => {
  const fn = between('  function revealBody(', '  function marginsOf(');
  assert.ok(/height: `\$\{fromH\}px`, marginTop: `\$\{ft\}px`, marginBottom: `\$\{fb\}px`, opacity: 0/.test(fn));
  assert.ok(!/clipPath/.test(fn), 'height and clip together double-animate');
});

test('rows fold with an animation, and a re-render cannot cut it short', () => {
  const fn = between('  function closeActivity(', '  // ---- Screen control');
  assert.ok(/item\._closing = true/.test(fn) && /bodyEl\.animate\(/.test(fn));
  assert.ok(/if \(item\._open\) return;/.test(fn), 'opened again mid-fold: do not put the preview back');
  assert.ok(/if \(item\._open \|\| item\._closing\) \{/.test(THREAD), 'the body stays mounted while it folds');
  assert.ok(/const folded = !item\._open && !item\._closing;/.test(THREAD), 'the preview waits until the fold ends');
});

test('a short command cancels the reveal and a visible one reuses its text during the fold', () => {
  const fn = between('  function cmdTailEl(', '  const REVEAL_MS');
  assert.match(fn, /clearTimeout\(state\.timer\)/);
  assert.match(fn, /if \(state\.timer\) return null/);
  assert.match(fn, /TAIL_HOLD_MS - \(now - state\.shownAt\)/);
  assert.match(fn, /text: state\.lines/);
  assert.match(CSS, /\.cmd-tail \{[^}]*transition: height 300ms cubic-bezier\(0\.4, 0, 0\.2, 1\), opacity 200ms ease/);
  assert.match(CSS, /\.cmd-tail \{[^}]*margin 300ms cubic-bezier\(0\.4, 0, 0\.2, 1\), padding 300ms cubic-bezier\(0\.4, 0, 0\.2, 1\)/);
  assert.match(CSS, /\.cmd-tail\.closing \{\s*height: 0; opacity: 0/);
});

test('work groups stay open while the turn runs and fold once when it ends', () => {
  const block = between('function workGroup(', '  // ---- Turn');
  assert.ok(/const keepOpen = live \|\| expandedProcess \|\| turn\.status === 'inProgress';/.test(block), 'earlier groups in a running turn stay open');
  assert.ok(/const open = keepOpen \? stored !== false : stored === true;/.test(block));
  const rerender = between('  function rerenderTurn(', '  // Stop auto-follow');
  assert.ok(/old\.querySelectorAll\('\.work-group > \.work-body'\)/.test(rerender), 'all open bodies fold together on completion');
  assert.ok(/for \(const body of bodies\) \{/.test(rerender), 'each open body joins the completion fold');
});

test('a running command preview gives way to the body and returns when folded', () => {
  const open = between('  function openActivity(', '  /** Fold a row');
  const close = between('  function closeActivity(', '  // ---- Screen control');
  assert.match(THREAD, /const PREVIEW_SEL = ':scope > \.cmd-tail'/);
  assert.match(open, /if \(preview\) preview\.remove\(\)/);
  assert.match(close, /cmdTailEl\(item, ctx\)/);
  assert.match(close, /!row\.querySelector\(':scope > \.cmd-tail'\)/);
});

test('a placeholder that a re-render replaced is repainted, never left empty', () => {
  const fn = between('  function openActivity(', '  /** Fold a row');
  assert.ok(/if \(!bodyEl\.isConnected\) \{[\s\S]{0,160}ctx\.rerender\(\)/.test(fn));
});

test('a completed thought replaces its streamed copy without freezing the pacer on the old one', () => {
  // Measured: 3 characters of delta, then item/completed with the full text, left
  // the thought cut to 3 characters; with 0 characters it disappeared. The pacer
  // kept the old copy (and its length), and the new copy inherited `shown`.
  const APP = require('./renderer-source.cjs').appSource();
  const fn = APP.slice(APP.indexOf('function upsertItem('), APP.indexOf('function findItem('));
  assert.ok(/if \(item\._pace \|\| item\._rpace\) window\.ThreadRender\.paceKick\(item\)/.test(fn), 'both pacers must follow the new copy');
  assert.ok(/for \(const key of \['_pace', '_rpace'\]\)/.test(THREAD), 'paceKick re-attaches both');
});

test('a stopped pacer never cuts a thought', () => {
  assert.ok(/p && p\.active && pacing\.has\(p\) && p\.shown < full\.length/.test(THREAD));
});

test('an opened thought can never be an empty box', () => {
  const block = between("case 'reasoning': {", "case 'commandExecution':");
  assert.ok(/window\.Markdown\.render\(text\) \|\| esc\(text\)/.test(block), 'fall back to the raw text');
  assert.match(THREAD, /item\.type === 'reasoning' \? reasoningShown\(item\) : ''/, 'the body cache follows equal-length corrections');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`\n${f.name}\n${f.err.stack}`);
  process.exit(1);
}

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
 * The task-by-task thought list is behaviour requested by users: the task in
 * progress shows each of its sentences, and folds to its title when the next
 * one starts.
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

const { thinkSections, thinkLead } = new Function(`
  ${between('  const STEP_HEAD_RE', '  /** Sections of an item')}
  ${between('  /** What a finished thought says in one line', '  /**\n   * The folding list')}
  return { thinkSections, thinkLead };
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

test('a finished thought is summarised by its first title and the number of further tasks', () => {
  assert.strictEqual(thinkLead([{ title: '检查需求' }]), '检查需求');
  assert.strictEqual(thinkLead([{ title: '检查需求' }, { title: 'b' }, { title: 'c' }]), '检查需求 +2');
  assert.strictEqual(thinkLead([{ title: '' }]), '');
});

process.stdout.write('\nthinking steps: how a thought is drawn\n');

test('a running thought lists its tasks; a finished one folds to a single line', () => {
  const block = between("case 'reasoning': {", "case 'commandExecution':");
  assert.ok(/if \(spinning && secs\.length\) below = thinkSteps\(item, secs, true\)/.test(block), 'running: the step list');
  assert.ok(/const lead = spinning \? '' : thinkLead\(secs\)/.test(block), 'finished: its first title in the header');
  assert.ok(!/thinkWindow\(/.test(block), 'the old five-line tail is no longer drawn under a thought');
});

test('collapsed work keeps the thought and the current activity as separate rows', () => {
  const block = between('const buildTrail =', 'const paint =');
  assert.ok(/const thought = \[\]/.test(block));
  assert.ok(/const activity = \[\]/.test(block));
  assert.ok(/work-trail-row/.test(block), 'activity is its own row, not the thought paragraph');
  assert.ok(/for \(const line of uniq\(activity\)\.slice\(-2\)\)/.test(block));
  assert.ok(/\.work-trail-row \{/.test(CSS));
});

test('the task in progress is open, earlier ones fold, and the fold is a CSS transition', () => {
  const fn = between('  function thinkSteps(', '  /**\n   * Share of the remaining distance');
  assert.ok(/const live = spinning && i === secs\.length - 1/.test(fn), 'only the last task is live');
  assert.ok(/const open = live \|\| Boolean\(item\._stepOpen\[i\]\)/.test(fn), 'a finished task stays open only if the reader opened it');
  assert.ok(/\.step-lines \{[^}]*grid-template-rows: 0fr[^}]*transition: grid-template-rows/.test(CSS), 'folded = a zero grid track, animated');
  assert.ok(/\.think-step\.open \.step-lines \{ grid-template-rows: 1fr/.test(CSS));
});

test('the step click resolves its node from the event, not from the render that built it', () => {
  const fn = between('  function thinkSteps(', '  /**\n   * Share of the remaining distance');
  assert.ok(/e\.currentTarget\.closest\('\.think-step'\)/.test(fn), 'morph keeps the old node and copies __onclick onto it');
});

test('the live task follows its newest sentence, and the top fade is preset', () => {
  assert.ok(/querySelectorAll\('\.think-window, \.step-inner\.follow'\)/.test(THREAD));
  assert.ok(/follow\$\{shown\.length > 8 \? ' scrolls' : ''\}/.test(THREAD), 'morph would strip a class set only afterwards');
});

test('history that is bulk-rendered does not replay the sentence fade', () => {
  assert.ok(/class: bulkRender \? 'static' : ''/.test(THREAD));
  assert.ok(/\.think-line\.static \{ animation: none; \}/.test(CSS));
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

test('a running command\'s output preview is a preview: opening removes it, folding restores it', () => {
  // Seen in the app: the 3-line tail stayed on screen above the opened body,
  // because only thought previews were cleared and a quiet command never re-renders.
  assert.ok(/const PREVIEW_SEL = [^;]*:scope > \.cmd-tail/.test(THREAD));
  const fn = between('  function closeActivity(', '  // ---- Screen control');
  assert.ok(/cmdTailEl\(item\)/.test(fn) && /!row\.querySelector\(':scope > \.cmd-tail'\)/.test(fn));
});

test('a running command\'s output preview goes when its body opens, and returns when it folds', () => {
  // Seen: the 3-line tail stayed on screen above the opened body (both at once),
  // because only thought previews were cleared on open and a quiet command never
  // triggers the re-render that would have wiped it.
  assert.ok(/const PREVIEW_SEL = [^;]*:scope > \.cmd-tail/.test(THREAD), 'opening removes the tail');
  const close = between('  function closeActivity(', '  // ---- Screen control');
  assert.ok(/cmdTailEl\(item\)/.test(close), 'folding puts it back');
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
  assert.ok(/item\.type === 'reasoning' \? reasoningShown\(item\)\.length : 0/.test(THREAD), 'the body cache follows the shown text, not only the pacer counter');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`\n${f.name}\n${f.err.stack}`);
  process.exit(1);
}

'use strict';

/*
 * Right-edge conversation rail (window of twelve, bounded jump), the thinking
 * stream / reveal, message times, and the theme-switch guard.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');
const APP = require('./renderer-source.cjs').appSource();
const THREAD = read('src/renderer/thread.js');
const CSS = read('src/renderer/style.css');
const MAIN = read('src/main.cjs');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push(name); console.log(`  FAIL ${name}\n       ${err.message}`); }
}

const scrubWindow = new Function(`const SCRUB_WINDOW = 12; ${APP.slice(APP.indexOf('  function scrubWindow('), APP.indexOf('  function applyScrubWindow('))}; return scrubWindow;`)();

test('up to twelve messages: the rail shows all of them', () => {
  assert.deepStrictEqual(scrubWindow(3, 12), [0, 11]);
  assert.deepStrictEqual(scrubWindow(0, 5), [0, 4]);
});

test('beyond twelve: the last visible tick is the one being read', () => {
  assert.deepStrictEqual(scrubWindow(29, 30), [18, 29], 'at the end the window is the latest twelve');
  assert.deepStrictEqual(scrubWindow(20, 30), [9, 20], 'scrolling up slides the window, current stays at the bottom');
  assert.deepStrictEqual(scrubWindow(5, 30), [0, 11], 'among the first twelve the window stays at the top');
  assert.deepStrictEqual(scrubWindow(-1, 30), [18, 29], 'nothing active yet: show the latest');
});

test('the jump to a message is bounded in time', () => {
  const fn = APP.slice(APP.indexOf('function scrollTurnTo('), APP.indexOf('function scrubGo('));
  assert.ok(/Math\.min\(650, Math\.max\(220, 160 \+ dist \* 0\.12\)\)/.test(fn), '0.22 - 0.65 s whatever the distance');
  assert.ok(!/behavior: 'smooth'/.test(APP.slice(APP.indexOf('function scrubGo('), APP.indexOf('function scrubSyncActive('))), 'native smooth scroll scales with distance');
});

test('the collapsed rail takes no pointer outside its strip and ticks', () => {
  assert.ok(/\.scrubber \{[^}]*pointer-events: none/.test(CSS));
  assert.ok(/\.scrub-zone \{[^}]*bottom: -6px[^}]*width: 40px/.test(CSS), 'strip is as tall as the rail, not 64vh');
  // The strip must reach past the tick column (offset 8 + padding 10 + tick 12 = 30px
  // from the edge), or the gaps between ticks do not open the list.
  // right: -8px cancels the rail's right: 8px, so the strip's width is measured
  // from the window edge, in the same frame as the tick column.
  const zone = Number(/\.scrub-zone \{[^}]*width: (\d+)px/.exec(CSS)[1]);
  const railRight = Number(/\.scrubber \{[^}]*right: (\d+)px/.exec(CSS)[1]);
  const padding = Number(/\.scrub-pop \{[^}]*padding: \d+px (\d+)px/.exec(CSS)[1]);
  const tick = Number(/\.scrub-row::after \{[^}]*width: (\d+)px/.exec(CSS)[1]);
  assert.match(CSS, /\.scrub-row::before \{[^}]*content: attr\(title\)/);
  assert.ok(zone >= railRight + padding + tick, `strip reaches ${zone}px from the edge, ticks end at ${railRight + padding + tick}px`);
  const zoneRight = Number(/\.scrub-zone \{[^}]*right: (-?\d+)px/.exec(CSS)[1]);
  const clearance = railRight + zoneRight;
  assert.ok(clearance >= 12, `hit strip stops ${clearance}px from the edge, leaving the 10px scrollbar and a gap clear`);
  assert.ok(railRight >= 12, `rail sits ${railRight}px from the edge, so the open panel clears the scrollbar`);
  assert.ok(/\.scrubber:not\(\.open\) \.scrub-row\.off \{ height: 0; opacity: 0; \}/.test(CSS), 'rows outside the window fold away');
  assert.ok(/\.scrubber\.open \.scrub-pop \{\s*overflow-y: auto/.test(CSS), 'expanded: scrollable');
});

test('stream fades stop at the span budget and preserve word boundaries and whitespace', () => {
  const code = THREAD.slice(THREAD.indexOf('  const FADE_TOKEN_RE'), THREAD.indexOf('  function fadeTail('));
  const tokens = new Function(code + '\nreturn fadeTokens;')();
  assert.equal(tokens('中'.repeat(100000), 800), null);
  assert.equal(tokens('字'.repeat(121), 120), null);
  assert.deepStrictEqual(tokens(' A 你 😀   ', 3), [' A', ' 你', ' 😀   ']);
  assert.deepStrictEqual(tokens('a'.repeat(9000), 1), ['a'.repeat(9000)]);
  assert.equal(tokens('a' + ' '.repeat(20000), 1)[0].length, 20001);
});

test('thoughts go through the pacer and fade their newest words', () => {
  assert.ok(/function paceReasoning\(/.test(THREAD) && /reasoningShown\(item\)/.test(THREAD));
  assert.ok(/paceReasoning\(item, before,/.test(APP), 'the delta handler feeds it');
  assert.ok(/\.think-text \.tk \{ animation: think-tok/.test(CSS));
  assert.ok(/document\.createTextNode\(lines\.length > 1/.test(THREAD), 'a leading text node keeps morph pairing stable');
});

test('expanding a row uses the Web Animations API (morph cannot reset it)', () => {
  // Every expandable row reveals the same way, thoughts included.
  assert.ok(/revealBody\(bodyEl, fromH, fromMargin\)/.test(THREAD), 'a cheap body is revealed right after it is filled');
  assert.ok(/el\.animate\(/.test(THREAD) && /height: `\$\{fromH\}px`/.test(THREAD), 'the reveal grows from the height of what it replaces');
});

test('times sit next to the message tools', () => {
  assert.ok(/actions\.appendChild\(sentAt\)/.test(THREAD) && /actions\.appendChild\(doneAt\)/.test(THREAD));
  assert.ok(/\.msg-time \{/.test(CSS));
});

test('no colour cross-fade while a reply is being written; native theme change is coalesced', () => {
  const fn = APP.slice(APP.indexOf('function applyTheme()'), APP.indexOf('async function refreshAuth'));
  assert.ok(/!writing/.test(fn) && /paceBusy/.test(fn) && /S\.runningThreads\.size > 0/.test(fn));
  assert.ok(/themeTimer = setTimeout/.test(MAIN) && /webContents\.invalidate\(\)/.test(MAIN));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

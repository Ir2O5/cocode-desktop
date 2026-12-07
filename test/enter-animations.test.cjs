'use strict';

/*
 * Sending a message and opening a thought must always animate (2026-10-31:
 * "偶发不播放"). Causes fixed:
 *  - a new conversation's first draw is a bulk render, which marked the
 *    optimistic bubble "already shown";
 *  - the engine's echo of the message reset its clock to 0 and, keyed by a
 *    different id, replaced the row mid-reveal;
 *  - the catch-up delay sat on the row while the animation runs on the bubble;
 *  - a body as tall as its preview skipped the reveal; the work group swapped
 *    preview and body without any animation.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf-8');
const APP = require('./renderer-source.cjs').appSource();
const THREAD = read('src/renderer/thread.js');
const CSS = read('src/renderer/style.css');

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
};

test('optimistic bubbles start their clock when created', () => {
  const made = APP.match(/const pendingUser = \{ type: 'userMessage'[^\n]*\}/g) || [];
  assert.strictEqual(made.length, 3, 'three places create an optimistic bubble');
  for (const m of made) assert.ok(/_enterAt: Date\.now\(\)/.test(m), m);
});

test('the engine echo inherits the optimistic clock and key', () => {
  const fn = APP.slice(APP.indexOf("if (item.type === 'userMessage' && turn._pendingUser)"), APP.indexOf('function findItem('));
  assert.ok(/item\._enterAt = match\._enterAt/.test(fn));
  assert.ok(!/_enterAt = 0; \/\/ its optimistic bubble already animated/.test(fn));
  assert.ok(/'data-item': item\.clientId \|\| item\.id/.test(THREAD), 'echo morphs into the same row');
});

test('the bubble animation follows the row catch-up delay', () => {
  assert.ok(/\.user-msg\.enter \.user-bubble \{[^}]*animation-delay: inherit/.test(CSS));
});

test('a thought as tall as its preview still animates', () => {
  const fn = THREAD.slice(THREAD.indexOf('function revealBody('), THREAD.indexOf('function marginsOf('));
  assert.ok(!/if \(to < 4 \|\| Math\.abs\(to - fromH\) < 2\) return;/.test(fn), 'no silent skip');
  assert.ok(/opacity: 0, transform: 'translateY\(-3px\)'/.test(fn), 'fades in instead');
});

test('opening and folding a work group animates', () => {
  const fn = THREAD.slice(THREAD.indexOf('const paint = (group, isOpen) =>'), THREAD.indexOf('// Toggling repaints this group'));
  assert.ok(/revealBody\(next, fromH, fromMargin\)/.test(fn));
});

test('the busy dots stay staggered', () => {
  // The rule that starts the animation outranks `.scroll-dots i:nth-child(n)`, and
  // the `animation` shorthand resets the delay: a separate animation-delay there
  // was overridden and the three dots moved together (measured: 0s, 0s, 0s).
  const rule = /\.scroll-bottom\.show\.busy:not\(:hover\) \.scroll-dots i \{([^}]*)\}/.exec(CSS);
  assert.ok(rule, 'animation rule');
  assert.ok(/animation-delay: var\(--dot-delay/.test(rule[1]), 'delay applied in the same rule');
  assert.ok(/\.scroll-dots i:nth-child\(2\) \{ --dot-delay: 0\.15s; \}/.test(CSS));
  assert.ok(/\.scroll-dots i:nth-child\(3\) \{ --dot-delay: 0\.3s; \}/.test(CSS));
});

console.log(`\n${6 - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

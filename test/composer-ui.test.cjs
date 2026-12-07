'use strict';

/*
 * Three composer bugs, each one reported from a screenshot:
 *
 * 1. Removing an attached picture also opened the image viewer. The guard was
 *    `e.target === remove`, but the button holds an <svg><path>, so a click on
 *    the glyph had target = path and fell through to the thumbnail.
 * 2. The image viewer could only be dismissed by clicking the backdrop or Esc.
 *    Clicking the picture — the largest surface on screen — did nothing.
 * 3. A mid-turn reply kept a blinking caret after the text was finished,
 *    because the caret followed "the last answer" instead of "the last thing
 *    still being written".
 *
 * Run: node test/composer-ui.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = require('./renderer-source.cjs').appSource();
const THREAD = fs.readFileSync(path.join(ROOT, 'src/renderer/thread.js'), 'utf-8');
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

function body(name, source = APP) {
  const src = require('./renderer-source.cjs').fnBody(source, name);
  assert.ok(src, `${name} missing`);
  return src;
}

/** Same as body(), with comments stripped — the explanation names the old bug. */
function code(name, source = APP) {
  return body(name, source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

console.log('\ncomposer: remove vs. zoom, viewer dismissal, streaming caret');

test('ordinary text and inputs defer to the native editing menu', () => {
  const fn = code('bindContextMenus');
  assert.ok(!/window\.getSelection\(\)/.test(fn), 'do not intercept native text editing');
  assert.ok(!/picked/.test(fn), 'remove the copy-only custom fallback');
  const tail = fn.slice(fn.lastIndexOf('return;') + 'return;'.length);
  assert.ok(!/preventDefault/.test(tail), 'unclaimed context menus must reach webContents');
});

test('the remove button stops the click from reaching the thumbnail', () => {
  const fn = code('renderAttachments');
  assert.ok(/stopPropagation\(\)/.test(fn), 'remove handler must stop propagation');
  assert.ok(
    /e\.target\.closest\('\.attachment-x'\)/.test(fn),
    'thumbnail handler must test for the remove button by closest(), not identity'
  );
  assert.ok(
    !/e\.target === remove/.test(fn),
    'identity check is the bug: it fails when the click lands on the svg path'
  );
});

test('the remove button also swallows pointerdown, so the drag never starts', () => {
  const fn = body('renderAttachments');
  assert.ok(/addEventListener\('pointerdown'/.test(fn), 'pointerdown guard');
});

test('the viewer closes on a click anywhere except its toolbar', () => {
  const fn = body('openImageViewer');
  assert.ok(/closest\('\.image-viewer-bar'\)/.test(fn), 'toolbar must stay clickable');
  assert.ok(/close\(\)/.test(fn), 'the stage must close');
  assert.ok(
    !/e\.target === overlay/.test(fn),
    'backdrop-only dismissal is what made the picture feel dead'
  );
});

test('the viewer stage advertises that it is a close target', () => {
  assert.ok(/\.image-viewer-img \{[^}]*cursor: zoom-out/.test(CSS), 'zoom-out cursor on the image');
});

test('the streaming caret belongs to the last live section only', () => {
  assert.ok(
    /const writing = running \? \(tail\.kind === 'waiting' \? sections\[sections\.length - 2\] : tail\) : null;/.test(THREAD),
    'the reply being written is the live tail, or the reply just above the waiting line'
  );
  assert.ok(
    /const streaming = \(sec === writing && sec\.item\.status !== 'completed'\) \|\| draining;/.test(THREAD),
    'caret must follow the live tail, not lastAnswer'
  );
  assert.ok(
    !/sec === lastAnswer\) \|\| draining/.test(THREAD) && !/const streaming = running && sec === lastAnswer;/.test(THREAD),
    'lastAnswer stays true after the paragraph is finished'
  );
});

test('the thinking block grows with its content and caps at five lines', () => {
  assert.ok(
    /\.think-window \{[^}]*max-height: calc\(5 \* var\(--think-line\)\)/.test(CSS),
    'never grow past five lines'
  );
  assert.ok(
    !/\.think-window \{[^}]*[^-]height: calc\(5 \* var\(--think-line\)\)/.test(CSS),
    'a short thought must not leave blank reserved rows'
  );
});

console.log('\ncomposer: account balance');

test('the footer carries a balance slot', () => {
  assert.ok(/id="balance-label"/.test(HTML), 'balance element');
  assert.ok(/id="balance-label" hidden/.test(HTML), 'hidden until we know the mode');
});

test('only an account login shows a balance', () => {
  const fn = body('refreshBalance');
  assert.ok(/a\.mode === 'account' && a\.account && a\.account\.loggedIn/.test(fn), 'account gate');
  assert.ok(/el\.hidden = true;/.test(fn), 'hidden for API-key setups');
});

test('the balance comes from the existing usage call', () => {
  const fn = body('refreshBalance');
  assert.ok(/api\.auth\.usage\(\)/.test(fn), 'reuse the endpoint Settings already uses');
  assert.ok(/d\.balance/.test(fn), 'read the wallet, not quotas');
});

test('a failed refresh keeps the last known number', () => {
  const fn = body('refreshBalance');
  assert.ok(/catch \(_\)/.test(fn), 'network failures must not throw');
  assert.ok(/balanceState = \{ amount/.test(fn), 'state is only replaced on success');
});

test('the balance refreshes after a turn spends money', () => {
  assert.ok(/balanceTimer = setTimeout\(\(\) => refreshBalance\(\), 1200\)/.test(APP), 'debounced refresh on turn/completed');
});

if (failures.length) {
  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.error(`\n${f.name}\n${f.err.stack}`);
  process.exit(1);
}
console.log(`\n${passed} passed`);

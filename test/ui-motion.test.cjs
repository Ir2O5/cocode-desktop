'use strict';

/*
 * Motion details that are easy to undo by accident.
 *
 * Every case here was a measured defect, not a preference:
 *  - the theme cross-fade left text frozen for the whole fade and snapped it at
 *    the end, because `color` is inherited and a per-element transition cannot
 *    follow it (measured: text moved at 430ms, backgrounds from 42ms);
 *  - the two faces of the scroll-to-bottom button swapped with `display`, so the
 *    dots vanished between two frames;
 *  - collapsing a folder rebuilt the sidebar, which cut the rows instead of
 *    sliding them.
 *
 * Run: node test/ui-motion.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf-8');
const APP = require('./renderer-source.cjs').appSource();
const THREAD = fs.readFileSync(path.join(ROOT, 'src/renderer/thread.js'), 'utf-8');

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

process.stdout.write('\nmotion: theme cross-fade\n');

test('colour tokens are registered so they can interpolate', () => {
  for (const token of ['--bg', '--text', '--text-2', '--text-3', '--border']) {
    assert.ok(new RegExp(`@property ${token} \\{ syntax: '<color>'; inherits: true;`).test(CSS), `${token} must be a registered <color>`);
  }
});

test('the tokens swap atomically instead of animating', () => {
  // Animating the registered colour tokens restyled the whole tree every frame.
  // Racing that with a transcript redraw crashed the renderer (SIGSEGV) and left
  // a white window until the app was killed, so the switch is instant now.
  assert.ok(!/:root\.theme-switching \{[^}]*transition:/.test(CSS), 'no per-token transition on the root');
  assert.ok(CSS.includes('Theme switches are instant on purpose'), 'document why the fade is gone');
});

test('element-level transitions are frozen during the fade', () => {
  assert.ok(/:root\.theme-switching \*[\s\S]{0,200}transition: none !important/.test(CSS), 'descendants must not chase the moving tokens');
});

test('the old blanket transition is gone', () => {
  assert.ok(!/\.theme-switching, \.theme-switching \*/.test(CSS), 'the universal 350ms rule caused the snap');
});

test('the class outlives the 260ms fade', () => {
  assert.ok(/--theme-dur: 260ms/.test(CSS), 'duration token');
  assert.ok(/classList\.remove\('theme-switching'\), 320\)/.test(APP), 'timer must cover the fade');
});

process.stdout.write('\nmotion: transcript fade\n');

test('content dissolves at the transcript edge via a sticky fade', () => {
  const rule = /\.transcript \{([\s\S]*?)\}/.exec(CSS);
  assert.ok(rule, 'transcript rule missing');
  assert.ok(!/mask-image/.test(rule[1]), 'a mask on the scroller forces an offscreen pass on every scroll frame');
  const fade = /\.transcript-fade \{([\s\S]*?)\}/.exec(CSS);
  assert.ok(fade, 'fade strip rule missing');
  assert.ok(/position: sticky/.test(fade[1]) && /bottom: 0/.test(fade[1]), 'the strip must ride the scroller edge');
  assert.ok(/height: 40px/.test(fade[1]) && /margin-top: -40px/.test(fade[1]), 'small band at the bottom edge');
  // Solid background before the edge: a cut line must not show against the folder chips.
  assert.ok(/var\(--bg\) calc\(100% - 8px\)/.test(fade[1]), 'must end fully opaque before the edge');
});

test('no white overlay above the composer', () => {
  assert.ok(!/\.composer-wrap::before/.test(CSS), 'the painted slab is what showed as a white boundary');
  assert.ok(!/has-more-below/.test(CSS) && !/has-more-below/.test(APP), 'gating logic is gone with it');
});

test('the newest line clears the fade when fully scrolled', () => {
  assert.ok(/\.transcript-inner \{ max-width: 780px; margin: 0 auto; padding: 24px 28px 64px; \}/.test(CSS), '64px bottom padding clears the 40px fade with room for the last action row');
});

process.stdout.write('\nmotion: reasoning text\n');

test('the thinking tail flows as one paragraph, not one sentence per row', () => {
  assert.ok(/lines\.join\(' '\)/.test(THREAD), 'sentences must be joined');
  // Sentence rows are only for the task in progress (thinkSteps, by request:
  // "show every line of the task that is running"). The tail used by the
  // collapsed work group must stay a paragraph.
  const tailFn = THREAD.slice(THREAD.indexOf('function thinkWindow('), THREAD.indexOf('// ---- Thinking steps'));
  assert.ok(tailFn.length > 100 && !/div\.think-line/.test(tailFn), 'per-sentence rows left half of each line empty');
  const think = /(\.think-text \{[\s\S]*?\})/.exec(CSS)[1];
  assert.ok(!/nowrap/.test(think) && !/ellipsis/.test(think), 'the tail must wrap, not truncate');
});

test('the reasoning font is close to the answer font', () => {
  // Editing the conversation font size scales both; the ratio keeps reasoning
  // just below the answer text instead of pinning either to a fixed px.
  assert.ok(/\.md \{[^}]*font-size: var\(--chat-font-size\);/.test(CSS), 'the answer follows the setting');
  const factor = (rule) => {
    const m = /font-size: calc\(var\(--chat-font-size\) \* ([\d.]+)\);/.exec(rule);
    return m ? Number(m[1]) : NaN;
  };
  const tail = /(\.think-text \{[\s\S]*?\})/.exec(CSS)[1];
  const body = /(\.reasoning-body \{[^}]*\})/.exec(CSS)[1];
  assert.ok(factor(tail) >= 0.9 && factor(tail) <= 1, 'tail stays close to the answer size');
  assert.strictEqual(factor(body), factor(tail), 'expanded body matches the tail');
});

process.stdout.write('\nmotion: scroll-to-bottom button\n');

test('the two faces cross-fade instead of swapping display', () => {
  assert.ok(!/\.scroll-bottom\.busy:hover \.scroll-dots \{ display: none/.test(CSS), 'display swap was the jolt');
  assert.ok(/\.scroll-bottom\.busy:hover \.scroll-arrow \{ opacity: 1/.test(CSS), 'arrow fades in');
  assert.ok(/\.scroll-bottom\.busy:hover \.scroll-dots \{ opacity: 0/.test(CSS), 'dots fade out');
});

test('both faces are stacked in the same spot', () => {
  const rule = /\.scroll-bottom \.scroll-dots,\n\.scroll-bottom \.scroll-arrow \{([\s\S]*?)\}/.exec(CSS);
  assert.ok(rule, 'shared positioning rule missing');
  assert.ok(/position: absolute/.test(rule[1]) && /translate\(-50%, -50%\)/.test(rule[1]), 'must share one centre');
});

/*
 * A fixed `bottom: 128px` put the button on top of the attachment thumbnails as
 * soon as a picture made the composer taller.
 */
test('the button rides above the measured composer edge', () => {
  const rule = /\.scroll-bottom \{([\s\S]*?)\}/.exec(CSS);
  assert.ok(/bottom: calc\(var\(--composer-top/.test(rule[1]), 'position must follow the composer');
  assert.ok(!/bottom: 128px/.test(rule[1]), 'the fixed offset is the overlap bug');
  assert.ok(/bottom 240ms/.test(rule[1]), 'moves with the composer instead of jumping');
  assert.ok(/setProperty\('--composer-top'/.test(APP), 'something must measure the composer');
  assert.ok(/new ResizeObserver[\s\S]{0,300}observe\(composer\.parentElement\)/.test(APP), 're-measured whenever the composer grows');
});

test('a jump to the bottom tracks a growing transcript and yields to the wheel', () => {
  const fn = /function scrollToBottom\(duration = 420\) \{[\s\S]*?\n  \}/.exec(APP)[0];
  assert.ok(/const target = t\.scrollHeight - t\.clientHeight;/.test(fn.slice(fn.indexOf('const step'))), 'target re-read every frame');
  assert.ok(/addEventListener\('wheel', cancel/.test(fn), 'the hand wins');
});

test('streaming follow is frame-rate independent', () => {
  assert.ok(/function easeShare\(perFrame60, dt\)/.test(THREAD), 'helper exists');
  assert.ok(/delta \* easeShare\(0\.25, now - last\)/.test(THREAD), 'transcript follow');
  assert.match(THREAD, /const distance = Math\.max\(1, Math\.abs\(delta\) \* easeShare\(0\.32, now - last\)\)/, 'thinking tail follow');
  assert.match(THREAD, /win\.scrollTop = top \+ Math\.sign\(delta\) \* distance/, 'keep the direction of the eased step');
});

process.stdout.write('\nmotion: attachments\n');

test('only newly added chips play the entrance', () => {
  assert.ok(/let shownAttachments = new Set\(\)/.test(APP), 'remembers what is on screen');
  assert.ok(/const fresh = !seen\.has\(p\)/.test(APP), 'compares against it');
  assert.ok(/\.attachment\.entering \{ animation: chip-in/.test(CSS), 'entrance');
});

test('removing a chip lets the leave play, and removes by path', () => {
  assert.ok(/chip\.classList\.add\('leaving'\);\n\s*setTimeout\(drop, 150\)/.test(APP), 'leave before rebuild');
  assert.ok(/const at = S\.attachments\.indexOf\(p\)/.test(APP), 'a stale index would drop the wrong file after a quick double removal');
  assert.ok(/\.attachment\.leaving \{ animation: chip-out 150ms/.test(CSS), 'leave animation matches the timer');
});

process.stdout.write('\nthread: responsiveness\n');

/*
 * Clicking a command or thought row after any streaming re-render edited a
 * detached copy: morph keeps the on-screen node and copies `__onclick` onto it,
 * so the closure's `row` was not the visible one. Measured in the dev build:
 * the body did not appear until the next re-render.
 */
test('the row expand handler resolves its nodes from the event', () => {
  assert.ok(/on\(header, 'click', \(e\) => \{\n\s*const header = \(e && e\.currentTarget\) \|\| header0;\n\s*const row = header\.closest\('\.activity-row'\) \|\| row0;/.test(THREAD), 'live nodes come from the event');
});

test('unchanged bodies and markdown are not rebuilt every frame', () => {
  assert.ok(/function bodySignature\(item\)/.test(THREAD), 'body fingerprint');
  assert.ok(/window\.Markdown\.transcript\.get\(/.test(THREAD), 'transcript uses the tested markdown cache');
  const ctx = { window: {} };
  require('node:vm').runInNewContext(fs.readFileSync(path.join(ROOT, 'src/renderer/markdown.js'), 'utf8'), ctx);
  let parses = 0;
  const cache = ctx.window.Markdown.createTranscriptCache((s) => { parses++; return s + '!'; }, 12, 2);
  cache.select('a');
  for (const streaming of [true, true, false, false]) assert.equal(cache.get('aa', streaming, 'msg'), 'aa!');
  assert.equal(parses, 1, 'unchanged frames and final promotion reuse the same HTML');
  cache.get('bb'); cache.get('cc');
  cache.get('aa');
  assert.equal(parses, 4, 'old history evicted at entry limit');
  cache.get('12345'); cache.get('aa');
  assert.equal(parses, 6, 'source plus HTML count toward the budget');
  cache.get('1234567'); cache.get('1234567');
  cache.select('a'); cache.get('1234567');
  assert.equal(parses, 7, 'large unchanged reply is not rebuilt');
  cache.select(null); cache.get('1234567');
  assert.equal(parses, 8, 'leaving also releases the oversized slot');
  cache.get('one', true, 'msg'); cache.get('two', true, 'msg'); cache.get('one', true, 'msg');
  assert.equal(parses, 11, 'obsolete streaming prefixes are not retained');
  const UI = fs.readFileSync(path.join(ROOT, 'src/renderer/ui.js'), 'utf-8');
  assert.ok(/if \(a\.__sig === b\.__sig\) return a;/.test(UI), 'morph skips identical subtrees');
  assert.ok(/function fillShells\(node\)/.test(UI), 'a shell without a partner is filled, never left blank');
});

test('interim replies carry no copy / branch row', () => {
  assert.ok(/actions: !running && isLast && !draining,/.test(THREAD), 'only the final answer, and only once it is fully written out');
  assert.ok(/\.agent-msg\.interim \{/.test(CSS), 'tighter spacing for interim lines');
});

test('thread rows opened from the priority view / uncategorised area do not need a project', () => {
  const row = APP.slice(APP.indexOf('function threadRow(p, t'), APP.indexOf('function projectMenu'));
  assert.ok(row.length > 100 && !/selectProject\(p\.id\)/.test(row), 'p is null there; p.id threw and the row never opened');
  assert.ok(/const owner = p \|\| \(findThreadMeta\(t\.id\) \|\| \{\}\)\.projectId;/.test(APP), 'the owner is looked up from the thread');
});

test('a linked file path (a.md-path) gets the file context menu, not nothing', () => {
  const fn = APP.slice(APP.indexOf('function bindContextMenus'), APP.indexOf("const genImage"));
  assert.ok(/closest\('a\[data-file\]'\) \|\| e\.target\.closest\('code\[data-file\]'\)/.test(fn), 'outer link first, then code');
  assert.ok(/const link = fileTarget \? null : e\.target\.closest\('a\[href\]'\)/.test(fn), 'the web-link branch must not swallow file links (href="#" returned early)');
});

test('a sent message is drawn before anything is awaited', () => {
  const fn = /async function submit\(override, opts = \{\}\) \{[\s\S]*?\n  \}\n/.exec(APP)[0];
  const early = fn.indexOf('let early = null;');
  const firstAwait = fn.indexOf('await ');
  assert.ok(early > 0 && early < firstAwait, 'the bubble comes first');
  assert.ok(/\.user-msg\.enter \.user-bubble \{ animation: msg-send 520ms/.test(CSS), 'send animation runs on the bubble');
  assert.ok(/\.user-msg\.enter \{ animation: none; \}/.test(CSS), 'the generic fade-up must not also run on the row');
  assert.ok(/SEND_ENTER_MS = 520/.test(THREAD), 'the enter class lives as long as the animation');
});

process.stdout.write('\nsidebar & steering\n');

/*
 * `addEventListener('click', sortMenu)` handed the click event to sortMenu as
 * its anchor; the popover then had no element to attach to and nothing opened.
 */
test('the sort button passes itself as the popover anchor', () => {
  assert.ok(/\$\('btn-sort-threads'\)\.addEventListener\('click', \(e\) => sortMenu\(e\.currentTarget\)\)/.test(APP), 'anchor must be the button');
});

/*
 * The Claude channel held a steer until the turn ended, so "立刻引导" behaved
 * like the queue and an interrupted turn lost the message. opencode folds a
 * second session/prompt into the running turn's next model call (verified
 * against 1.19.3 with a scripted provider), so it is sent immediately.
 */
test('Claude-channel steers are delivered into the running turn', () => {
  const ENGINE = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/index.cjs'), 'utf-8');
  const steer = /case 'turn\/steer': \{[\s\S]*?\n      \}/.exec(ENGINE)[0];
  assert.ok(/conn\.request\('session\/prompt'/.test(steer), 'sent now, not parked');
  assert.ok(/st\.steer = \(st\.steer \|\| \[\]\)\.concat/.test(steer), 'falls back to the queue only if delivery fails');
  assert.ok(/while \(st\.steerPending && !st\.cancelled\) await st\.steerWait;/.test(ENGINE), 'the turn waits for the steer it absorbed');
});

process.stdout.write('\ncontext ring\n');

test('usage that arrives before the view exists is kept', () => {
  const handler = APP.indexOf("case 'thread/tokenUsage/updated': {");
  const guard = APP.indexOf('if (!view) return;', APP.indexOf('function onNotification'));
  assert.ok(handler > 0 && handler < guard, 'handled ahead of the !view guard');
});

test('usage survives restarts and zero-sample interrupts', () => {
  assert.ok(/const USAGE_KEY = 'cocode:ctx-usage'/.test(APP), 'persisted');
  assert.ok(/if \(!contextOf\(next\) && contextOf\(prev\)\)/.test(APP), 'a zero sample does not wipe a real one');
  assert.ok(/function usageFromTurns\(view\)/.test(APP), 'falls back to per-turn usage stored by the engine');
});

process.stdout.write('\nmotion: folder groups\n');

test('the body animates its grid track', () => {
  assert.ok(/\.project-body \{ display: grid; grid-template-rows: 1fr; transition: grid-template-rows/.test(CSS), 'height must follow the content');
  assert.ok(/\.project-group\.collapsed \.project-body \{ grid-template-rows: 0fr/.test(CSS), 'collapsed state');
  assert.ok(/\.project-body-inner \{[\s\S]{0,120}overflow: hidden/.test(CSS), 'clipping is what makes 0fr work');
});

test('rows stay mounted so there is something to animate', () => {
  assert.ok(/const body = h\('div\.project-body'\)/.test(APP), 'rows must live in an animatable wrapper');
  assert.ok(!/if \(!collapsed\) \{/.test(APP), 'the old conditional render removed the rows');
});

test('toggling does not rebuild the sidebar', () => {
  const handler = /group\.classList\.toggle\('collapsed', next\)/.exec(APP);
  assert.ok(handler, 'the click must toggle in place');
  const after = APP.slice(handler.index, handler.index + 400);
  assert.ok(!/renderSidebar\(\)/.test(after), 'a rebuild would cut the animation');
});

/*
 * A work-group header that stops responding. `morph` copies `__onclick` onto the
 * node that survives a re-render, so a handler closing over the nodes built in
 * that same render ends up toggling a detached subtree: the visible block never
 * changes and a second click has no effect either.
 */
test('the fold handler resolves its nodes from the event', () => {
  const handler = /on\(head, 'click', \(e\) => \{[\s\S]{0,400}?\}\)/.exec(THREAD);
  assert.ok(handler, 'the work-head click handler must be found');
  assert.ok(/e\.currentTarget/.test(handler[0]), 'the live node comes from the event, not the closure');
  assert.ok(/closest\('\.work-group'\)/.test(handler[0]), 'the group is looked up from the clicked header');
  assert.ok(!/rerender\(\)/.test(handler[0]), 'a full turn re-render reintroduces the 190ms fold race');
});

/*
 * RPC method names in backticks are not file paths. Treating `a/b` as a path
 * made `session/set_config_option` right-clickable as a file, and the preview
 * panel then said 文件已被移动或删除 for a path that never existed.
 */
test('extensionless identifiers are not treated as files', () => {
  const MARKDOWN = fs.readFileSync(path.join(ROOT, 'src/renderer/markdown.js'), 'utf-8');
  const window = { I18N: { t: (text) => text } };
  require('node:vm').runInNewContext(MARKDOWN, { window });
  const looksLikeFile = (text) => window.Markdown.render(`\`${text}\``).includes(`data-file="${text}"`);
  for (const id of ['session/set_config_option', 'turn/start', 'item/completed', 'a/b']) {
    assert.strictEqual(looksLikeFile(id), false, `${id} is a method name, not a path`);
  }
  for (const p of ['src/main.cjs', './scripts/run', '/usr/local/bin', '~/notes', 'a/b/c']) {
    assert.strictEqual(looksLikeFile(p), true, `${p} should stay clickable`);
  }
});

process.stdout.write('\nmotion: new thinking block\n');

// Measured 2026-10-27 by replaying an engine event stream in Electron: each new
// thought's row faded from opacity 0 to 0.93 over ~160ms while its text was
// already streaming — the block "flashed" every time the model started a new
// thought. A header-only row also appeared one frame before the text did.
test('reasoning rows skip the fade-in entrance', () => {
  const m = /const row = item\.type === 'reasoning'\s*\?\s*h\('div\.activity-row'[^)]*\)\s*:\s*enter\(/.exec(THREAD);
  assert.ok(m, 'activityRow must build reasoning rows without enter()');
});

test('an empty thought is not drawn before its first words', () => {
  const start = THREAD.indexOf("case 'reasoning': {");
  const block = THREAD.slice(start, THREAD.indexOf("case 'commandExecution':", start));
  assert.ok(/if \(!text\) return null;/.test(block), 'a reasoning item with no text yet must render nothing');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

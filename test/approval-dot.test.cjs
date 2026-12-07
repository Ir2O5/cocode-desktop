'use strict';

/*
 * Sidebar status dots. A conversation waiting for the user's approval is still a
 * running turn, so the spinner used to win and the amber "waiting" dot never
 * showed. The dot must come first, follow the live requests (answering one clears
 * it) and share the finished-dot's quiet style.
 *
 * Run: node test/approval-dot.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { appSource, fnBody } = require('./renderer-source.cjs');
const APP = appSource();
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
  }
}

// The whole function, not a fixed window: a new line early in the row used to
// push the status dots out of the window and fail without any behaviour change.
const rowBody = fnBody(APP, 'threadRow');

function hsl(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const s = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
  return { s, l };
}

console.log('approval dot');

test('the waiting dot is decided before the spinner', () => {
  const waiting = rowBody.indexOf('awaitingApproval(t.id)');
  const spinner = rowBody.indexOf('spinnerEl()');
  const done = rowBody.indexOf('thread-dot.done');
  assert.ok(waiting > -1 && spinner > -1 && done > -1);
  assert.ok(waiting < spinner, 'waiting must not be hidden by the spinner');
  assert.ok(spinner < done);
});

test('it follows the live requests and is not shown on the open conversation', () => {
  const fn = APP.slice(APP.indexOf('function awaitingApproval('), APP.indexOf('function awaitingApproval(') + 400);
  assert.ok(/threadId === S\.activeThreadId\) return false/.test(fn));
  assert.ok(/view\.approvals\.size > 0/.test(fn));
});

test('answering a request redraws the sidebar so the dot goes away', () => {
  const resolved = APP.slice(APP.indexOf("case 'serverRequest/resolved'"), APP.indexOf("case 'serverRequest/resolved'") + 400);
  assert.ok(/renderSidebar\(\)/.test(resolved));
  const decide = fnBody(APP, 'decideServerRequest');
  assert.ok(/renderSidebar\(\)/.test(decide));
});

test('priority view and sorting treat a waiting conversation as the most urgent', () => {
  assert.ok(/awaitingApproval\(t\.id\) \? 3 : S\.runningThreads\.has\(t\.id\) \? 2 : 0/.test(APP));
  assert.ok(/awaitingApproval\(t\.id\) \|\|\s*\n\s*S\.doneThreads\.has/.test(APP));
});

test('amber and blue dots are the same size and equally quiet', () => {
  const color = (cls) => (CSS.match(new RegExp(`\\.thread-dot\\.${cls}\\s*\\{[^}]*background:\\s*(#[0-9a-fA-F]{6})`)) || [])[1];
  const amber = color('waiting');
  const blue = color('done');
  assert.ok(amber && blue, 'both colours are defined');
  assert.ok(Math.abs(hsl(amber).s - hsl(blue).s) < 0.25, 'similar saturation');
  assert.ok(Math.abs(hsl(amber).l - hsl(blue).l) < 0.25, 'similar lightness');
  assert.ok(/\.thread-dot\s*\{[^}]*width:\s*8px[^}]*height:\s*8px/s.test(CSS));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);

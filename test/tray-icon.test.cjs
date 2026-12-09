'use strict';

/*
 * The menu-bar mark is the CoCode C with the unread dot inside it. The old
 * corner dot rasterised at 1x looked like a smudge, so these checks pin the
 * geometry: ring on the left, open mouth on the right, and the dot only when
 * something is unread.
 *
 * Run: node test/tray-icon.test.cjs
 */

const assert = require('assert');
const { macTrayAlpha, LOGICAL_SIZE, SCALE } = require('../src/main/tray-icon.cjs');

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

const idle = macTrayAlpha(false);
const unread = macTrayAlpha(true);
const size = LOGICAL_SIZE * SCALE;
const at = (mask, x, y) => mask.alpha[y * mask.size + x];

test('mask is one physical pixel per image pixel', () => {
  assert.strictEqual(idle.size, size);
  assert.strictEqual(unread.size, size);
});

test('the C is drawn, with its mouth open to the right', () => {
  assert.ok(at(idle, 6, 18) > 0.9, 'left side of the ring should be solid');
  assert.ok(at(idle, 30, 18) < 0.05, 'the opening on the right must stay clear');
});

test('the dot sits in the centre only for unread state', () => {
  assert.strictEqual(at(idle, 18, 18), 0);
  assert.ok(at(unread, 18, 18) > 0.9);
});

test('the ring does not change when the dot appears', () => {
  assert.ok(Math.abs(at(unread, 6, 18) - at(idle, 6, 18)) < 0.02);
});

if (failures.length) {
  console.log(`\n${failures.length} failing`);
  process.exit(1);
}
console.log(`\n${passed} passed`);

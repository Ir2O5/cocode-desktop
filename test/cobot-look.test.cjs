'use strict';

/* CoBot 头像形象：目录校验、按 id 的默认形象、伪 3D 眼睛和 SVG 输出（主进程与界面共用的 src/shared/cobot-avatar.js）。 */

const assert = require('assert');
const Look = require('../src/shared/cobot-avatar.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}: ${err.stack}`);
  }
}

/** Minimal tag-balance check: every opened SVG element is closed in order. */
function assertBalanced(markup) {
  const stack = [];
  for (const [, closing, name, selfClosing] of markup.matchAll(/<(\/?)([a-zA-Z]+)[^>]*?(\/?)>/g)) {
    if (selfClosing) continue;
    if (!closing) stack.push(name);
    else assert.strictEqual(stack.pop(), name, `unexpected </${name}>`);
  }
  assert.deepStrictEqual(stack, []);
}

/** Horizontal extent of an eye path: [minX, maxX]. */
function span(d) {
  const xs = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[1]));
  return [Math.min(...xs), Math.max(...xs)];
}

test('默认形象：同一个 id 稳定，默认 CoBot 固定为薄荷圆形', () => {
  assert.deepStrictEqual(Look.defaultLook('abc'), Look.defaultLook('abc'));
  const looks = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => JSON.stringify(Look.defaultLook(id))));
  assert.ok(looks.size > 4, '不同 id 的默认形象应当有区分度');
  assert.deepStrictEqual(Look.defaultLook('cobot_default'), { mode: 'character', shape: 'round', color: 'mint', image: null });
});

test('校验：只保留身体和颜色，未知字段回退默认，旧版文字头像保持文字', () => {
  const look = Look.normalizeLook({ mode: 'image', shape: 'triangle', color: 'mint', face: 'happy', accessory: 'crown', image: '../x' }, 'id1');
  assert.deepStrictEqual(look, { mode: 'character', shape: Look.defaultLook('id1').shape, color: 'mint', image: null });
  assert.strictEqual(Look.normalizeLook(undefined, 'id1', '🐱').mode, 'text');
  assert.strictEqual(Look.normalizeLook(undefined, 'id1', '').mode, 'character');
  assert.strictEqual(Look.normalizeLook({ shape: 'toString' }, 'id1').shape, Look.defaultLook('id1').shape);
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 100; i++) {
    const next = Look.randomLook(random);
    assert.deepStrictEqual(Look.normalizeLook(next, 'x'), next);
  }
});

test('伪 3D：转头时眼睛横移并变窄，转到背面消失，转满一圈回到原位', () => {
  const [left, right] = Look.eyePaths('round');
  const [l0, r0] = [span(left), span(right)];
  assert.ok(l0[1] < 32 && r0[0] > 32, '正面时两只眼睛分在中线两侧');
  const [, turnedRight] = Look.eyePaths('round', { yaw: 0.8 });
  const width = (s) => s[1] - s[0];
  assert.ok(span(turnedRight)[0] > r0[0], '向右转时右眼向边缘移动');
  assert.ok(width(span(turnedRight)) < width(r0), '靠近边缘的眼睛被压窄');
  assert.deepStrictEqual(Look.eyePaths('round', { yaw: Math.PI }), ['', ''], '转到背面时看不到眼睛');
  const full = Look.eyePaths('round', { yaw: Math.PI * 2 });
  assert.deepStrictEqual(full.map(span), [l0, r0]);
});

test('表情：眨眼压扁眼睛，开心把下眼睑抬成 ^ 形', () => {
  const height = (d) => {
    const ys = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[2]));
    return Math.max(...ys) - Math.min(...ys);
  };
  const [open] = Look.eyePaths('round');
  const [closed] = Look.eyePaths('round', { blink: 1 });
  assert.ok(height(closed) < height(open) * 0.2);
  const [happy] = Look.eyePaths('round', { happy: 1 });
  // The lower arc is the second cubic; its first control point sets how far the lid bulges.
  const bottom = (d) => Number(d.split('C')[2].trim().split(' ')[1]);
  assert.ok(bottom(happy) < Look.SHAPES.round.face, '开心时下眼睑高于眼睛中线');
});

test('全部身体和表情：双眼共用基线、弧度和追视位移，包括猫脸悬停笑眼', () => {
  const expressions = ['neutral', 'focused', 'curious', 'waiting', 'notice', 'rest', 'done'];
  const coords = (d) => [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [+m[1], +m[2]]);
  for (const shape of Object.keys(Look.SHAPES)) for (const expression of expressions) {
    for (const [blink, happy, intensity] of [[0, 0, 1], [.4, .4, .5], [0, 1, 1], [1, 1, 1]]) {
      const pose = { expression, blink, happy, intensity };
      const rest = Look.eyePaths(shape, pose).map(coords);
      for (const [lookX, lookY] of [[1, 1], [-1, -1], [.37, -.62]]) {
        const [l, r] = Look.eyePaths(shape, { ...pose, lookX, lookY }).map(coords);
        assert.equal(l.length, 7);
        assert.deepEqual(l.map((p) => p[1]), r.map((p) => p[1]), `${shape}/${expression}: lids must remain level`);
        for (let i = 0; i < l.length; i++) for (const axis of [0, 1]) {
          const leftShift = l[i][axis] - rest[0][i][axis], rightShift = r[i][axis] - rest[1][i][axis];
          assert.ok(Math.abs(leftShift - rightShift) < .011);
          assert.equal(Math.sign(leftShift), Math.sign(axis ? lookY : lookX));
        }
      }
    }
  }
});

test('SVG：纯色身体、白色眼睛、没有高光和渐变，文字会转义', () => {
  for (const shape of Object.keys(Look.SHAPES)) {
    for (const color of Object.keys(Look.COLORS)) {
      const markup = Look.svg({ shape, color });
      assertBalanced(markup);
      assert.strictEqual((markup.match(/class="cobot-eye"/g) || []).length, 2);
      assert.doesNotMatch(markup, /Gradient|url\(#|<circle/);
    }
  }
  assert.match(Look.svg({ color: 'mint' }), /class="cobot-eye"[^>]*fill="#fff"/);
  const text = Look.svg({ mode: 'text', shape: 'round', color: 'pink' }, { text: '<b>&' });
  assertBalanced(text);
  assert.match(text, /&lt;b/);
  assert.doesNotMatch(text, /<b>|cobot-eye/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

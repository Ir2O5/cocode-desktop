'use strict';

/*
 * Picture-in-picture: where it sits and what controls it has.
 * Run: node test/screen-pip.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const L = require('../src/renderer/pip-layout.js');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
}

const host = { left: 300, top: 40, right: 1100, bottom: 800 };
const box = (left, top, right, bottom) => ({ left, top, right, bottom });
const inHost = (r) => r.left >= host.left && r.top >= host.top && r.left + r.width <= host.right && r.top + r.height <= host.bottom;

process.stdout.write('\npip: placement\n');

test('it is a 250 square, 24px from the edges of its corner', () => {
  const r = L.place(host, [], 'top-right');
  assert.strictEqual(r.width, 250);
  assert.strictEqual(r.height, 250);
  assert.strictEqual(r.left, host.right - 250 - 24);
  assert.strictEqual(r.top, host.top + 24);
});

test('each of the four corners is reachable', () => {
  const at = Object.fromEntries(L.CORNERS.map((c) => [c, L.place(host, [], c)]));
  assert.strictEqual(at['top-left'].left, host.left + 24);
  assert.strictEqual(at['bottom-left'].top, host.bottom - 250 - 24);
  assert.strictEqual(at['bottom-right'].left, host.right - 250 - 24);
  assert.strictEqual(new Set(Object.values(at).map((r) => `${r.left},${r.top}`)).size, 4);
});

test('an unknown corner falls back to the top right', () => {
  assert.deepStrictEqual(L.place(host, [], 'middle'), L.place(host, [], 'top-right'));
});

test('it steps off the composer instead of covering it', () => {
  const composer = box(350, 650, 1050, 790);
  const r = L.place(host, [composer], 'bottom-right');
  assert.ok(L.overlap({ ...r, right: r.left + r.width, bottom: r.top + r.height }, composer) === 0, 'no overlap');
  assert.ok(inHost(r), 'still inside the conversation');
});

test('it avoids the rail and the back-to-latest button together', () => {
  const rail = box(1060, 300, 1100, 520);
  const back = box(700, 600, 740, 640);
  const r = L.place(host, [rail, back], 'top-right');
  const rect = { ...r, right: r.left + r.width, bottom: r.top + r.height };
  assert.strictEqual(L.overlap(rect, rail), 0);
  assert.strictEqual(L.overlap(rect, back), 0);
});

test('an obstacle outside the conversation is ignored', () => {
  const far = box(0, 0, 200, 900);
  assert.deepStrictEqual(L.place(host, [far], 'top-right'), L.place(host, [], 'top-right'));
});

test('the move button walks the corners clockwise and comes back', () => {
  let c = 'top-right';
  const seen = [];
  for (let i = 0; i < 4; i++) { c = L.nextCorner(c); seen.push(c); }
  assert.deepStrictEqual(seen, ['bottom-right', 'bottom-left', 'top-left', 'top-right']);
});

process.stdout.write('\npip: pointer\n');

test('the agent pointer is placed on the letterboxed picture', () => {
  // A 1000x500 window in a 250 square: 250x125, centred vertically (62.5px bars).
  const p = L.pointOnStage(500, 250, 1000, 500);
  assert.strictEqual(p.left, 125);
  assert.strictEqual(p.top, 125);
  const corner = L.pointOnStage(0, 0, 1000, 500);
  assert.strictEqual(corner.left, 0);
  assert.strictEqual(corner.top, 62.5);
});

test('a point off the picture, or a picture of unknown size, is not marked', () => {
  assert.strictEqual(L.pointOnStage(5000, 10, 1000, 500), null);
  assert.strictEqual(L.pointOnStage(-4, 10, 1000, 500), null);
  assert.strictEqual(L.pointOnStage(10, 10, 0, 0), null);
  assert.strictEqual(L.pointOnStage(NaN, 10, 100, 100), null);
});

process.stdout.write('\npip: behaviour\n');

const PIP = read('src/renderer/screen-pip.js');

test('it is shown only in the conversation that is operating the screen', () => {
  assert.ok(/threads\.includes\(open\)/.test(PIP), 'checks the open conversation against the active ones');
  assert.ok(/document\.addEventListener\('cocode:active-thread'/.test(PIP), 'follows the open conversation');
  assert.ok(/s\.threads/.test(PIP), 'reads the threads field of screen:indicator');
});

test('the menu offers hide, this conversation, all running, always, and the four corners', () => {
  for (const s of ['隐藏', '仅隐藏本对话', '隐藏所有进行中的对话', '总是隐藏', '移到左上角', '移到右上角', '移到左下角', '移到右下角']) {
    assert.ok(PIP.includes(`'${s}'`), s);
  }
  assert.ok(/pipHidden: true/.test(PIP) && /pipCorner: corner/.test(PIP), 'the last two are saved');
});

test('the card is placed against the conversation column and its obstacles', () => {
  assert.ok(/'\.composer-wrap', '#scrubber', '#scroll-bottom'/.test(PIP));
  assert.ok(/querySelector\('\.thread-column'\)/.test(PIP));
  assert.ok(/ResizeObserver/.test(PIP));
});

test('the pointer comes from the action and the picture size from the frame', () => {
  assert.ok(/pointOnStage\(lastPoint\.x, lastPoint\.y, frameSize\.w, frameSize\.h/.test(PIP));
  assert.ok(/frameSize = \{ w: Number\(f\.width\)/.test(PIP));
  assert.ok(/to_x/.test(PIP), 'a drag points at where it ends');
});

test('hiding for a conversation is forgotten when its screen work ends', () => {
  assert.ok(/hiddenThreads\.delete\(id\)/.test(PIP));
});

process.stdout.write('\npip: settings and wiring\n');

test('pipHidden and pipCorner are real settings, validated', () => {
  const s = read('src/main/settings.cjs');
  assert.ok(/pipHidden: false/.test(s) && /pipCorner: 'top-right'/.test(s));
  assert.ok(/s\.pipHidden = s\.pipHidden === true/.test(s));
  assert.ok(/\['top-left', 'top-right', 'bottom-left', 'bottom-right'\]\.includes\(s\.pipCorner\)/.test(s));
  assert.ok(/'pipHidden', 'pipCorner'/.test(read('src/main.cjs')), 'the renderer may change them');
});

test('the layout script loads before the preview, and the setting can be switched back on', () => {
  const html = read('src/renderer/index.html');
  assert.ok(html.indexOf('pip-layout.js') > -1 && html.indexOf('pip-layout.js') < html.indexOf('screen-pip.js'));
  assert.ok(/pipHidden: !on/.test(read('src/renderer/security.js')));
});

test('the card has a fixed square size and a finite pointer animation', () => {
  const css = read('src/renderer/style.css');
  assert.ok(/\.screen-pip \{[^}]*width: 250px; height: 250px/.test(css));
  assert.ok(/\.screen-pip-point\.on \{[^}]*animation: screen-pip-ping [^;]* 2;/.test(css), 'two pings, then still');
});

test('every new label is translated', () => {
  const en = read('src/renderer/i18n-en.js');
  for (const s of ['更多选项', '隐藏', '仅隐藏本对话', '隐藏所有进行中的对话', '总是隐藏', '移到左上角', '移到右上角', '移到左下角', '移到右下角', '显示画中画', '已关闭画中画，可在 设置 › 通用 › 屏幕操作 中重新打开']) {
    assert.ok(en.includes(`"${s}":`), s);
  }
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

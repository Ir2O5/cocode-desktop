'use strict';

/* Built-in colour themes: complete, readable, and wired into every window.
 * Run: node test/color-themes.test.cjs */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ColorThemes = require('../src/shared/color-themes.js');
const DshTheme = require('../src/shared/dsh-theme.js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const STYLE = read('src/renderer/style.css');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (err) { failed++; console.log(`FAIL ${name}\n     ${err.message}`); }
}

const parse = (s) => (s[0] === '#'
  ? [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16)).concat(1)
  : s.match(/[\d.]+/g).map(Number));
const over = (top, under) => { const a = parse(top); const b = parse(under); return [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3])); };
const luminance = (c) => c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('every theme defines every colour token of style.css, in both schemes', () => {
  const dark = STYLE.match(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/)[1];
  const wanted = [...dark.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]).sort();
  assert.ok(wanted.length > 20);
  for (const t of ColorThemes.THEMES) {
    for (const mode of ['light', 'dark']) assert.deepStrictEqual(Object.keys(t[mode]).sort(), wanted, `${t.key}/${mode}`);
  }
});

test('text stays readable on every surface it is drawn on', () => {
  for (const t of ColorThemes.THEMES) for (const mode of ['light', 'dark']) {
    const v = t[mode];
    const check = (fg, bg, min) => {
      const under = v[bg][0] === '#' ? v[bg] : null;
      const back = under ? parse(under).slice(0, 3) : over(v[bg], v['--bg-sidebar']);
      const got = contrast(parse(v[fg]).slice(0, 3), back);
      assert.ok(got >= min, `${t.key}/${mode}: ${fg} on ${bg} is ${got.toFixed(2)}, needs ${min}`);
    };
    for (const fg of ['--text', '--text-2', '--text-3']) for (const bg of ['--bg', '--bg-sidebar', '--bg-elev', '--bg-subtle', '--bg-code', '--bg-active']) check(fg, bg, 4.5);
    for (const fg of ['--link', '--green', '--red', '--amber']) check(fg, '--bg', 4.5);
    check('--text', '--bg-user', 4.5);
    check('--accent-text', '--accent', 4.5);
    check('--warn-text', '--warn-bg', 4.5);
  }
});

test('a built-in id is a valid setting and can never be a plugin theme id', () => {
  const pattern = /^[\w.:-]{1,200}$/;
  for (const t of ColorThemes.THEMES) {
    assert.ok(pattern.test(t.id));
    assert.notStrictEqual(DshTheme.normalize({ id: t.id, tokens: { '--bg': '#ffffff' } }).id, t.id);
  }
  assert.strictEqual(ColorThemes.find(''), null);
  assert.strictEqual(ColorThemes.find('dafy'), null);
});

test('the window background and floating windows follow the theme', () => {
  assert.strictEqual(ColorThemes.windowBackground('', false), '#ffffff');
  assert.strictEqual(ColorThemes.windowBackground('some-plugin', true), '#181818');
  assert.strictEqual(ColorThemes.windowBackground('builtin:starlight', true), '#131314');
  assert.strictEqual(ColorThemes.floatCss(''), '');
  const used = [...read('src/main/screen-hud-page.cjs').match(/const FLOAT_THEME = String\.raw`([\s\S]*?)`/)[1].matchAll(/(--[\w-]+):/g)].map((m) => m[1]);
  const css = ColorThemes.floatCss('builtin:terracotta');
  for (const name of new Set(used)) if (name !== '--float-shadow') assert.ok(css.includes(`${name}:`), `floatCss lacks ${name}`);
});

test('every page that loads style.css also loads the themes', () => {
  for (const page of ['index.html', 'file-window.html', 'browser-window.html']) {
    const html = read(`src/renderer/${page}`);
    assert.ok(html.includes('href="themes.css"') && html.includes('shared/color-themes.js'), page);
    assert.ok(html.lastIndexOf('rel="stylesheet"') === html.indexOf('rel="stylesheet" href="themes.css"'), `${page}: themes.css must come last`);
  }
});

test('theme names have an English translation', () => {
  const english = read('src/renderer/i18n-en.js');
  for (const t of [ColorThemes.STOCK, ...ColorThemes.THEMES]) assert.ok(english.includes(`"${t.name}": "`), t.name);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

'use strict';

/* Built-in themes in a real Chromium page: tokens per scheme, the flow's states,
 * text contrast on the glass and the welcome page's exit. Run: node_modules/.bin/electron test/color-themes.electron.cjs */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, nativeTheme } = require('electron');

const root = path.join(__dirname, '..');
const temp = path.join(root, '.tmp/color-themes-electron');
fs.mkdirSync(temp, { recursive: true });
app.setPath('userData', path.join(temp, 'profile'));
const url = (rel) => pathToFileURL(path.join(root, rel)).href;
const fixture = path.join(temp, 'fixture.html');
fs.writeFileSync(fixture, `<!DOCTYPE html><html data-theme="light" data-motion="full"><meta charset="utf-8">
<link rel="stylesheet" href="${url('src/renderer/style.css')}"><link rel="stylesheet" href="${url('src/renderer/themes.css')}">
<body><div class="app"><div class="palette-glow" id="palette-glow"><i></i><i></i></div><aside class="sidebar"></aside>
<main class="main"><section class="thread-column"><div class="transcript"><div class="transcript-fade"></div></div>
<div class="welcome enter" id="welcome"></div><div class="composer-wrap"><div class="composer" style="height:90px"></div></div>
<button class="send-btn stop" id="btn-stop" hidden></button></section></main></div>
<div class="screen settings-screen" id="settings" hidden></div>
<div class="screen whats-new-screen" id="whats-new" hidden></div></body>
<script src="${url('src/shared/color-themes.js')}"></script><script src="${url('src/renderer/features/palette-glow.js')}"></script>
<script>window.reduced = false; window.G = Features.paletteGlow({ $: (id) => document.getElementById(id), motionReduced: () => reduced });</script></html>`);

const timeout = setTimeout(() => { console.error('color themes test timed out'); app.exit(1); }, 30000);
app.whenReady().then(async () => {
  if (app.dock) app.dock.hide();
  const win = new BrowserWindow({ show: false, width: 900, height: 600, webPreferences: { sandbox: true, backgroundThrottling: false } });
  await win.loadFile(fixture);
  const js = (src) => win.webContents.executeJavaScript(src);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let failed = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`ok: ${name}`); } catch (err) { failed++; console.log(`FAIL: ${name}\n  ${err.message}`); }
  };
  const bg = () => js('getComputedStyle(document.body).backgroundColor');
  const glow = () => js('document.getElementById("palette-glow").dataset.glow || "off"');

  await check('tokens follow the chosen theme and scheme', async () => {
    await js('ColorThemes.apply(document, "builtin:terracotta")');
    assert.strictEqual(await bg(), 'rgb(252, 251, 248)');
    await js('document.documentElement.dataset.theme = "dark"');
    assert.strictEqual(await bg(), 'rgb(38, 38, 36)');
    await js('document.documentElement.dataset.theme = "system"');
    for (const [source, want] of [['light', 'rgb(252, 251, 248)'], ['dark', 'rgb(38, 38, 36)']]) {
      nativeTheme.themeSource = source;
      await wait(150);
      assert.strictEqual(await bg(), want, source);
    }
    await js('document.documentElement.dataset.theme = "light"');
  });

  await check('going back to the stock colours leaves nothing behind', async () => {
    await js('ColorThemes.apply(document, "")');
    assert.strictEqual(await bg(), 'rgb(255, 255, 255)');
    assert.strictEqual(await js('"palette" in document.documentElement.dataset'), false);
    assert.strictEqual(await js('getComputedStyle(document.getElementById("palette-glow")).display'), 'none');
  });

  await check('white text on solid red is readable in every theme and scheme', async () => {
    const lum = (rgb) => rgb.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const low = [];
    for (const id of await js('["", ...ColorThemes.THEMES.map((t) => t.id)]')) for (const mode of ['light', 'dark']) {
      const pairs = await js(`(() => {
        ColorThemes.apply(document, '${id}'); document.documentElement.dataset.theme = '${mode}';
        return ['notif-badge', 'toast error'].map((cls) => {
          const el = document.body.appendChild(Object.assign(document.createElement('span'), { className: cls, textContent: '3' }));
          const { color, backgroundColor } = getComputedStyle(el);
          el.remove();
          return [cls, ...[color, backgroundColor].map((c) => c.match(/[\\d.]+/g).slice(0, 3).map(Number))];
        });
      })()`);
      for (const [cls, ink, fill] of pairs) {
        const [a, b] = [lum(ink), lum(fill)].sort((p, q) => q - p);
        const got = (a + 0.05) / (b + 0.05);
        if (got < 4.5) low.push(`${id || 'stock'}/${mode} .${cls}: ${got.toFixed(2)}`);
      }
    }
    await js('ColorThemes.apply(document, ""); document.documentElement.dataset.theme = "light"');
    assert.deepStrictEqual(low, []);
  });

  await check('星芒: the flow follows the conversation and shows less while reading', async () => {
    await js('ColorThemes.apply(document, "builtin:starlight")');
    const veil = () => js('Number(getComputedStyle(document.querySelector(".main")).backgroundColor.match(/[\\d.]+(?=\\)$)/)[0])');
    assert.strictEqual(await glow(), 'on');
    assert.strictEqual(await js('getComputedStyle(document.querySelector("#palette-glow i")).animationName'), 'palette-flow');
    await wait(1000);
    const open = await veil();
    await js('document.getElementById("btn-stop").hidden = false; G.dismissWelcome()');
    assert.deepStrictEqual(await js('[welcome.hidden, getComputedStyle(welcome).display]'), [true, 'flex'], 'hidden at once, still painted while leaving');
    assert.strictEqual(await glow(), 'busy');
    await wait(1000);
    assert.strictEqual(await js('getComputedStyle(welcome).display'), 'none');
    const busy = await veil();
    await js('document.getElementById("btn-stop").hidden = true');
    await wait(1000);
    assert.strictEqual(await glow(), 'rest');
    const rest = await veil();
    assert.ok(open < busy && busy < rest, `veil: ${open} < ${busy} < ${rest}`);
  });

  await check('星芒: only a fully opaque screen suspends the chat layers', async () => {
    const state = () => js(`[document.documentElement.hasAttribute('data-chat-covered'),
      ...[...document.querySelectorAll('#palette-glow i')].map(el => getComputedStyle(el).animationPlayState)]`);
    const animated = [false, 'running', 'running'];
    await js(`document.getElementById('btn-stop').hidden = false;
      document.getElementById('whats-new').hidden = false; true`);
    await wait(300);
    assert.deepEqual(await state(), animated);
    await js(`document.getElementById('whats-new').hidden = true;
      const settingsPage = document.getElementById('settings');
      settingsPage.hidden = false;
      const entrance = settingsPage.getAnimations().find(a => a.animationName === 'fade-in');
      entrance.pause(); entrance.currentTime = 110; true`);
    assert.deepEqual(await state(), animated, 'chat is visible during the entrance');
    await js('entrance.finish(); true');
    await wait(120);
    assert.deepEqual(await state(), [true, 'paused', 'paused']);
    assert.equal(await js('getComputedStyle(settingsPage, "::before").animationPlayState'), 'running');
    await js('settingsPage.classList.add("leaving"); true');
    assert.deepEqual(await state(), animated, 'resume before the exit fade');
    await js('settingsPage.hidden = true; settingsPage.classList.remove("leaving"); document.getElementById("btn-stop").hidden = true; true');
  });

  await check('星芒: text stays readable on the glass, wherever the colours are', async () => {
    const lum = (r, g, b) => [r, g, b].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const worst = async (selector, token) => {
      const { x, y, width, height, text } = await js(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect();
        return { x: Math.ceil(r.x + 12), y: Math.ceil(r.y + 12), width: Math.floor(r.width - 24), height: Math.floor(r.height - 24),
          text: getComputedStyle(document.documentElement).getPropertyValue('${token}') }; })()`);
      const ink = lum(...text.match(/\d+/g).map(Number));
      const px = (await win.webContents.capturePage({ x, y, width, height }, { stayHidden: true })).toBitmap();
      let low = 21;
      for (let i = 0; i < px.length; i += 4 * 97) {
        const l = lum(px[i + 2], px[i + 1], px[i]);
        low = Math.min(low, (Math.max(l, ink) + 0.05) / (Math.min(l, ink) + 0.05));
      }
      return low;
    };
    const found = {};
    for (const mode of ['light', 'dark']) for (const state of ['on', 'rest']) {
      await js(`document.documentElement.dataset.theme = '${mode}'; welcome.hidden = ${state !== 'on'}`);
      await wait(1100);
      for (const at of [0, 4000, 8000, 12000, 17000]) {
        await js(`document.getAnimations().filter((a) => a.animationName === 'palette-flow').forEach((a) => { a.pause(); a.currentTime = ${at}; })`);
        await wait(80);
        for (const [sel, token] of [['.sidebar', '--text-3'], ['.composer', '--text-3'], ['.transcript', state === 'on' ? '--text-2' : '--text-3']]) {
          const key = `${mode}/${state} ${token} on ${sel}`;
          found[key] = Math.min(found[key] || 21, await worst(sel, token));
        }
      }
    }
    for (const [key, value] of Object.entries(found)) console.log(`     ${key}: ${value.toFixed(2)}`);
    for (const [key, value] of Object.entries(found)) assert.ok(value >= 4.5, `${key} is ${value.toFixed(2)}, needs 4.5`);
  });

  await check('星芒: trim only offscreen and transparent pixels, keeping both loops', async () => {
    const layers = await js(`[...document.querySelectorAll('#palette-glow i')].map(el => {
      const flow = el.getAnimations().find(a => a.animationName === 'palette-flow');
      const duration = flow.effect.getTiming().duration;
      flow.pause();
      flow.currentTime = 0;
      const start = el.getBoundingClientRect();
      flow.currentTime = duration / 2;
      const mid = el.getBoundingClientRect();
      return { duration, distance: (mid.left - start.left) * 2 / innerWidth,
        covers: start.right >= innerWidth, bottom: start.bottom - innerHeight,
        height: start.height / innerHeight, area: start.width * start.height / innerWidth / innerHeight };
    })`);
    assert.deepEqual(layers.map(layer => layer.duration), [15000, 23000]);
    layers.forEach((layer, index) => {
      assert.ok(layer.covers && Math.abs(layer.bottom) < 0.1);
      assert.ok(Math.abs(layer.distance - 1.3) < 0.001);
      assert.ok(layer.height >= (index ? 0.363 : 0.385) - 0.0001, 'retain the full visible gradient');
      assert.ok(layer.area < 1, 'the layer should cover less than one full window of pixels');
    });
  });

  await check('reduced motion: no exit animation', async () => {
    await js('welcome.hidden = false; reduced = true; G.dismissWelcome()');
    assert.strictEqual(await js('getComputedStyle(welcome).display'), 'none');
  });

  clearTimeout(timeout);
  app.exit(failed ? 1 : 0);
});

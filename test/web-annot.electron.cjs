'use strict';

// Run with Electron:
//   node_modules/electron/dist/Electron.app/Contents/MacOS/Electron test/web-annot.electron.cjs
//
// Drives the page-side annotation UI inside a real scroll container: draw with
// Command, move/resize the box, scroll the container, edit the note and restore
// the saved geometry. The panel glue is exercised separately by the string
// assertions in annotations.test.cjs.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow } = require('electron');

const root = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(root, '.tmp/web-annot-'));
app.setPath('userData', path.join(temp, 'profile'));
const url = (p) => pathToFileURL(path.join(root, p)).href;

const fixture = path.join(temp, 'fixture.html');
fs.writeFileSync(fixture, `<!doctype html><meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  #scroller { position: absolute; inset: 0; overflow: auto; }
  #content { height: 2200px; padding: 120px 80px; font: 15px/1.6 sans-serif; }
  #target { width: 460px; padding: 18px; border: 1px solid #ccc; }
</style>
<div id="scroller"><div id="content"><p id="target">这一段是用来框选的正文，它在内部滚动容器里。</p></div></div>
<script>window.__COCODE_LANG__ = 'en';</script>
<script src="${url('src/renderer/i18n-en.js')}"></script>
<script src="${url('src/renderer/i18n.js')}"></script>
<script src="${url('src/shared/preview-annotation.js')}"></script>
<script src="${url('src/renderer/features/web-annot.js')}"></script>
`);

const deadline = setTimeout(() => { console.error('web annotation test timed out'); app.exit(1); }, 30000);

app.whenReady().then(async () => {
  app.dock?.hide();
  const win = new BrowserWindow({ show: true, width: 1100, height: 760, webPreferences: { sandbox: true, backgroundThrottling: false } });
  const js = (s) => win.webContents.executeJavaScript(s);
  await win.loadFile(fixture);
  win.show();
  win.focus();
  await new Promise((r) => setTimeout(r, 400));

  await js('window.__wa = window.Features.webAnnot({}); true');
  const source = await js('window.__wa.inject({executeJavaScript: (s) => { window.__guestSource = s; return Promise.resolve(true); }}).then(() => window.__guestSource)');
  const injected = await js(source);
  assert.equal(injected, true, 'the annotator installs');

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const drag = async (x1, y1, x2, y2, mods = ['meta']) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Meta', modifiers: mods });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: x1, y: y1, button: 'left', clickCount: 1, modifiers: mods });
    win.webContents.sendInputEvent({ type: 'mouseMove', x: x2, y: y2, button: 'left', modifiers: mods });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: x2, y: y2, button: 'left', clickCount: 1, modifiers: mods });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Meta' });
    await wait(180);
  };
  const clip = await js(`(() => { const r = document.getElementById('target').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  await drag(Math.round(clip.x + 20), Math.round(clip.y + 20), Math.round(clip.x + 240), Math.round(clip.y + 120));
  let snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list.length, 1, 'a box is created');
  assert.equal(await js(`document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.note').placeholder`), 'Add an annotation here');
  const folded = await js(`(() => { const host = document.querySelector('[data-cocode-annot]'), s = host.shadowRoot; const f = s.querySelector('.fold'); f.click(); const r = s.querySelector('.box').getBoundingClientRect(); const result = [f.title, getComputedStyle(s.querySelector('.note')).display, document.elementFromPoint(r.x + r.width/2, r.y + r.height/2) !== host]; f.click(); return result; })()`);
  assert.deepEqual(folded, ['Expand annotation', 'none', true]);
  assert.equal(await js(`document.querySelector('[data-cocode-annot]').shadowRoot.querySelectorAll('.bubble').length`), 1, 'the note bubble stays');
  const boxTransform = await js(`document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.box').style.transform`);
  assert.ok(boxTransform.includes('translate3d'), 'the box is positioned with a compositor transform');
  const first = snap.list[0];
  assert.ok(first.rect.width >= 200 && first.rect.height >= 80, JSON.stringify(first.rect));

  // Type a note; the bubble must remain editable and the snapshot must carry it.
  await js(`(() => {
    const ta = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.note');
    ta.focus(); ta.value = '把这里的标题改大一点'; ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(250);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list[0].note, '把这里的标题改大一点');
  assert.equal(await js(`document.querySelector('[data-cocode-annot]').shadowRoot.querySelectorAll('.note').length`), 1, 'editing does not remove the bubble');

  // Move the box.
  const box = await js(`(() => { const r = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.box').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  await js(`window.__trace = []; for (const t of ['pointerdown','pointermove','pointerup','blur','pointercancel']) window.addEventListener(t,e=>window.__trace.push([t,e.clientX,e.clientY,e.pointerId,e.composedPath()[0]?.className]),true); true`);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(box.x + 60), y: Math.round(box.y + 40), button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(box.x + 100), y: Math.round(box.y + 70), button: 'left' });
  const liveX = await js(`new Promise(resolve => { const end = performance.now() + 1500; const check = () => { const x = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.box').getBoundingClientRect().x; if (x !== ${box.x} || performance.now() >= end) resolve(x); else requestAnimationFrame(check); }; check(); })`);
  assert.equal(liveX, box.x + 40, `the painted box follows the pointer before release: ${JSON.stringify(await js('window.__trace'))}`);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(box.x + 100), y: Math.round(box.y + 70), button: 'left', clickCount: 1 });
  await wait(200);
  let moved = (await js('window.__cocodeAnnot.snapshot()')).list[0].rect;
  assert.ok(moved.x > first.rect.x + 20 && moved.y > first.rect.y + 15, 'the box moves with the pointer');

  // Resize from the south-east handle.
  const handle = await js(`(() => { const r = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.h.se').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
  const beforeResize = moved;
  win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(handle.x + 3), y: Math.round(handle.y + 3), button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(handle.x + 43), y: Math.round(handle.y + 33), button: 'left' });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(handle.x + 43), y: Math.round(handle.y + 33), button: 'left', clickCount: 1 });
  await wait(200);
  const resized = (await js('window.__cocodeAnnot.snapshot()')).list[0].rect;
  assert.ok(resized.width > beforeResize.width + 20 && resized.height > beforeResize.height + 15, 'the corner handle resizes the box');

  // The inner container scrolls; the box must follow its anchor element.
  const beforeScroll = (await js('window.__cocodeAnnot.snapshot()')).list[0].rect;
  await js('document.getElementById("scroller").scrollTop = 90');
  await wait(250);
  const afterScroll = (await js('window.__cocodeAnnot.snapshot()')).list[0].rect;
  assert.ok(afterScroll.y <= beforeScroll.y - 80, `the box follows inner scrolling (${beforeScroll.y} -> ${afterScroll.y})`);

  // Hiding for a crop must not change geometry.
  await js('window.__cocodeAnnot.captureMode(true)');
  const hidden = await js(`(() => { const r = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.box'); return getComputedStyle(r).visibility; })()`);
  assert.equal(hidden, 'hidden', 'the overlay hides for the crop');
  await js('window.__cocodeAnnot.captureMode(false)');
  const still = (await js('window.__cocodeAnnot.snapshot()')).list[0].rect;
  assert.deepEqual(still, afterScroll);

  // Clearing then restoring the saved page geometry recreates the same box.
  const saved = (await js('window.__cocodeAnnot.snapshot()')).list[0];
  await js('window.__cocodeAnnot.clear()');
  await js('document.getElementById("scroller").scrollTop = 0');
  await wait(120);
  await js(`window.__cocodeAnnot.restore(${JSON.stringify([saved])})`);
  await wait(150);
  const restored = (await js('window.__cocodeAnnot.snapshot()')).list[0];
  assert.equal(restored.id, saved.id);
  assert.equal(restored.note, saved.note);
  assert.ok(Math.abs(restored.page.y - saved.page.y) <= 1, 'the restored box keeps its page position');

  console.log('ok: web annotation boxes follow inner scroll, move, resize, keep their note and restore');
  win.destroy();
  clearTimeout(deadline);
  app.quit();
}).catch((err) => {
  console.error(err);
  clearTimeout(deadline);
  app.exit(1);
});

'use strict';

// Run with Electron:
//   ./node_modules/.bin/electron test/web-annot.electron.cjs
//
// Drives the page-side annotation UI inside a real scroll container: enter
// annotation mode from the toolbar API, hover-highlight an element, click to
// select it (with silent element metadata), drag to draw a region, then
// move/resize the box, scroll the container, edit the note, restore the saved
// geometry and leave the mode with Escape.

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
  #content { height: 2400px; padding: 120px 80px; font: 15px/1.6 sans-serif; }
  #target { width: 460px; padding: 18px; border: 1px solid #ccc; }
  #toolbar { display: flex; gap: 16px; align-items: center; margin-top: 24px; }
  #buy { width: 140px; height: 44px; font: inherit; background: #eef; border: 1px solid #99c; }
  #email { width: 220px; height: 36px; font: inherit; }
  #host { display: inline-block; width: 140px; height: 44px; }
</style>
<div id="scroller"><div id="content">
  <p id="target">这一段是用来框选的正文，它在内部滚动容器里。</p>
  <div id="toolbar">
    <button id="buy" class="primary" type="button">提交订单</button>
    <label for="email">邮箱</label><input id="email" name="email" type="email" placeholder="your@email" value="secret@example.com">
    <div id="host"></div>
  </div>
</div></div>
<script>
  window.__clicks = 0;
  document.getElementById('buy').addEventListener('click', () => { window.__clicks += 1; });
  window.__shadowClicks = 0;
  const hostEl = document.getElementById('host');
  const shadowRoot = hostEl.attachShadow({ mode: 'open' });
  shadowRoot.innerHTML = '<style>.shadow-btn{width:120px;height:40px;font:inherit}</style><button class="shadow-btn" aria-label="影子操作">影子操作</button>';
  shadowRoot.querySelector('.shadow-btn').addEventListener('click', () => { window.__shadowClicks += 1; });
</script>
<script>window.__COCODE_LANG__ = 'en';</script>
<script src="${url('src/renderer/i18n-en.js')}"></script>
<script src="${url('src/renderer/i18n.js')}"></script>
<script src="${url('src/shared/preview-annotation.js')}"></script>
<script src="${url('src/renderer/features/web-annot.js')}"></script>
`);

const deadline = setTimeout(() => { console.error('web annotation test timed out'); app.exit(1); }, 40000);

app.whenReady().then(async () => {
  app.dock?.hide();
  const win = new BrowserWindow({ show: true, width: 1100, height: 760, webPreferences: { sandbox: true, backgroundThrottling: false } });
  const js = (s) => win.webContents.executeJavaScript(s);
  await win.loadFile(fixture);
  win.show();
  app.focus({ steal: true });
  win.focus();
  // Physical cursor movement over the window would otherwise race the
  // synthetic hover coordinates; input events are injected directly.
  win.setIgnoreMouseEvents(true);
  await new Promise((r) => setTimeout(r, 400));

  await js('window.__wa = window.Features.webAnnot({}); true');
  const source = await js('window.__wa.inject({executeJavaScript: (s) => { window.__guestSource = s; return Promise.resolve(true); }}).then(() => window.__guestSource)');
  const injected = await js(source);
  assert.equal(injected, true, 'the annotator installs');

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const click = async (x, y) => {
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    await wait(200);
  };
  const drag = async (x1, y1, x2, y2, mods = []) => {
    for (const mod of mods) win.webContents.sendInputEvent({ type: 'keyDown', keyCode: mod === 'meta' ? 'Meta' : 'Control', modifiers: mods });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x1), y: Math.round(y1), button: 'left', clickCount: 1, modifiers: mods });
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2), button: 'left', modifiers: mods });
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x2), y: Math.round(y2), button: 'left', modifiers: mods });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x2), y: Math.round(y2), button: 'left', clickCount: 1, modifiers: mods });
    for (const mod of mods) win.webContents.sendInputEvent({ type: 'keyUp', keyCode: mod === 'meta' ? 'Meta' : 'Control' });
    await wait(200);
  };
  const rectOf = (sel) => js(`(() => {
    const el = ${sel};
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  const shadow = (expr) => js(`(() => {
    const s = document.querySelector('[data-cocode-annot]').shadowRoot;
    return ${expr};
  })()`);

  // Before entering annotation mode, modifier drags must not create boxes.
  let snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.mode, false, 'annotation mode starts off');
  assert.equal(await js('window.__cocodeAnnot.mode()'), false);
  const clip = await rectOf("document.getElementById('target')");
  await drag(clip.x + 20, clip.y + 20, clip.x + 240, clip.y + 120, ['meta']);
  await drag(clip.x + 20, clip.y + 20, clip.x + 240, clip.y + 120, ['ctrl']);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list.length, 0, 'Command/Ctrl drag does nothing outside annotation mode');

  // Toolbar turns the mode on.
  await js('window.__cocodeAnnot.setMode(true)');
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.mode, true, 'setMode(true) activates annotation mode');
  const hint = await shadow(`(() => { const el = s.querySelector('.mode-hint'); return { text: el.textContent, display: getComputedStyle(el).display }; })()`);
  assert.ok(hint.text.includes('Esc'), `mode hint mentions Escape: ${JSON.stringify(hint)}`);
  assert.notEqual(hint.display, 'none', 'mode hint is visible');

  // Hovering an element shows the blue highlight box over it. Read the result
  // in the same evaluation so a lost window focus cannot hide it in between.
  const buy = await rectOf("document.getElementById('buy')");
  const hover = await js(`(() => {
    window.dispatchEvent(new PointerEvent('pointermove', {
      clientX: ${buy.x + buy.width / 2}, clientY: ${buy.y + buy.height / 2}, bubbles: true
    }));
    const s = document.querySelector('[data-cocode-annot]').shadowRoot;
    const hb = s.querySelector('.hover-box');
    const r = hb.getBoundingClientRect();
    const cs = getComputedStyle(hb);
    return { display: cs.display, border: cs.borderTopWidth, color: cs.borderTopColor, rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
  })()`);
  assert.equal(hover.display, 'block', 'hover highlight is shown');
  assert.equal(hover.border, '2px');
  assert.equal(hover.color, 'rgb(0, 105, 251)');
  assert.ok(Math.abs(hover.rect.x - buy.x) <= 1.5 && Math.abs(hover.rect.y - buy.y) <= 1.5, JSON.stringify({ hover, buy }));
  assert.ok(Math.abs(hover.rect.width - buy.width) <= 1.5 && Math.abs(hover.rect.height - buy.height) <= 1.5, JSON.stringify({ hover, buy }));

  // Clicking an element selects it, opens the note box and freezes its rect.
  await click(buy.x + buy.width / 2, buy.y + buy.height / 2);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list.length, 1, 'a click creates one annotation');
  let first = snap.list[0];
  assert.equal(first.kind, 'element', 'a click is an element annotation');
  assert.ok(first.element, 'element metadata is attached');
  assert.equal(first.element.tag, 'button');
  assert.equal(first.element.role, 'button');
  assert.equal(first.element.selector, '#buy');
  assert.equal(first.element.name, '提交订单');
  assert.ok(first.element.path.includes('button#buy'), first.element.path);
  assert.equal(first.element.text, '提交订单');
  assert.ok(Math.abs(first.rect.x - buy.x) <= 1 && Math.abs(first.rect.y - buy.y) <= 1, JSON.stringify({ rect: first.rect, buy }));
  assert.ok(Math.abs(first.rect.width - buy.width) <= 1 && Math.abs(first.rect.height - buy.height) <= 1, JSON.stringify({ rect: first.rect, buy }));
  assert.equal(await js('window.__clicks'), 0, 'the page button did not receive the click');
  assert.equal(await shadow(`s.querySelectorAll('.hover-box').length`), 1, 'hover box lives in the shadow root');
  assert.equal(await shadow(`s.querySelector('.note').placeholder`), 'Add an annotation here');
  assert.ok(!JSON.stringify(first.element).includes('value'), 'element metadata has no value field');

  // The note is what the user typed; element metadata stays separate.
  await js(`(() => {
    const ta = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.note');
    ta.focus(); ta.value = '把这个按钮改成主色'; ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(250);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list[0].note, '把这个按钮改成主色');
  assert.ok(snap.list[0].element.selector === '#buy');

  // Form values are never captured: clicking an input only gathers its label.
  await js('window.__cocodeAnnot.clear()');
  await wait(80);
  const email = await rectOf("document.getElementById('email')");
  await click(email.x + 30, email.y + email.height / 2);
  snap = await js('window.__cocodeAnnot.snapshot()');
  const inputAnn = snap.list.find((a) => a.kind === 'element');
  assert.ok(inputAnn, 'the input is selected as an element');
  assert.equal(inputAnn.element.tag, 'input');
  assert.equal(inputAnn.element.role, 'textbox');
  assert.equal(inputAnn.element.name, '邮箱');
  assert.ok(!JSON.stringify(inputAnn.element).includes('secret@example.com'), 'input value is not leaked');
  assert.ok(!('value' in inputAnn.element), 'no value key in element metadata');

  // Open shadow DOM is pierced and described with a `>>>` selector.
  await js('window.__cocodeAnnot.clear()');
  await wait(80);
  const shadowBtn = await js(`(() => {
    const r = document.getElementById('host').shadowRoot.querySelector('.shadow-btn').getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  await click(shadowBtn.x + shadowBtn.width / 2, shadowBtn.y + shadowBtn.height / 2);
  snap = await js('window.__cocodeAnnot.snapshot()');
  const shadowAnn = snap.list[0];
  assert.equal(shadowAnn.kind, 'element');
  assert.equal(shadowAnn.element.tag, 'button');
  assert.equal(shadowAnn.element.name, '影子操作');
  assert.equal(shadowAnn.element.shadow, true);
  assert.ok(shadowAnn.element.selector.includes(' >>> '), shadowAnn.element.selector);
  assert.ok(shadowAnn.element.selector.startsWith('#host'), shadowAnn.element.selector);
  assert.equal(await js('window.__shadowClicks'), 0, 'the shadow button did not receive the click');

  // A tiny pointer move still counts as a click; a real drag draws a region.
  await js('window.__cocodeAnnot.clear()');
  await wait(80);
  await drag(clip.x + 100, clip.y + 60, clip.x + 102, clip.y + 61);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list.length, 1);
  assert.equal(snap.list[0].kind, 'element', 'moving 2px still selects the element');

  await js('window.__cocodeAnnot.clear()');
  await wait(80);
  await drag(clip.x + 20, clip.y + 20, clip.x + 240, clip.y + 120);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list.length, 1, 'a drag creates one box');
  assert.equal(snap.list[0].kind, 'region');
  assert.equal(snap.list[0].element, null);
  const folded = await shadow(`(() => { const f = s.querySelector('.fold'); f.click(); const r = s.querySelector('.box').getBoundingClientRect(); const result = [f.title, getComputedStyle(s.querySelector('.note')).display, document.elementFromPoint(r.x + r.width/2, r.y + r.height/2) !== document.querySelector('[data-cocode-annot]')]; f.click(); return result; })()`);
  assert.deepEqual(folded, ['Expand annotation', 'none', true]);
  assert.equal(await shadow(`s.querySelectorAll('.bubble').length`), 1, 'the note bubble stays');
  const boxTransform = await shadow(`s.querySelector('.box').style.transform`);
  assert.ok(boxTransform.includes('translate3d'), 'the box is positioned with a compositor transform');
  first = snap.list[0];
  assert.ok(first.rect.width >= 200 && first.rect.height >= 80, JSON.stringify(first.rect));

  // Type a note; the bubble must remain editable and the snapshot must carry it.
  await js(`(() => {
    const ta = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.note');
    ta.focus(); ta.value = '把这里的标题改大一点'; ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(250);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list[0].note, '把这里的标题改大一点');
  assert.equal(await shadow(`s.querySelectorAll('.note').length`), 1, 'editing does not remove the bubble');

  // Move the box.
  const box = await shadow(`(() => { const r = s.querySelector('.box').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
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
  const handle = await shadow(`(() => { const r = s.querySelector('.h.se').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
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
  const hidden = await shadow(`getComputedStyle(s.querySelector('.box')).visibility`);
  assert.equal(hidden, 'hidden', 'the overlay hides for the crop');
  await js('window.__cocodeAnnot.captureMode(false)');
  const still = (await js('window.__cocodeAnnot.snapshot()')).list[0].rect;
  assert.deepEqual(still, afterScroll);

  // Clearing then restoring the saved region geometry recreates the same box.
  const savedRegion = (await js('window.__cocodeAnnot.snapshot()')).list[0];
  await js('window.__cocodeAnnot.clear()');
  await js('document.getElementById("scroller").scrollTop = 0');
  await wait(120);
  await js(`window.__cocodeAnnot.restore(${JSON.stringify([savedRegion])})`);
  await wait(150);
  const restoredRegion = (await js('window.__cocodeAnnot.snapshot()')).list[0];
  assert.equal(restoredRegion.id, savedRegion.id);
  assert.equal(restoredRegion.note, savedRegion.note);
  assert.equal(restoredRegion.kind, 'region');
  assert.equal(restoredRegion.element, null);
  assert.ok(Math.abs(restoredRegion.page.y - savedRegion.page.y) <= 1, 'the restored box keeps its page position');

  // An element annotation keeps kind + metadata across clear/restore.
  await js('window.__cocodeAnnot.clear()');
  await wait(80);
  const buy2 = await rectOf("document.getElementById('buy')");
  await click(buy2.x + buy2.width / 2, buy2.y + buy2.height / 2);
  await js(`(() => {
    const ta = document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.note');
    ta.focus(); ta.value = '按钮要更醒目'; ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(220);
  const savedElement = (await js('window.__cocodeAnnot.snapshot()')).list[0];
  assert.equal(savedElement.kind, 'element');
  await js('window.__cocodeAnnot.clear()');
  await wait(100);
  await js(`window.__cocodeAnnot.restore(${JSON.stringify([savedElement])})`);
  await wait(150);
  const restoredElement = (await js('window.__cocodeAnnot.snapshot()')).list[0];
  assert.equal(restoredElement.kind, 'element');
  assert.equal(restoredElement.element.selector, '#buy');
  assert.equal(restoredElement.element.name, '提交订单');
  assert.equal(restoredElement.note, '按钮要更醒目');

  // A legacy entry without element metadata restores as a region.
  await js('window.__cocodeAnnot.clear()');
  await wait(100);
  await js(`window.__cocodeAnnot.restore(${JSON.stringify([{ ...savedElement, element: null, note: '旧版批注' }])})`);
  await wait(120);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list[0].kind, 'region');
  assert.equal(snap.list[0].element, null);

  // Escape while dragging cancels the drag without leaving the mode.
  win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(clip.x + 100), y: Math.round(clip.y + 60), button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(clip.x + 180), y: Math.round(clip.y + 110), button: 'left' });
  await wait(80);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(clip.x + 180), y: Math.round(clip.y + 110), button: 'left', clickCount: 1 });
  await wait(120);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list.length, 1, 'Escape cancelled the drag');
  assert.equal(snap.mode, true, 'cancelling a drag keeps annotation mode');
  assert.equal(await shadow(`getComputedStyle(s.querySelector('.marquee')).display`), 'none');

  // Escape inside the note box blurs it without leaving the mode; a second
  // Escape (focus outside the box) leaves annotation mode.
  await shadow(`(() => { const ta = s.querySelector('.note'); ta.focus(); return document.activeElement === document.querySelector('[data-cocode-annot]'); })()`);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await wait(120);
  assert.equal(await js('window.__cocodeAnnot.mode()'), true, 'Escape in the note box keeps annotation mode');
  await js(`document.querySelector('[data-cocode-annot]').shadowRoot.querySelector('.note').blur(); document.body.focus(); true`);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await wait(180);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.mode, false, 'Escape leaves annotation mode');

  const before = snap.list.length;
  await drag(clip.x + 300, clip.y + 80, clip.x + 420, clip.y + 160);
  snap = await js('window.__cocodeAnnot.snapshot()');
  assert.equal(snap.list.length, before, 'dragging after leaving the mode creates nothing');

  console.log('ok: annotation mode highlights, selects elements, drags regions, restores metadata and exits with Escape');
  win.destroy();
  clearTimeout(deadline);
  app.quit();
}).catch((err) => {
  console.error(err);
  clearTimeout(deadline);
  app.exit(1);
});

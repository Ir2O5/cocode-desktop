'use strict';

/*
 * Box annotations: a preview rectangle becomes its own item on the composer
 * strip, carries a padded crop, and never merges into the typed message or a
 * quoted passage. The Electron test (file-preview.electron.cjs) proves the
 * geometry and drag/resize behaviour; this one keeps the wiring from being
 * dropped in a refactor.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const APP = read('src/renderer/app.js');
const PREVIEW = read('src/renderer/features/file-preview.js');
const DRAFTS = read('src/renderer/features/drafts.js');
const HTML = read('src/renderer/index.html');
const CSS = read('src/renderer/style.css');
const WEB = read('src/renderer/features/web-annot.js');
const PANEL = read('src/renderer/panel.js');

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

test('the composer has its own annotation strip, separate from quotes', () => {
  assert.ok(HTML.includes('id="annotation-drafts"'));
  assert.ok(HTML.indexOf('id="quote-drafts"') < HTML.indexOf('id="annotation-drafts"'));
  assert.ok(CSS.includes('.annotation-draft'));
  assert.ok(CSS.includes('.annotation-draft-x'));
});

test('box annotations live in their own state and render as "批注：…"', () => {
  assert.ok(APP.includes('annotations: [],'));
  assert.ok(APP.includes('function renderAnnotations()'));
  assert.ok(APP.includes("tr('批注：{0}', [a.note])"));
  assert.ok(APP.includes('function removeAnnotation(id)'));
  assert.ok(APP.includes('function syncAnnotations()'));
});

test('the model gets a padded crop plus the note, never the typed message', () => {
  assert.ok(APP.includes('function buildInput(text, extraImages = [])'));
  assert.ok(APP.includes('for (const p of extraImages) if (p) input.push({ type: \'localImage\', path: p });'));
  assert.ok(APP.includes('function formatAnnotations(list)'));
  assert.ok(APP.includes("tr('截图：第 {0} 张图片（框选区域四周各多留 {1}px，便于定位）'"));
  assert.ok(APP.includes('const annotationImages = annotationsToSend.map((a) => a.imagePath).filter(Boolean);'));
  assert.ok(APP.includes('buildInput(messageText, annotationImages)'));
  assert.ok(APP.includes('const messageText = [quotedText, annotationText].filter(Boolean).join'));
});

test('sending clears the annotations and a failed send puts them back', () => {
  assert.ok(APP.includes('S.annotations = [];'));
  assert.ok(APP.includes('S.annotations = annotationsToSend;'));
  assert.ok(APP.includes("toast(tr('批注截图还在准备，请稍等一下再发送'))"));
});

test('the preview draws one persistent box and bubble per annotation', () => {
  assert.ok(PREVIEW.includes('function createBox(s, rect, opts = {})'));
  assert.ok(PREVIEW.includes("h('div.fp-annot-box')"));
  assert.ok(PREVIEW.includes("h('div.fp-annot-bubble')"));
  assert.ok(PREVIEW.includes("tr('批注 {0}'"));
  assert.ok(PREVIEW.includes('function restoreItems(s)'));
  assert.ok(PREVIEW.includes('function removeAnnotation(id)'));
  assert.ok(PREVIEW.includes('function clearAnnotations()'));
});

test('boxes can be moved and resized, and the bubble follows', () => {
  assert.ok(PREVIEW.includes("startDrag(s, item, 'move', '', e)"));
  assert.ok(PREVIEW.includes("startDrag(s, item, 'resize', pos, e)"));
  assert.ok(PREVIEW.includes('function positionBubble(item)'));
  assert.ok(PREVIEW.includes('positionBubble(item)'));
  assert.ok(CSS.includes('.fp-handle.nw') && CSS.includes('.fp-handle.se'));
});

test('web boxes are draggable, resizable, scroll with their element and stay editable', () => {
  assert.ok(WEB.includes("placeholder: tr('在这里添加批注')") && WEB.includes('ta.placeholder = labels.placeholder'));
  assert.ok(WEB.includes('function startDrag('));
  assert.ok(WEB.includes("startDrag(a, 'resize', e, pos)"));
  assert.ok(WEB.includes('a.anchor = el'));
  assert.ok(WEB.includes('nextChange'));
  assert.ok(WEB.includes('restore(list)'));
  assert.ok(WEB.includes('captureMode'));
  assert.ok(PANEL.includes('window.__cocodeAnnot.nextChange'));
  assert.ok(PANEL.includes('window.__cocodeAnnot.restore'));
  assert.ok(PANEL.includes('function syncWebAnnotations('));
  assert.ok(PANEL.includes('function clearWebBox('));
  assert.ok(PANEL.includes('function removeWebBox('));
  assert.ok(PANEL.includes('function clearWebAnnotations()'));
  assert.ok(PANEL.includes('function removeWebAnnotation(id)'));
});

test('annotation mode is self-contained in the page and selects elements like Codex', () => {
  assert.ok(WEB.includes('function setMode(') && WEB.includes('setMode,'));
  assert.ok(WEB.includes('mode: () => annotMode'));
  assert.ok(WEB.includes('function pickElementAt('));
  assert.ok(WEB.includes('shadowRoot.elementFromPoint'));
  assert.ok(WEB.includes('DRAG_THRESHOLD = 4'));
  assert.ok(WEB.includes("kind: 'element'") && WEB.includes("kind: 'region'"));
  assert.ok(WEB.includes('function describeElement('));
  assert.ok(WEB.includes('element: a.element || null'));
  assert.ok(WEB.includes('modeHint: tr('));
  assert.ok(WEB.includes('.hover-box') && WEB.includes('#0069FB'));
  assert.ok(!WEB.includes('isMod'), 'Command/Ctrl is no longer the entry gate');
  assert.ok(!WEB.includes('metaKey'));
});

test('an annotation by itself is enough to send', () => {
  assert.ok(APP.includes("const ready = text || S.attachments.length || (S.quotes || []).length || (S.annotations || []).length;"));
  assert.ok(APP.includes('syncWebAnnotations,'));
  assert.ok(APP.includes('setAnnotationImage,'));
});

test('the web tip points at the toolbar button once on the first real page', () => {
  assert.ok(PANEL.includes("const WEB_TIP_KEY = 'cocode:web-annot-tip-seen:v3';"));
  assert.ok(PANEL.includes('function maybeWebTip('));
  assert.ok(PANEL.includes("if (!/^(https?|file):/i.test(tab.url)) return;"));
  assert.ok(PANEL.includes('点击浏览器工具栏的批注图标'));
  assert.ok(!PANEL.includes('按住 {0} 左键拖动'));
  assert.ok(PANEL.includes('localStorage.setItem(WEB_TIP_KEY'));
  assert.ok(PANEL.includes('maybeWebTip(pane, tab);'));
});

test('the browser toolbar annotation button toggles page mode and tracks Escape', () => {
  assert.ok(PANEL.includes('button.mini-btn.browser-annot'));
  assert.ok(PANEL.includes("title: tr('网页批注')"));
  assert.ok(PANEL.includes("'aria-pressed': 'false'"));
  assert.ok(PANEL.includes("tr('退出批注模式')"));
  assert.ok(PANEL.includes('function syncAnnotButton('));
  assert.ok(PANEL.includes('function applyAnnotMode('));
  assert.ok(PANEL.includes('view.executeJavaScript(`window.__cocodeAnnot.setMode(${JSON.stringify(next)})`, true)'));
  assert.ok(PANEL.includes("window.__cocodeAnnot.setMode(true)"));
  assert.ok(PANEL.includes('syncAnnotButton(tab)'));
});

test('element annotations keep their metadata through panel and app', () => {
  assert.ok(PANEL.includes("kind: e.kind || 'region'"));
  assert.ok(PANEL.includes('element: e.element || null'));
  assert.ok(PANEL.includes('Boolean(state && state.mode)'));
  assert.ok(APP.includes("targetKind: w.kind === 'element' ? 'element' : 'region'"));
  assert.ok(APP.includes('element: w.element || null'));
  assert.ok(APP.includes('function webElementInfo('));
  assert.ok(APP.includes("'tag', 'role', 'name', 'selector', 'path', 'text'"));
  assert.ok(APP.includes("tr('目标元素信息：{0}', [JSON.stringify(el)])"));
  assert.ok(!APP.includes('el.value'));
});

test('the file preview note box asks for a note without an example', () => {
  assert.ok(PREVIEW.includes("placeholder: tr('在这里添加批注')"));
  assert.ok(!PREVIEW.includes('把这段标题改成'));
});

test('the crop padding is limited to the preview stage', () => {
  assert.ok(PREVIEW.includes('Math.min(PAD, left - b.left, top - b.top, b.right - right, b.bottom - bottom)'));
  assert.ok(PREVIEW.includes('width: right - left, height: bottom - top'));
  assert.ok(PREVIEW.includes('pad: item.pad ?? PAD'));
  assert.ok(PREVIEW.includes('const PAD = 14;'));
});

test('annotations survive a draft, a thread switch and a reload', () => {
  assert.ok(DRAFTS.includes('DRAFT_MAX_ANNOTATIONS'));
  assert.ok(DRAFTS.includes('function draftAnnotations()'));
  assert.ok(DRAFTS.includes('drafts[key] = { text, files, quotes, annotations }'));
  assert.ok(DRAFTS.includes('S.annotations = savedAnnotations'));
});

test('the full-window preview keeps its header clear of Windows/Linux window controls', () => {
  assert.match(CSS, /body:not\(\.platform-darwin\) \.fp-bar \{ padding-right: var\(--caption-safe-right\); \}/);
  assert.match(CSS, /--caption-safe-right: max\(200px, calc\([^;]+env\(titlebar-area-width,/);
  assert.ok(CSS.includes('body.platform-darwin .fp-bar { padding-left: 92px; }'));
});

test('first open shows a platform-aware annotation tip, once', () => {
  assert.ok(PREVIEW.includes("const TIP_KEY = 'cocode:annotation-tip-seen:v2';"));
  assert.ok(PREVIEW.includes("api.platform === 'darwin' ? 'Command' : 'Ctrl'"));
  assert.ok(PREVIEW.includes('function maybeShowTip(s)'));
  assert.ok(PREVIEW.includes('function hideTip(s)'));
  assert.ok(CSS.includes('.fp-tip') && CSS.includes('@keyframes fp-tip-cursor'));
  assert.ok(read('src/renderer/i18n-en.js').includes('框选批注'));
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`\n${f.name}\n${f.err.stack}\n`);
  process.exit(1);
}

'use strict';

/*
 * PowerPoint layout extraction.
 *
 * The side panel used to list slide text only. A preview that keeps the layout
 * needs the shape tree: positions, text sizes and colours, fills, pictures and
 * tables. This test builds a real .pptx with pptxgenjs and checks the data the
 * renderers receive, so a parser regression shows up here instead of as a blank
 * slide in the app.
 *
 * Run: node test/pptx-layout.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-pptx-'));
process.env.CODEX_AGENT_HOME = HOME;

const outputs = require(path.join(ROOT, 'src/main/outputs.cjs'));
const PptxGenJS = require(path.join(ROOT, 'office-runtime/node_modules/pptxgenjs'));
const { layoutDeck } = require('./fixtures/pptx-layout.cjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function build() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-deck-'));
  const image = path.join(dir, 'dot.png');
  fs.writeFileSync(image, PNG);
  const file = path.join(dir, 'deck.pptx');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';

  let s = pptx.addSlide();
  s.background = { color: '1F3864' };
  s.addText('A & B 复盘', { x: 0.8, y: 1.2, w: 8, h: 1.2, fontSize: 40, bold: true, color: 'FFFFFF' });
  s.addShape(pptx.ShapeType.rect, { x: 0.85, y: 3.4, w: 2.2, h: 0.12, fill: { color: 'FFC000' } });

  s = pptx.addSlide();
  s.addText('结论', { x: 0.6, y: 0.4, w: 6, h: 0.8, fontSize: 30, bold: true, color: '1F3864' });
  s.addText([
    { text: '增长 18%\n', options: { fontSize: 20, bullet: true, color: '333333' } },
    { text: '客单价下降 6%\n', options: { fontSize: 20, bullet: true, color: '333333' } }
  ], { x: 0.9, y: 1.6, w: 7, h: 3, fontFace: 'Microsoft YaHei' });
  s.addShape(pptx.ShapeType.roundRect, { x: 9, y: 1.8, w: 2.6, h: 2.6, fill: { color: 'E2EFDA' }, line: { color: '70AD47', width: 1.5 } });

  s = pptx.addSlide();
  s.addText('区域拆分', { x: 0.6, y: 0.4, w: 8, h: 0.8, fontSize: 28, bold: true });
  s.addTable([
    [{ text: '区域', options: { bold: true } }, { text: '营收', options: { bold: true } }],
    ['华东', '1,260'],
    ['华南', '870']
  ], { x: 0.9, y: 1.6, w: 5, h: 2, fontSize: 14 });
  s.addImage({ path: image, x: 7.5, y: 1.6, w: 4, h: 2.5 });
  s.addNotes('华东仍是主力，华南来自新签高校。');

  await pptx.writeFile({ fileName: file });
  return { dir, file };
}

(async () => {
  const { dir, file } = await build();
  const res = await outputs.preview(file, [dir], path.join(ROOT, 'office-runtime'));

  assert.strictEqual(res.kind, 'slides');
  assert.strictEqual(res.layout, 'v2', 'the renderer needs the layout payload');
  assert.deepStrictEqual(res.size, { w: 12192000, h: 6858000 });
  assert.strictEqual(res.slides.length, 3);

  const [s1, s2, s3] = res.slides;
  assert.strictEqual(s1.bg.toUpperCase(), '#1F3864');
  const title = s1.items.find((it) => it.type === 'text' && it.paras.some((p) => p.runs.some((r) => r.text.includes('A & B'))));
  assert.ok(title, 'title text survives XML escaping');
  assert.strictEqual(title.paras[0].runs[0].size, 40);
  assert.strictEqual(title.paras[0].runs[0].bold, true);
  assert.ok(s1.items.some((it) => it.fill === '#FFC000'), 'a shape keeps its fill');

  const bullets = [];
  for (const item of s2.items) {
    if (item.type !== 'text') continue;
    for (const p of item.paras) if (p.bullet) bullets.push(p);
  }
  assert.strictEqual(bullets.length, 2, 'bullet paragraphs are marked');
  assert.strictEqual(bullets[0].bullet, '•');
  assert.ok(s2.items.some((it) => it.fill === '#E2EFDA' && it.stroke === '#70AD47'), 'outlined shape');

  const table = s3.items.find((it) => it.type === 'table');
  assert.ok(table, 'table frame is decoded');
  assert.strictEqual(table.rows.length, 3);
  assert.deepStrictEqual(table.rows[0].map((c) => c.text), ['区域', '营收']);
  const image = s3.items.find((it) => it.type === 'image');
  assert.ok(image && /^data:image\/png;base64,/.test(image.src), 'picture becomes a data URL');
  assert.ok(s3.notes.includes('华东'), 'speaker notes are kept');

  for (const slide of res.slides) {
    for (const item of slide.items) {
      for (const key of ['x', 'y', 'w', 'h']) {
        assert.ok(item.box[key] >= -0.2 && item.box[key] <= 1.4, `${key} out of range: ${item.box[key]}`);
      }
    }
  }

  const layout = await outputs.preview(await layoutDeck(dir), [dir], path.join(ROOT, 'office-runtime'));
  assert.deepStrictEqual(layout.size, { w: 9144000, h: 6858000 });
  const [text, grouped, rotated] = layout.slides[0].items;
  assert.equal(text.textBox.anchor, 'b');
  assert.deepStrictEqual(text.textBox.insets, [21, 15, 18, 12].map((pt) => pt * 12700));
  assert.deepStrictEqual(grouped.box, { x: 0.4, y: 3.5 / 7.5, w: 0.1, h: 0.5 / 7.5 });
  assert.deepStrictEqual(grouped.transform, [-2, 0, 0, 1]);
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≉ ${expected}`);
  near(rotated.box.x, 0.85);
  near(rotated.box.y, 0.5 / 7.5);
  rotated.transform.forEach((v, i) => near(v, [0, 1, -1, 0][i]));

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log('pptx-layout: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

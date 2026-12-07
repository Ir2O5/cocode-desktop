'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PptxGenJS = require('../../office-runtime/node_modules/pptxgenjs');
const JSZip = require('../../office-runtime/node_modules/jszip');

async function layoutDeck(dir) {
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: 'PREVIEW', width: 10, height: 7.5 });
  pptx.layout = 'PREVIEW';
  const slide = pptx.addSlide();
  slide.addText('Wide text stays on the same lines\nSecond line', {
    x: 0.5, y: 0.5, w: 3.5, h: 2, fontSize: 12, fontFace: 'Microsoft YaHei',
    fill: { color: 'DCE6F1' }, margin: [12, 15, 18, 21], valign: 'bottom'
  });
  slide.addShape(pptx.ShapeType.rect, { x: 2.5, y: 2.5, w: 1, h: 0.5, fill: { color: '4472C4' } });
  slide.addShape(pptx.ShapeType.rect, { x: 7, y: 1, w: 2, h: 1, rotate: 90, fill: { color: 'FFC000' } });

  const zipped = await JSZip.loadAsync(await pptx.write({ outputType: 'nodebuffer' }));
  const name = 'ppt/slides/slide1.xml';
  const xml = await zipped.file(name).async('string');
  const emu = (n) => Math.round(n * 914400);
  const group = (id, x, y, w, h, childX, childY, childW, childH, inner, flags = '') =>
    `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="Group ${id}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>`
    + `<p:grpSpPr><a:xfrm ${flags}><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/>`
    + `<a:chOff x="${emu(childX)}" y="${emu(childY)}"/><a:chExt cx="${emu(childW)}" cy="${emu(childH)}"/></a:xfrm></p:grpSpPr>${inner}</p:grpSp>`;
  const shapes = [...xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)];
  const nested = group(91, 2, 2, 2, 2, 2, 2, 2, 2, shapes[1][0], 'flipH="1"');
  zipped.file(name, xml.replace(shapes[1][0], group(90, 1, 3, 6, 3, 2, 2, 3, 3, nested)));
  const file = path.join(dir, 'layout.pptx');
  fs.writeFileSync(file, await zipped.generateAsync({ type: 'nodebuffer' }));
  return file;
}

module.exports = { layoutDeck };

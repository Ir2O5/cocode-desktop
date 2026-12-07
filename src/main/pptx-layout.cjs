'use strict';

/*
 * Turn a .pptx into something the preview can draw.
 *
 * The old preview listed the text of each slide, which loses the layout the
 * user is actually looking at: position, size, colour, images, tables. This
 * module reads the OOXML shape tree and returns normalised boxes (0..1 of the
 * slide), text runs and image data URLs, so the renderer can rebuild the slide
 * with absolutely positioned elements.
 *
 * Only what a static preview needs is decoded: solid fills, text, pictures and
 * tables. Effects, charts and animations are skipped; the renderer draws a
 * placeholder for a chart frame so the slide's shape is still recognisable.
 */

const MAX_SLIDES = 120;
const MAX_ITEMS = 300;
const MAX_TEXT = 20000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_TOTAL = 24 * 1024 * 1024;
const IDENTITY = { x: 0, y: 0, linear: [1, 0, 0, 1] };

const XML_NS_DECL = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

const PRESET_COLORS = {
  black: '#000000', white: '#FFFFFF', red: '#FF0000', green: '#00B050', blue: '#0070C0',
  yellow: '#FFFF00', orange: '#FFC000', gray: '#808080', grey: '#808080', darkGray: '#404040'
};

function parseXml(xml, lib) {
  const { DOMParser } = lib('@xmldom/xmldom');
  if (!xml) return null;
  const doc = new DOMParser({ errorHandler: { warning: () => {}, error: () => {}, fatalError: () => {} } })
    .parseFromString(xml, 'text/xml');
  if (!doc || doc.getElementsByTagName('parsererror').length) return null;
  return doc;
}

function kids(node, name) {
  const out = [];
  if (!node) return out;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 1 && (!name || c.nodeName === name)) out.push(c);
  }
  return out;
}

const kid = (node, name) => kids(node, name)[0] || null;
const attr = (node, name) => (node && node.getAttribute(name)) || '';
const textOf = (node) => (node && node.textContent ? node.textContent : '');

/** Resolve a relationship target such as `../media/image1.png` from `ppt/slides`. */
function resolvePart(baseDir, target) {
  const clean = String(target || '').replace(/\\/g, '/').split('#')[0];
  const parts = (baseDir + '/' + clean).split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function colorFrom(node, theme) {
  if (!node) return '';
  const solid = kid(node, 'a:solidFill');
  if (!solid) return '';
  const srgb = kid(solid, 'a:srgbClr');
  if (srgb) return `#${attr(srgb, 'val').replace(/[^0-9a-f]/gi, '').slice(0, 6)}`;
  const scheme = kid(solid, 'a:schemeClr');
  if (scheme) {
    const key = attr(scheme, 'val');
    return theme[key] || theme[key.replace(/^bg/, 'lt').replace(/^tx/, 'dk')] || '';
  }
  const preset = kid(solid, 'a:prstClr');
  if (preset) return PRESET_COLORS[attr(preset, 'val')] || '';
  return '';
}

function readRels(xml, lib) {
  const map = new Map();
  const doc = parseXml(xml, lib);
  if (!doc) return map;
  const rels = doc.getElementsByTagName('Relationship');
  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i];
    map.set(attr(rel, 'Id'), { target: attr(rel, 'Target'), type: attr(rel, 'Type') });
  }
  return map;
}

function readTheme(xml, lib) {
  const theme = {};
  const doc = parseXml(xml, lib);
  const scheme = doc && doc.getElementsByTagName('a:clrScheme')[0];
  if (!scheme) return theme;
  for (const slot of kids(scheme)) {
    const name = slot.nodeName.replace(/^a:/, '');
    const srgb = kid(slot, 'a:srgbClr');
    const sys = kid(slot, 'a:sysClr');
    theme[name] = srgb ? `#${attr(srgb, 'val')}` : sys ? `#${attr(sys, 'lastClr') || '000000'}` : '';
  }
  theme.tx1 = theme.dk1; theme.bg1 = theme.lt1;
  theme.tx2 = theme.dk2; theme.bg2 = theme.lt2;
  return theme;
}

function readRect(xfrm, offset = 'a:off', extent = 'a:ext') {
  const off = kid(xfrm, offset);
  const ext = kid(xfrm, extent);
  if (!off || !ext) return null;
  const x = Number(attr(off, 'x'));
  const y = Number(attr(off, 'y'));
  const w = Number(attr(ext, 'cx'));
  const h = Number(attr(ext, 'cy'));
  if (![x, y, w, h].every((v) => Number.isFinite(v)) || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

// Compose transforms in slide EMUs; only the translated origin and the
// untransformed extent are normalised when the items leave this module.
function compose(outer, inner) {
  const [a, b, c, d] = outer.linear;
  const [e, f, g, h] = inner.linear;
  return {
    x: outer.x + a * inner.x + c * inner.y,
    y: outer.y + b * inner.x + d * inner.y,
    linear: [a * e + c * f, b * e + d * f, a * g + c * h, b * g + d * h]
  };
}

function placement(box, xfrm) {
  const angle = (Number(attr(xfrm, 'rot')) || 0) * Math.PI / 10800000;
  const flipX = /^(1|true)$/.test(attr(xfrm, 'flipH')) ? -1 : 1;
  const flipY = /^(1|true)$/.test(attr(xfrm, 'flipV')) ? -1 : 1;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const [a, b, c, d] = [cos * flipX, sin * flipX, -sin * flipY, cos * flipY];
  const cx = box.w / 2;
  const cy = box.h / 2;
  return {
    x: box.x + (1 - a) * cx - c * cy,
    y: box.y - b * cx + (1 - d) * cy,
    linear: [a, b, c, d]
  };
}

function groupPlacement(xfrm) {
  const box = readRect(xfrm);
  const child = readRect(xfrm, 'a:chOff', 'a:chExt');
  if (!box || !child) return IDENTITY;
  const sx = box.w / child.w;
  const sy = box.h / child.h;
  return compose(placement(box, xfrm), { x: -child.x * sx, y: -child.y * sy, linear: [sx, 0, 0, sy] });
}

function boxOf(sp, size, inherited) {
  const spPr = kid(sp, 'p:spPr');
  const own = readRect(kid(spPr, 'a:xfrm'));
  if (own) return own;
  const nv = kid(sp, 'p:nvSpPr');
  const ph = nv && kid(kid(nv, 'p:nvPr'), 'p:ph');
  if (ph && inherited) {
    const type = attr(ph, 'type') || 'body';
    const idx = attr(ph, 'idx') || '0';
    const hit = inherited.get(`${type}:${idx}`) || inherited.get(`${type}:0`) || inherited.get(`body:${idx}`);
    if (hit) return hit;
  }
  // No inherited geometry: fall back to the familiar title/body areas.
  const isTitle = ph && ['title', 'ctrTitle', 'subTitle'].includes(attr(ph, 'type'));
  return isTitle
    ? { x: 0, y: 0, w: size.w, h: Math.round(size.h * 0.22) }
    : { x: Math.round(size.w * 0.06), y: Math.round(size.h * 0.28), w: Math.round(size.w * 0.88), h: Math.round(size.h * 0.6) };
}

function readRun(run, theme, defaults) {
  const rPr = kid(run, 'a:rPr');
  const t = kid(run, 'a:t');
  if (!t) return null;
  return {
    text: textOf(t).slice(0, 4000),
    size: Number(attr(rPr, 'sz') || attr(defaults, 'sz')) / 100 || 0,
    bold: attr(rPr, 'b') === '1',
    italic: attr(rPr, 'i') === '1',
    color: colorFrom(rPr, theme) || ''
  };
}

function readTextBody(txBody, theme) {
  const paras = [];
  if (!txBody) return paras;
  for (const p of kids(txBody, 'a:p')) {
    const pPr = kid(p, 'a:pPr');
    const defaults = kid(pPr, 'a:defRPr');
    const runs = [];
    for (const node of kids(p)) {
      if (node.nodeName === 'a:r' || node.nodeName === 'a:fld') {
        const run = readRun(node, theme, defaults);
        if (run) runs.push(run);
      } else if (node.nodeName === 'a:br') {
        runs.push({ text: '\n' });
      }
    }
    // pptxgenjs ends a bullet run with a newline that PowerPoint treats as
    // paragraph padding; keeping it would add a blank line under every item.
    if (runs.length) {
      const last = runs[runs.length - 1];
      if (last.text && last.text.endsWith('\n')) last.text = last.text.replace(/\n+$/, '');
    }
    const bu = kid(pPr, 'a:buChar');
    paras.push({
      align: attr(pPr, 'algn') || 'l',
      runs,
      bullet: bu ? attr(bu, 'char') || '•' : '',
      marL: Number(attr(pPr, 'marL') || 0),
      marR: Number(attr(pPr, 'marR') || 0),
      indent: Number(attr(pPr, 'indent') || 0),
      size: Number(attr(defaults, 'sz')) / 100 || 0
    });
  }
  // Trailing empty paragraphs are common and only add dead space.
  while (paras.length && !paras[paras.length - 1].runs.length) paras.pop();
  return paras;
}

function readTextBox(txBody) {
  const props = kid(txBody, 'a:bodyPr');
  const inset = (name, fallback) => Number(attr(props, name) || fallback);
  return {
    anchor: attr(props, 'anchor') || 't',
    insets: [inset('tIns', 45720), inset('rIns', 91440), inset('bIns', 45720), inset('lIns', 91440)],
    wrap: attr(props, 'wrap') !== 'none'
  };
}

function readShape(sp, size, theme, inherited) {
  const box = boxOf(sp, size, inherited);
  const spPr = kid(sp, 'p:spPr');
  const txBody = kid(sp, 'p:txBody');
  const paras = readTextBody(txBody, theme);
  const hasText = paras.some((p) => p.runs.some((r) => String(r.text || '').trim()));
  const fill = colorFrom(spPr, theme);
  const line = kid(spPr, 'a:ln');
  const stroke = line ? colorFrom(line, theme) : '';
  const geom = attr(kid(spPr, 'a:prstGeom'), 'prst') || '';
  if (!hasText && !fill && !stroke) return null;
  return {
    type: 'text',
    box,
    paras,
    ...(paras.length ? { textBox: readTextBox(txBody) } : {}),
    fill: fill || '',
    stroke: stroke || '',
    shape: geom === 'ellipse' ? 'ellipse' : geom === 'roundRect' ? 'roundRect' : 'rect'
  };
}

function readTable(frame, size, theme) {
  const box = readRect(kid(frame, 'p:xfrm')) || boxOf(frame, size, null);
  const tbl = frame.getElementsByTagName('a:tbl')[0];
  if (!tbl) return null;
  const rows = [];
  for (const tr of kids(tbl, 'a:tr').slice(0, 40)) {
    const cells = [];
    for (const tc of kids(tr, 'a:tc').slice(0, 12)) {
      const paras = readTextBody(kid(tc, 'a:txBody'), theme);
      cells.push({
        text: paras.map((p) => p.runs.map((r) => r.text).join('')).join('\n').slice(0, 2000),
        fill: colorFrom(kid(tc, 'a:tcPr'), theme) || ''
      });
    }
    rows.push(cells);
  }
  return { type: 'table', box, rows };
}

/**
 * Read one slide. `media` caches image data URLs across slides; `budget` is the
 * remaining image bytes so a deck full of photos cannot exhaust memory.
 */
async function readSlide({ zip, lib, name, size, theme, layoutBoxes, masterBoxes, notes, media, budget }) {
  const xml = await zip.file(name).async('string');
  const doc = parseXml(xml, lib);
  if (!doc) return { items: [], notes };
  const relsName = name.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels');
  const relsXml = zip.file(relsName) ? await zip.file(relsName).async('string') : '';
  const rels = readRels(relsXml, lib);
  const inherited = new Map([...(masterBoxes || []), ...(layoutBoxes || [])]);

  const cSld = doc.getElementsByTagName('p:cSld')[0];
  const bgPr = cSld && cSld.getElementsByTagName('p:bg')[0];
  const bg = bgPr ? colorFrom(bgPr.getElementsByTagName('p:bgPr')[0], theme) : '';

  const items = [];
  const tree = cSld && cSld.getElementsByTagName('p:spTree')[0];
  const walk = async (node, parent) => {
    const add = (item, xfrm) => {
      const { w, h } = item.box;
      const { x, y, linear } = compose(parent, placement(item.box, xfrm));
      if (![x, y, ...linear].every(Number.isFinite)) return;
      item.box = { x: x / size.w, y: y / size.h, w: w / size.w, h: h / size.h };
      if (linear.some((v, i) => v !== IDENTITY.linear[i])) item.transform = linear;
      items.push(item);
    };
    for (const child of kids(node)) {
      if (items.length >= MAX_ITEMS) return;
      if (child.nodeName === 'p:sp') {
        const shape = readShape(child, size, theme, inherited);
        if (shape) add(shape, kid(kid(child, 'p:spPr'), 'a:xfrm'));
      } else if (child.nodeName === 'p:pic') {
        const xfrm = kid(kid(child, 'p:spPr'), 'a:xfrm');
        const box = readRect(xfrm);
        const blip = child.getElementsByTagName('a:blip')[0];
        const rid = blip && blip.getAttribute('r:embed');
        const rel = rid && rels.get(rid);
        if (!box || !rel) continue;
        const part = resolvePart('ppt/slides', rel.target);
        let dataUrl = media.get(part);
        if (dataUrl === undefined) {
          const entry = zip.file(part);
          if (!entry) { dataUrl = ''; } else {
            const bytes = await entry.async('base64');
            const raw = Math.floor(bytes.length * 0.75);
            if (raw > MAX_IMAGE_BYTES || raw > budget.left) {
              dataUrl = '';
            } else {
              const ext = (part.split('.').pop() || 'png').toLowerCase();
              const mime = ext === 'jpg' ? 'image/jpeg' : ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
              dataUrl = `data:${mime};base64,${bytes}`;
              budget.left -= raw;
            }
          }
          media.set(part, dataUrl);
        }
        if (dataUrl) add({ type: 'image', box, src: dataUrl }, xfrm);
      } else if (child.nodeName === 'p:graphicFrame') {
        const xfrm = kid(child, 'p:xfrm');
        const table = readTable(child, size, theme);
        if (table) add(table, xfrm);
        else {
          const box = readRect(xfrm);
          if (box) add({ type: 'frame', box, label: 'chart' }, xfrm);
        }
      } else if (child.nodeName === 'p:grpSp') {
        const groupXfrm = kid(kid(child, 'p:grpSpPr'), 'a:xfrm');
        await walk(child, compose(parent, groupPlacement(groupXfrm)));
      }
    }
  };
  await walk(tree, IDENTITY);

  for (const item of items) {
    if (item.type === 'text') {
      item.paras = item.paras.map((p) => ({
        ...p,
        runs: p.runs.map((r) => ({ ...r, text: String(r.text || '').slice(0, 2000) }))
      }));
    }
  }
  return { items, bg, notes };
}

function placeholderBoxes(xml, lib) {
  const map = new Map();
  const doc = parseXml(xml, lib);
  if (!doc) return map;
  const shapes = doc.getElementsByTagName('p:sp');
  for (let i = 0; i < shapes.length; i++) {
    const sp = shapes[i];
    const nv = kid(sp, 'p:nvSpPr');
    const ph = nv && kid(kid(nv, 'p:nvPr'), 'p:ph');
    if (!ph) continue;
    const xfrm = readRect(kid(kid(sp, 'p:spPr'), 'a:xfrm'));
    if (!xfrm) continue;
    const type = attr(ph, 'type') || 'body';
    const idx = attr(ph, 'idx') || '0';
    if (!map.has(`${type}:${idx}`)) map.set(`${type}:${idx}`, xfrm);
    if (!map.has(`${type}:*`)) map.set(`${type}:*`, xfrm);
  }
  return map;
}

async function readLayout({ zip, lib, notesFor, page }) {
  const presXml = zip.file('ppt/presentation.xml') ? await zip.file('ppt/presentation.xml').async('string') : '';
  const pres = parseXml(presXml, lib);
  const sldSz = pres && pres.getElementsByTagName('p:sldSz')[0];
  const size = {
    w: Number(attr(sldSz, 'cx')) || 12192000,
    h: Number(attr(sldSz, 'cy')) || 6858000
  };
  const themeXml = zip.file('ppt/theme/theme1.xml') ? await zip.file('ppt/theme/theme1.xml').async('string') : '';
  const theme = readTheme(themeXml, lib);

  const byNumber = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
  const presRels = zip.file('ppt/_rels/presentation.xml.rels');
  const rels = readRels(presRels ? await presRels.async('string') : '', lib);
  const published = Array.from(pres?.getElementsByTagName('p:sldId') || [], (entry) => rels.get(attr(entry, 'r:id')))
    .filter((rel) => /\/slide$/.test(rel?.type || ''))
    .map((rel) => resolvePart('ppt', rel.target)).filter((part) => byNumber.includes(part));
  const all = published.length ? published : byNumber;
  const names = page ? all.slice(page - 1, page) : all.slice(0, MAX_SLIDES);

  const media = new Map();
  const budget = { left: MAX_IMAGE_TOTAL };
  const slides = [];
  for (const name of names) {
    const n = Number(name.match(/(\d+)\.xml$/)[1]);
    const relsName = `ppt/slides/_rels/slide${n}.xml.rels`;
    const relsXml = zip.file(relsName) ? await zip.file(relsName).async('string') : '';
    const rels = readRels(relsXml, lib);
    let layoutBoxes = null;
    let masterBoxes = null;
    const layoutRel = [...rels.values()].find((r) => /slideLayout$/.test(r.type));
    if (layoutRel) {
      const layoutPath = resolvePart('ppt/slides', layoutRel.target);
      if (zip.file(layoutPath)) layoutBoxes = placeholderBoxes(await zip.file(layoutPath).async('string'), lib);
      const layoutRelsPath = layoutPath.replace(/([^/]+)$/, '_rels/$1.rels');
      if (zip.file(layoutRelsPath)) {
        const layoutRels = readRels(await zip.file(layoutRelsPath).async('string'), lib);
        const masterRel = [...layoutRels.values()].find((r) => /slideMaster$/.test(r.type));
        if (masterRel) {
          const masterPath = resolvePart(layoutPath.replace(/[^/]+$/, ''), masterRel.target);
          if (zip.file(masterPath)) masterBoxes = placeholderBoxes(await zip.file(masterPath).async('string'), lib);
        }
      }
    }
    const notes = notesFor ? await notesFor(n) : '';
    const data = await readSlide({ zip, lib, name, size, theme, layoutBoxes, masterBoxes, notes, media, budget });
    const flat = data.items
      .filter((it) => it.type === 'text')
      .flatMap((it) => it.paras.map((p) => p.runs.map((r) => r.text).join('')).map((s) => s.trim()))
      .filter(Boolean);
    slides.push({
      title: flat[0] || '',
      lines: flat.slice(1),
      notes: data.notes || '',
      bg: data.bg || '',
      items: data.items
    });
  }
  return { layout: 'v2', size, slides, theme, total: all.length };
}

module.exports = { readLayout, parseXml, resolvePart, readTheme, MAX_SLIDES };

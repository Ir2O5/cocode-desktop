'use strict';

const { elements, parseXml } = require('./ooxml-parts.cjs');
const DRAWING = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'
]);
const PRESENTATION = new Set([
  'http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://purl.oclc.org/ooxml/presentationml/main'
]);
const MATH = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/math',
  'http://purl.oclc.org/ooxml/officeDocument/math'
]);
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const NARY_COMMAND = new Map([
  ['∫', '\\int'], ['∬', '\\iint'], ['∭', '\\iiint'], ['∮', '\\oint'], ['∑', '\\sum'], ['∏', '\\prod']
]);

function mathChild(node, name) {
  return [...elements(node)].find((child) => MATH.has(child.namespaceURI) && child.localName === name);
}

const mathValue = (node) => node?.getAttributeNodeNS(node.namespaceURI, 'val')?.value;
const isOn = (node) => !!node && !['0', 'off', 'false'].includes(mathValue(node));
const mathLiteral = (text) => text.replace(/[\\{}_$^%#&~]/g, (ch) => ({
  '\\': '\\backslash{}', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}'
}[ch] || `\\${ch}`));

// Return null rather than flattening an unknown two-dimensional layout into
// misleading adjacent symbols, e.g. by concatenating the cells of a matrix.
function mathText(node, depth = 0) {
  if (!node || depth > 64 || !MATH.has(node.namespaceURI)) return null;
  const nested = (child) => mathText(child, depth + 1);
  const read = (name) => nested(mathChild(node, name));
  const render = (names, fn) => {
    const args = names.map(read);
    return args.some((arg) => arg === null) ? null : fn(...args);
  };
  switch (node.localName) {
    case 't':
      return mathLiteral(node.textContent);
    case 'oMath': case 'r': case 'e': case 'num': case 'den': case 'sub': case 'sup': case 'deg':
    case 'fName': case 'lim': {
      const out = [];
      for (const child of elements(node)) {
        if (MATH.has(child.namespaceURI) && ['rPr', 'argPr', 'ctrlPr'].includes(child.localName)) continue;
        if (DRAWING.has(child.namespaceURI) && child.localName === 'rPr') continue;
        const value = nested(child);
        if (value === null) return null;
        out.push(value);
      }
      return out.join('');
    }
    case 'f':
      if (mathValue(mathChild(mathChild(node, 'fPr'), 'type')) === 'noBar') return null;
      return render(['num', 'den'], (num, den) => `\\frac{${num}}{${den}}`);
    case 'sSub':
      return render(['e', 'sub'], (base, sub) => `{${base}}_{${sub}}`);
    case 'sSup':
      return render(['e', 'sup'], (base, sup) => `{${base}}^{${sup}}`);
    case 'sSubSup':
      return render(['e', 'sub', 'sup'], (base, sub, sup) => `{${base}}_{${sub}}^{${sup}}`);
    case 'rad': {
      const hide = mathChild(mathChild(node, 'radPr'), 'degHide');
      const degree = isOn(hide) ? '' : read('deg');
      const expr = read('e');
      return degree === null || expr === null ? null : `\\sqrt${degree ? `[{${degree}}]` : ''}{${expr}}`;
    }
    case 'nary': {
      const props = mathChild(node, 'naryPr');
      const chr = mathChild(props, 'chr');
      const symbol = chr ? mathValue(chr) || '' : '∫';
      const sub = isOn(mathChild(props, 'subHide')) ? '' : read('sub');
      const sup = isOn(mathChild(props, 'supHide')) ? '' : read('sup');
      const expr = read('e');
      if ([sub, sup, expr].includes(null)) return null;
      const op = NARY_COMMAND.get(symbol) || mathLiteral(symbol);
      return `{${op}}${sub ? `_{${sub}}` : ''}${sup ? `^{${sup}}` : ''}{${expr}}`;
    }
    case 'limLow':
      return render(['e', 'lim'], (base, limit) => `\\underset{${limit}}{${base}}`);
    case 'limUpp':
      return render(['e', 'lim'], (base, limit) => `\\overset{${limit}}{${base}}`);
    case 'func':
      return render(['fName', 'e'], (name, expr) => `${name}(${expr})`);
    case 'd': {
      const props = mathChild(node, 'dPr');
      const chr = (name, fallback) => {
        const child = mathChild(props, name);
        return mathLiteral(child ? mathValue(child) || '' : fallback);
      };
      const args = [...elements(node)].filter((child) => MATH.has(child.namespaceURI) && child.localName === 'e').map(nested);
      if (!args.length || args.includes(null)) return null;
      return chr('begChr', '(') + args.join(chr('sepChr', '|')) + chr('endChr', ')');
    }
    default:
      return null;
  }
}

function hasMath(node) {
  return [...MATH].some((ns) => node.getElementsByTagNameNS(ns, 'oMath').length);
}

function formatMath(node, original = '原幻灯片') {
  const formula = mathText(node);
  return formula?.trim() ? `\\(${formula}\\)` : `[公式未完整提取，请核对${original}]`;
}

function readSlideText(xml, { notes = false } = {}) {
  const doc = parseXml(xml);
  const lines = [];
  let hasVisuals = false;

  function walk(node, paragraph, depth = 0) {
    if (!node || depth > 128) return;
    const { namespaceURI: ns, localName: name } = node;
    if (notes && PRESENTATION.has(ns) && name === 'sp') {
      const ph = node.getElementsByTagNameNS(ns, 'ph')[0];
      if (ph && ['sldNum', 'sldImg', 'hdr', 'ftr', 'dt'].includes(ph.getAttribute('type'))) return;
    }
    if (ns === MC && name === 'AlternateContent') {
      const branches = [...elements(node)].filter((child) => child.namespaceURI === MC);
      const choices = branches.filter((branch) => branch.localName === 'Choice');
      const branch = choices.find(hasMath) || branches.find((item) => item.localName === 'Fallback') || choices[0];
      walk(branch, paragraph, depth + 1);
    } else if (MATH.has(ns) && name === 'oMath') {
      (paragraph || lines).push(formatMath(node));
    } else if (DRAWING.has(ns) && name === 't' && paragraph) {
      paragraph.push(node.textContent);
    } else if (DRAWING.has(ns) && name === 'br' && paragraph) {
      paragraph.push('\n');
    } else if (PRESENTATION.has(ns) && (name === 'pic' || name === 'oleObj')) {
      hasVisuals = true;
    } else if (DRAWING.has(ns) && name === 'p') {
      const parts = [];
      for (const child of elements(node)) walk(child, parts, depth + 1);
      const line = parts.join('');
      if (line.trim()) lines.push(line);
    } else {
      for (const child of elements(node)) walk(child, paragraph, depth + 1);
    }
  }

  walk(doc.documentElement, null);
  return { lines, hasVisuals };
}

module.exports = { readSlideText, formatMath, MATH, PRESENTATION };

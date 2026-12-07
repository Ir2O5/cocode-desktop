'use strict';

const { elements, relationships, xmlPart } = require('./ooxml-parts.cjs');
const { MATH, formatMath } = require('./pptx-text.cjs');

const WORD = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main'
]);
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const isWord = (node) => WORD.has(node.namespaceURI);
const wordId = (node) => node.getAttributeNS(node.namespaceURI, 'id');

async function readDocxText(zip) {
  const main = (await relationships(zip, '')).find((rel) => rel.type === 'officeDocument')?.name || 'word/document.xml';
  const doc = await xmlPart(zip, main);
  const body = [...elements(doc?.documentElement)].find((node) => isWord(node) && node.localName === 'body');
  if (!body) throw new Error('找不到 Word 正文；文件类型可能有误或文档已损坏');
  let hasVisuals = false;
  const refs = { footnote: new Set(), endnote: new Set() };
  function walk(node, depth = 0) {
    if (depth > 128) throw new Error('文档结构嵌套过深');
    const name = node.localName;
    const list = () => [...elements(node)].map((child) => walk(child, depth + 1));
    if (MATH.has(node.namespaceURI) && name === 'oMath') return formatMath(node, '原文档');
    if (node.namespaceURI === MC && name === 'AlternateContent') {
      const choices = [...elements(node)];
      const branch = choices.find((item) => item.localName === 'Choice') || choices.find((item) => item.localName === 'Fallback');
      return branch ? walk(branch, depth + 1) : '';
    }
    if (!isWord(node)) return list().join('');
    switch (name) {
      case 't': return node.textContent;
      case 'tab': return '\t';
      case 'br': case 'cr': return '\n';
      case 'noBreakHyphen': return '\u2011';
      case 'del': case 'moveFrom': case 'instrText': return '';
      case 'drawing': case 'pict': case 'object':
        hasVisuals = true;
        return list().join('');
      case 'footnoteReference': case 'endnoteReference': {
        const kind = name.replace('Reference', '');
        const id = wordId(node);
        if (!id) return '';
        refs[kind].add(id);
        return `[${kind === 'footnote' ? '脚注' : '尾注'} ${id}]`;
      }
      case 'p': return `${list().join('').trim()}\n\n`;
      case 'tr': {
        const cells = [...elements(node)].filter((child) => !isWord(child) || !['trPr', 'tblPrEx'].includes(child.localName));
        return `${cells.map((cell) => walk(cell, depth + 1).trim().replace(/\s*\n\s*/g, ' / ')).join('\t')}\n`;
      }
      case 'tbl': return `${list().join('')}\n`;
      default: return list().join('');
    }
  }
  const chunks = [walk(body).trim()];
  const related = await relationships(zip, main);
  const labels = { header: '页眉', footer: '页脚', footnotes: '脚注', endnotes: '尾注' };
  for (const name of new Set(related.filter((r) => Object.hasOwn(labels, r.type)).map((r) => r.name))) {
    const type = related.find((r) => r.name === name).type;
    const part = (await xmlPart(zip, name))?.documentElement;
    if (!part) continue;
    if (type === 'footnotes' || type === 'endnotes') {
      const kind = type.slice(0, -1);
      const notes = [...elements(part)].filter((node) => isWord(node) && node.localName === kind && refs[kind].has(wordId(node)));
      for (const note of notes) {
        const text = walk(note).trim();
        if (text) chunks.push(`[${labels[type]} ${wordId(note)}] ${text}`);
      }
    } else {
      const text = walk(part).trim();
      if (text) chunks.push(`[${labels[type]}] ${text}`);
    }
  }
  return { text: chunks.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n'), hasVisuals };
}

module.exports = { readDocxText };

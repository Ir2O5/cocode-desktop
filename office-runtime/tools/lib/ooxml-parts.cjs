'use strict';

const { posix } = require('node:path');
const { DOMParser } = require('@xmldom/xmldom');

function parseXml(xml) {
  let malformed = false;
  const error = () => { malformed = true; };
  const doc = new DOMParser({ errorHandler: { warning() {}, error, fatalError: error } })
    .parseFromString(xml, 'application/xml');
  if (malformed || !doc.documentElement || doc.doctype) throw new Error('文档内的 XML 不完整或损坏');
  return doc;
}

function* elements(node) {
  for (let child = node?.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) yield child;
  }
}

async function xmlPart(zip, part) {
  const file = zip.file(part);
  return file ? parseXml(await file.async('string')) : null;
}

async function relationships(zip, part) {
  const { dir, base } = posix.parse(part);
  const doc = await xmlPart(zip, posix.join(dir, '_rels', `${base}.rels`));
  return [...elements(doc?.documentElement)].flatMap((r) => {
    const target = r.getAttribute('Target');
    if (r.localName !== 'Relationship' || !target || r.getAttribute('TargetMode').toLowerCase() === 'external' ||
        /[\\?#]/.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target)) return [];
    let decoded;
    try { decoded = decodeURIComponent(target); } catch { return []; }
    const name = posix.resolve('/', dir, decoded).slice(1);
    return [{ id: r.getAttribute('Id'), type: r.getAttribute('Type').split('/').at(-1), name }];
  });
}

function relationshipId(element) {
  return element.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ||
    element.getAttributeNS('http://purl.oclc.org/ooxml/officeDocument/relationships', 'id');
}

module.exports = { parseXml, elements, xmlPart, relationships, relationshipId };

'use strict';

const fs = require('node:fs');
const { TextDecoder } = require('node:util');

const FORMATS = {
  pdf: ['.pdf'],
  word: ['.doc', '.docx', '.docm', '.dotx', '.dotm'],
  excel: ['.xls', '.xlsx', '.xlsm', '.xltx', '.xltm', '.csv', '.tsv'],
  ppt: ['.ppt', '.pptx', '.pptm', '.pps', '.ppsx', '.ppsm', '.pot', '.potx', '.potm']
};

const CFB_HEADER = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const BINARY_ROOTS = {
  word: ['worddocument'],
  excel: ['workbook', 'book'],
  ppt: ['powerpoint document']
};
const OOXML_PARTS = {
  word: 'word/document.xml',
  excel: 'xl/workbook.xml',
  ppt: 'ppt/presentation.xml'
};

function matchFamily(parts, expected, container) {
  const kinds = Object.entries(expected).filter(([, markers]) => [markers].flat().some((part) => parts.has(part)));
  return kinds.length === 1 ? { kind: kinds[0][0], container } : null;
}

async function sniffOffice(file, lib) {
  const head = Buffer.alloc(1024);
  const fd = fs.openSync(file, 'r');
  let length;
  try {
    length = fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head.subarray(0, length).toString('latin1').match(/^(?:\xef\xbb\xbf)?%PDF-\d\.\d[\r\n]/)) {
    return { kind: 'pdf', container: 'pdf' };
  }
  if (head.subarray(0, 8).equals(CFB_HEADER)) {
    const { FullPaths, FileIndex } = lib('cfb').read(fs.readFileSync(file), { type: 'buffer' });
    const root = FullPaths[0];
    const streams = new Set(FullPaths.flatMap((name, i) => {
      if (!name.startsWith(root) || FileIndex[i].type !== 2) return [];
      const entry = name.slice(root.length);
      // Embedded Office files inside an OLE storage are not the main document.
      return entry.includes('/') ? [] : [entry.toLowerCase()];
    }));
    if (streams.has('encryptedpackage') && streams.has('encryptioninfo')) return { container: 'encrypted' };
    return matchFamily(streams, BINARY_ROOTS, 'binary');
  }
  if (head.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'))) {
    const zip = await lib('jszip').loadAsync(fs.readFileSync(file));
    if (!zip.file('[Content_Types].xml')) return null;
    return matchFamily(new Set(Object.values(OOXML_PARTS).filter((part) => zip.file(part))), OOXML_PARTS, 'ooxml');
  }
  return null;
}

function decodeTable(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(bytes);
  if (bytes.includes(0)) throw new Error('表格文本包含空字节，请以 UTF-8 或带 BOM 的 UTF-16 保存');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (err) {
    if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) throw err;
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}

function tableInput(bytes, tabSeparated) {
  const text = decodeTable(bytes);
  const explicit = /^sep=([,;\t])(?:\r\n|\n|\r|$)/i.exec(text);
  if (explicit) return { text: text.slice(explicit[0].length), delimiter: explicit[1] };
  if (tabSeparated) return { text, delimiter: '\t' };
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === '\n' || ch === '\r') {
        if (Object.values(counts).some(Boolean)) break;
      } else if (Object.hasOwn(counts, ch)) counts[ch]++;
    }
  }
  const delimiter = Object.keys(counts).reduce((best, key) => counts[key] > counts[best] ? key : best, ',');
  return { text, delimiter };
}

module.exports = { FORMATS, tableInput, sniffOffice };

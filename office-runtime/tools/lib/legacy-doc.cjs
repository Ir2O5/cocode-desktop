'use strict';

const CFB = require('cfb');

const CP1252_EXTRA = {
  0x80: '\u20ac', 0x82: '\u201a', 0x83: '\u0192', 0x84: '\u201e', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02c6', 0x89: '\u2030', 0x8a: '\u0160',
  0x8b: '\u2039', 0x8c: '\u0152', 0x8e: '\u017d', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201c', 0x94: '\u201d', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02dc', 0x99: '\u2122', 0x9a: '\u0161', 0x9b: '\u203a', 0x9c: '\u0153',
  0x9e: '\u017e', 0x9f: '\u0178'
};

function decodeCp1252(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    out += (b >= 0x80 && b <= 0x9f && CP1252_EXTRA[b]) || String.fromCharCode(b);
  }
  return out;
}

function invalid(msg = 'Word 文档记录损坏，或不是受支持的 Word 97–2003 格式') {
  throw new Error(msg);
}

function stripFields(text) {
  let out = '';
  // Stack states: 'instr' (between 0x13 and 0x14) or 'result' (between 0x14 and 0x15)
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x13) {
      stack.push('instr');
    } else if (code === 0x14) {
      if (stack.length) stack[stack.length - 1] = 'result';
    } else if (code === 0x15) {
      if (stack.length) stack.pop();
    } else if (!stack.length || stack[stack.length - 1] === 'result') {
      out += text[i];
    }
  }
  return out;
}

function cleanWordText(raw) {
  const noFields = stripFields(raw);
  // Table row terminators appear as \x07\x07 (or \x07 at cell end followed by \x07 at row end).
  let text = noFields
    .replace(/\r\n?/g, '\n')
    .replace(/\x07\x07+/g, '\n')
    .replace(/\x07/g, '\t')
    .replace(/[\x0b\x0c]/g, '\n')
    .replace(/[\x00-\x08\x0e-\x1f\x7f]/g, '');
  text = text
    .split('\n')
    .map((line) => line.replace(/\t+$/g, '').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

function readPiecesFromClx(wordDoc, tableDoc, fcClx, lcbClx) {
  if (fcClx + lcbClx > tableDoc.length) invalid();
  const clx = tableDoc.subarray(fcClx, fcClx + lcbClx);
  let pos = 0;
  while (pos < clx.length && clx[pos] === 0x01) {
    if (pos + 3 > clx.length) invalid();
    const cb = clx.readUInt16LE(pos + 1);
    pos += 3 + cb;
  }
  if (pos >= clx.length || clx[pos] !== 0x02) invalid();
  if (pos + 5 > clx.length) invalid();
  const lcb = clx.readUInt32LE(pos + 1);
  pos += 5;
  if (pos + lcb > clx.length || lcb < 4 || (lcb - 4) % 12 !== 0) invalid();
  const plc = clx.subarray(pos, pos + lcb);
  const n = (lcb - 4) / 12;
  let full = '';
  for (let i = 0; i < n; i++) {
    const cpStart = plc.readUInt32LE(i * 4);
    const cpEnd = plc.readUInt32LE((i + 1) * 4);
    if (cpEnd < cpStart) invalid();
    const len = cpEnd - cpStart;
    const fcVal = plc.readUInt32LE((n + 1) * 4 + i * 8 + 2);
    const compressed = (fcVal & 0x40000000) !== 0;
    const fc = fcVal & 0x3fffffff;
    if (compressed) {
      const start = fc >>> 1;
      if (start + len > wordDoc.length) invalid();
      full += decodeCp1252(wordDoc.subarray(start, start + len));
    } else {
      if (fc + len * 2 > wordDoc.length) invalid();
      full += wordDoc.toString('utf16le', fc, fc + len * 2);
    }
  }
  return full;
}

function extractRtfText(rtf) {
  // Strip common RTF headers/destinations and decode \'hh escapes and \uN? unicode escapes.
  let out = '';
  let skipDepth = 0;
  let depth = 0;
  const skipGroups = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf', 'fldinst']);
  for (let i = 0; i < rtf.length; i++) {
    const ch = rtf[i];
    if (ch === '{') {
      depth++;
      const rest = rtf.slice(i + 1, i + 32);
      const m = rest.match(/^\\\*?\\([a-zA-Z]+)/);
      if (m && (skipGroups.has(m[1]) || rest.startsWith('\\*\\')) && !skipDepth) skipDepth = depth;
    } else if (ch === '}') {
      if (skipDepth === depth) skipDepth = 0;
      depth = Math.max(0, depth - 1);
    } else if (skipDepth) {
      continue;
    } else if (ch === '\\') {
      const next = rtf[i + 1];
      if (!next) break;
      if (next === '\\' || next === '{' || next === '}') {
        out += next;
        i++;
      } else if (next === '\r' || next === '\n') {
        out += '\n';
        i++;
      } else if (next === "'") {
        i += 3;
      } else {
        const m = rtf.slice(i + 1).match(/^([a-zA-Z]+)(-?\d+)? ?/);
        if (m) {
          const word = m[1];
          const num = m[2] !== undefined ? Number(m[2]) : null;
          i += m[0].length;
          if (word === 'par' || word === 'line') out += '\n';
          else if (word === 'tab') out += '\t';
          else if (word === 'u' && num !== null) {
            const code = num < 0 ? num + 65536 : num;
            out += String.fromCharCode(code);
            if (rtf[i + 1] === '?') i++;
          }
        }
      }
    } else if (ch !== '\r' && ch !== '\n') {
      out += ch;
    }
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function extractHtmlText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function readLegacyDoc(bytes) {
  if (bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') {
    const head = bytes.subarray(0, 512).toString('utf8').trimStart();
    if (/^\{\\rtf/i.test(head)) {
      const text = extractRtfText(bytes.toString('latin1'));
      if (text) return text;
    }
    if (/^<(?:!doctype|html|xml|\?xml|w:worddocument)/i.test(head)) {
      const text = extractHtmlText(bytes.toString('utf8'));
      if (text) return text;
    }
    invalid();
  }
  const file = CFB.read(bytes, { type: 'buffer' });
  const wordDoc = CFB.find(file, '/WordDocument')?.content;
  if (!wordDoc || wordDoc.length < 68) invalid();

  const wIdent = wordDoc.readUInt16LE(0);
  if (wIdent !== 0xa5ec && wIdent !== 0xa5dc) invalid();
  const flags = wordDoc.readUInt16LE(10);
  if (flags & 0x0100) throw new Error('这份 .doc 已加密，请先在本地解锁');
  const tableName = (flags & 0x0200) ? '/1Table' : '/0Table';
  const tableDoc = CFB.find(file, tableName)?.content;

  let pos = 32;
  if (pos + 2 > wordDoc.length) invalid();
  const csw = wordDoc.readUInt16LE(pos);
  pos += 2 + csw * 2;
  if (pos + 2 > wordDoc.length) invalid();
  const cslw = wordDoc.readUInt16LE(pos);
  const lwStart = pos + 2;
  pos = lwStart + cslw * 4;
  if (pos + 2 > wordDoc.length) invalid();
  const cbRgFcLcb = wordDoc.readUInt16LE(pos);
  const fcLcbStart = pos + 2;

  const readLw = (idx) => (idx < cslw && lwStart + (idx + 1) * 4 <= wordDoc.length
    ? wordDoc.readUInt32LE(lwStart + idx * 4)
    : 0);
  const ccpText = readLw(3);
  const ccpFtn = readLw(4);
  const ccpHdd = readLw(5);
  const ccpAtn = readLw(7);
  const ccpEdn = readLw(8);
  const ccpTxbx = readLw(9);
  const ccpHdrTxbx = readLw(10);

  let raw = '';
  if (cbRgFcLcb > 33 && fcLcbStart + 34 * 8 <= wordDoc.length && tableDoc) {
    const fcClx = wordDoc.readUInt32LE(fcLcbStart + 33 * 8);
    const lcbClx = wordDoc.readUInt32LE(fcLcbStart + 33 * 8 + 4);
    if (lcbClx > 0) raw = readPiecesFromClx(wordDoc, tableDoc, fcClx, lcbClx);
  }
  if (!raw) {
    const fcMin = wordDoc.readUInt32LE(24);
    const fcMac = wordDoc.readUInt32LE(28);
    if (fcMac > fcMin && fcMac <= wordDoc.length) {
      raw = decodeCp1252(wordDoc.subarray(fcMin, fcMac));
    }
  }
  if (!raw) invalid();

  const sections = [];
  if (ccpText > 0) {
    const main = cleanWordText(raw.slice(0, ccpText));
    if (main) sections.push(main);
    // Include textboxes / footnotes if present and non-empty.
    let cursor = ccpText;
    for (const len of [ccpFtn, ccpHdd, ccpAtn, ccpEdn, ccpTxbx, ccpHdrTxbx]) {
      if (len > 0 && cursor < raw.length) {
        const extra = cleanWordText(raw.slice(cursor, cursor + len));
        if (extra && (len === ccpTxbx || len === ccpFtn || len === ccpEdn)) sections.push(extra);
        cursor += len;
      }
    }
  } else {
    const whole = cleanWordText(raw);
    if (whole) sections.push(whole);
  }
  return sections.join('\n\n').trim();
}

module.exports = { readLegacyDoc };

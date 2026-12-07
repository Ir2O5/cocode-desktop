'use strict';

const CFB = require('cfb');

function invalid(msg = 'Excel 文档记录损坏，或不是受支持的 Excel 97–2003 格式') {
  throw new Error(msg);
}

const BIFF_ERRORS = {
  0x00: '#NULL!', 0x07: '#DIV/0!', 0x0f: '#VALUE!',
  0x17: '#REF!', 0x1d: '#NAME?', 0x24: '#NUM!', 0x2a: '#N/A'
};

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
const BUILTIN_TIME_FORMATS = new Set([18, 19, 20, 21, 45, 46, 47]);
const DAY_MS = 86400000;

function isDateFormatString(fmt) {
  if (!fmt) return false;
  // Strip quoted literals and bracketed colors/conditions.
  const cleaned = fmt.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '');
  return /[ymdhsa]/i.test(cleaned) && !/[#0?%]/.test(cleaned.replace(/\.0+/g, ''));
}

function excelSerialToIso(serial, date1904, formatId) {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return String(serial);
  const millis = Math.round(serial * DAY_MS);
  const days = Math.floor(millis / DAY_MS);
  const time = new Date(millis % DAY_MS).toISOString().slice(11, 23).replace(/\.000$/, '');
  if (formatId === 46) return `${Math.floor(millis / 3600000)}${time.slice(2)}`;
  if (BUILTIN_TIME_FORMATS.has(formatId)) return time;
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const adjustedDays = !date1904 && days > 60 ? days - 1 : days;
  const date = !date1904 && days === 60 ? '1900-02-29' : new Date(base + adjustedDays * DAY_MS).toISOString().slice(0, 10);
  return millis % DAY_MS ? `${date}T${time}` : date;
}

function decodeRk(rk) {
  const div100 = (rk & 1) !== 0;
  const isInt = (rk & 2) !== 0;
  let val;
  if (isInt) {
    val = rk >> 2;
  } else {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
    val = buf.readDoubleLE(0);
  }
  return div100 ? val / 100 : val;
}

function readShortUnicode(buf, offset) {
  if (offset + 2 > buf.length) invalid();
  const cch = buf[offset];
  const flags = buf[offset + 1];
  const high = (flags & 1) !== 0;
  const start = offset + 2;
  const byteLen = high ? cch * 2 : cch;
  if (start + byteLen > buf.length) invalid();
  return high ? buf.toString('utf16le', start, start + byteLen) : buf.toString('latin1', start, start + byteLen);
}

function readUnicode(buf, offset) {
  if (offset + 3 > buf.length) invalid();
  const cch = buf.readUInt16LE(offset);
  const flags = buf[offset + 2];
  let pos = offset + 3;
  const high = (flags & 1) !== 0;
  const ext = (flags & 4) !== 0;
  const rich = (flags & 8) !== 0;
  let runs = 0;
  let extSize = 0;
  if (rich) {
    if (pos + 2 > buf.length) invalid();
    runs = buf.readUInt16LE(pos);
    pos += 2;
  }
  if (ext) {
    if (pos + 4 > buf.length) invalid();
    extSize = buf.readUInt32LE(pos);
    pos += 4;
  }
  const byteLen = high ? cch * 2 : cch;
  if (pos + byteLen > buf.length) invalid();
  const text = high ? buf.toString('utf16le', pos, pos + byteLen) : buf.toString('latin1', pos, pos + byteLen);
  return { text, nextOffset: pos + byteLen + runs * 4 + extSize };
}

function readRecords(stream) {
  const records = [];
  let pos = 0;
  while (pos + 4 <= stream.length) {
    const type = stream.readUInt16LE(pos);
    const len = stream.readUInt16LE(pos + 2);
    const start = pos + 4;
    const end = start + len;
    if (end > stream.length) break;
    records.push({ offset: pos, type, data: stream.subarray(start, end) });
    pos = end;
  }
  return records;
}

function parseSst(records, startIdx) {
  const chunks = [records[startIdx].data];
  let idx = startIdx + 1;
  while (idx < records.length && records[idx].type === 0x003c) {
    chunks.push(records[idx].data);
    idx++;
  }
  let cIdx = 0;
  let cOff = 0;
  const readBytes = (n) => {
    const parts = [];
    let left = n;
    while (left > 0) {
      if (cIdx >= chunks.length) invalid();
      const avail = chunks[cIdx].length - cOff;
      if (avail <= 0) { cIdx++; cOff = 0; continue; }
      const take = Math.min(avail, left);
      parts.push(chunks[cIdx].subarray(cOff, cOff + take));
      cOff += take;
      left -= take;
    }
    return Buffer.concat(parts);
  };
  const readHeaderBytes = (n) => readBytes(n);
  const header = readHeaderBytes(8);
  const count = header.readUInt32LE(4);
  const sst = [];
  for (let i = 0; i < count; i++) {
    const head = readHeaderBytes(3);
    const cch = head.readUInt16LE(0);
    const flags = head[2];
    let high = (flags & 1) !== 0;
    const ext = (flags & 4) !== 0;
    const rich = (flags & 8) !== 0;
    const runs = rich ? readHeaderBytes(2).readUInt16LE(0) : 0;
    const extSize = ext ? readHeaderBytes(4).readUInt32LE(0) : 0;
    let remaining = cch;
    let str = '';
    while (remaining > 0) {
      if (cOff >= chunks[cIdx].length) {
        cIdx++;
        cOff = 0;
        if (cIdx >= chunks.length) invalid();
        // Crossing into a CONTINUE record starts with a 1-byte compression flag.
        high = (chunks[cIdx][cOff++] & 1) !== 0;
      }
      const avail = chunks[cIdx].length - cOff;
      const charSize = high ? 2 : 1;
      const charsAvail = Math.floor(avail / charSize);
      if (charsAvail <= 0) invalid();
      const takeChars = Math.min(remaining, charsAvail);
      const takeBytes = takeChars * charSize;
      str += high
        ? chunks[cIdx].toString('utf16le', cOff, cOff + takeBytes)
        : chunks[cIdx].toString('latin1', cOff, cOff + takeBytes);
      cOff += takeBytes;
      remaining -= takeChars;
    }
    if (runs > 0) readBytes(runs * 4);
    if (extSize > 0) readBytes(extSize);
    sst.push(str);
  }
  return sst;
}

function formatNumber(val, ixfe, xfs, customDateFormats, date1904) {
  const numFmtId = xfs[ixfe];
  if (numFmtId !== undefined && (BUILTIN_DATE_FORMATS.has(numFmtId) || customDateFormats.has(numFmtId))) {
    return excelSerialToIso(val, date1904, numFmtId);
  }
  return String(val);
}

function parseHtmlOrXmlSheets(text) {
  const sheets = [];
  // SpreadsheetML (<Workbook ...><Worksheet ss:Name="...">)
  if (/<Worksheet\b/i.test(text)) {
    const wsRe = /<Worksheet\b[^>]*?(?:ss:)?Name="([^"]*)"[^>]*>([\s\S]*?)<\/Worksheet>/gi;
    let m;
    while ((m = wsRe.exec(text)) !== null) {
      const rows = [];
      const rowRe = /<Row\b[^>]*>([\s\S]*?)<\/Row>/gi;
      let rm;
      while ((rm = rowRe.exec(m[2])) !== null) {
        const row = [];
        const cellRe = /<Cell\b([^>]*)>([\s\S]*?)<\/Cell>/gi;
        let cm;
        while ((cm = cellRe.exec(rm[1])) !== null) {
          const idxMatch = cm[1].match(/(?:ss:)?Index="(\d+)"/i);
          if (idxMatch) {
            const target = Number(idxMatch[1]) - 1;
            while (row.length < target) row.push('');
          }
          const dataMatch = cm[2].match(/<Data\b[^>]*>([\s\S]*?)<\/Data>/i);
          row.push(dataMatch ? dataMatch[1].replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim() : '');
        }
        rows.push(row);
      }
      sheets.push({ name: m[1] || `Sheet${sheets.length + 1}`, rows });
    }
    if (sheets.length) return sheets;
  }
  // HTML exported as .xls
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(text)) !== null) {
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let trm;
    while ((trm = trRe.exec(tm[1])) !== null) {
      const row = [];
      const tdRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let tdm;
      while ((tdm = tdRe.exec(trm[1])) !== null) {
        row.push(tdm[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim());
      }
      if (row.length) rows.push(row);
    }
    if (rows.length) sheets.push({ name: `Sheet${sheets.length + 1}`, rows });
  }
  return sheets;
}

function readLegacyXls(bytes) {
  if (bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') {
    const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
    const sheets = parseHtmlOrXmlSheets(text);
    if (sheets.length) return sheets;
    invalid();
  }
  const file = CFB.read(bytes, { type: 'buffer' });
  const stream = CFB.find(file, '/Workbook')?.content || CFB.find(file, '/Book')?.content;
  if (!stream || stream.length < 8) invalid();

  const records = readRecords(stream);
  const indexByOffset = new Map(records.map((r, i) => [r.offset, i]));

  let sst = [];
  let date1904 = false;
  const customDateFormats = new Set();
  const xfs = [];
  const boundsheets = [];

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.type === 0x002f) throw new Error('这份 .xls 已加密，请先在本地解锁');
    if (r.type === 0x000a && i > 0) break; // Workbook Globals EOF
    if (r.type === 0x0022 && r.data.length >= 2) {
      date1904 = r.data.readUInt16LE(0) === 1;
    } else if (r.type === 0x041e && r.data.length >= 5) {
      const id = r.data.readUInt16LE(0);
      const fmt = readUnicode(r.data, 2).text;
      if (isDateFormatString(fmt)) customDateFormats.add(id);
    } else if (r.type === 0x00e0 && r.data.length >= 4) {
      xfs.push(r.data.readUInt16LE(2));
    } else if (r.type === 0x0085 && r.data.length >= 8) {
      const lbPlyPos = r.data.readUInt32LE(0);
      const sheetType = r.data[5];
      if (sheetType === 0x00) {
        boundsheets.push({ lbPlyPos, name: readShortUnicode(r.data, 6) || `Sheet${boundsheets.length + 1}` });
      }
    } else if (r.type === 0x00fc) {
      sst = parseSst(records, i);
    }
  }

  if (!boundsheets.length) invalid();

  return boundsheets.map(({ lbPlyPos, name }) => {
    const startIdx = indexByOffset.get(lbPlyPos);
    if (startIdx === undefined) invalid();
    const cellMap = new Map();
    let maxRow = -1;
    let maxCol = -1;
    let pendingFormula = null;

    const setCell = (r, c, v) => {
      if (r > maxRow) maxRow = r;
      if (c > maxCol) maxCol = c;
      let rowMap = cellMap.get(r);
      if (!rowMap) {
        rowMap = new Map();
        cellMap.set(r, rowMap);
      }
      rowMap.set(c, v);
    };

    for (let i = startIdx; i < records.length; i++) {
      const rec = records[i];
      if (rec.type === 0x000a && i > startIdx) break;
      const d = rec.data;
      if (rec.type === 0x0207 && pendingFormula) {
        setCell(pendingFormula.r, pendingFormula.c, d.length >= 3 ? readUnicode(d, 0).text : '');
        pendingFormula = null;
        continue;
      }
      pendingFormula = null;
      if (rec.type === 0x0203 && d.length >= 14) {
        setCell(d.readUInt16LE(0), d.readUInt16LE(2), formatNumber(d.readDoubleLE(6), d.readUInt16LE(4), xfs, customDateFormats, date1904));
      } else if (rec.type === 0x027e && d.length >= 10) {
        setCell(d.readUInt16LE(0), d.readUInt16LE(2), formatNumber(decodeRk(d.readUInt32LE(6)), d.readUInt16LE(4), xfs, customDateFormats, date1904));
      } else if (rec.type === 0x00bd && d.length >= 6) {
        const row = d.readUInt16LE(0);
        const colFirst = d.readUInt16LE(2);
        const colLast = d.readUInt16LE(d.length - 2);
        for (let c = colFirst, p = 4; c <= colLast && p + 6 <= d.length - 2; c++, p += 6) {
          setCell(row, c, formatNumber(decodeRk(d.readUInt32LE(p + 2)), d.readUInt16LE(p), xfs, customDateFormats, date1904));
        }
      } else if (rec.type === 0x00fd && d.length >= 10) {
        const isst = d.readUInt32LE(6);
        setCell(d.readUInt16LE(0), d.readUInt16LE(2), sst[isst] ?? '');
      } else if ((rec.type === 0x0204 || rec.type === 0x00d6) && d.length >= 9) {
        setCell(d.readUInt16LE(0), d.readUInt16LE(2), readUnicode(d, 6).text);
      } else if (rec.type === 0x0205 && d.length >= 8) {
        const val = d[6];
        const isErr = d[7] !== 0;
        setCell(d.readUInt16LE(0), d.readUInt16LE(2), isErr ? (BIFF_ERRORS[val] || '#ERROR!') : (val ? 'TRUE' : 'FALSE'));
      } else if (rec.type === 0x0006 && d.length >= 20) {
        const r = d.readUInt16LE(0);
        const c = d.readUInt16LE(2);
        const ixfe = d.readUInt16LE(4);
        if (d[12] === 0xff && d[13] === 0xff) {
          const kind = d[6];
          if (kind === 0) pendingFormula = { r, c };
          else if (kind === 1) setCell(r, c, d[8] ? 'TRUE' : 'FALSE');
          else if (kind === 2) setCell(r, c, BIFF_ERRORS[d[8]] || '#ERROR!');
          else if (kind === 3) setCell(r, c, '');
        } else {
          setCell(r, c, formatNumber(d.readDoubleLE(6), ixfe, xfs, customDateFormats, date1904));
        }
      }
    }

    const rows = [];
    for (let r = 0; r <= maxRow; r++) {
      const rowMap = cellMap.get(r);
      const row = new Array(maxCol + 1).fill('');
      if (rowMap) for (const [c, v] of rowMap) row[c] = v;
      rows.push(row);
    }
    return { name, rows };
  });
}

module.exports = { readLegacyXls };

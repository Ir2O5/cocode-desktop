'use strict';

const path = require('node:path');

const WORD = /^\.(doc|docx|docm|dot|dotx|dotm)$/;
const SHEET = /^\.(xls|xlsx|xlsm|xlt|xltx|xltm)$/;
const SLIDES = /^\.(ppt|pptx|pptm|pps|ppsx|ppsm|pot|potx|potm)$/;
const BINARY = /^\.(doc|dot|xls|xlt|ppt|pps|pot)$/;
const extension = (name) => path.extname(name).toLowerCase();

function officeKind(name) {
  const ext = extension(name);
  return WORD.test(ext) ? 'word' : SHEET.test(ext) ? 'sheet' : SLIDES.test(ext) ? 'slides' : null;
}

function officeLibraries(dir) {
  return {
    lib: (name) => require(require.resolve(name, { paths: [dir] })),
    tool: (name) => require(path.join(dir, 'tools', 'lib', `${name}.cjs`))
  };
}

async function openDeck(buffer, lib) {
  const zip = await lib('jszip').loadAsync(buffer);
  return async (page) => require('./pptx-layout.cjs').readLayout({
    zip, lib, page, notesFor: async (n) => {
      const notes = zip.file(`ppt/notesSlides/notesSlide${n}.xml`);
      if (!notes) return '';
      return (await notes.async('string')).match(/<a:t>[^<]*<\/a:t>/g)?.map((line) =>
        line.slice(5, -6).replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[key]))
        .filter((line) => line.trim() && !/^\d+$/.test(line)).join(' ') || '';
    }
  });
}

function cellText(v) {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v) return cellText(v.result);
    if ('text' in v) return String(v.text);
    if (v.richText) return v.richText.map((run) => run.text).join('');
    return v.error || '';
  }
  return String(v);
}

async function previewOffice(name, buffer, dir, { textOnly = false, page } = {}) {
  const kind = officeKind(name);
  const legacy = BINARY.test(extension(name));
  const { lib, tool } = officeLibraries(dir);
  if (kind === 'word') {
    if (legacy) {
      const text = tool('legacy-doc').readLegacyDoc(buffer);
      return { kind: 'text', text, editable: false, contentOnly: true };
    }
    if (textOnly) {
      const zip = await lib('jszip').loadAsync(buffer);
      const { text } = await tool('docx-text').readDocxText(zip);
      return { kind: 'text', text, editable: false, contentOnly: true };
    }
    const { value: html } = await lib('mammoth').convertToHtml({ buffer });
    return { kind: 'html', html };
  }
  if (kind === 'sheet') {
    let sheets;
    if (legacy) {
      sheets = tool('legacy-xls').readLegacyXls(buffer).map((sheet) => ({ ...sheet, totalRows: sheet.rows.length }));
    } else {
      const book = new (lib('exceljs').Workbook)();
      await book.xlsx.load(buffer);
      sheets = book.worksheets.map((sheet) => {
        const rows = [];
        for (let row = 1; row <= Math.min(sheet.rowCount, 200); row++) {
          const record = sheet.getRow(row);
          rows.push(Array.from({ length: Math.min(sheet.columnCount, 30) }, (_, col) => cellText(record.getCell(col + 1).value)));
        }
        return { name: sheet.name, rows, totalRows: sheet.rowCount, totalColumns: sheet.columnCount };
      });
    }
    return { kind: 'table', sheets: sheets.map((sheet) => ({ ...sheet, rows: sheet.rows.slice(0, 200).map((row) => row.slice(0, 30)) })) };
  }
  if (kind === 'slides') {
    if (legacy) {
      const slides = tool('legacy-ppt').readLegacyPpt(buffer).map(({ text, notes }) =>
        ({ title: text[0] || '', lines: text.slice(1), notes: notes.join('\n') }));
      return { kind: 'slides', slides, contentOnly: true };
    }
    return { kind: 'slides', ...(await (await openDeck(buffer, lib))(page)) };
  }
  return null;
}

module.exports = { officeKind, officeLibraries, openDeck, previewOffice };

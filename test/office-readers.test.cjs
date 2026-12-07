'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, before, test } = require('node:test');
const CFB = require('../office-runtime/node_modules/cfb');
const { previewOffice } = require('../src/main/office-preview.cjs');
const previewRuntime = path.resolve(__dirname, '../office-runtime');
const { PDFDocument, StandardFonts } = require('../office-runtime/node_modules/pdf-lib');

const cli = path.join(__dirname, '../office-runtime/tools/office.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-office-read-'));
const pdf = path.join(dir, '扫描 混合.pdf');
const stub = path.join(dir, 'fake-winrt.cjs');

function run(args, mode) {
  const argv = mode ? ['--require', stub, cli, ...args] : [cli, ...args];
  const result = spawnSync(process.execPath, argv, {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MOCK_WINRT: mode || '' }
  });
  assert.ifError(result.error);
  return result;
}

before(async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const png = await doc.embedPng(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kq9sAAAAASUVORK5CYII=', 'base64'));
  doc.addPage().drawText('DOCUMENT READING TEST', { x: 50, y: 500, size: 32, font });
  doc.addPage().drawImage(png, { x: 30, y: 30, width: 500, height: 600 });
  doc.addPage().drawText('Last page', { x: 50, y: 500, font });
  const mixed = doc.addPage();
  mixed.drawText('Printed heading with handwritten content below', { x: 50, y: 500, font });
  mixed.drawImage(png, { x: 30, y: 30, width: 500, height: 400 });
  fs.writeFileSync(pdf, await doc.save());

  // Fake only the WinRT subprocess so the CLI routing also runs on Mac/Linux CI.
  fs.writeFileSync(stub, `
Object.defineProperty(process, 'platform', { value: 'win32' });
require('node:child_process').spawnSync = (name, args, options) => {
  if (!name.endsWith('office-pdf-windows.exe') || args[0] !== ${JSON.stringify(pdf)}) {
    throw new Error('invalid backend invocation');
  }
  const pages = args[1].split(',').map(Number);
  const mode = process.env.MOCK_WINRT;
  if (mode === 'restricted' || mode === 'restricted-forced') {
    const page = mode === 'restricted' ? 2 : 4;
    if (String(pages) !== String(page)) throw new Error('unexpected pages sent to OCR');
    if (!options.stdio) return { status: null, error: { code: 'EPERM' } };
    if (args[2] !== 'ocr-plain' || options.stdio[0] !== 0 || options.stdio[2] !== 2) {
      throw new Error('restricted fallback must inherit the handles');
    }
    require('node:fs').writeSync(options.stdio[1], '--- 第 ' + page + ' 页 ---\\n[OCR] Raster page ' + page + '\\n');
    return { status: 0 };
  }
  if (args[2] !== 'ocr') throw new Error('invalid backend mode');
  if (mode === 'denied' || mode === 'forced-denied') return { status: 1, stderr: 'Access is denied' };
  if (mode === 'forced' && (String(pages) !== '1,3' || args[3] !== 'en-US')) {
    throw new Error('force OCR must forward page selection and language');
  }
  if (mode === 'forced-mixed' || mode === 'forced-empty') {
    if (String(pages) !== '4') throw new Error('only the selected mixed page should be OCRed');
  } else if (mode !== 'forced' && String(pages) !== '2') {
    throw new Error('only the scanned page should be OCRed');
  }
  const rows = pages.map((page) => ({
    page, text: ['empty', 'forced-empty'].includes(mode) ? '' : 'Raster page ' + page, error: ''
  }));
  const status = mode.includes('crash') ? 0xc0000005 : 0;
  return { status, stdout: JSON.stringify({ complete: mode !== 'early-crash', rows }) };
};
`);
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

const u32 = (...values) => {
  const bytes = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => bytes.writeUInt32LE(v, i * 4));
  return bytes;
};

function record(type, body, flags = 0) {
  const header = Buffer.alloc(8);
  header.writeUInt16LE(flags);
  header.writeUInt16LE(type, 2);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

const container = (type, items, instance = 0) => record(type, Buffer.concat(items), (instance << 4) | 15);
const persist = (id, slideId) => record(1011, u32(id, 0, 0, slideId));
const latin = (s) => record(4008, Buffer.from(s, 'latin1'));
const unicode = (s) => record(4000, Buffer.from(s, 'utf16le'));

function legacyFixture(file, token = 0xe391c05f) {
  const stream = [];
  let length = 0;
  const push = (bytes) => {
    const offset = length;
    stream.push(bytes);
    length += bytes.length;
    return offset;
  };
  const document = push(container(1000, [
    container(4080, [persist(3, 300), unicode('第一张幻灯片'), persist(2, 256), latin('Second slide')]),
    container(4080, [persist(4, 512)], 2)
  ]));
  const stale = push(container(1006, [latin('Stale save')]));
  const first = push(container(1006, [latin('First slide body')]));
  const notes = push(container(1008, [record(1009, u32(300)), latin('Speaker notes')]));
  const oldDir = push(record(6002, u32((4 << 20) | 1, document, stale, first, notes)));
  const oldEdit = push(record(4085, u32(0, 0, 0, oldDir, 1, 5, 0)));
  const newer = push(container(1006, [record(0xf00d, unicode('新保存的段落'))]));
  const newDir = push(record(6002, u32((1 << 20) | 2, newer)));
  const newEdit = push(record(4085, u32(0, 0, oldEdit, newDir, 1, 5, 0)));
  const compound = CFB.utils.cfb_new();
  CFB.utils.cfb_add(compound, 'PowerPoint Document', Buffer.concat(stream));
  CFB.utils.cfb_add(compound, 'Current User', record(4086, u32(20, token, newEdit)));
  fs.writeFileSync(file, CFB.write(compound, { type: 'buffer' }));
}

test('legacy PPT reads live slides in presentation order, including Unicode and notes', () => {
  const file = path.join(dir, '旧课件 空格.PPT');
  legacyFixture(file);
  const result = run(['ppt', 'text', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /第 1 页 ---\s+第一张幻灯片\s+First slide body\s+\[备注\] Speaker notes/);
  assert.match(result.stdout, /第 2 页 ---\s+Second slide\s+新保存的段落/);
  assert.doesNotMatch(result.stdout, /Stale save/);
});

test('legacy PPT reports encryption or corrupt contents rather than success with no text', () => {
  const file = path.join(dir, 'protected.ppt');
  legacyFixture(file, 0xf3d1c4df);
  let result = run(['ppt', 'text', file]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /已加密/);
  fs.writeFileSync(file, 'not a PowerPoint file');
  result = run(['ppt', 'text', file]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /无法读取旧版/);
});

test('PPTX remains readable through the same CLI', async () => {
  const Pptx = require('../office-runtime/node_modules/pptxgenjs');
  const deck = new Pptx();
  deck.addSlide().addText('现代幻灯片', { x: 1, y: 1, w: 5, h: 1 });
  const file = path.join(dir, '现代幻灯片.pptx');
  await deck.writeFile({ fileName: file });
  const result = run(['ppt', 'text', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /现代幻灯片/);
});

test('PPTX extracts native math in paragraph order, avoids compatibility duplicates and flags visual-only content', async () => {
  const Pptx = require('../office-runtime/node_modules/pptxgenjs');
  const JSZip = require('../office-runtime/node_modules/jszip');
  const deck = new Pptx();
  const slide = deck.addSlide();
  slide.addText('A & B = ', { x: 1, y: 1, w: 5, h: 1 });
  slide.addNotes('Speaker note');
  deck.addSlide().addImage({
    data: 'image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kq9sAAAAASUVORK5CYII=',
    x: 1, y: 1, w: 2, h: 2
  });
  const zip = await JSZip.loadAsync(await deck.write({ outputType: 'nodebuffer' }));
  const slidePath = 'ppt/slides/slide1.xml';
  const xml = await zip.file(slidePath).async('string');
  const tag = (name, body) => `<om:${name}>${body}</om:${name}>`;
  const runText = (s) => tag('r', tag('t', s));
  const equation = (s) => `<a14:m xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" xmlns:om="http://schemas.openxmlformats.org/officeDocument/2006/math">${tag('oMath', s)}</a14:m>`;
  const fraction = tag('f', tag('num', runText('137')) + tag('den', runText('29')));
  const scripts = tag('sSubSup', tag('e', runText('x')) + tag('sub', runText('i')) + tag('sup', runText('2')));
  const root = tag('rad', tag('deg', runText('3')) + tag('e', scripts));
  const sum = tag('nary', tag('naryPr', '<om:chr om:val="∑"/>') + tag('sub', runText('i=0')) + tag('sup', runText('n')) + tag('e', root));
  const unsupported = tag('m', tag('mr', tag('e', runText('UNSUPPORTED_VALUE'))));
  const choice = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"><mc:Choice Requires="a14">${equation(fraction)}</mc:Choice><mc:Fallback><a:r><a:t>DUPLICATE FALLBACK</a:t></a:r></mc:Fallback></mc:AlternateContent>`;
  const file = path.join(dir, '含原生公式.pptx');
  assert.match(xml, /<\/a:t><\/a:r>/);
  zip.file(slidePath, xml.replace('</a:t></a:r>', '</a:t></a:r>' + choice +
    '<a:r><a:t> then </a:t></a:r>' + equation(sum) + equation(unsupported)));
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  const result = run(['ppt', 'text', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(String.raw`A & B = \(\frac{137}{29}\) then \({\sum}_{i=0}^{n}{\sqrt[{3}]{{x}_{i}^{2}}}\)`), result.stdout);
  assert.match(result.stdout, /公式未完整提取，请核对原幻灯片/);
  assert.doesNotMatch(result.stdout, /UNSUPPORTED_VALUE|DUPLICATE FALLBACK/);
  assert.match(result.stdout, /\[备注\] Speaker note/);
  assert.match(result.stdout, /第 2 页 ---\n\[本页含图片或嵌入对象/);
});

test('office read follows presentation order, page selection, and the matching notes relationship', async () => {
  const Pptx = require('../office-runtime/node_modules/pptxgenjs');
  const JSZip = require('../office-runtime/node_modules/jszip');
  const deck = new Pptx();
  for (const name of ['Alpha', 'Beta']) {
    const slide = deck.addSlide();
    slide.addText(`${name} title`, { x: 1, y: 1, w: 5, h: 1 });
    slide.addNotes(name === 'Beta' ? '2026' : `${name} note`);
  }
  const zip = await JSZip.loadAsync(await deck.write({ outputType: 'nodebuffer' }));
  const part = 'ppt/presentation.xml';
  const xml = await zip.file(part).async('string');
  const entries = xml.match(/<p:sldId\s[^>]+\/>/g);
  assert.equal(entries?.length, 2);
  zip.file(part, xml.replace(entries.join(''), entries.slice().reverse().join('')));
  const file = path.join(dir, '重新排序的 演示文稿.pptx');
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  const result = run(['read', file, '--pages', '1']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^--- 第 1 页 ---\nBeta title\n\[备注\] 2026$/m);
  assert.doesNotMatch(result.stdout, /Alpha/);

  const out = path.join(dir, 'slide.txt');
  assert.equal(run(['read', file, '--pages', '2', '--out', out]).status, 0);
  assert.match(fs.readFileSync(out, 'utf8'), /第 2 页 ---\nAlpha title\n\[备注\] Alpha note/);
});

test('office read keeps DOCX table columns, native equations, and Word header and footer text', async () => {
  const d = require(require.resolve('docx', { paths: [path.join(__dirname, '../office-runtime')] }));
  const cell = (text) => new d.TableCell({ children: [new d.Paragraph(text)] });
  const row = (...values) => new d.TableRow({ children: values.map(cell) });
  const section = {
    headers: { default: new d.Header({ children: [new d.Paragraph('Header 粘贴测试')] }) },
    footers: { default: new d.Footer({ children: [new d.Paragraph('Footer text')] }) },
    children: [
      new d.Paragraph({ children: [new d.TextRun('Formula: '), new d.Math({
        children: [new d.MathFraction({ numerator: [new d.MathRun('17')], denominator: [new d.MathRun('23')] })]
      })] }),
      new d.Table({ rows: [row('城市', '件数'), row('成都', '17')] })
    ]
  };
  const file = path.join(dir, '账表与公式.docx');
  const contents = await d.Packer.toBuffer(new d.Document({ sections: [section] }));
  fs.writeFileSync(file, contents);
  const result = run(['read', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(String.raw`Formula: \(\frac{17}{23}\)`), result.stdout);
  assert.match(result.stdout, /^城市\t件数\n成都\t17$/m);
  assert.match(result.stdout, /\[页眉\] Header 粘贴测试/);
  assert.match(result.stdout, /\[页脚\] Footer text/);
  const refused = run(['read', file, '--out', file]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /输出路径不能指向原文件/);
  assert.deepEqual(fs.readFileSync(file), contents);
});

test('office read preserves CSV/TSV identifiers and decodes UTF-16 and GBK without inventing cell types', async () => {
  const csv = path.join(dir, '编号 UTF-16.csv');
  fs.writeFileSync(csv, Buffer.from('\uFEFFsep=;\r\n编号;账号;日期;说明\r\n00018;12345678901234567;2026-11-26;"有;分隔符\r\n有下一行"\r\n', 'utf16le'));
  const tsv = path.join(dir, '英文和 GBK.tsv');
  fs.writeFileSync(tsv, Buffer.concat([Buffer.from('b1e0bac509', 'hex'), Buffer.from('id\r\n007\t00018\r\n')]));
  let result = run(['read', csv]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| 00018 \| 12345678901234567 \| 2026-11-26 \| 有;分隔符 ↵ 有下一行 \|/);
  result = run(['read', tsv]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| 编号 \| id \|/);
  assert.match(result.stdout, /\| 007 \| 00018 \|/);
  const out = path.join(dir, '保留标识符.xlsx');
  result = run(['excel', 'from-csv', csv, out]);
  assert.equal(result.status, 0, result.stderr);
  const Excel = require('../office-runtime/node_modules/exceljs');
  const reopened = new Excel.Workbook();
  await reopened.xlsx.readFile(out);
  // An Excel in-cell line break uses LF, including for a multiline CRLF CSV field.
  assert.deepEqual(reopened.worksheets[0].getRow(2).values.slice(1), ['00018', '12345678901234567', '2026-11-26', '有;分隔符\n有下一行']);
});

test('Excel reads a bounded range in a sparse workbook, distinguishing cached zero from an uncached formula', async () => {
  const Excel = require('../office-runtime/node_modules/exceljs');
  const wb = new Excel.Workbook();
  wb.addWorksheet('其他').getCell('A1').value = 'not selected';
  const ws = wb.addWorksheet('明细 表');
  ws.getCell('A1').value = '表头';
  ws.getCell('ZZ50000').value = { formula: '1-1', result: 0 };
  ws.getCell('AAA50000').value = { formula: 'RAND()' };
  const file = path.join(dir, '大跨度.xlsx');
  await wb.xlsx.writeFile(file);
  const result = run(['read', file, '--sheet', '明细 表', '--start', '50000', '--rows', '1', '--start-col', '702', '--cols', '2']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /第 50000–50000 行、第 702–703 列/);
  assert.match(result.stdout, /\| 50000 \| 0 \| \[无缓存结果: =RAND\(\)\] \|/);
  assert.doesNotMatch(result.stdout, /表头|not selected/);
  assert.match(run(['read', file, '--rows', '-1']).stderr, /--rows 需要/);
});

test('read failures are actionable and a valid empty sheet is not a failure', async () => {
  const Excel = require('../office-runtime/node_modules/exceljs');
  const empty = path.join(dir, '空工作表.xlsx');
  const wb = new Excel.Workbook();
  wb.addWorksheet('空');
  await wb.xlsx.writeFile(empty);
  const result = run(['read', empty]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /空工作表/);
  for (const ext of ['docx', 'pptx', 'xlsx', 'pdf']) {
    const broken = path.join(dir, `broken.${ext}`);
    fs.writeFileSync(broken, 'not an office document');
    const rejected = run(['read', broken]);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /^错误: 无法读取/);
    assert.doesNotMatch(rejected.stderr, /\n\s+at /);
  }
  assert.match(run(['read', dir]).stderr, /不是普通文件/);
});

test('reading macro-enabled and slideshow extensions dispatches to the OOXML reader', async () => {
  const JSZip = require('../office-runtime/node_modules/jszip');
  const d = require(require.resolve('docx', { paths: [path.join(__dirname, '../office-runtime')] }));
  const Excel = require('../office-runtime/node_modules/exceljs');
  const Pptx = require('../office-runtime/node_modules/pptxgenjs');
  const wb = new Excel.Workbook();
  wb.addWorksheet('MacroSheet').getCell('A1').value = 'Macro-safe Excel content';
  const deck = new Pptx();
  deck.addSlide().addText('Macro-safe slide', { x: 1, y: 1, w: 5, h: 1 });
  const wordDoc = new d.Document({ sections: [{ children: [new d.Paragraph('Macro-safe Word content')] }] });
  const files = [
    ['docm', await d.Packer.toBuffer(wordDoc), 'wordprocessingml.document', 'ms-word.document.macroEnabled', /Macro-safe Word content/],
    ['xlsm', await wb.xlsx.writeBuffer(), 'spreadsheetml.sheet', 'ms-excel.sheet.macroEnabled', /Macro-safe Excel content/],
    ['pptm', await deck.write({ outputType: 'nodebuffer' }), 'presentationml.presentation', 'ms-powerpoint.presentation.macroEnabled', /Macro-safe slide/],
    ['ppsx', await deck.write({ outputType: 'nodebuffer' }), 'presentationml.presentation', 'openxmlformats-officedocument.presentationml.slideshow', /Macro-safe slide/]
  ];
  for (const [ext, bytes, oldType, newType, expected] of files) {
    const zip = await JSZip.loadAsync(bytes);
    const types = '[Content_Types].xml';
    const xml = await zip.file(types).async('string');
    const from = `application/vnd.openxmlformats-officedocument.${oldType}.main+xml`;
    assert.ok(xml.includes(from));
    const to = `application/vnd.${newType}.main+xml`;
    zip.file(types, xml.replace(from, to));
    const file = path.join(dir, `附带文件.${ext}`);
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const result = run(['read', file]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  }
});

test('PDF text-layer-only mode identifies missed pages and keeps the original unchanged', () => {
  const original = fs.readFileSync(pdf);
  const result = run(['pdf', 'text', pdf, '--no-ocr', '--pages', '1-2']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DOCUMENT READING TEST/);
  assert.match(result.stdout, /第 2 页 ---\s+\[未提取到文字\]/);
  assert.match(result.stderr, /第 2 页未提取到文字/);
  assert.doesNotMatch(result.stdout, /Last page/);
  assert.notEqual(run(['pdf', 'text', pdf, '--out', pdf]).status, 0);
  assert.deepEqual(fs.readFileSync(pdf), original);
});

test('Windows auto OCR fills only scanned pages and preserves real text', () => {
  const result = run(['pdf', 'text', pdf, '--pages', '1-2'], 'auto');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DOCUMENT READING TEST/);
  assert.match(result.stdout, /第 2 页 ---\s+\[OCR[^\n]+\]\s+Raster page 2/);
});

test('Windows force OCR respects page selection and language; no-OCR does not start the helper', () => {
  const result = run(['pdf', 'text', pdf, '--pages', '1,3', '--ocr', '--lang', 'en-US'], 'forced');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[文字层\]\nDOCUMENT READING TEST\n\[OCR[^\n]+\]\nRaster page 1/);
  assert.match(result.stdout, /\[文字层\]\nLast page\n\[OCR[^\n]+\]\nRaster page 3/);
  assert.doesNotMatch(result.stdout, /第 [24] 页/);
  const noOcr = run(['pdf', 'text', pdf, '--pages', '1', '--no-ocr'], 'denied');
  assert.equal(noOcr.status, 0, noOcr.stderr);
  assert.match(noOcr.stdout, /DOCUMENT READING TEST/);
});

test('PDF mixed pages disclose the text-layer limitation and keep their text with opt-in OCR', () => {
  const heading = 'Printed heading with handwritten content below';
  const normal = run(['pdf', 'text', pdf, '--pages', '4'], 'forced-mixed');
  assert.equal(normal.status, 0, normal.stderr);
  assert.ok(normal.stdout.includes(heading));
  assert.doesNotMatch(normal.stdout, /\[OCR/);
  assert.match(normal.stderr, /文字层可能漏掉手写、图片和绘制的公式.*office pdf images/);
  for (const mode of ['forced-mixed', 'restricted-forced', 'forced-empty', 'forced-denied']) {
    const result = run(['pdf', 'text', pdf, '--pages', '4', '--ocr'], mode);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(heading), mode);
    if (mode === 'forced-mixed') {
      assert.match(result.stdout, /\[文字层\][\s\S]+\[OCR[^\n]*\]\nRaster page 4/);
    } else if (mode === 'restricted-forced') {
      assert.match(result.stdout, /\[文字层\][\s\S]+第 4 页 ---\n\[OCR\] Raster page 4/);
    } else {
      assert.match(result.stderr, /已保留文字层|Access is denied/);
      assert.doesNotMatch(result.stdout, /\[未提取到文字\]/);
    }
  }
});

test('Windows reports unsuccessful OCR and does not hide readable pages when the backend is denied', () => {
  const empty = run(['pdf', 'text', pdf, '--pages', '2'], 'empty');
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /office pdf images/);
  const denied = run(['pdf', 'text', pdf, '--pages', '1-2'], 'denied');
  assert.equal(denied.status, 0, denied.stderr);
  assert.match(denied.stdout, /DOCUMENT READING TEST/);
  assert.match(denied.stderr, /Access is denied/);
  assert.match(denied.stderr, /第 2 页未提取到文字/);
});

test('Windows only recovers an exit-time access violation with an exact completion receipt', () => {
  const late = run(['pdf', 'text', pdf, '--pages', '2'], 'late-crash');
  assert.equal(late.status, 0, late.stderr);
  assert.match(late.stdout, /Raster page 2/);
  const early = run(['pdf', 'text', pdf, '--pages', '2'], 'early-crash');
  assert.notEqual(early.status, 0);
  assert.match(early.stderr, /未收到完整结果/);
});

test('Windows pipe denial falls back to existing handles and keeps readable pages', () => {
  const result = run(['pdf', 'text', pdf, '--pages', '1-2'], 'restricted');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DOCUMENT READING TEST[\s\S]+第 2 页 ---\s+\[OCR\] Raster page 2/);
  const output = path.join(dir, '扫描结果.txt');
  const saved = run(['pdf', 'text', pdf, '--pages', '1-2', '--out', output], 'restricted');
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(fs.readFileSync(output, 'utf8'), /DOCUMENT READING TEST[\s\S]+Raster page 2/);
});

test('native Windows renders a PNG for the selected scan page without overwriting it',
  { skip: process.platform !== 'win32' }, async () => {
    const images = path.join(dir, '页面 图片');
    const result = run(['pdf', 'images', pdf, images, '--pages', '2']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(images), ['page-2.png']);
    const file = path.join(images, 'page-2.png');
    const original = fs.readFileSync(file);
    const image = await (await PDFDocument.create()).embedPng(original);
    assert.ok(image.width > 1000 && image.height > image.width);
    assert.notEqual(run(['pdf', 'images', pdf, images, '--pages', '2']).status, 0);
    assert.deepEqual(fs.readFileSync(file), original);
  });

test('native macOS exports only selected PDF page images at readable resolution',
  { skip: process.platform !== 'darwin' }, async () => {
    const images = path.join(dir, 'macOS 页面 图');
    const originalPdf = fs.readFileSync(pdf);
    const result = run(['pdf', 'images', pdf, images, '--pages', '3,1']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(images).sort(), ['page-1.png', 'page-3.png']);
    const p1 = path.join(images, 'page-1.png');
    const p3 = path.join(images, 'page-3.png');
    const bytes = fs.readFileSync(p1);
    const png = await (await PDFDocument.create()).embedPng(bytes);
    assert.ok(png.width > 1200 && png.height > png.width);
    assert.notDeepEqual(fs.readFileSync(p3), bytes);
    assert.notEqual(run(['pdf', 'images', pdf, images, '--pages', '1']).status, 0);
    assert.deepEqual(fs.readFileSync(p1), bytes);
    assert.deepEqual(fs.readFileSync(pdf), originalPdf);
  });

test('native Windows PDF text recognizes a scan containing only a rendered image',
  { skip: process.platform !== 'win32' }, async (t) => {
    const images = path.join(dir, '扫描测试图');
    const rendered = run(['pdf', 'images', pdf, images, '--pages', '1']);
    assert.equal(rendered.status, 0, rendered.stderr);
    const doc = await PDFDocument.create();
    const image = await doc.embedPng(fs.readFileSync(path.join(images, 'page-1.png')));
    const page = doc.addPage();
    page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
    const scan = path.join(dir, '纯图片扫描.pdf');
    fs.writeFileSync(scan, await doc.save());
    const result = run(['pdf', 'text', scan]);
    if (/No Windows OCR engine is available/.test(result.stderr)) return t.skip('No Windows OCR language is installed');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[OCR[^\n]+\]\s+DOCUMENT READING TEST/i);
  });

function legacyDocFixture(file, { encrypted = false } = {}) {
  const ansiPart = Buffer.from('Hello \x13 HYPERLINK "https://example.com" \x14CoCode\x15\r', 'latin1');
  const unicodePart = Buffer.from('中文标题\r项目\x07金额\x07\x07测试\x07120\x07\x07', 'utf16le');
  const fibLen = 512;
  const ansiOffset = fibLen;
  const unicodeOffset = ansiOffset + ansiPart.length;
  const wordDoc = Buffer.alloc(unicodeOffset + unicodePart.length);
  ansiPart.copy(wordDoc, ansiOffset);
  unicodePart.copy(wordDoc, unicodeOffset);

  wordDoc.writeUInt16LE(0xa5ec, 0); // wIdent
  wordDoc.writeUInt16LE(0x00c1, 2); // nFib
  wordDoc.writeUInt16LE((encrypted ? 0x0100 : 0) | 0x0200, 10); // flags: fWhichTblStm=1
  wordDoc.writeUInt16LE(14, 32); // csw
  const cslwPos = 32 + 2 + 14 * 2; // 62
  wordDoc.writeUInt16LE(22, cslwPos);
  const lwStart = cslwPos + 2; // 64
  const ccpText = ansiPart.length + unicodePart.length / 2;
  wordDoc.writeUInt32LE(ccpText, lwStart + 3 * 4);
  const fcLcbBase = lwStart + 22 * 4; // 152
  wordDoc.writeUInt16LE(93, fcLcbBase);
  const fcLcbStart = fcLcbBase + 2; // 154

  const plc = Buffer.alloc(4 * 3 + 8 * 2);
  plc.writeUInt32LE(0, 0);
  plc.writeUInt32LE(ansiPart.length, 4);
  plc.writeUInt32LE(ccpText, 8);
  // Piece 0: compressed ANSI (fc * 2 | 0x40000000)
  plc.writeUInt32LE((ansiOffset * 2) | 0x40000000, 12 + 2);
  // Piece 1: UTF-16LE
  plc.writeUInt32LE(unicodeOffset, 12 + 8 + 2);

  const clxHeader = Buffer.alloc(5);
  clxHeader[0] = 0x02;
  clxHeader.writeUInt32LE(plc.length, 1);
  const grpprl = Buffer.from([0x01, 0x02, 0x00, 0x00, 0x00]);
  const tableStream = Buffer.concat([grpprl, clxHeader, plc]);

  wordDoc.writeUInt32LE(0, fcLcbStart + 33 * 8); // fcClx
  wordDoc.writeUInt32LE(tableStream.length, fcLcbStart + 33 * 8 + 4); // lcbClx

  const compound = CFB.utils.cfb_new();
  CFB.utils.cfb_add(compound, 'WordDocument', wordDoc);
  CFB.utils.cfb_add(compound, '1Table', tableStream);
  fs.writeFileSync(file, CFB.write(compound, { type: 'buffer' }));
}

test('legacy DOC reads Word 97-2003 text, fields, tables, and rejects encrypted/corrupt files', () => {
  const file = path.join(dir, '旧版报告 空格.doc');
  legacyDocFixture(file);
  const res = run(['word', 'text', file]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Hello CoCode/);
  assert.doesNotMatch(res.stdout, /HYPERLINK/);
  assert.match(res.stdout, /中文标题/);
  assert.match(res.stdout, /项目\t金额/);
  assert.match(res.stdout, /测试\t120/);

  const htmlOut = path.join(dir, 'legacy-doc.html');
  const htmlRes = run(['word', 'html', file, htmlOut]);
  assert.equal(htmlRes.status, 0, htmlRes.stderr);
  assert.match(fs.readFileSync(htmlOut, 'utf8'), /中文标题/);

  const rtf = path.join(dir, 'fake-rtf.doc');
  fs.writeFileSync(rtf, '{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}Hello \\u20013?\\u25991?\\par Line2}');
  const rtfRes = run(['word', 'text', rtf]);
  assert.equal(rtfRes.status, 0, rtfRes.stderr);
  assert.match(rtfRes.stdout, /Hello 中文\s+Line2/);

  const htmlDoc = path.join(dir, 'fake-html.doc');
  fs.writeFileSync(htmlDoc, '<html><body><p>导出文档</p><table><tr><td>甲</td><td>乙</td></tr></table></body></html>');
  const htmlDocRes = run(['word', 'text', htmlDoc]);
  assert.equal(htmlDocRes.status, 0, htmlDocRes.stderr);
  assert.match(htmlDocRes.stdout, /导出文档\s+甲\t乙/);

  const enc = path.join(dir, 'enc.doc');
  legacyDocFixture(enc, { encrypted: true });
  const encRes = run(['word', 'text', enc]);
  assert.notEqual(encRes.status, 0);
  assert.match(encRes.stderr, /已加密/);

  const bad = path.join(dir, 'bad.doc');
  fs.writeFileSync(bad, 'not a doc');
  const badRes = run(['word', 'text', bad]);
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /无法读取旧版/);
});

function biffRecord(type, data) {
  const hdr = Buffer.alloc(4);
  hdr.writeUInt16LE(type, 0);
  hdr.writeUInt16LE(data.length, 2);
  return Buffer.concat([hdr, data]);
}

function xlUnicode(str) {
  const utf = Buffer.from(str, 'utf16le');
  const hdr = Buffer.alloc(3);
  hdr.writeUInt16LE(str.length, 0);
  hdr[2] = 0x01;
  return Buffer.concat([hdr, utf]);
}

function legacyXlsFixture(file, { encrypted = false, date1904 = false, serial = 45000, format = 14 } = {}) {
  const globals = [];
  globals.push(biffRecord(0x0809, Buffer.from([0x00, 0x06, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00]))); // BOF globals
  if (encrypted) globals.push(biffRecord(0x002f, Buffer.alloc(4))); // FILEPASS
  globals.push(biffRecord(0x0022, Buffer.from([Number(date1904), 0]))); // DATEMODE
  globals.push(biffRecord(0x00e0, Buffer.from([0x00, 0x00, 0x00, 0x00]))); // XF 0: general
  globals.push(biffRecord(0x00e0, Buffer.from([0x00, 0x00, format, 0x00]))); // XF 1: built-in date or time

  const bs1Idx = globals.length;
  const makeBoundsheet = (pos, name) => {
    const nameBuf = Buffer.from(name, 'utf16le');
    const b = Buffer.alloc(8 + nameBuf.length);
    b.writeUInt32LE(pos, 0);
    b[4] = 0; // visible
    b[5] = 0; // worksheet
    b[6] = name.length;
    b[7] = 1; // UTF-16LE
    nameBuf.copy(b, 8);
    return biffRecord(0x0085, b);
  };
  globals.push(makeBoundsheet(0, '汇总表'));
  const bs2Idx = globals.length;
  globals.push(makeBoundsheet(0, 'Detail'));

  // SST split across CONTINUE with a Chinese string crossing the boundary
  const s0 = Buffer.concat([Buffer.from([2, 0, 0]), Buffer.from('ID', 'latin1')]); // 'ID'
  const s1Head = Buffer.concat([Buffer.from([4, 0, 1]), Buffer.from('项目', 'utf16le')]); // first 2 chars of '项目名称'
  const cont = Buffer.concat([Buffer.from([1]), Buffer.from('名称', 'utf16le')]); // fHighByte=1 + remaining 2 chars
  const sstHdr = u32(2, 2);
  globals.push(biffRecord(0x00fc, Buffer.concat([sstHdr, s0, s1Head])));
  globals.push(biffRecord(0x003c, cont));
  globals.push(biffRecord(0x000a, Buffer.alloc(0))); // EOF globals

  const sheet1Offset = Buffer.concat(globals).length;
  const s1 = [];
  s1.push(biffRecord(0x0809, Buffer.from([0x00, 0x06, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00]))); // BOF sheet
  const labelSst = (r, c, idx) => {
    const b = Buffer.alloc(10);
    b.writeUInt16LE(r, 0); b.writeUInt16LE(c, 2); b.writeUInt16LE(0, 4); b.writeUInt32LE(idx, 6);
    return biffRecord(0x00fd, b);
  };
  s1.push(labelSst(0, 0, 0));
  s1.push(labelSst(0, 1, 1));
  // RK integer 42 at (1, 0)
  const rkRec = Buffer.alloc(10);
  rkRec.writeUInt16LE(1, 0); rkRec.writeUInt16LE(0, 2); rkRec.writeUInt16LE(0, 4);
  rkRec.writeInt32LE((42 << 2) | 2, 6);
  s1.push(biffRecord(0x027e, rkRec));
  // NUMBER date serial 45000 (2023-03-15) with XF 1 at (1, 1)
  const numRec = Buffer.alloc(14);
  numRec.writeUInt16LE(1, 0); numRec.writeUInt16LE(1, 2); numRec.writeUInt16LE(1, 4);
  numRec.writeDoubleLE(serial, 6);
  s1.push(biffRecord(0x0203, numRec));
  // FORMULA + STRING cached value "合计" at (1, 2)
  const fRec = Buffer.alloc(22);
  fRec.writeUInt16LE(1, 0); fRec.writeUInt16LE(2, 2); fRec.writeUInt16LE(0, 4);
  fRec[6] = 0; fRec[12] = 0xff; fRec[13] = 0xff;
  s1.push(biffRecord(0x0006, fRec));
  s1.push(biffRecord(0x0207, xlUnicode('合计')));
  s1.push(biffRecord(0x000a, Buffer.alloc(0)));

  const sheet2Offset = sheet1Offset + Buffer.concat(s1).length;
  const s2 = [];
  s2.push(biffRecord(0x0809, Buffer.from([0x00, 0x06, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00])));
  const lbl = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0]), xlUnicode('第二页')]);
  s2.push(biffRecord(0x0204, lbl));
  s2.push(biffRecord(0x000a, Buffer.alloc(0)));

  globals[bs1Idx] = makeBoundsheet(sheet1Offset, '汇总表');
  globals[bs2Idx] = makeBoundsheet(sheet2Offset, 'Detail');

  const compound = CFB.utils.cfb_new();
  CFB.utils.cfb_add(compound, 'Workbook', Buffer.concat([...globals, ...s1, ...s2]));
  fs.writeFileSync(file, CFB.write(compound, { type: 'buffer' }));
}

test('legacy XLS reads BIFF8 sheets, split Unicode SST, RK, dates, formulas, and rejects encrypted/corrupt', () => {
  const file = path.join(dir, '旧版表格 空格.xls');
  legacyXlsFixture(file);
  const infoRes = run(['excel', 'info', file]);
  assert.equal(infoRes.status, 0, infoRes.stderr);
  const info = JSON.parse(infoRes.stdout);
  assert.deepEqual(info.map((s) => s['工作表']), ['汇总表', 'Detail']);

  const prevRes = run(['excel', 'preview', file]);
  assert.equal(prevRes.status, 0, prevRes.stderr);
  assert.match(prevRes.stdout, /工作表「汇总表」/);
  assert.match(prevRes.stdout, /\| ID \| 项目名称 \|/);
  assert.match(prevRes.stdout, /\| 42 \| 2023-03-15 \| 合计 \|/);

  const csvOut = path.join(dir, 'xls-export.csv');
  const csvRes = run(['excel', 'to-csv', file, csvOut, '--sheet', 'Detail']);
  assert.equal(csvRes.status, 0, csvRes.stderr);
  assert.match(fs.readFileSync(csvOut, 'utf8'), /第二页/);

  const htmlXls = path.join(dir, 'fake-html.xls');
  fs.writeFileSync(htmlXls, '<table><tr><th>姓名</th><th>分数</th></tr><tr><td>张三</td><td>98</td></tr></table>');
  const htmlXlsRes = run(['excel', 'preview', htmlXls]);
  assert.equal(htmlXlsRes.status, 0, htmlXlsRes.stderr);
  assert.match(htmlXlsRes.stdout, /\| 姓名 \| 分数 \|[\s\S]*\| 张三 \| 98 \|/);

  const enc = path.join(dir, 'enc.xls');
  legacyXlsFixture(enc, { encrypted: true });
  const encRes = run(['excel', 'preview', enc]);
  assert.notEqual(encRes.status, 0);
  assert.match(encRes.stderr, /已加密/);

  const bad = path.join(dir, 'bad.xls');
  fs.writeFileSync(bad, 'not an xls');
  const badRes = run(['excel', 'preview', bad]);
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /无法读取旧版/);
});

test('legacy XLS distinguishes the 1904 date system, Excel leap day and time-only cells', () => {
  const cases = [
    [{ date1904: true, serial: 0 }, /\| 1904-01-01 \|/],
    [{ date1904: true, serial: 1.5 }, /\| 1904-01-02T12:00:00 \|/],
    [{ serial: 60 }, /\| 1900-02-29 \|/],
    [{ serial: 0.5, format: 20 }, /\| 12:00:00 \|/],
    [{ serial: 1.5, format: 46 }, /\| 36:00:00 \|/]
  ];
  for (const [i, [options, expected]] of cases.entries()) {
    const file = path.join(dir, `日期体系-${i}.xls`);
    legacyXlsFixture(file, options);
    const result = run(['read', file]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  }
});

test('the application preview reuses Word, Excel, and PowerPoint binary readers', async () => {
  const word = path.join(dir, '预览.doc');
  const sheet = path.join(dir, '预览.xls');
  const slides = path.join(dir, '预览.ppt');
  legacyDocFixture(word);
  legacyXlsFixture(sheet);
  legacyFixture(slides);
  const read = (file) => previewOffice(file, fs.readFileSync(file), previewRuntime);
  const text = await read(word);
  assert.equal(text.editable, false);
  assert.match(text.text, /中文标题/);
  const tables = await read(sheet);
  assert.equal(tables.kind, 'table');
  assert.ok(tables.sheets.some(({ name, rows }) => name === 'Detail' && rows.flat().some((cell) => String(cell).includes('第二页'))));
  const deck = await read(slides);
  assert.equal(deck.contentOnly, true);
  assert.equal(deck.slides.length, 2);
  assert.match([deck.slides[1].title, ...deck.slides[1].lines].join(' '), /Second slide/);
});

test('the mobile preview receives readable Word content and real Excel cell values from OOXML', async () => {
  const { Document, Paragraph, Packer } = require(require.resolve('docx', { paths: [previewRuntime] }));
  const { Workbook } = require('../office-runtime/node_modules/exceljs');
  const { createDocumentPreview } = require('../src/main/mobile-document-preview.cjs');
  const preview = createDocumentPreview({ officeRuntime: previewRuntime });
  const word = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('Word 正文和段落')] }] }));
  const wb = new Workbook();
  wb.addWorksheet('一月数据').addRow(['合计', 42]);
  const xlsx = Buffer.from(await wb.xlsx.writeBuffer());
  const load = (name, bytes) => preview({ target: name, name, version: 'test', size: bytes.length, page: 1, read: async () => bytes });
  const article = await load('样本.docx', word);
  assert.equal(article.kind, 'text');
  assert.equal(article.contentOnly, true);
  assert.match(article.text, /Word 正文和段落/);
  const table = await load('样本.xlsx', xlsx);
  assert.equal(table.title, '一月数据');
  assert.deepEqual(table.rows, [['合计', '42']]);
});

test('unknown or WPS extensions reuse the correct reader for supported Office payloads', async () => {
  const word = path.join(dir, '兼容结构.wps');
  const sheet = path.join(dir, '兼容结构.et');
  const slides = path.join(dir, '兼容结构.dps');
  const otherPdf = path.join(dir, '扫描快照.dat');
  legacyDocFixture(word);
  legacyXlsFixture(sheet);
  legacyFixture(slides);
  fs.copyFileSync(pdf, otherPdf);
  for (const [file, options, expected] of [
    [word, [], /中文标题/],
    [sheet, ['--sheet', 'Detail'], /第二页/],
    [slides, ['--pages', '2'], /Second slide/],
    [otherPdf, ['--pages', '1'], /DOCUMENT READING TEST/]
  ]) {
    const result = run(['read', file, ...options]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  }
  const Pptx = require('../office-runtime/node_modules/pptxgenjs');
  const deck = new Pptx();
  deck.addSlide().addText('OOXML payload', { x: 1, y: 1, w: 2, h: 1 });
  const noExt = path.join(dir, '附件');
  fs.writeFileSync(noExt, await deck.write({ outputType: 'nodebuffer' }));
  const guessed = run(['read', noExt]);
  assert.equal(guessed.status, 0, guessed.stderr);
  assert.match(guessed.stdout, /OOXML payload/);
});

test('unknown OLE payloads, attachments inside a container, and encryption are not guessed from a WPS extension', () => {
  const file = path.join(dir, '未知.wps');
  const ole = CFB.utils.cfb_new();
  CFB.utils.cfb_add(ole, '/Embedded/WordDocument', Buffer.from('NOT THE MAIN DOCUMENT'), { unsafe: true });
  fs.writeFileSync(file, CFB.write(ole, { type: 'buffer' }));
  const unknown = run(['read', file]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /未识别出 .*Office 兼容结构/);
  assert.doesNotMatch(unknown.stderr, /无法读取旧版/);

  CFB.utils.cfb_add(ole, 'EncryptionInfo', Buffer.from('test'));
  CFB.utils.cfb_add(ole, 'EncryptedPackage', Buffer.from('test'));
  fs.writeFileSync(file, CFB.write(ole, { type: 'buffer' }));
  const encrypted = run(['read', file]);
  assert.notEqual(encrypted.status, 0);
  assert.match(encrypted.stderr, /加密的 Office 文件/);
});

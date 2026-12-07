'use strict';

/*
 * `office` — everyday document tasks for CoCode skills, runnable without Python
 * or a Node install (it runs on the Electron binary shipped with the app).
 *
 *   office pdf info|text|merge|pages|split|rotate|from-images ...
 *   office word text|html|from-md|to-pdf ...
 *   office excel info|preview|to-csv|from-csv ...
 *   office ppt text|from-md ...
 *   office md to-pdf|to-html ...
 *
 * Run `office help` for details. Paths are relative to the current directory.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const md = require('./lib/md-blocks.cjs');
const { FORMATS, tableInput, sniffOffice } = require('./lib/office-input.cjs');

const RUNTIME = path.join(__dirname, '..');
// Resolve by package name (honours package "exports"), like scripts run via office-node.
const lib = (name) => require(require.resolve(name, { paths: [RUNTIME] }));

const HELP = `用法: office <类别> <命令> [参数]

  office read <文件> [--out 输出.txt]                   读取 PDF、Word、Excel、CSV/TSV、PowerPoint；未知后缀检查文件内容
              PDF / PowerPoint: --pages 1-3；Excel: --sheet 名称 --start 1 --rows 30 --start-col 1 --cols 30

PDF
  office pdf info <文件.pdf>                          页数、标题等信息
  office pdf text <文件.pdf> [--pages 1-3] [--out 输出.txt]  提取文字；Windows 自动 OCR 无文字页
                 [--ocr | --no-ocr] [--lang en-US]         Windows 补充整页 OCR（保留文字层）/关闭 OCR，或指定语言
  office pdf images <文件.pdf> <输出目录> [--pages 1-3]    导出原页 PNG（Linux 需要 pdftoppm）
  office pdf merge <输出.pdf> <a.pdf> <b.pdf> ...      合并
  office pdf pages <输入.pdf> <页码如 1-3,5> <输出.pdf>  提取指定页
  office pdf split <输入.pdf> <输出目录>                 每页拆成一个文件
  office pdf rotate <输入.pdf> <90|180|270> <输出.pdf> [--pages 1,3]
  office pdf from-images <输出.pdf> <图片1> <图片2> ...  图片(jpg/png)合成 PDF

Word
  office word text <文件.docx|.doc|.docm> [--out 输出.txt] 提取文字
  office word html <文件.docx|.doc> <输出.html>        转 HTML
  office word from-md <输入.md> <输出.docx> [--font song|hei]  Markdown 生成 Word
  office word to-pdf <输入.docx|.doc> <输出.pdf>       转 PDF

Excel
  office excel info <文件.xlsx|.xls|.xlsm|.csv|.tsv>   工作表与行列数
  office excel preview <文件> [--sheet 名称] [--start 1] [--rows 30] [--cols 30]  预览为表格
  office excel to-csv <文件.xlsx|.xls> <输出.csv> [--sheet 名称]
  office excel from-csv <输入.csv> <输出.xlsx> [--sheet 名称]  生成带格式的表格

PPT
  office ppt text <文件.pptx|.ppt|.pptm> [--out 输出.txt] 提取每页文字与备注；支持常见原生公式
  office ppt from-md <输入.md> <输出.pptx> [--theme light|dark|blue]  Markdown 生成演示文稿

Markdown
  office md to-pdf <输入.md|.html> <输出.pdf>            排版为 A4 PDF
  office md to-html <输入.md> <输出.html>

复杂需求请用 office-node 运行自己的脚本，可直接 require: exceljs, docx, pdf-lib, pptxgenjs, mammoth, jszip`;

// ---------------------------------------------------------------------------
// helpers

class UserError extends Error {}

function fail(msg) {
  throw new UserError(msg);
}

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opt[key] = true;
      else {
        opt[key] = next;
        i++;
      }
    } else pos.push(a);
  }
  return { pos, opt };
}

function input(p, exts) {
  if (!p) fail('缺少输入文件路径');
  const abs = path.resolve(p);
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) fail(`找不到文件: ${p}`);
  if (!st.isFile()) fail(`不是普通文件: ${p}`);
  if (exts && !exts.includes(path.extname(abs).toLowerCase())) fail(`文件类型不对，需要 ${exts.join('/')}: ${p}`);
  return abs;
}

function output(p) {
  if (typeof p !== 'string' || !p) fail('缺少输出文件路径');
  const abs = path.resolve(p);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return abs;
}

function separateOutput(src, dest) {
  if (typeof dest !== 'string' || !dest) fail('缺少输出文件路径');
  const abs = path.resolve(dest);
  const target = fs.statSync(abs, { throwIfNoEntry: false });
  if (abs === src || (target && fs.realpathSync(abs) === fs.realpathSync(src))) {
    fail('输出路径不能指向原文件');
  }
  if (target) {
    const original = fs.statSync(src);
    if (target.ino && target.ino === original.ino && target.dev === original.dev) fail('输出路径不能指向原文件');
  }
  return output(abs);
}

function writeText(src, dest, text) {
  if (!dest) return console.log(text);
  const out = separateOutput(src, dest);
  fs.writeFileSync(out, text);
  done(out);
}

async function readFormat(format, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof UserError) throw err;
    fail(`无法读取 ${format}：${String(err.message || err).split(/\r?\n/, 1)[0]}`);
  }
}

function done(file) {
  const st = fs.statSync(file);
  console.log(`已生成: ${path.relative(process.cwd(), file) || file} (${(st.size / 1024).toFixed(1)} KB)`);
}

/** "1-3,5" → [1,2,3,5] within 1..max */
function pageList(spec, max) {
  if (!spec || spec === true) return Array.from({ length: max }, (_, i) => i + 1);
  const out = [];
  for (const part of String(spec).split(',')) {
    const m = part.trim().match(/^(\d+)(?:-(\d+))?$/);
    if (!m) fail(`页码格式不对: ${part}（示例: 1-3,5）`);
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let p = Math.max(1, Math.min(a, b)); p <= Math.min(max, Math.max(a, b)); p++) out.push(p);
  }
  if (!out.length) fail(`页码超出范围（共 ${max} 页）`);
  return out;
}

/** Display width: CJK characters count double. */
function textWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += /[ᄀ-￿]/.test(ch) ? 2 : 1;
  return w;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// PDF

async function loadPdfjs() {
  // pdfjs warns about optional canvas support it does not need for text.
  const warn = console.warn;
  const log = console.log;
  console.warn = () => {};
  console.log = (...a) => (String(a[0]).startsWith('Warning') ? undefined : log(...a));
  try {
    return await import(pathToFileURL(path.join(RUNTIME, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs')).href);
  } finally {
    console.warn = warn;
    console.log = log;
  }
}

function runWindowsPdf(file, pages, { lang, outDir, fd } = {}) {
  const executable = path.join(RUNTIME, '..', 'tools', 'bin', 'office-pdf-windows.exe');
  const mode = outDir ? 'images' : 'ocr';
  const args = [file, pages.join(','), fd === undefined ? mode : `${mode}-plain`];
  if (outDir || lang) args.push(outDir || lang);
  return spawnSync(executable, args, {
    encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    ...(fd === undefined ? {} : { stdio: [0, fd, 2] })
  });
}

function windowsPdfError(result, outDir) {
  fail(`Windows PDF ${outDir ? '渲染' : 'OCR'}失败：${result.error?.code === 'ETIMEDOUT'
    ? '处理超时，请使用 --pages 缩小范围'
    : (result.stderr || result.stdout || result.error?.message || `退出码 ${result.status}`).trim()}`);
}

function windowsPdf(file, pages, { lang, outDir } = {}) {
  const result = runWindowsPdf(file, pages, { lang, outDir });
  // Restricted Windows tokens can launch the helper but cannot create a new
  // child stdio pipe. Fall back to the already-open output, not a wider token.
  if (['EPERM', 'EACCES'].includes(result.error?.code)) return null;
  // WinRT PDF can terminate its host with STATUS_ACCESS_VIOLATION during
  // shutdown. Only recover once the backend committed an exact receipt.
  const shutdownCrash = (result.status >>> 0) === 0xc0000005;
  if (result.error || (result.status !== 0 && !shutdownCrash)) {
    windowsPdfError(result, outDir);
  }
  try {
    const { complete, rows } = JSON.parse(result.stdout);
    const validRow = outDir ? (row) => {
      const file = path.join(outDir, `page-${row.page}.png`);
      return Number.isSafeInteger(row.bytes) && row.bytes > 8 && fs.statSync(file).size === row.bytes;
    } : (row) => typeof row.text === 'string' && typeof row.error === 'string';
    if (complete !== true || !Array.isArray(rows) || rows.length !== pages.length ||
        !rows.every((row, i) => row?.page === pages[i] && validRow(row))) throw new Error('invalid receipt');
    return new Map(rows.map((row) => [row.page, row]));
  } catch {
    fail(shutdownCrash ? 'Windows PDF 系统进程异常退出，未收到完整结果' : 'Windows PDF 工具返回了不完整的结果');
  }
}

const hasPdfText = ({ text }) => /[\p{L}\p{N}]/u.test(text);
const pdfMissed = (part) => part.ocr === '' ? !hasPdfText(part) : !part.text && !part.ocr;
function formatPdfParts(parts) {
  return parts.map((part) => {
    const { page, text, ocr, pendingOcr } = part;
    const content = [
      text && (ocr || pendingOcr ? `[文字层]\n${text}` : text),
      ocr && `[OCR，仅供参考；公式和图表请核对原页]\n${ocr}`,
      pdfMissed(part) && '[未提取到文字]'
    ].filter(Boolean).join('\n');
    return `--- 第 ${page} 页 ---\n${content}`;
  }).join('\n\n');
}

async function pdfText(file, opt) {
  if (opt.ocr && opt['no-ocr']) fail('--ocr 和 --no-ocr 不能同时使用');
  if (opt.lang === true) fail('--lang 需要语言标签，例如 en-US');
  const windows = process.platform === 'win32';
  if (!windows && (opt.ocr || opt.lang)) fail('当前平台不支持内置 PDF OCR');
  if (opt['no-ocr'] && opt.lang) fail('--no-ocr 不能和 --lang 一起使用');
  const pdfjs = await loadPdfjs();
  const dir = path.join(RUNTIME, 'node_modules/pdfjs-dist');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(fs.readFileSync(file)),
    cMapUrl: `${dir}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${dir}/standard_fonts/`,
    verbosity: 0
  }).promise;
  const parts = [];
  try {
    for (const n of pageList(opt.pages, doc.numPages)) {
      const part = { page: n, text: '' };
      parts.push(part);
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = '';
      let lastY = null;
      for (const item of content.items) {
        if (!('str' in item)) continue;
        const y = item.transform[5];
        if (lastY !== null && Math.abs(y - lastY) > 2) text += '\n';
        text += item.str;
        if (item.hasEOL) text += '\n';
        lastY = y;
      }
      part.text = text.replace(/\n{3,}/g, '\n\n').trim();
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }

  if (parts.some((part) => part.text)) {
    const hint = windows
      ? '请用 office pdf images 导出相关页核对；--ocr --pages 可补充整页 OCR，但不能代替原页。'
      : '可用 office pdf images 导出相关页核对；不要把文字层视为公式或图表的完整转录。';
    console.error(`提示: 文字层可能漏掉手写、图片和绘制的公式，即使正文可读。${hint}`);
  }
  const needsOcr = opt.ocr ? parts : parts.filter((part) => !hasPdfText(part));
  if (windows && !opt['no-ocr'] && needsOcr.length) {
    const pending = [...new Set(needsOcr.map((part) => part.page))];
    let recognized;
    try {
      recognized = windowsPdf(file, pending, { lang: opt.lang });
    } catch (err) {
      if (!(err instanceof UserError) || !parts.some(hasPdfText)) throw err;
      console.error(`提示: ${err.message}`);
    }
    if (recognized === null) {
      const scanned = new Set(pending);
      const readable = parts.flatMap((part) => !scanned.has(part.page) ? [part] :
        part.text ? [{ ...part, pendingOcr: true }] : []);
      return { text: formatPdfParts(readable), pending };
    }
    for (const part of needsOcr) {
      const row = recognized?.get(part.page);
      if (row?.error) console.error(`提示: 第 ${part.page} 页 OCR 失败：${row.error}`);
      part.ocr = row?.text.trim() || '';
      if (row && !row.error && !part.ocr && hasPdfText(part)) {
        console.error(`提示: 第 ${part.page} 页 OCR 未识别到文字，已保留文字层。`);
      }
    }
  }
  const missing = parts.filter(pdfMissed);
  if (missing.length) {
    const hint = `第 ${[...new Set(missing.map((part) => part.page))].join(', ')} 页未提取到文字`
      + '；可能是扫描件、图片型 PDF 或空白页，可用 office pdf images 导出原页核对。';
    if (windows && !opt['no-ocr'] && missing.length === parts.length) fail(hint);
    console.error(`提示: ${hint}`);
  }
  return { text: formatPdfParts(parts) };
}

async function pdfPageImages(src, dir, pages, document, PDFDocument) {
  const render = (bin, args) => {
    const result = spawnSync(bin, args, { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (result.error?.code === 'ENOENT' && bin === 'pdftoppm') fail('当前 Linux 环境缺少 pdftoppm，无法导出 PDF 页图');
    if (result.error || result.status !== 0) {
      const detail = (result.stderr || result.error?.message || `退出码 ${result.status}`).trim();
      fail(`PDF 原页渲染失败：${detail}`);
    }
  };
  const temp = fs.mkdtempSync(path.join(dir, '.office-pdf-'));
  try {
    for (const page of pages) {
      const image = path.join(temp, `page-${page}.png`);
      if (process.platform === 'darwin') {
        const one = await PDFDocument.create();
        const [copied] = await one.copyPages(document, [page - 1]);
        one.addPage(copied);
        const scale = Math.min(2.5, 4000 / Math.max(copied.getWidth(), copied.getHeight()));
        copied.scale(scale, scale);
        const pdf = path.join(temp, 'page.pdf');
        fs.writeFileSync(pdf, await one.save());
        render('/usr/bin/sips', ['-s', 'format', 'png', pdf, '--out', image]);
      } else if (process.platform === 'linux') {
        render('pdftoppm', ['-f', String(page), '-l', String(page), '-singlefile', '-scale-to', '2400', '-png',
          src, image.slice(0, -4)]);
      } else {
        fail('当前平台不支持 PDF 原页导出');
      }
      const png = fs.statSync(image, { throwIfNoEntry: false });
      if (!png?.isFile() || png.size < 8) fail(`第 ${page} 页未生成有效图片`);
      // A file created after the initial check must not be overwritten either.
      fs.copyFileSync(image, path.join(dir, `page-${page}.png`), fs.constants.COPYFILE_EXCL);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function pdf(cmd, { pos, opt, detected }) {
  const { PDFDocument, degrees } = lib('pdf-lib');
  const load = async (f) => PDFDocument.load(fs.readFileSync(f), { ignoreEncryption: true });
  switch (cmd) {
    case 'info': {
      const f = input(pos[0], ['.pdf']);
      const doc = await load(f);
      const page = doc.getPage(0);
      const { width, height } = page.getSize();
      console.log(JSON.stringify({
        文件: path.basename(f),
        页数: doc.getPageCount(),
        标题: doc.getTitle() || null,
        作者: doc.getAuthor() || null,
        首页尺寸: `${Math.round(width * 0.3528)}×${Math.round(height * 0.3528)} mm`,
        大小KB: Math.round(fs.statSync(f).size / 1024)
      }, null, 2));
      return;
    }
    case 'text': {
      const src = input(pos[0], detected ? undefined : FORMATS.pdf);
      const out = opt.out ? separateOutput(src, opt.out) : null;
      const { text, pending } = await readFormat('PDF', () => pdfText(src, opt));
      if (pending) {
        const fd = out ? fs.openSync(out, 'w') : 1;
        try {
          if (text) fs.writeSync(fd, `${text}\n\n`);
          const result = runWindowsPdf(src, pending, { lang: opt.lang, fd });
          if (result.error || result.status !== 0) {
            if (!text) windowsPdfError(result);
            console.error('提示: 部分页面 OCR 失败，已保留可读的内嵌文字；可用 office pdf images 核对原页。');
          }
        } finally {
          if (out) fs.closeSync(fd);
        }
        if (out) done(out);
      } else if (out) {
        fs.writeFileSync(out, text);
        done(out);
      } else console.log(text);
      return;
    }
    case 'images': {
      const src = input(pos[0], ['.pdf']);
      if (!pos[1]) fail('缺少输出目录');
      const dir = path.resolve(pos[1]);
      const document = await readFormat('PDF', () => load(src));
      const pages = [...new Set(pageList(opt.pages, document.getPageCount()))];
      const files = pages.map((n) => path.join(dir, `page-${n}.png`));
      for (const file of files) if (fs.existsSync(file)) fail(`不覆盖已有图片：${file}`);
      fs.mkdirSync(dir, { recursive: true });
      if (process.platform !== 'win32') {
        await pdfPageImages(src, dir, pages, document, PDFDocument);
      } else if (windowsPdf(src, pages, { outDir: dir }) === null) {
        const result = runWindowsPdf(src, pages, { outDir: dir, fd: 1 });
        if (result.error || result.status !== 0) windowsPdfError(result, dir);
      }
      for (const file of files) done(file);
      return;
    }
    case 'merge': {
      const out = output(pos[0]);
      if (pos.length < 3) fail('至少需要两个要合并的 PDF');
      const merged = await PDFDocument.create();
      for (const f of pos.slice(1)) {
        const src = await load(input(f, ['.pdf']));
        for (const p of await merged.copyPages(src, src.getPageIndices())) merged.addPage(p);
      }
      fs.writeFileSync(out, await merged.save());
      done(out);
      return;
    }
    case 'pages': {
      const src = await load(input(pos[0], ['.pdf']));
      const nums = pageList(pos[1], src.getPageCount());
      const out = output(pos[2]);
      const doc = await PDFDocument.create();
      for (const p of await doc.copyPages(src, nums.map((n) => n - 1))) doc.addPage(p);
      fs.writeFileSync(out, await doc.save());
      done(out);
      return;
    }
    case 'split': {
      const f = input(pos[0], ['.pdf']);
      const src = await load(f);
      if (!pos[1]) fail('缺少输出目录');
      const dir = path.resolve(pos[1]);
      fs.mkdirSync(dir, { recursive: true });
      const base = path.basename(f, '.pdf');
      for (let i = 0; i < src.getPageCount(); i++) {
        const doc = await PDFDocument.create();
        const [p] = await doc.copyPages(src, [i]);
        doc.addPage(p);
        fs.writeFileSync(path.join(dir, `${base}_第${i + 1}页.pdf`), await doc.save());
      }
      console.log(`已拆分为 ${src.getPageCount()} 个文件，位于 ${path.relative(process.cwd(), dir) || dir}`);
      return;
    }
    case 'rotate': {
      const doc = await load(input(pos[0], ['.pdf']));
      const angle = Number(pos[1]);
      if (![90, 180, 270].includes(angle)) fail('旋转角度只能是 90、180 或 270');
      const out = output(pos[2]);
      for (const n of pageList(opt.pages, doc.getPageCount())) {
        const page = doc.getPage(n - 1);
        page.setRotation(degrees((page.getRotation().angle + angle) % 360));
      }
      fs.writeFileSync(out, await doc.save());
      done(out);
      return;
    }
    case 'from-images': {
      const out = output(pos[0]);
      if (pos.length < 2) fail('至少需要一张图片');
      const doc = await PDFDocument.create();
      const A4 = [595.28, 841.89];
      for (const f of pos.slice(1)) {
        const file = input(f, ['.jpg', '.jpeg', '.png']);
        const bytes = fs.readFileSync(file);
        const img = /\.png$/i.test(file) ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
        const landscape = img.width > img.height;
        const [pw, ph] = landscape ? [A4[1], A4[0]] : A4;
        const scale = Math.min((pw - 40) / img.width, (ph - 40) / img.height, 1);
        const w = img.width * scale;
        const h = img.height * scale;
        doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
      }
      fs.writeFileSync(out, await doc.save());
      done(out);
      return;
    }
    default:
      fail(`未知的 pdf 命令: ${cmd}`);
  }
}

// ---------------------------------------------------------------------------
// Markdown → HTML / PDF (rendered by Chromium for correct CJK typesetting)

function runsToHtml(runs) {
  return runs.map((r) => {
    let t = escapeHtml(r.text);
    if (r.code) t = `<code>${t}</code>`;
    if (r.bold) t = `<strong>${t}</strong>`;
    if (r.italic) t = `<em>${t}</em>`;
    if (r.link) t = `<a href="${escapeHtml(r.link)}">${t}</a>`;
    return t;
  }).join('');
}

/** Nested <ol>/<ul> from flat items carrying an indent level. */
function listToHtml(items) {
  let html = '';
  const stack = [];
  for (const it of items) {
    const tag = it.ordered ? 'ol' : 'ul';
    while (stack.length > it.level + 1) html += `</li></${stack.pop()}>`;
    if (stack.length === it.level + 1 && stack[stack.length - 1] !== tag) html += `</li></${stack.pop()}>`;
    if (stack.length === it.level + 1) html += '</li>';
    while (stack.length < it.level + 1) {
      html += `<${tag}>`;
      stack.push(tag);
    }
    html += `<li>${runsToHtml(it.runs)}`;
  }
  while (stack.length) html += `</li></${stack.pop()}>`;
  return html;
}

function markdownToHtml(source, title) {
  const body = md.parse(source).map((b) => {
    switch (b.type) {
      case 'heading': return `<h${b.level}>${runsToHtml(b.runs)}</h${b.level}>`;
      case 'paragraph': return `<p>${runsToHtml(b.runs)}</p>`;
      case 'quote': return `<blockquote>${runsToHtml(b.runs)}</blockquote>`;
      case 'code': return `<pre><code>${escapeHtml(b.text)}</code></pre>`;
      case 'hr': return '<hr>';
      case 'pagebreak': return '<div class="pagebreak"></div>';
      case 'table': return `<table><thead><tr>${b.header.map((c) => `<th>${runsToHtml(c)}</th>`).join('')}</tr></thead><tbody>${b.rows.map((r) => `<tr>${b.header.map((_, i) => `<td>${runsToHtml(r[i] || [{ text: '' }])}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      case 'list': return listToHtml(b.items);
      default: return '';
    }
  }).join('\n');
  return htmlPage(body, title);
}

function htmlPage(body, title) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title || '')}</title><style>
@page { size: A4; margin: 22mm 20mm; }
body { font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif; font-size: 11pt; line-height: 1.75; color: #1a1a1a; }
h1 { font-size: 20pt; text-align: center; margin: 0 0 18pt; }
h2 { font-size: 15pt; margin: 18pt 0 8pt; border-bottom: 1px solid #ddd; padding-bottom: 3pt; }
h3 { font-size: 13pt; margin: 14pt 0 6pt; }
p { margin: 0 0 8pt; text-align: justify; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0 12pt; font-size: 10pt; page-break-inside: avoid; }
th, td { border: 1px solid #999; padding: 4pt 6pt; text-align: left; }
th { background: #f0f0f0; }
code { font-family: Menlo, Consolas, monospace; font-size: 9.5pt; background: #f4f4f4; padding: 0 3pt; }
pre { background: #f6f6f6; padding: 8pt; white-space: pre-wrap; border-radius: 3pt; }
pre code { background: none; padding: 0; }
blockquote { margin: 8pt 0; padding: 2pt 10pt; border-left: 3pt solid #ccc; color: #555; }
.pagebreak { page-break-after: always; }
img { max-width: 100%; }
</style></head><body>${body}</body></html>`;
}

/**
 * Print an HTML file to PDF with Chromium. Inside CoCode the running app does
 * the rendering (agent commands are sandboxed and cannot open windows): the job is
 * dropped into CODEXAGENT_RENDER_QUEUE and the app writes a new PDF next to `out`.
 * Outside the app (development), the app binary is started in `--render-pdf` mode.
 */
async function htmlToPdf(htmlFile, out) {
  const queue = process.env.CODEXAGENT_RENDER_QUEUE;
  if (queue && fs.existsSync(queue)) return renderViaApp(queue, path.resolve(htmlFile), out);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const appArgs = process.env.CODEXAGENT_APP_DIR ? [process.env.CODEXAGENT_APP_DIR] : [];
  const r = spawnSync(process.execPath, [...appArgs, '--render-pdf', htmlFile, out], { env, encoding: 'utf-8', timeout: 120000 });
  if (r.status !== 0 || !fs.existsSync(out)) fail(`转换 PDF 失败: ${(r.stderr || r.stdout || '').trim() || '渲染进程异常退出'}`);
}

async function renderViaApp(queue, htmlFile, out) {
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // The app only creates new files, so render to a temporary name and move it.
  const tmpOut = path.join(path.dirname(out), `.office-${id}.pdf`);
  const job = path.join(queue, `${id}.job.json`);
  fs.writeFileSync(`${job}.tmp`, JSON.stringify({ input: htmlFile, output: tmpOut }));
  fs.renameSync(`${job}.tmp`, job);
  const doneFile = path.join(queue, `${id}.done.json`);
  const deadline = Date.now() + 120000;
  while (!fs.existsSync(doneFile)) {
    if (Date.now() > deadline) {
      fs.rmSync(job, { force: true });
      fail('转换 PDF 超时：请确认 CoCode 正在运行');
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  const result = JSON.parse(fs.readFileSync(doneFile, 'utf-8'));
  fs.rmSync(doneFile, { force: true });
  if (!result.ok) {
    fs.rmSync(tmpOut, { force: true });
    fail(`转换 PDF 失败: ${result.error}`);
  }
  fs.renameSync(tmpOut, out);
}

function tmpHtml(html, near) {
  // Next to the output: the workspace is always writable, even inside the sandbox.
  const file = path.join(path.dirname(near), `.office-${process.pid}-${Date.now()}.html`);
  fs.writeFileSync(file, html);
  return file;
}

async function mdCmd(cmd, { pos }) {
  const f = input(pos[0], ['.md', '.markdown', '.txt', '.html', '.htm']);
  const isHtml = /\.html?$/i.test(f);
  const html = isHtml ? fs.readFileSync(f, 'utf-8') : markdownToHtml(fs.readFileSync(f, 'utf-8'), path.basename(f));
  if (cmd === 'to-html') {
    const out = output(pos[1]);
    fs.writeFileSync(out, html);
    done(out);
  } else if (cmd === 'to-pdf') {
    const out = output(pos[1]);
    const tmp = isHtml ? f : tmpHtml(html, out);
    try {
      await htmlToPdf(tmp, out);
    } finally {
      if (!isHtml) fs.rmSync(tmp, { force: true });
    }
    done(out);
  } else fail(`未知的 md 命令: ${cmd}`);
}

// ---------------------------------------------------------------------------
// Word

function docxFromMarkdown(source, opt) {
  const d = lib('docx');
  const serif = opt.font !== 'hei';
  const body = { ascii: 'Times New Roman', hAnsi: 'Times New Roman', eastAsia: serif ? '宋体' : '微软雅黑' };
  const heading = { ascii: 'Arial', hAnsi: 'Arial', eastAsia: serif ? '黑体' : '微软雅黑' };
  const mono = { ascii: 'Consolas', hAnsi: 'Consolas', eastAsia: '等线' };

  const runs = (rs, extra = {}) => rs.map((r) => new d.TextRun({
    text: r.text,
    bold: r.bold || extra.bold,
    italics: r.italic || extra.italics,
    font: r.code ? mono : extra.font,
    color: r.link ? '1F4E79' : extra.color,
    underline: r.link ? {} : undefined,
    size: extra.size
  }));
  const HEADINGS = [d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3, d.HeadingLevel.HEADING_4, d.HeadingLevel.HEADING_5, d.HeadingLevel.HEADING_6];
  const border = { style: d.BorderStyle.SINGLE, size: 4, color: '808080' };

  const children = [];
  let firstH1 = true;
  for (const b of md.parse(source)) {
    if (b.type === 'heading') {
      const isTitle = b.level === 1 && firstH1;
      if (b.level === 1) firstH1 = false;
      children.push(new d.Paragraph({ heading: HEADINGS[b.level - 1], alignment: isTitle ? d.AlignmentType.CENTER : undefined, children: runs(b.runs) }));
    } else if (b.type === 'paragraph') {
      children.push(new d.Paragraph({ children: runs(b.runs), indent: { firstLine: 480 } }));
    } else if (b.type === 'quote') {
      children.push(new d.Paragraph({ children: runs(b.runs, { italics: true, color: '555555' }), indent: { left: 480 } }));
    } else if (b.type === 'code') {
      for (const line of b.text.split('\n')) {
        children.push(new d.Paragraph({ children: [new d.TextRun({ text: line || ' ', font: mono, size: 20 })], shading: { type: d.ShadingType.CLEAR, fill: 'F2F2F2' }, spacing: { after: 0 } }));
      }
    } else if (b.type === 'list') {
      for (const it of b.items) {
        children.push(new d.Paragraph(it.ordered
          ? { children: runs(it.runs), numbering: { reference: 'ordered', level: it.level } }
          : { children: runs(it.runs), bullet: { level: it.level } }));
      }
    } else if (b.type === 'table') {
      // Full text width of an A4 page with the section margins below (twips).
      const total = 11906 - 2 * 1600;
      const colWidth = Math.floor(total / b.header.length);
      const cell = (rs, header) => new d.TableCell({
        width: { size: colWidth, type: d.WidthType.DXA },
        children: [new d.Paragraph({ children: runs(rs, header ? { bold: true } : {}) })],
        shading: header ? { type: d.ShadingType.CLEAR, fill: 'E7E6E6' } : undefined,
        margins: { top: 60, bottom: 60, left: 100, right: 100 }
      });
      children.push(new d.Table({
        width: { size: total, type: d.WidthType.DXA },
        columnWidths: b.header.map(() => colWidth),
        layout: d.TableLayoutType.FIXED,
        borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border },
        rows: [
          new d.TableRow({ tableHeader: true, children: b.header.map((c) => cell(c, true)) }),
          ...b.rows.map((r) => new d.TableRow({ children: b.header.map((_, i) => cell(r[i] || [{ text: '' }], false)) }))
        ]
      }));
      children.push(new d.Paragraph(''));
    } else if (b.type === 'hr') {
      children.push(new d.Paragraph({ border: { bottom: border } }));
    } else if (b.type === 'pagebreak') {
      children.push(new d.Paragraph({ children: [new d.PageBreak()] }));
    }
  }

  return new d.Document({
    styles: {
      default: { document: { run: { font: body, size: 24 }, paragraph: { spacing: { line: 360, after: 120 } } } },
      paragraphStyles: [1, 2, 3, 4, 5, 6].map((n) => ({
        id: `Heading${n}`, name: `Heading ${n}`, basedOn: 'Normal', next: 'Normal', quickFormat: true,
        run: { font: heading, bold: true, size: [36, 30, 28, 26, 24, 24][n - 1], color: '000000' },
        paragraph: { spacing: { before: n === 1 ? 240 : 200, after: 120 } }
      }))
    },
    numbering: {
      config: [{
        reference: 'ordered',
        levels: [0, 1, 2, 3, 4].map((level) => ({ level, format: d.LevelFormat.DECIMAL, text: `%${level + 1}.`, alignment: d.AlignmentType.START, style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } } }))
      }]
    },
    sections: [{
      properties: { page: { margin: { top: 1440, bottom: 1440, left: 1600, right: 1600 } } },
      footers: { default: new d.Footer({ children: [new d.Paragraph({ alignment: d.AlignmentType.CENTER, children: [new d.TextRun({ children: [d.PageNumber.CURRENT] })] })] }) },
      children
    }]
  });
}

async function readWordInput(file, { detected, allowEmpty = false } = {}) {
  const bytes = fs.readFileSync(file);
  if (detected === 'binary' || (path.extname(file).toLowerCase() === '.doc' && !bytes.subarray(0, 2).equals(Buffer.from('PK')))) {
    let text;
    try {
      text = require('./lib/legacy-doc.cjs').readLegacyDoc(bytes);
    } catch (err) {
      fail(`无法读取旧版 .doc：${err.message}`);
    }
    if (!text) {
      const missing = '未提取到可读的文档文字；图片、扫描内容或嵌入对象需核对原文档';
      if (!allowEmpty) fail(missing);
      text = `[${missing}]`;
    }
    const html = text.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('\n');
    return { text, html };
  }
  return {
    async getText() {
      const { readDocxText } = require('./lib/docx-text.cjs');
      const { text, hasVisuals } = await readDocxText(await lib('jszip').loadAsync(bytes));
      const note = hasVisuals ? '[文档含图片或嵌入对象；其中的公式和文字需核对原文档]' : '';
      return [text, note].filter(Boolean).join('\n\n') || '[文档没有可提取的文字]';
    },
    async getHtml() {
      const r = await lib('mammoth').convertToHtml({ buffer: bytes });
      return r.value;
    }
  };
}

async function word(cmd, { pos, opt, detected }) {
  switch (cmd) {
    case 'text': {
      const src = input(pos[0], detected ? undefined : FORMATS.word);
      const text = await readFormat('Word 文档', async () => {
        const doc = await readWordInput(src, { detected, allowEmpty: true });
        return doc.text !== undefined ? doc.text : doc.getText();
      });
      writeText(src, opt.out, text);
      return;
    }
    case 'html': {
      const src = input(pos[0], FORMATS.word);
      const doc = await readWordInput(src);
      const html = doc.html !== undefined ? doc.html : await doc.getHtml();
      const out = separateOutput(src, pos[1]);
      fs.writeFileSync(out, htmlPage(html, path.basename(pos[0])));
      done(out);
      return;
    }
    case 'from-md': {
      const src = fs.readFileSync(input(pos[0], ['.md', '.markdown', '.txt']), 'utf-8');
      const out = output(pos[1]);
      fs.writeFileSync(out, await lib('docx').Packer.toBuffer(docxFromMarkdown(src, opt)));
      done(out);
      return;
    }
    case 'to-pdf': {
      const src = input(pos[0], FORMATS.word);
      const doc = await readWordInput(src);
      const html = doc.html !== undefined ? doc.html : await doc.getHtml();
      const out = separateOutput(src, pos[1]);
      const tmp = tmpHtml(htmlPage(html, path.basename(pos[0])), out);
      try {
        await htmlToPdf(tmp, out);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      done(out);
      console.error('提示: 转换基于文档内容重新排版，复杂版式（文本框、页眉页脚、分栏）可能与原文件不同。');
      return;
    }
    default:
      fail(`未知的 word 命令: ${cmd}`);
  }
}

// ---------------------------------------------------------------------------
// Excel

function cellText(v, showFormula = false) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    if (!Number.isFinite(v.getTime())) return '[无效日期]';
    const iso = v.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  if (typeof v === 'object') {
    if (v.result !== undefined && v.result !== null) return cellText(v.result);
    if ('formula' in v || 'sharedFormula' in v) {
      return showFormula ? (v.formula ? `[无缓存结果: =${v.formula}]` : `[无缓存结果: 共享公式 ${v.sharedFormula}]`) : '';
    }
    if ('text' in v) return String(v.text);
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if ('error' in v) return String(v.error);
    return JSON.stringify(v);
  }
  return String(v);
}

function sheetCellText(cell, showFormula = false) {
  if (!cell) return '';
  // ExcelJS's formula value object omits falsy cached results; cell.result
  // preserves them, including valid zeros and FALSE.
  if (cell.result !== undefined && cell.result !== null) return cellText(cell.result);
  return cellText(cell.value, showFormula);
}

async function loadWorkbook(file, detected) {
  const ExcelJS = lib('exceljs');
  const wb = new ExcelJS.Workbook();
  if (/\.(csv|tsv)$/i.test(file)) {
    const { text, delimiter } = tableInput(fs.readFileSync(file), /\.tsv$/i.test(file));
    await wb.csv.read(require('stream').Readable.from([text]), { parserOptions: { delimiter }, map: (value) => value });
  } else if (detected === 'binary' || /\.xls$/i.test(file)) {
    const bytes = fs.readFileSync(file);
    if (bytes.subarray(0, 2).equals(Buffer.from('PK'))) {
      await wb.xlsx.load(bytes);
    } else {
      let sheets;
      try {
        sheets = require('./lib/legacy-xls.cjs').readLegacyXls(bytes);
      } catch (err) {
        fail(`无法读取旧版 .xls：${err.message}`);
      }
      for (const sheet of sheets) {
        const ws = wb.addWorksheet(sheet.name);
        if (sheet.rows.length) ws.addRows(sheet.rows);
      }
    }
  } else {
    await wb.xlsx.readFile(file);
  }
  return wb;
}

function pickSheet(wb, name) {
  if (!wb.worksheets.length) fail('文件中没有可读取的工作表');
  if (name === true) fail('--sheet 需要工作表名称或编号');
  if (!name) return wb.worksheets[0];
  const ws = wb.getWorksheet(name) || (/^[1-9]\d*$/.test(name) ? wb.worksheets[Number(name) - 1] : null);
  if (!ws) fail(`找不到工作表: ${name}（现有: ${wb.worksheets.map((w) => w.name).join('、')}）`);
  return ws;
}

function sheetRows(ws) {
  const rows = [];
  const width = ws.columnCount;
  ws.eachRow({ includeEmpty: true }, (row) => {
    const vals = [];
    for (let c = 1; c <= width; c++) vals.push(sheetCellText(row.findCell(c)));
    rows.push(vals);
  });
  return rows;
}

function csvEscape(s) {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function integerOption(opts, name, fallback, max) {
  if (opts[name] === undefined) return fallback;
  const n = Number(opts[name]);
  if (opts[name] === true || !/^[1-9]\d*$/.test(opts[name]) || !Number.isSafeInteger(n) || n > max) {
    fail(`--${name} 需要 1 至 ${max} 之间的整数`);
  }
  return n;
}

async function excel(cmd, { pos, opt, detected }) {
  switch (cmd) {
    case 'info': {
      const src = input(pos[0], FORMATS.excel);
      const wb = await readFormat('表格', () => loadWorkbook(src));
      console.log(JSON.stringify(wb.worksheets.map((ws) => ({ 工作表: ws.name, 行数: ws.actualRowCount, 列数: ws.actualColumnCount })), null, 2));
      return;
    }
    case 'preview': {
      const src = input(pos[0], detected ? undefined : FORMATS.excel);
      const wb = await readFormat('表格', () => loadWorkbook(src, detected));
      const ws = pickSheet(wb, opt.sheet);
      const limit = integerOption(opt, 'rows', 30, 1000);
      const start = integerOption(opt, 'start', 1, 1048576);
      const columnLimit = integerOption(opt, 'cols', 30, 256);
      const firstCol = integerOption(opt, 'start-col', 1, 16384);
      const rows = ws.rowCount;
      const cols = ws.columnCount;
      const out = [`工作表「${ws.name}」共 ${rows} 行 × ${cols} 列${wb.worksheets.length > 1 ? `；全部工作表: ${wb.worksheets.map((w) => w.name).join('、')}` : ''}`];
      if (!rows || !cols) {
        out.push('（空工作表）');
      } else if (start > rows || firstCol > cols) {
        fail(`预览起点超出工作表范围（${rows} 行 × ${cols} 列）`);
      } else {
        const end = Math.min(rows, start + limit - (start === 1 ? 0 : 1));
        const lastCol = Math.min(cols, firstCol + columnLimit - 1);
        const shownWidth = lastCol - firstCol + 1;
        out.push(`显示第 ${start}–${end} 行、第 ${firstCol}–${lastCol} 列`);
        const fmt = (values) => `| ${values.map((s) => s.replace(/\|/g, '\\|').replace(/\r\n?|\n/g, ' ↵ ')).join(' | ')} |`;
        const rowValues = (r) => {
          const row = ws.findRow(r);
          return Array.from({ length: shownWidth }, (_, i) => sheetCellText(row?.findCell(firstCol + i), true));
        };
        const budget = opt.out ? 4 * 1024 * 1024 : 48 * 1024;
        const header = start === 1 && firstCol === 1 && fmt(rowValues(start));
        const firstRowIsHeader = header && Buffer.byteLength(header) < budget / 2;
        if (firstRowIsHeader) out.push(header);
        else out.push(fmt(['行号', ...Array.from({ length: shownWidth }, (_, i) => `列 ${firstCol + i}`)]));
        out.push(`|${' --- |'.repeat(shownWidth + (firstRowIsHeader ? 0 : 1))}`);
        let used = Buffer.byteLength(out.join('\n'));
        let reached = firstRowIsHeader ? start : start - 1;
        for (let r = firstRowIsHeader ? start + 1 : start; r <= end; r++) {
          const vals = rowValues(r);
          const line = fmt(firstRowIsHeader ? vals : [String(r), ...vals]);
          used += Buffer.byteLength(line) + 1;
          if (used > budget) {
            out.push(`…… 预览已达输出上限，第 ${r} 行起未显示；可用 --start 和较窄的 --cols 继续读取`);
            break;
          }
          out.push(line);
          reached = r;
        }
        if (reached < end) out[1] = `请求第 ${start}–${end} 行、第 ${firstCol}–${lastCol} 列；实际显示至第 ${reached} 行`;
        else if (end < rows || lastCol < cols) out.push('…… 部分数据未显示（用 --start、--rows、--start-col、--cols 查看其他区域）');
      }
      writeText(src, opt.out, out.join('\n'));
      return;
    }
    case 'to-csv': {
      const src = input(pos[0], FORMATS.excel.filter((ext) => !['.csv', '.tsv'].includes(ext)));
      const wb = await readFormat('表格', () => loadWorkbook(src));
      const ws = pickSheet(wb, opt.sheet);
      const out = separateOutput(src, pos[1]);
      // UTF-8 BOM so Excel on Windows opens Chinese text correctly.
      fs.writeFileSync(out, `\uFEFF${sheetRows(ws).map((r) => r.map(csvEscape).join(',')).join('\r\n')}`);
      done(out);
      return;
    }
    case 'from-csv': {
      const file = input(pos[0], ['.csv', '.tsv']);
      const src = await readFormat('表格文本', () => loadWorkbook(file));
      const rows = sheetRows(pickSheet(src));
      if (!rows.length) fail('CSV 是空的');
      const ExcelJS = lib('exceljs');
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet(opt.sheet && opt.sheet !== true ? String(opt.sheet) : 'Sheet1', { views: [{ state: 'frozen', ySplit: 1 }] });
      const numeric = (s) => /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s) && s.replace(/\D/g, '').length <= 15;
      for (const [i, r] of rows.entries()) ws.addRow(i === 0 ? r : r.map((v) => (numeric(v) ? Number(v) : v)));
      const header = ws.getRow(1);
      header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
      header.alignment = { vertical: 'middle', horizontal: 'center' };
      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: rows[0].length } };
      ws.columns.forEach((col, i) => {
        const w = Math.max(...rows.slice(0, 500).map((r) => textWidth(r[i] || '')));
        col.width = Math.min(Math.max(w + 2, 8), 60);
      });
      const out = separateOutput(file, pos[1]);
      await wb.xlsx.writeFile(out);
      done(out);
      return;
    }
    default:
      fail(`未知的 excel 命令: ${cmd}`);
  }
}

// ---------------------------------------------------------------------------
// PowerPoint

async function pptText(file, opt, detected) {
  const bytes = fs.readFileSync(file);
  if (detected === 'binary' || (/\.(ppt|pps|pot)$/i.test(file) && !bytes.subarray(0, 2).equals(Buffer.from('PK')))) {
    let slides;
    try {
      slides = require('./lib/legacy-ppt.cjs').readLegacyPpt(bytes);
    } catch (err) {
      fail(`无法读取旧版 .ppt：${err.message}`);
    }
    if (!slides.length) return '[演示文稿没有幻灯片]';
    return pageList(opt.pages, slides.length).map((page) => {
      const { text, notes } = slides[page - 1];
      return [`--- 第 ${page} 页 ---`, ...text, notes.length ? `[备注] ${notes.join(' ')}` : '',
        !text.length ? '[本页没有可提取的正文；图片、嵌入公式和图表需核对原幻灯片]' : ''].filter(Boolean).join('\n');
    }).join('\n\n');
  }
  const JSZip = lib('jszip');
  const zip = await JSZip.loadAsync(bytes);
  const { readSlideText, PRESENTATION } = require('./lib/pptx-text.cjs');
  const { elements, relationships, relationshipId, xmlPart } = require('./lib/ooxml-parts.cjs');
  const main = (await relationships(zip, '')).find((r) => r.type === 'officeDocument')?.name || 'ppt/presentation.xml';
  const presentation = (await xmlPart(zip, main))?.documentElement;
  if (!presentation || !PRESENTATION.has(presentation.namespaceURI) || presentation.localName !== 'presentation') {
    fail('找不到 PowerPoint 演示文稿结构；文件类型可能有误或文档已损坏');
  }
  const order = [...elements(presentation)].find((n) => PRESENTATION.has(n.namespaceURI) && n.localName === 'sldIdLst');
  const targets = new Map((await relationships(zip, main)).filter((r) => r.type === 'slide').map((r) => [r.id, r.name]));
  const slides = [...elements(order)].filter((n) => PRESENTATION.has(n.namespaceURI) && n.localName === 'sldId');
  if (!slides.length) return '[演示文稿没有幻灯片]';
  const out = [];
  for (const n of pageList(opt.pages, slides.length)) {
    const s = targets.get(relationshipId(slides[n - 1]));
    const slide = s && zip.file(s);
    if (!slide) {
      out.push(`--- 第 ${n} 页 ---\n[此页的幻灯片文件缺失，无法读取]`);
      continue;
    }
    const { lines, hasVisuals } = readSlideText(await slide.async('string'));
    const notePath = (await relationships(zip, s)).find((r) => r.type === 'notesSlide')?.name;
    const notesFile = notePath && zip.file(notePath);
    const notes = notesFile ? readSlideText(await notesFile.async('string'), { notes: true }).lines : [];
    if (hasVisuals) lines.push('[本页含图片或嵌入对象；其中的公式等内容未提取，请核对原幻灯片]');
    if (!lines.length) lines.push('[本页没有可提取的正文]');
    if (notes.length) lines.push(`[备注] ${notes.join(' ')}`);
    out.push([`--- 第 ${n} 页 ---`, ...lines].join('\n'));
  }
  return out.join('\n\n');
}

const PPT_THEMES = {
  light: { bg: 'FFFFFF', title: '1F2937', text: '374151', accent: '2563EB', sub: '6B7280' },
  dark: { bg: '111827', title: 'F9FAFB', text: 'E5E7EB', accent: '60A5FA', sub: '9CA3AF' },
  blue: { bg: 'F0F5FF', title: '1E3A8A', text: '1F2937', accent: '1D4ED8', sub: '475569' }
};

function pptFromMarkdown(source, opt) {
  const PptxGenJS = lib('pptxgenjs');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in
  const t = PPT_THEMES[opt.theme] || PPT_THEMES.light;
  const FONT = 'Microsoft YaHei';
  const blocks = md.parse(source);
  const textOpts = (r) => ({ bold: r.bold, italic: r.italic, fontFace: r.code ? 'Consolas' : FONT, hyperlink: r.link ? { url: r.link } : undefined });

  let slide = null;
  let body = [];
  let tables = [];
  let notes = [];
  const flush = () => {
    if (!slide) return;
    let y = 1.45;
    if (body.length) {
      const h = tables.length ? 2.2 : 5.5;
      slide.addText(body, { x: 0.7, y, w: 11.9, h, fontFace: FONT, fontSize: 20, color: t.text, valign: 'top', fit: 'shrink', paraSpaceAfter: 8 });
      y += h + 0.1;
    }
    for (const tb of tables) {
      const rows = [tb.header.map((c) => ({ text: md.plain(c), options: { bold: true, fill: { color: t.accent }, color: 'FFFFFF' } })), ...tb.rows.map((r) => tb.header.map((_, i) => ({ text: md.plain(r[i] || []) })))];
      slide.addTable(rows, { x: 0.7, y, w: 11.9, fontFace: FONT, fontSize: 14, color: t.text, border: { type: 'solid', pt: 0.75, color: 'BFBFBF' }, autoPage: false });
      y += 0.45 * rows.length + 0.2;
    }
    if (notes.length) slide.addNotes(notes.join('\n'));
    body = [];
    tables = [];
    notes = [];
  };
  const newSlide = (title) => {
    flush();
    slide = pptx.addSlide();
    slide.background = { color: t.bg };
    slide.addShape(pptx.ShapeType.rect, { x: 0.7, y: 1.15, w: 1.2, h: 0.06, fill: { color: t.accent }, line: { color: t.accent } });
    slide.addText(title, { x: 0.7, y: 0.4, w: 11.9, h: 0.75, fontFace: FONT, fontSize: 30, bold: true, color: t.title, fit: 'shrink' });
  };

  let titleDone = false;
  let titleSlide = null;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === 'heading' && b.level === 1 && !titleDone) {
      // Title slide: H1 plus the following paragraph as subtitle.
      titleDone = true;
      flush();
      slide = pptx.addSlide();
      slide.background = { color: t.bg };
      slide.addText(md.plain(b.runs), { x: 0.8, y: 2.4, w: 11.7, h: 1.4, fontFace: FONT, fontSize: 44, bold: true, color: t.title, align: 'center', fit: 'shrink' });
      slide.addShape(pptx.ShapeType.rect, { x: 5.9, y: 3.95, w: 1.5, h: 0.07, fill: { color: t.accent }, line: { color: t.accent } });
      if (blocks[i + 1] && blocks[i + 1].type === 'paragraph') {
        slide.addText(md.plain(blocks[++i].runs), { x: 0.8, y: 4.2, w: 11.7, h: 0.9, fontFace: FONT, fontSize: 20, color: t.sub, align: 'center' });
      }
      titleSlide = slide;
      slide = null;
      continue;
    }
    // Speaker notes right after the title belong to the title slide.
    if (!slide && titleSlide && b.type === 'quote' && /^(备注|notes?)[:：]/i.test(md.plain(b.runs))) {
      titleSlide.addNotes(md.plain(b.runs).replace(/^(备注|notes?)[:：]\s*/i, ''));
      continue;
    }
    if (b.type === 'heading' && b.level <= 2) {
      newSlide(md.plain(b.runs));
      continue;
    }
    if (!slide) newSlide('');
    if (b.type === 'heading') body.push({ text: md.plain(b.runs), options: { bold: true, fontSize: 22, color: t.accent, breakLine: true } });
    else if (b.type === 'paragraph') {
      b.runs.forEach((r, k) => body.push({ text: r.text, options: { ...textOpts(r), breakLine: k === b.runs.length - 1 } }));
    } else if (b.type === 'list') {
      for (const it of b.items) {
        it.runs.forEach((r, k) => body.push({ text: r.text, options: { ...textOpts(r), bullet: k === 0 ? (it.ordered ? { type: 'number' } : true) : undefined, indentLevel: it.level, breakLine: k === it.runs.length - 1 } }));
      }
    } else if (b.type === 'quote') {
      const text = md.plain(b.runs);
      if (/^(备注|notes?)[:：]/i.test(text)) notes.push(text.replace(/^(备注|notes?)[:：]\s*/i, ''));
      else body.push({ text, options: { italic: true, color: t.sub, breakLine: true } });
    } else if (b.type === 'code') body.push({ text: b.text, options: { fontFace: 'Consolas', fontSize: 14, breakLine: true } });
    else if (b.type === 'table') tables.push(b);
  }
  flush();
  return pptx;
}

async function ppt(cmd, { pos, opt, detected }) {
  switch (cmd) {
    case 'text': {
      const src = input(pos[0], detected ? undefined : FORMATS.ppt);
      writeText(src, opt.out, await readFormat('演示文稿', () => pptText(src, opt, detected)));
      return;
    }
    case 'from-md': {
      const src = fs.readFileSync(input(pos[0], ['.md', '.markdown', '.txt']), 'utf-8');
      const out = output(pos[1]);
      await pptFromMarkdown(src, opt).writeFile({ fileName: out });
      done(out);
      return;
    }
    default:
      fail(`未知的 ppt 命令: ${cmd}`);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const [group, cmd, ...rest] = process.argv.slice(2);
  if (!group || group === 'help' || group === '--help' || group === '-h' || (group === 'read' && ['--help', '-h'].includes(cmd))) {
    console.log(HELP);
    return;
  }
  if (group === 'read') {
    const { pos, opt } = parseArgs([cmd, ...rest].filter((arg) => arg !== undefined));
    const src = input(pos[0]);
    const ext = path.extname(src).toLowerCase();
    const readers = { pdf, word, excel, ppt };
    const known = Object.keys(FORMATS).find((key) => FORMATS[key].includes(ext));
    const detected = known ? null : await readFormat('Office 文件结构', () => sniffOffice(src, lib));
    if (detected?.container === 'encrypted') fail('这是加密的 Office 文件，请先在本地解锁再读取');
    const type = known || detected?.kind;
    if (!type) {
      if (['.wps', '.wpt', '.et', '.ett', '.dps', '.dpt'].includes(ext)) {
        fail(`未识别出 ${ext} 中可读取的 Office 兼容结构；请勿仅修改后缀，可用原应用另存为 Word、Excel 或 PowerPoint 的通用格式`);
      }
      fail(`暂不支持直接读取 ${ext || '无扩展名文件'}；用 office help 查看支持格式`);
    }
    await readers[type](type === 'excel' ? 'preview' : 'text', { pos: [src], opt, detected: detected?.container });
    return;
  }
  const args = parseArgs(rest);
  const table = { pdf, word, excel, ppt, md: mdCmd };
  if (!table[group]) fail(`未知类别: ${group}（可用: pdf、word、excel、ppt、md）`);
  if (!cmd) fail(`缺少命令，运行 office help 查看用法`);
  await table[group](cmd, args);
}

main().catch((err) => {
  console.error(err instanceof UserError ? `错误: ${err.message}` : `出错了: ${err.stack || err.message}`);
  process.exit(1);
});

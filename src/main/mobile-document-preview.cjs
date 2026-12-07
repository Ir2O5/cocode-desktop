'use strict';

const path = require('node:path');
const { officeKind, officeLibraries, openDeck, previewOffice } = require('./office-preview.cjs');
const { decodeText } = require('./outputs.cjs');

const TEXT_LIMIT = 1024 * 1024;
const textExt = /\.(txt|md|markdown|mdx|csv|tsv|log|jsonc?|xml|ya?ml|toml|ini|conf|html?|css|scss|svg|[cm]?js|[jt]sx?|py|rb|go|rs|java|kt|swift|php|c|h|cpp|hpp|cs|sh|bash|zsh|ps1|sql|tex|vue)$/i;
const modernSlides = /\.(pptx|pptm|ppsx|ppsm|potx|potm)$/i;

function textPages(text) {
  const pages = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + 12_000);
    if (end < text.length) {
      const line = text.lastIndexOf('\n', end - 1);
      if (line > start + 6_000) end = line + 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages.length ? pages : [''];
}

function createDocumentPreview({ officeRuntime, renderPage }) {
  let loaded;
  async function model({ target, version, name, read }) {
    const key = JSON.stringify([target, version]);
    if (loaded?.key === key) return loaded.data;
    const data = (async () => {
      if (modernSlides.test(name)) return { deck: await openDeck(await read(), officeLibraries(officeRuntime).lib) };
      if (officeKind(name)) {
        const office = await previewOffice(name, await read(), officeRuntime, { textOnly: true });
        if (office.kind === 'table') {
          const pages = office.sheets.flatMap((sheet) => {
            const blocks = [];
            const columnCount = Math.max(0, ...sheet.rows.map((row) => row.length));
            for (let i = 0; i < sheet.rows.length || i === 0; i += 15) {
              const rows = sheet.rows.slice(i, i + 15).map((row) =>
                Array.from({ length: columnCount }, (_, col) => String(row[col] ?? '').slice(0, 240)));
              blocks.push({ kind: 'table', title: sheet.name.slice(0, 80), firstRow: i + 1, rows,
                limited: sheet.totalRows > sheet.rows.length || sheet.totalColumns > columnCount });
            }
            return blocks;
          });
          return { pages };
        }
        if (office.kind === 'slides') return { pages: office.slides.map(({ title, lines, notes }) => ({
          kind: 'text', title: title.slice(0, 250), text: [lines.join('\n'), notes].filter(Boolean).join('\n\n').slice(0, 16_000), contentOnly: true
        })) };
        return { pages: textPages(office.text).map((text) => ({ kind: 'text', text, contentOnly: true })) };
      }
      if (textExt.test(name)) {
        const bytes = await read(TEXT_LIMIT);
        const text = decodeText(bytes);
        return { pages: text === null ? [] : textPages(text).map((part) => ({
          kind: /\.(md|markdown|mdx)$/i.test(name) ? 'markdown' : 'text', text: part, previewedBytes: bytes.length
        })) };
      }
      return { pages: [] };
    })();
    loaded = { key, data };
    try { return await data; }
    catch (err) { if (loaded?.data === data) loaded = undefined; throw err; }
  }
  return async (request) => {
    const { target, version, name, page, read, size } = request;
    try {
      if (/\.pdf$/i.test(name)) {
        return await renderPage('pdf', JSON.stringify([target, version]), page, read);
      }
      const data = await model(request);
      if (data.deck) {
        const deck = await data.deck(page);
        if (!deck.slides.length) return { kind: 'unavailable' };
        const rendered = await renderPage('slide', null, 1, () => deck);
        return { ...rendered, page, total: deck.total, notes: deck.slides[0].notes.slice(0, 12_000) };
      }
      const frame = data.pages?.[page - 1];
      return frame ? { ...frame, page, total: data.pages.length, truncated: frame.previewedBytes < size } : { kind: 'unavailable' };
    } catch (_) {
      return { kind: 'unavailable' };
    }
  };
}

function createPageRenderer({ BrowserWindow }) {
  let window;
  let pdfKey;
  let idle;
  let tail = Promise.resolve();
  let pending = 0;
  const close = () => {
    clearTimeout(idle);
    if (window && !window.isDestroyed()) window.destroy();
    window = undefined;
    pdfKey = undefined;
  };

  async function render(kind, key, page, read) {
    clearTimeout(idle);
    if (!window || window.isDestroyed()) {
      window = new BrowserWindow({
        show: false, width: 1220, height: 1850, useContentSize: true,
        webPreferences: {
          sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false,
          preload: path.join(__dirname, 'mobile-preview-preload.cjs')
        }
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event) => event.preventDefault());
      await window.loadFile(path.join(__dirname, '..', 'renderer', 'mobile-preview.html'));
    }
    const wc = window.webContents;
    const fresh = kind !== 'pdf' || pdfKey !== key;
    if (fresh) {
      const data = await read();
      wc.send('mobile-preview:input', Buffer.isBuffer(data) ? new Uint8Array(data) : data);
    }
    if (kind === 'pdf') {
      const result = await wc.executeJavaScript(`window.renderMobilePdf(${page},${fresh})`);
      pdfKey = key;
      return result;
    }
    const rect = await wc.executeJavaScript('window.renderMobileSlide()');
    const image = await wc.capturePage(rect);
    if (image.isEmpty()) throw new Error('empty slide');
    let content = image.toJPEG(82);
    if (content.length > 540_000) content = image.resize({ width: 850 }).toJPEG(70);
    return { kind: 'page-image', content: content.toString('base64') };
  }
  return (kind, key, page, read) => {
    if (pending >= 4) return Promise.reject(new Error('preview busy'));
    pending++;
    const job = tail.then(async () => {
      let timeout;
      try {
        return await Promise.race([
          render(kind, key, page, read),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('preview timeout')), 30_000); })
        ]);
      } catch (err) { close(); throw err; }
      finally {
        clearTimeout(timeout);
        idle = setTimeout(close, 60_000);
        idle.unref?.();
      }
    });
    tail = job.catch(() => {});
    return job.finally(() => { pending--; });
  };
}

module.exports = { createDocumentPreview, createPageRenderer };

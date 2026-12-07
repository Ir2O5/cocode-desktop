import { getDocument, GlobalWorkerOptions } from './vendor/pdfjs/pdf.mjs';

const vendor = new URL('./vendor/pdfjs/', import.meta.url);
GlobalWorkerOptions.workerSrc = new URL('pdf.worker.mjs', vendor).href;
let next, waiting, pdf, deck;
window.mobilePreviewInput.onData((data) => {
  if (waiting) { const resolve = waiting; waiting = null; resolve(data); }
  else next = data;
});

function input() {
  if (next) { const data = next; next = null; return data; }
  return new Promise((resolve) => { waiting = resolve; });
}

window.renderMobilePdf = async (page, fresh) => {
  if (fresh) {
    if (pdf) await pdf.destroy();
    pdf = await getDocument({
      data: new Uint8Array(await input()), cMapPacked: true, isEvalSupported: false, useWasm: false,
      cMapUrl: new URL('cmaps/', vendor).href, standardFontDataUrl: new URL('standard_fonts/', vendor).href
    }).promise;
  }
  if (page < 1 || page > pdf.numPages) return { kind: 'unavailable' };
  const source = await pdf.getPage(page);
  const base = source.getViewport({ scale: 1 });
  const viewport = source.getViewport({ scale: Math.min(1180 / base.width, 1720 / base.height, 4) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  await source.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
  const jpeg = (quality) => canvas.toDataURL('image/jpeg', quality).split(',')[1];
  const first = jpeg(0.85);
  let content = first.length <= 720_000 ? first : jpeg(0.62);
  if (content.length > 720_000) {
    const mini = document.createElement('canvas');
    mini.width = Math.ceil(canvas.width * 0.7);
    mini.height = Math.ceil(canvas.height * 0.7);
    mini.getContext('2d').drawImage(canvas, 0, 0, mini.width, mini.height);
    content = mini.toDataURL('image/jpeg', 0.65).split(',')[1];
  }
  source.cleanup();
  return { kind: 'page-image', page, total: pdf.numPages, content };
};

function h(tag, attrs = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const element = document.createElement(name);
  element.className = classes.join(' ');
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'text') element.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
    else element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children.flat().filter(Boolean));
  return element;
}

window.renderMobileSlide = async () => {
  const data = await input();
  const stage = document.getElementById('slide');
  if (deck) deck.destroy();
  stage.replaceChildren();
  const ratio = data.size.w / data.size.h;
  stage.style.width = `${Math.max(1, Math.min(1200, Math.floor(1800 * ratio)))}px`;
  deck = window.Features.slideView({ h, tr: (text) => text }).mount(stage, data);
  await Promise.all(Array.from(stage.querySelectorAll('img'), (img) => img.decode().catch(() => {})));
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const box = stage.querySelector('.fp-slide-canvas').getBoundingClientRect();
  return { x: Math.round(box.x), y: Math.round(box.y), width: Math.floor(box.width), height: Math.floor(box.height) };
};

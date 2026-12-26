'use strict';

/*
 * PowerPoint slides rebuilt from the shape tree.
 *
 * `outputs.preview` sends each slide as absolutely positioned boxes (0..1 of
 * the page): text runs with size/colour/alignment, solid fills and outlines,
 * pictures as data URLs, and tables. Drawing them here keeps the layout the
 * user recognises, and every slide is one element with a slide number, so a
 * Ctrl+drag box can say "slide 3, 20% from the left" instead of only a pixel
 * rectangle in the window.
 *
 * Lay out a slide at one CSS pixel per PowerPoint point, then scale the whole
 * page. This keeps line breaks and the positions of shapes at any panel width.
 */
(function () {
  const features = (window.Features = window.Features || {});

  const EMU_PER_POINT = 12700;
  const pct = (v, total) => (total > 0 ? Math.round((v / total) * 1000) / 10 : 0);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  features.slideView = function ({ h, tr }) {
  function mount(host, data) {
    const slides = Array.isArray(data.slides) ? data.slides : [];
    const size = data.size?.w > 0 && data.size?.h > 0 ? data.size : { w: 12192000, h: 6858000 };
    const pageWidth = size.w / EMU_PER_POINT;
    const pageHeight = size.h / EMU_PER_POINT;

    const root = h('div.fp-slides');
    const cards = [];
    for (let i = 0; i < slides.length; i++) {
      const sl = slides[i];
      const card = h('div.fp-slide-card', { 'data-slide': String(i + 1) });
      const notesEl = sl.notes ? h('div.fp-slide-notes', { hidden: true, text: tr('讲稿：{0}', [sl.notes]) }) : null;
      const noteToggle = sl.notes ? h('button.fp-slide-note-toggle', {
        type: 'button',
        text: tr('讲稿'),
        title: tr('显示或隐藏这页的讲稿'),
        onclick: () => { notesEl.hidden = !notesEl.hidden; }
      }) : null;
      const meta = h('div.fp-slide-meta', null,
        h('span.fp-slide-index', { text: tr('幻灯片 {0}', [i + 1]) }),
        noteToggle);
      const canvas = h('div.fp-slide-canvas');
      canvas.style.aspectRatio = `${size.w} / ${size.h}`;
      if (sl.bg) canvas.style.background = sl.bg;
      const page = h('div.fp-slide-page');
      page.style.width = `${pageWidth}px`;
      page.style.height = `${pageHeight}px`;
      for (const item of sl.items || []) page.appendChild(buildItem(item, h, tr));
      canvas.appendChild(page);
      card.append(meta, canvas);
      if (notesEl) card.appendChild(notesEl);
      root.appendChild(card);
      cards.push({ el: canvas, no: i + 1 });
    }
    if (!slides.length) {
      root.appendChild(h('div.fp-note', { text: tr('这个演示文稿没有幻灯片') }));
    }
    host.appendChild(root);
    const scaleTo = (width) => root.style.setProperty('--fp-slide-scale', String(width / pageWidth));
    scaleTo(root.clientWidth);
    const observer = cards.length && new ResizeObserver(([entry]) => scaleTo(entry.contentRect.width));
    if (observer) observer.observe(root);

    function slideAt(rect) {
      let best = null;
      let bestArea = 0;
      for (const card of cards) {
        const r = card.el.getBoundingClientRect();
        const ix = Math.max(0, Math.min(r.right, rect.x + rect.width) - Math.max(r.left, rect.x));
        const iy = Math.max(0, Math.min(r.bottom, rect.y + rect.height) - Math.max(r.top, rect.y));
        const area = ix * iy;
        if (area > bestArea) { bestArea = area; best = { card, r }; }
      }
      if (!best) return null;
      const r = best.r;
      return {
        kind: 'slide',
        page: best.card.no,
        total: cards.length,
        x: pct(clamp(rect.x - r.left, 0, r.width), r.width),
        y: pct(clamp(rect.y - r.top, 0, r.height), r.height),
        w: pct(Math.min(rect.width, r.width), r.width),
        h: pct(Math.min(rect.height, r.height), r.height)
      };
    }

    function destroy() {
      if (observer) observer.disconnect();
    }

    return { slideAt, destroy, pageWidth, pageHeight };
  }

  function buildItem(item, h, tr) {
    let el;
    if (item.type === 'image') {
      el = h('img.fp-slide-img', { src: item.src, alt: '', draggable: false });
    } else if (item.type === 'table') {
      el = h('div.fp-slide-table');
      const table = document.createElement('table');
      for (const row of item.rows || []) {
        const trEl = document.createElement('tr');
        for (const cell of row) {
          const td = document.createElement('td');
          td.textContent = cell.text || '';
          if (cell.fill) td.style.background = cell.fill;
          trEl.appendChild(td);
        }
        table.appendChild(trEl);
      }
      el.appendChild(table);
    } else if (item.type === 'frame') {
      el = h('div.fp-slide-frame', { text: tr('图表') });
    } else {
      el = h('div.fp-slide-text');
      if (item.fill) el.style.background = item.fill;
      if (item.stroke) el.style.boxShadow = `inset 0 0 0 1px ${item.stroke}`;
      if (item.shape === 'ellipse') el.style.borderRadius = '50%';
      else if (item.shape === 'roundRect') el.style.borderRadius = '10px';
      const paragraphs = item.paras || [];
      const body = h('div.fp-slide-text-body');
      const { anchor, insets, wrap } = item.textBox || {};
      if (insets) body.style.inset = insets.map((v) => `${(v || 0) / EMU_PER_POINT}px`).join(' ');
      if (anchor === 'ctr') body.style.justifyContent = 'center';
      if (anchor === 'b') body.style.justifyContent = 'flex-end';
      if (wrap === false) body.classList.add('nowrap');
      for (const para of paragraphs) {
        const p = document.createElement('p');
        p.style.textAlign = para.align === 'ctr' ? 'center' : para.align === 'r' ? 'right' : para.align === 'just' ? 'justify' : 'left';
        const defaultSize = para.size || para.runs?.find((r) => r.size > 0)?.size || 18;
        p.style.fontSize = `${defaultSize}px`;
        p.style.marginLeft = `${(para.marL || 0) / EMU_PER_POINT}px`;
        p.style.marginRight = `${(para.marR || 0) / EMU_PER_POINT}px`;
        if (para.bullet) {
          const dot = document.createElement('span');
          dot.className = 'fp-slide-bullet';
          if (para.indent < 0 && para.marL >= -para.indent) {
            dot.style.position = 'absolute';
            dot.style.left = `${para.indent / EMU_PER_POINT}px`;
          }
          dot.textContent = para.bullet;
          p.appendChild(dot);
        } else if (para.indent) {
          p.style.textIndent = `${para.indent / EMU_PER_POINT}px`;
        }
        for (const run of para.runs || []) {
          if (!run.text) continue;
          const span = document.createElement('span');
          span.textContent = run.text;
          if (run.size) span.style.fontSize = `${run.size}px`;
          if (run.color) span.style.color = run.color;
          if (run.bold) span.style.fontWeight = '700';
          if (run.italic) span.style.fontStyle = 'italic';
          p.appendChild(span);
        }
        if (!p.childNodes.length) p.appendChild(document.createElement('br'));
        body.appendChild(p);
      }
      if (paragraphs.length) el.appendChild(body);
    }
    const { x, y, w, h: height } = item.box;
    el.classList.add('fp-slide-item');
    el.style.left = `${x * 100}%`;
    el.style.top = `${y * 100}%`;
    el.style.width = `${w * 100}%`;
    el.style.height = `${height * 100}%`;
    if (item.transform) el.style.transform = `matrix(${item.transform.join(',')},0,0)`;
    return el;
  }

  return { mount };
  };
})();

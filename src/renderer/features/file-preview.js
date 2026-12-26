'use strict';

/*
 * File preview and box annotations, usable in a panel or a viewer window.
 *
 * It does three things the side panel cannot:
 *   1. previews documents, including PDF/Word frames;
 *   2. lets the user hold Control and drag a rectangle over anything (an image,
 *      a PDF, a rendered DOCX), then type what should change next to the box;
 *   3. turns that pair into the next message: a cropped PNG attachment plus a
 *      note naming the file and the exact region.
 *
 * The crop is taken by the main process from this window's own compositor
 * (webContents.capturePage), so it works for content inside an iframe and needs
 * no screen-recording permission. The overlay hides its own chrome for the two
 * frames before capture, or the marquee would appear in the screenshot.
 *
 * Every box is pinned to the content under two of its corners, so scrolling,
 * zooming and reflowing the document all reposition it the same way.
 */
(function () {
  const features = (window.Features = window.Features || {});
  const BROWSER_PREVIEW_EXTENSIONS = ['.html', '.htm', '.svg'];

  features.isBrowserPreviewFile = (path) => {
    const name = String(path).toLowerCase();
    return BROWSER_PREVIEW_EXTENSIONS.some((ext) => name.endsWith(ext));
  };

  features.createMediaPreview = function (data, { h, tr }) {
    const media = h(`${data.kind}.file-preview-media`, {
      controls: true, preload: 'metadata', 'aria-label': data.name
    });
    const error = h('p.preview-note', { hidden: true, text: tr('无法播放该文件，请尝试用默认应用打开。') });
    media.addEventListener('error', () => { error.hidden = false; });
    media.src = data.url;
    return h('div.file-preview-player', null, media, error);
  };

  features.filePreview = function ({ S, api, h, esc, icon, toast, tr, basename, shortenPath, pdfView, slideView, openBrowser = null, readOnly = false, onClose = null }) {
    const PA = window.PreviewAnnotation;
    // The crop extends past the box so the model sees what surrounds it.
    const PAD = 14;
    // macOS annotates with Command, Windows/Linux with Ctrl. Control on macOS
    // is still the system's secondary-click modifier, so it would fight the drag.
    const MOD_KEY = api.platform === 'darwin' ? 'Meta' : 'Control';
    const modifierDown = (e) => (MOD_KEY === 'Meta' ? e.metaKey : e.ctrlKey);
    const MIN_ZOOM = 0.25;
    const MAX_ZOOM = 4;
    const SLIDE_WIDTH = 1080; // Widest slide shown without being asked for.
    const FITS = [['width', '适应宽度'], ['page', '适应整页']];
    const PAGE_WIDTHS = [['default', '默认宽度'], ['full', '铺满窗口'], ['a4', 'A4 宽度'], ['phone', '手机宽度']];
    const BLOCKS = 'h1, h2, h3, h4, h5, h6, p, li, pre, blockquote, tr, hr';
    const ANCHORS = `.fp-image, .fp-pdf-page, .fp-slide-canvas, .fp-slide, .fp-text, .fp-table tr, .fp-md :is(${BLOCKS})`;
    let boxSeq = 0;
    let state = null; // { path, data, overlay, stage, shield, marquee, annotations, items, drag, onKey }
    let lastClosedAt = 0;

    const isOpen = () => Boolean(state);
    const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    function shell(filePath, data, embedded = false) {
      const overlay = h('div.file-preview', { role: 'dialog', 'aria-label': tr('文件预览') });
      if (embedded) overlay.classList.add('embedded');
      const bar = h('div.fp-bar');
      const meta = h('div.fp-meta');
      meta.appendChild(h('span.fp-title', { text: data && data.name ? data.name : basename(filePath), title: filePath }));
      meta.appendChild(h('span.fp-path', { text: shortenPath ? shortenPath(filePath) : filePath, title: filePath }));
      const actions = h('div.fp-actions');
      const toolbar = window.PreviewActions?.toolbar({
        file: filePath, api, detached: embedded ? () => api.preview.openWindow(filePath) : null,
        inBrowser: openBrowser && features.isBrowserPreviewFile(filePath) ? () => openBrowser(filePath) : null
      });
      if (toolbar) actions.appendChild(toolbar.element);
      actions.appendChild(h('button.mini-btn.fp-close', { type: 'button', title: tr(embedded ? '返回文件' : '关闭'),
        'aria-label': tr(embedded ? '返回文件' : '关闭'), html: icon('x'), onclick: () => requestClose() }));
      bar.append(meta, actions);

      const stage = h('div.fp-stage');
      const scroll = h('div.fp-scroll');
      const shield = h('div.fp-shield', { hidden: true });
      const keyName = api.platform === 'darwin' ? 'Command' : 'Ctrl';
      const hint = h('div.fp-hint', { hidden: true, html: `${icon('edit')}<span>${esc(tr('按住 {0}，拖动框选要修改的区域', [keyName]))}</span>` });
      stage.append(scroll, shield, hint);

      const marquee = h('div.fp-marquee', { hidden: true });
      const annotations = h('div.fp-annotations');
      stage.appendChild(marquee);
      const tip = h('div.fp-tip', { hidden: true },
        h('div.fp-tip-art', null,
          h('i.fp-tip-line.l1'), h('i.fp-tip-line.l2'), h('i.fp-tip-line.l3'),
          h('div.fp-tip-box'),
          h('div.fp-tip-cursor', { html: '<svg width="14" height="18" viewBox="0 0 17 22"><path d="M1 1 L15 12 L8.5 13.5 L12 20 L9.5 21 L6 14.5 L1 19 Z" fill="#fff" stroke="#2f2a24" stroke-width="1.3" stroke-linejoin="round"/></svg>' })),
        h('div.fp-tip-body', null,
          h('div.fp-tip-title', { text: tr('框选批注') }),
          h('div.fp-tip-text', { text: tr('按住 {0} 左键拖动，框选要修改的区域', [keyName]) })),
        h('button.fp-tip-ok', { type: 'button', text: tr('知道了'), onclick: () => hideTip(state) }));
      overlay.append(bar, stage, annotations, tip);
      return { overlay, stage, scroll, actions, shield, marquee, annotations, hint, tip, toolbar };
    }

    function renderContent(data) {
      const doc = h('div.fp-doc');
      doc.dataset.kind = data.kind || 'text';
      if (data.contentOnly) doc.appendChild(h('div.fp-note', { text: tr('内容预览，完整排版请下载后查看') }));
      switch (data.kind) {
        case 'image':
          doc.appendChild(h('img.fp-image', { src: data.url, alt: data.name || '', draggable: false }));
          break;
        case 'audio':
        case 'video':
          doc.appendChild(features.createMediaPreview(data, { h, tr }));
          break;
        case 'pdf':
          // pdf.js draws the pages (features/pdf-view.js). The iframe remains
          // the fallback when that fails, so a PDF never becomes unviewable.
          doc.appendChild(h('div.fp-pdf-host'));
          break;
        case 'html': {
          // Word documents: an isolated, script-free page. Same-origin lets this
          // file measure it and hear its wheel and keys; without allow-scripts,
          // and under the CSP below, nothing inside can use that access.
          const frame = h('iframe.fp-frame.page', { sandbox: 'allow-same-origin', title: data.name || 'document' });
          frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>
            body{font-family:"PingFang SC","Microsoft YaHei","Noto Sans SC","Noto Sans CJK SC","Segoe UI",sans-serif;font-size:15px;line-height:1.8;color:#1a1a1a;margin:0;padding:40px 48px;background:#fff}
            h1{font-size:24px;text-align:center}h2{font-size:19px}h3{font-size:17px}
            table{border-collapse:collapse;width:100%;margin:10px 0}td,th{border:1px solid #999;padding:5px 9px}
            img{max-width:100%}p{margin:0 0 9px}
          </style>${data.html}`;
          doc.appendChild(frame);
          break;
        }
        case 'table': {
          const tabs = data.sheets.length > 1 ? h('div.segmented.fp-sheet-tabs') : null;
          const tableBox = h('div.fp-table-wrap');
          const showSheet = (i) => {
            if (tabs) tabs.querySelectorAll('button').forEach((b, k) => b.classList.toggle('active', k === i));
            const sh = data.sheets[i];
            const [header, ...rows] = sh.rows;
            tableBox.innerHTML = `<table class="fp-table"><thead><tr>${(header || []).map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>${sh.totalRows > sh.rows.length ? `<div class="fp-note">${esc(tr('仅显示前 {0} 行，共 {1} 行', [sh.rows.length, sh.totalRows]))}</div>` : ''}`;
          };
          if (tabs) {
            data.sheets.forEach((sh, i) => tabs.appendChild(h('button', { type: 'button', text: sh.name, onclick: () => showSheet(i) })));
            doc.appendChild(tabs);
          }
          doc.appendChild(tableBox);
          if (data.sheets.length) showSheet(0);
          break;
        }
        case 'slides':
          if (data.layout === 'v2') {
            doc.appendChild(h('div.fp-slides-host'));
            break;
          }
          data.slides.forEach((sl, i) => {
            const card = h('div.fp-slide');
            card.innerHTML = `<div class="fp-slide-no">${i + 1}</div><div class="fp-slide-face"><div class="fp-slide-title">${esc(sl.title)}</div>${sl.lines.length ? `<ul>${sl.lines.slice(0, 10).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}</div>${sl.notes ? `<div class="fp-slide-notes">${esc(tr('讲稿：{0}', [sl.notes]))}</div>` : ''}`;
            doc.appendChild(card);
          });
          break;
        case 'markdown':
          doc.appendChild(h('div.md.fp-md', { html: window.Markdown.render(data.text) }));
          break;
        case 'text':
          doc.appendChild(h('pre.fp-text', { text: data.text }));
          if (data.truncated) doc.appendChild(h('div.fp-note', { text: tr('文件较大，只显示开头部分') }));
          break;
        default: {
          const box = h('div.fp-unsupported');
          box.append(
            h('div.fp-unsupported-icon', { html: icon('file') }),
            h('p', { text: tr('本文件不支持预览') }),
            h('div.fp-note', { text: `${data.name || basename(state ? state.path : '')}${data.size ? ` · ${Math.round(data.size / 1024)} KB` : ''}` }));
          doc.appendChild(box);
        }
      }
      return doc;
    }

    async function open(filePath, { host = null } = {}) {
      if (!filePath) return;
      if (state) close({ immediate: true });
      const parts = shell(filePath, null, Boolean(host));
      const { overlay, stage, scroll, shield, marquee, annotations, tip } = parts;
      const localState = { path: filePath, data: null, overlay, stage, scroll, host, shield, marquee, annotations, tip, items: [], drag: null, captureDepth: 0, annotatable: false, scrollFrame: 0 };
      localState.onKey = (e) => onKeyDown(e, localState);
      localState.onKeyUp = (e) => onKeyUp(e, localState);
      localState.onBlur = () => {
        if (localState.drag?.cancel) localState.drag.cancel();
        else setSelecting(localState, false);
      };
      state = localState;
      document.addEventListener('keydown', localState.onKey, true);
      document.addEventListener('keyup', localState.onKeyUp, true);
      window.addEventListener('blur', localState.onBlur);
      if (host) {
        localState.hostScroll = host.scrollTop;
        if (host.scrollTop > 0) {
          const top = host.getBoundingClientRect().top;
          localState.openSlide = [...host.querySelectorAll('.panel-slides-host [data-slide]')]
            .find((card) => card.getBoundingClientRect().bottom > top + 12)?.dataset.slide;
        }
        host.scrollTop = 0;
        host.classList.add('fp-embedded-host');
      }
      (host || document.body).appendChild(overlay);
      bindSelection(localState, parts);
      localState.onResize = () => refreshLayout(localState);
      window.addEventListener('resize', localState.onResize);
      if (window.ResizeObserver) {
        localState.stageObserver = new ResizeObserver(localState.onResize);
        localState.stageObserver.observe(stage);
      }
      const doc = h('div.fp-loading', { text: tr('正在加载预览…') });
      scroll.appendChild(doc);

      try {
        const data = await api.outputs.preview(filePath);
        if (!state || state !== localState) return;
        localState.data = data;
        localState.annotatable = Boolean(!readOnly && data && data.kind !== 'unsupported');
        parts.hint.hidden = !localState.annotatable;
        // The title was created before the data arrived; fill in the real name.
        overlay.querySelector('.fp-title').textContent = data.name || basename(filePath);
        scroll.innerHTML = '';
        scroll.appendChild(renderContent(data));
        if (window.PreviewActions?.textData(data)) {
          const source = scroll.querySelector('.fp-text, .fp-md');
          if (source) source.dataset.previewSource = filePath;
          const edit = async () => {
            if (localState.editor) return localState.editor.close();
            if (localState.editorOpening) return;
            localState.editorOpening = true;
            try {
              localState.editor = await window.TextPreviewEditor.open(stage, {
                file: filePath, api, draft: localState.textDraft,
                onChange: (draft) => { localState.textDraft = draft; },
                onSaved: (text) => {
                  localState.data.text = text;
                  if (data.kind === 'markdown') source.innerHTML = window.Markdown.render(text);
                  else source.textContent = text;
                },
                onClose: () => {
                  localState.editor = null;
                  scroll.hidden = false;
                  localState.zoom?.setDisabled(false);
                  refreshLayout(localState);
                  parts.toolbar.mode(localState.textDraft ? '继续编辑' : '编辑文本', edit);
                }
              });
              if (!localState.editor) return;
              scroll.hidden = true;
              localState.zoom?.setDisabled(true);
              setSelecting(localState, false);
              parts.toolbar.mode('返回预览', edit);
            } finally { localState.editorOpening = false; }
          };
          if (parts.toolbar) parts.toolbar.mode(data.truncated ? '文件过大，无法编辑' : '编辑文本', data.truncated ? null : edit);
        }
        await attachRichView(localState, data);
        if (state !== localState) return;
        bindScroll(localState, scroll.querySelector('.fp-pdf-scroll, .fp-table-wrap') || scroll);
        attachZoom(localState, parts, data);
        if (localState.openSlide) {
          const card = scroll.querySelector(`[data-slide="${localState.openSlide}"]`);
          if (card) scroll.scrollTop = card.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12;
        } else if (host && data.kind === 'text') {
          scroll.scrollTop = localState.hostScroll;
        }
        if (localState.annotatable) restoreItems(localState);
        maybeShowTip(localState);
      } catch (err) {
        if (!state || state !== localState) return;
        localState.annotatable = false;
        parts.hint.hidden = true;
        scroll.innerHTML = '';
        const box = h('div.fp-unsupported');
        box.append(
          h('div.fp-unsupported-icon', { html: icon('file') }),
          h('p', { text: /只能预览|Only files in the workspace/.test(err.message) ? err.message : tr('无法预览该文件') }),
          h('div.fp-note', { text: err.message })
        );
        scroll.appendChild(box);
      }

      setTimeout(() => overlay.classList.add('ready'), 0);
    }

    async function requestClose() {
      const s = state;
      if (s?.editor && !(await s.editor.confirmClose())) return;
      if (s?.textDraft && !s.editor && !(await window.UI.dialog({
        title: tr('放弃未保存的修改？'), body: s.path, confirmText: tr('放弃修改'), danger: true
      }))) return;
      if (state === s) close();
    }

    function close({ immediate = false } = {}) {
      const s = state;
      if (!s) return;
      s.editor?.destroy();
      s.overlay.querySelector('.file-preview-media')?.pause();
      if (s.view && typeof s.view.destroy === 'function') s.view.destroy();
      if (s.drag && typeof s.drag.cleanup === 'function') s.drag.cleanup();
      s.stopWaiting?.();
      s.zoom?.destroy();
      if (s.scrollFrame) cancelAnimationFrame(s.scrollFrame);
      if (s.stageObserver) s.stageObserver.disconnect();
      window.removeEventListener('resize', s.onResize);
      for (const item of s.items || []) if (item._ro) item._ro.disconnect();
      clearTimeout(s.tipTimer);
      state = null;
      lastClosedAt = Date.now();
      document.removeEventListener('keydown', s.onKey, true);
      document.removeEventListener('keyup', s.onKeyUp, true);
      window.removeEventListener('blur', s.onBlur);
      if (readOnly && onClose) { onClose(); return; }
      s.overlay.classList.add('leaving');
      const done = () => {
        s.overlay.remove();
        if (s.host && state?.host !== s.host) {
          s.host.classList.remove('fp-embedded-host');
          if (s.host.getClientRects().length) s.host.scrollTop = s.hostScroll;
        }
      };
      if (immediate) done();
      else setTimeout(done, 130);
    }

    function onKeyDown(e, s) {
      if (s.host && (!s.overlay.isConnected || !s.overlay.getClientRects().length)) return;
      if (zoomKey(e, s)) return;
      if (e.key === MOD_KEY) {
        if (!s.annotatable || s.editor) return;
        const focused = document.activeElement;
        if (focused && focused.closest && focused.closest('.fp-annot-bubble')) return;
        if (!s.drag) setSelecting(s, true);
        return;
      }
      if (e.key !== 'Escape' || s.editor) return;
      e.preventDefault();
      e.stopPropagation();
      const focused = document.activeElement;
      if (focused && focused.closest && focused.closest('.fp-annot-bubble')) {
        focused.blur();
        return;
      }
      requestClose();
    }

    function onKeyUp(e, s) {
      if (e.key !== MOD_KEY || state !== s) return;
      // Keep the shield while a drag or a note is being edited: releasing
      // Control midway must not hand the pointer back to an iframe.
      if (s.drag) return;
      setSelecting(s, false);
    }

    function setSelecting(s, active) {
      if (!s.annotatable) active = false;
      s.shield.hidden = !active;
      s.stage.classList.toggle('selecting', active);
      if (!active) {
        s.drag?.cleanup?.();
        s.marquee.hidden = true;
        s.drag = null;
      }
    }

    /** Settles on the element's load, on its error, or when the preview closes first. */
    function loaded(s, el) {
      return new Promise((resolve) => {
        s.stopWaiting = resolve;
        el.addEventListener('load', resolve, { once: true });
        el.addEventListener('error', resolve, { once: true });
      });
    }

    /**
     * Mount the interactive renderer for a PDF or a laid-out deck, and wait for
     * content whose size is only known once it has loaded. A failure here must
     * not hide the document: PDFs fall back to Chromium's viewer.
     */
    async function attachRichView(s, data) {
      if (data.kind === 'image') {
        const img = s.scroll.querySelector('.fp-image');
        if (!img.complete) await loaded(s, img);
        return;
      }
      if (data.kind === 'html') {
        const frame = s.scroll.querySelector('.fp-frame');
        await loaded(s, frame);
        if (state !== s) return;
        frame.contentDocument.addEventListener('keydown', s.onKey, true);
        frame.contentDocument.addEventListener('keyup', s.onKeyUp, true);
        fitFrame(frame);
        return;
      }
      if (data.kind === 'pdf') {
        const host = s.overlay.querySelector('.fp-pdf-host');
        if (!host) return;
        try {
          const view = await pdfView.mount(host, {
            file: s.path,
            read: (file) => api.preview.read(file),
            externalZoom: canZoom()
          });
          if (state !== s) { view.destroy(); return; }
          s.view = view;
        } catch (err) {
          if (state !== s) return;
          host.replaceChildren(h('iframe.fp-frame', { src: data.url, title: data.name || 'PDF' }));
          toast(tr('PDF 页面渲染失败，已改用内置查看器：{0}', [err.message]), { kind: 'warn' });
        }
        return;
      }
      if (data.kind === 'slides' && data.layout === 'v2') {
        const host = s.overlay.querySelector('.fp-slides-host');
        if (!host) return;
        s.view = slideView.mount(host, data);
      }
    }

    /** Page/slide + percentages for a client rectangle, when the view knows. */
    function locate(s, rect) {
      const view = s.view;
      if (!view) return null;
      if (typeof view.pageAt === 'function') return view.pageAt(rect);
      if (typeof view.slideAt === 'function') return view.slideAt(rect);
      return null;
    }

    function locText(loc) {
      if (!loc) return '';
      return loc.kind === 'pdf'
        ? tr('第 {0} 页 / 共 {1} 页', [loc.page, loc.total])
        : tr('第 {0} 张幻灯片 / 共 {1} 张', [loc.page, loc.total]);
    }

    function bindSelection(s, { stage, shield, marquee }) {
      // Lets a smoke test prove the listeners are attached before it drives input.
      shield.dataset.fpBound = '1';
      shield.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      // Read the modifier on the actual press as well. A preview opened while
      // Command is already down (or after an iframe had focus) misses keydown.
      stage.addEventListener('pointerdown', (e) => {
        if (!s.annotatable || s.editor || s.drag || !modifierDown(e) || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        hideTip(s);
        setSelecting(s, true);
        s.drag = { start: { x: e.clientX, y: e.clientY }, pointerId: e.pointerId, cleanup };
        window.addEventListener('pointermove', move, true);
        window.addEventListener('pointerup', finish, true);
        window.addEventListener('pointercancel', cancel, true);
        s.marquee.hidden = false;
        placeMarquee(s, selectionRect(s, s.drag.start, s.drag.start, 0) || { x: e.clientX, y: e.clientY, width: 0, height: 0 });
        try { stage.setPointerCapture(e.pointerId); } catch (_) {}
      }, true);
      const move = (e) => {
        if (s.drag?.pointerId !== e.pointerId) return;
        const r = selectionRect(s, s.drag.start, { x: e.clientX, y: e.clientY }, 0);
        if (r) placeMarquee(s, r);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', finish, true);
        window.removeEventListener('pointercancel', cancel, true);
      };
      const finish = (e) => {
        if (s.drag?.pointerId !== e.pointerId) return;
        const start = s.drag.start;
        const rect = selectionRect(s, start, { x: e.clientX, y: e.clientY });
        setSelecting(s, false);
        if (rect) createBox(s, rect);
      };
      const cancel = (e) => { if (s.drag?.pointerId === e.pointerId) setSelecting(s, false); };
      // A click on the dimmed area outside the stage closes the preview, like the
      // image viewer. Clicks inside the stage belong to the document.
      s.overlay.addEventListener('click', (e) => {
        if (Date.now() - lastClosedAt < 200) return;
        if (e.target.closest('.fp-bar') || e.target.closest('.fp-stage') || e.target.closest('.fp-annotations') || e.target.closest('.fp-tip')) return;
        hideTip(s);
        requestClose();
      });
    }

    function selectionRect(s, start, end, minSize) {
      const bounds = s.stage.getBoundingClientRect();
      const relative = (point) => ({ x: point.x - bounds.left, y: point.y - bounds.top });
      const rect = PA.normalizeRect(relative(start), relative(end), { width: bounds.width, height: bounds.height }, minSize);
      return rect && { ...rect, x: Math.round(rect.x + bounds.left), y: Math.round(rect.y + bounds.top) };
    }

    const visible = (el) => el.getClientRects().length > 0;

    /** The document was resized, moved or re-rendered around the boxes. */
    function refreshLayout(s) {
      if (!s.scroller || !visible(s.scroller)) return;
      s.zoom?.refit();
      followItems(s);
    }

    function bindScroll(s, scroller) {
      s.scroller = scroller;
      // Captured on the stage because a table or a code block scrolls on its own
      // inside the document, and scroll events do not bubble.
      s.stage.addEventListener('scroll', () => {
        if (s.scrollFrame) return;
        s.scrollFrame = requestAnimationFrame(() => {
          s.scrollFrame = 0;
          followItems(s);
        });
      }, { capture: true, passive: true });
    }

    // ---- pins: a point of the document that survives scroll, zoom and reflow

    /** Client rectangle in this window, also for an element inside the Word page. */
    function clientBox(el) {
      const r = el.getBoundingClientRect();
      const frame = el.ownerDocument === document ? null : el.ownerDocument.defaultView.frameElement;
      if (!frame) return r;
      const f = frame.getBoundingClientRect();
      const scale = f.width / frame.offsetWidth;
      return { left: f.left + r.left * scale, top: f.top + r.top * scale, width: r.width * scale, height: r.height * scale };
    }

    function anchorsOf(s) {
      const page = s.scroll.querySelector('.fp-frame.page');
      const found = page ? page.contentDocument.querySelectorAll(BLOCKS) : s.scroll.querySelectorAll(ANCHORS);
      return found.length ? [...found] : [s.scroll.firstElementChild];
    }

    // A text file is one <pre>. A share of its height would drift as soon as
    // lines wrap differently, so points in it are pinned to their own line.
    function textBox(node, start, end) {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      return range.getBoundingClientRect();
    }

    function lineBox(node, start) {
      const from = Math.min(start, node.length - 1);
      const end = node.data.indexOf('\n', from);
      return textBox(node, from, end < 0 ? node.length : Math.max(end, from + 1));
    }

    function lineAt(node, y) {
      let lo = 0;
      let hi = node.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (textBox(node, mid, mid + 1).bottom <= y) lo = mid + 1;
        else hi = mid;
      }
      return lo && node.data.lastIndexOf('\n', lo - 1) + 1;
    }

    /** Pin a client point to the closest anchor, as a share of that anchor's box. */
    function pin(s, x, y) {
      const gap = (v, from, size) => Math.max(from - v, 0, v - from - size);
      let best = null;
      anchorsOf(s).forEach((el, index) => {
        const box = clientBox(el);
        if (!box.width || !box.height) return;
        const distance = Math.hypot(gap(x, box.left, box.width), gap(y, box.top, box.height));
        // On a tie the later element is the nested, more precise one.
        if (!best || distance <= best.distance) best = { el, index, box, distance };
      });
      if (!best) return null;
      const { el, index, box } = best;
      const text = el.matches('.fp-text') && el.firstChild;
      const line = text ? lineAt(text, y) : null;
      const row = text ? lineBox(text, line) : box;
      return { el, index, line, x: (x - box.left) / box.width, y: (y - row.top) / row.height };
    }

    function pinned({ el, line, x, y }) {
      const box = clientBox(el);
      const row = line === null || !el.firstChild ? box : lineBox(el.firstChild, line);
      return { x: box.left + x * box.width, y: row.top + y * row.height };
    }

    const savedAnnotation = (item) => (S.annotations || []).find((a) => a.id === item.id);
    const savedPins = (item) => item.pins.map(({ index, line, x, y }) => ({ index, line, x, y }));

    function pinItem(s, item) {
      const { x, y, width, height } = item.rect;
      item.pins = [pin(s, x, y), pin(s, x + width, y + height)].filter(Boolean);
      const saved = savedAnnotation(item);
      if (saved) saved.pins = savedPins(item);
    }

    function pinnedRect(pins) {
      const [from, to] = pins.map(pinned);
      return {
        x: Math.round(from.x), y: Math.round(from.y),
        width: Math.max(8, Math.round(to.x - from.x)), height: Math.max(8, Math.round(to.y - from.y))
      };
    }

    /** Boxes are drawn above the document; put each one back over its content. */
    function followItems(s) {
      if (!s.items.length || !visible(s.scroller)) return;
      const origin = s.host && s.stage.getBoundingClientRect();
      for (const item of s.items) {
        if (s.drag?.item === item) continue;
        // Saved text or another sheet replaced the content: stay in place.
        if (item.pins.length < 2 || !item.pins.every(({ el }) => el.isConnected)) pinItem(s, item);
        else item.rect = pinnedRect(item.pins);
        positionItem(item);
        const saved = savedAnnotation(item);
        if (!saved) continue;
        saved.rect = { ...item.rect };
        if (origin) saved.panelOrigin = { x: origin.left, y: origin.top };
      }
    }

    // ---- zoom, page width and panning

    const canZoom = () => Boolean(window.PanZoom && window.ViewportMath);

    /** The Word page is as tall as its text, so the document has one scrollbar. */
    function fitFrame(frame) {
      const { documentElement: page, body } = frame.contentDocument;
      const scrollbar = frame.offsetHeight - page.clientHeight;
      frame.style.height = `${body.offsetHeight + scrollbar}px`;
    }

    /** Room for the document inside the scroller, whether or not a scrollbar shows below it. */
    function roomIn(scroller) {
      const css = getComputedStyle(scroller);
      return {
        width: scroller.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight),
        height: scroller.offsetHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)
      };
    }

    /** Scroll offsets in client pixels: a scroller inside the zoomed document counts in its own. */
    function clientScroll(el) {
      return {
        get scrollLeft() { return el.scrollLeft * el.currentCSSZoom; },
        set scrollLeft(v) { el.scrollLeft = v / el.currentCSSZoom; },
        get scrollTop() { return el.scrollTop * el.currentCSSZoom; },
        set scrollTop(v) { el.scrollTop = v / el.currentCSSZoom; }
      };
    }

    /**
     * Zoom models. `set()` takes a scale or a named size, `choice` is the name in
     * effect ('' after a manual zoom), `reset` is what the percentage button and
     * Command/Ctrl+0 return to, and `refit()` follows a resized window.
     */
    function sheetModel(s, { width, height, options, sizes, show }) {
      s.scroll.firstElementChild.classList.add('fp-sized');
      return {
        options, reset: 'auto', choice: 'auto', scale: 1,
        set(value) {
          this.choice = typeof value === 'string' ? value : '';
          if (this.choice) {
            const room = roomIn(s.scroller);
            const fit = { width: room.width / width, page: window.ViewportMath.fitScale({ width, height }, room) };
            this.scale = Math.min(MAX_ZOOM, { ...fit, ...sizes(fit) }[value]);
          } else this.scale = value;
          show(this.scale);
        },
        refit() { if (this.choice) this.set(this.choice); }
      };
    }

    function pdfModel(view) {
      return {
        options: FITS, reset: 'auto', choice: 'auto',
        get scale() { return view.zoom(); },
        set(value) {
          this.choice = typeof value === 'string' ? value : '';
          view.setZoom(value);
        },
        refit() {}
      };
    }

    function textModel(s) {
      const doc = s.scroll.firstElementChild;
      const frame = doc.querySelector('.fp-frame');
      return {
        options: PAGE_WIDTHS, reset: 1, choice: 'default', scale: 1,
        set(value) {
          if (typeof value === 'number') {
            this.scale = value;
            doc.style.setProperty('--fp-zoom', String(value));
          } else {
            this.choice = value;
            doc.dataset.width = value;
          }
          this.refit();
        },
        refit() { if (frame) fitFrame(frame); }
      };
    }

    function zoomModel(s, data) {
      if (data.kind === 'pdf') return s.view ? pdfModel(s.view) : null;
      if (data.kind === 'image') {
        const img = s.scroll.querySelector('.fp-image');
        const { naturalWidth: width, naturalHeight: height } = img;
        if (!width || !height) return null;
        return sheetModel(s, {
          width, height, options: [...FITS, ['actual', '原始大小']],
          sizes: (fit) => ({ auto: Math.min(1, s.host ? fit.width : fit.page), page: Math.min(1, fit.page), actual: 1 }),
          show: (scale) => { img.style.width = `${width * scale}px`; }
        });
      }
      if (data.kind === 'slides' && data.layout === 'v2') {
        const slides = s.scroll.querySelector('.fp-slides-host');
        const { pageWidth: width, pageHeight } = s.view;
        return sheetModel(s, {
          width, height: pageHeight, options: FITS,
          sizes: (fit) => ({ auto: Math.min(SLIDE_WIDTH / width, fit.width) }),
          show: (scale) => { slides.style.width = `${width * scale}px`; }
        });
      }
      return ['html', 'markdown', 'text', 'table', 'slides'].includes(data.kind) ? textModel(s) : null;
    }

    function attachZoom(s, parts, data) {
      const model = canZoom() && zoomModel(s, data);
      if (!model) return;
      const { PanZoom, ViewportMath } = window;
      const { stage, scroll, scroller } = s;
      const scrollers = [...new Set([scroller, scroll])].map(clientScroll); // Innermost first.
      const select = h('select.fp-width', { title: tr('页面宽度'), 'aria-label': tr('页面宽度'), onchange: () => change(select.value) },
        // Shown while a manual zoom or the automatic size matches no preset.
        h('option', { value: '', hidden: true, text: tr('页面宽度') }),
        ...model.options.map(([value, label]) => h('option', { value, text: tr(label) })));
      const controls = PanZoom.controls({
        h, tr, onStep: step, onReset: reset, onHand: setHand, resetTitle: model.reset === 1 ? '恢复 100%' : '适应窗口'
      });
      let hand = false;
      let frame = 0;
      let wheel = null;

      const overflows = () => scroller.scrollWidth > scroller.clientWidth + 1 || scroller.scrollHeight > scroller.clientHeight + 1;

      function sync() {
        controls.setZoom(model.scale);
        select.value = model.choice;
        if (select.selectedIndex < 0) select.value = '';
        stage.classList.toggle('pannable', hand || (data.kind === 'image' && overflows()));
      }

      /** Resize the document while the content under `at` stays under it. */
      function change(value, at) {
        if (s.editor || !visible(scroller)) return;
        const view = stage.getBoundingClientRect();
        const point = at || { x: view.left + view.width / 2, y: view.top + view.height / 2 };
        const held = pin(s, point.x, point.y);
        model.set(value);
        for (const offset of held ? scrollers : []) {
          const now = pinned(held);
          offset.scrollLeft += now.x - point.x;
          offset.scrollTop += now.y - point.y;
        }
        followItems(s);
        sync();
      }

      // A document fitted below the minimum may still be stepped up from there.
      const least = () => Math.min(MIN_ZOOM, model.scale);
      function step(dir) { change(ViewportMath.stepZoom(model.scale, dir, least(), MAX_ZOOM)); }
      function reset() { change(model.reset); }
      function setHand(active) {
        hand = active;
        stage.classList.toggle('hand', active);
        controls.setHand(active);
        sync();
      }

      /** A pinch sends several events per frame; reflow the document once. */
      function onWheel(factor, point) {
        wheel = { factor: (wheel?.factor || 1) * factor, point };
        if (frame) return;
        frame = requestAnimationFrame(() => {
          const { factor: total, point: at } = wheel;
          frame = 0;
          wheel = null;
          change(ViewportMath.clampZoom(model.scale * total, least(), MAX_ZOOM), at);
        });
      }

      PanZoom.bindWheel(stage, onWheel);
      PanZoom.bindWheel(s.annotations, onWheel);
      const word = scroll.querySelector('.fp-frame');
      if (word) {
        PanZoom.bindWheel(word.contentDocument, (factor, { x, y }) => {
          const box = word.getBoundingClientRect();
          const scale = box.width / word.offsetWidth;
          onWheel(factor, { x: box.left + x * scale, y: box.top + y * scale });
        });
      }
      PanZoom.bindPan(scroll, scrollers[0], {
        when: (e) => !modifierDown(e) && !e.target.closest('button, a, input, .fp-pdf-bar') &&
          (hand || (data.kind === 'image' && overflows()))
      });
      s.view?.onZoom?.(() => { followItems(s); sync(); });

      s.zoom = {
        step, reset,
        refit() { model.refit(); sync(); },
        setDisabled(off) { controls.setDisabled(off); select.disabled = off; },
        destroy() { cancelAnimationFrame(frame); }
      };
      parts.actions.prepend(h('div.fp-view', null, controls.element, select));
      model.set(model.reset);
      sync();
    }

    function zoomKey(e, s) {
      if (!s.zoom || s.editor || e.altKey || !modifierDown(e)) return false;
      const dir = { '=': 1, '+': 1, '-': -1, _: -1, 0: 0 }[e.key];
      if (dir === undefined || document.querySelector('.image-viewer:not(.leaving)')) return false;
      const field = document.activeElement;
      if (field && (field.isContentEditable || field.matches('input, textarea'))) return false;
      e.preventDefault();
      e.stopPropagation();
      if (dir) s.zoom.step(dir);
      else s.zoom.reset();
      return true;
    }

    function placeMarquee(s, rect) {
      const m = s.marquee;
      const stage = s.stage.getBoundingClientRect();
      m.style.left = `${rect.x - stage.left}px`;
      m.style.top = `${rect.y - stage.top}px`;
      m.style.width = `${Math.max(1, rect.width)}px`;
      m.style.height = `${Math.max(1, rect.height)}px`;
      m.hidden = false;
    }

    const TIP_KEY = 'cocode:annotation-tip-seen:v2';

    function maybeShowTip(s) {
      if (!s || !s.tip || !s.data || !s.annotatable) return;
      let seen = false;
      try { seen = localStorage.getItem(TIP_KEY) === '1'; } catch (_) {}
      if (seen) return;
      s.tip.hidden = false;
      requestAnimationFrame(() => s.tip.classList.add('show'));
      s.tipTimer = setTimeout(() => hideTip(s), 8000);
    }

    function hideTip(s) {
      if (!s || !s.tip || s.tip.hidden) return;
      clearTimeout(s.tipTimer);
      s.tip.classList.remove('show');
      s.tip.hidden = true;
      try { localStorage.setItem(TIP_KEY, '1'); } catch (_) {}
    }

    function clampBox(rect) {
      const b = state.stage.getBoundingClientRect();
      const vw = Math.max(1, b.width);
      const vh = Math.max(1, b.height);
      const width = Math.max(20, Math.min(vw, Math.round(Number(rect.width) || 0)));
      const height = Math.max(20, Math.min(vh, Math.round(Number(rect.height) || 0)));
      return {
        x: Math.round(Math.max(b.left, Math.min(b.left + vw - width, Number(rect.x) || 0))),
        y: Math.round(Math.max(b.top, Math.min(b.top + vh - height, Number(rect.y) || 0))),
        width,
        height
      };
    }

    function syncItem(s, item) {
      const note = String(item.note || '').trim();
      const list = S.annotations || (S.annotations = []);
      const at = list.findIndex((a) => a.id === item.id);
      if (!note) {
        if (at >= 0) list.splice(at, 1);
      } else {
        const entry = {
          id: item.id,
          file: s.path,
          rect: { ...item.rect },
          note,
          imagePath: item.imagePath || '',
          pad: item.pad ?? PAD,
          panelOrigin: s.host ? { x: s.stage.getBoundingClientRect().left, y: s.stage.getBoundingClientRect().top } : null,
          loc: item.loc || null,
          pins: savedPins(item)
        };
        if (at >= 0) list[at] = entry;
        else list.push(entry);
      }
      updateBubbleState(item);
      // Typing rebuilds the card above the composer; a short debounce keeps
      // every keystroke from re-rendering the strip and reloading its thumbnail.
      clearTimeout(s._syncTimer);
      s._syncTimer = setTimeout(() => {
        if (window.App && typeof window.App.syncAnnotations === 'function') window.App.syncAnnotations();
      }, 120);
    }

    function updateBubbleState(item) {
      if (!item || !item.stateEl) return;
      // A stable line, not a per-keystroke "saving" indicator: the card above
      // the composer is what tells the user the annotation is attached.
      item.stateEl.textContent = tr('会随下一条消息一起发送');
    }

    function positionBubble(item) {
      if (!state) return;
      const r = item.rect;
      const bw = item.bubble.offsetWidth || 250;
      const bh = item.bubble.offsetHeight || 120;
      const bounds = state.stage.getBoundingClientRect();
      const { left, top } = PA.placeBubble(r, bw, bh, bounds);
      const origin = state.overlay.getBoundingClientRect(); // The box layer itself is hidden during a capture.
      item.bubble.style.transform = `translate3d(${left - origin.left}px, ${top - origin.top}px, 0)`;
    }

    function positionItem(item) {
      if (!state) return;
      const b = state.stage.getBoundingClientRect();
      const r = item.rect;
      const clip = [
        Math.max(0, b.top - r.y), Math.max(0, r.x + r.width - b.right),
        Math.max(0, r.y + r.height - b.bottom), Math.max(0, b.left - r.x)
      ];
      const outside = clip[0] + clip[2] >= r.height || clip[1] + clip[3] >= r.width;
      item.box.style.visibility = item.bubble.style.visibility = outside ? 'hidden' : '';
      item.box.style.clipPath = clip.some(Boolean) ? `inset(${clip.map((n) => `${n}px`).join(' ')})` : '';
      const origin = state.overlay.getBoundingClientRect();
      item.box.style.transform = `translate3d(${r.x - origin.left}px, ${r.y - origin.top}px, 0)`;
      item.box.style.width = `${item.rect.width}px`;
      item.box.style.height = `${item.rect.height}px`;
      positionBubble(item);
    }

    function renumber(s) {
      s.items.forEach((item, i) => {
        if (item.indexEl) item.indexEl.textContent = tr('批注 {0}', [i + 1]);
      });
    }

    function removeItem(s, item) {
      item.box.remove();
      item.bubble.remove();
      clearTimeout(item._capTimer);
      if (item._ro) item._ro.disconnect();
      s.items = s.items.filter((x) => x !== item);
      const list = S.annotations || [];
      const at = list.findIndex((a) => a.id === item.id);
      if (at >= 0) list.splice(at, 1);
      renumber(s);
      if (window.App && typeof window.App.syncAnnotations === 'function') window.App.syncAnnotations();
    }

    function scheduleCapture(s, item) {
      clearTimeout(item._capTimer);
      item._capTimer = setTimeout(() => captureItem(s, item), 320);
    }

    async function captureItem(s, item) {
      if (!s.annotatable) return;
      if (s.host && !s.overlay.getClientRects().length) return;
      const seq = (item._capSeq = (item._capSeq || 0) + 1);
      s.captureDepth = (s.captureDepth || 0) + 1;
      s.overlay.classList.add('capturing');
      await frames();
      try {
        if (state !== s || (s.host && !s.overlay.getClientRects().length)) return;
        const b = s.stage.getBoundingClientRect();
        const { x, y, width, height } = item.rect;
        const left = Math.max(x, Math.ceil(b.left)), top = Math.max(y, Math.ceil(b.top));
        const right = Math.min(x + width, Math.floor(b.right)), bottom = Math.min(y + height, Math.floor(b.bottom));
        if (right <= left || bottom <= top) return;
        const pad = Math.max(0, Math.floor(Math.min(PAD, left - b.left, top - b.top, b.right - right, b.bottom - bottom)));
        const shot = await api.preview.capture({ x: left, y: top, width: right - left, height: bottom - top }, {
          threadId: S.activeThreadId || '',
          file: s.path,
          pad
        });
        if (seq !== item._capSeq || state !== s) return;
        item.imagePath = shot.path;
        item.pad = pad;
        syncItem(s, item);
      } catch (err) {
        if (seq === item._capSeq && state === s) toast(tr('截图失败：{0}', [err.message]), { kind: 'error' });
      } finally {
        s.captureDepth = Math.max(0, (s.captureDepth || 1) - 1);
        if (!s.captureDepth) s.overlay.classList.remove('capturing');
        if (state === s) updateBubbleState(item);
      }
    }

    function startDrag(s, item, mode, handle, e) {
      if (e.button !== 0 || s.drag) return;
      e.preventDefault();
      e.stopPropagation();
      const target = e.currentTarget;
      try { target.setPointerCapture(e.pointerId); } catch (_) {}
      const start = { x: e.clientX, y: e.clientY };
      const rect = { ...item.rect };
      const move = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        const dx = ev.clientX - start.x;
        const dy = ev.clientY - start.y;
        let next;
        if (mode === 'move') {
          next = { x: rect.x + dx, y: rect.y + dy, width: rect.width, height: rect.height };
        } else {
          let left = rect.x;
          let top = rect.y;
          let right = rect.x + rect.width;
          let bottom = rect.y + rect.height;
          if (handle.includes('w')) left += dx;
          if (handle.includes('e')) right += dx;
          if (handle.includes('n')) top += dy;
          if (handle.includes('s')) bottom += dy;
          if (right - left < 20) {
            if (handle.includes('w')) left = right - 20;
            else right = left + 20;
          }
          if (bottom - top < 20) {
            if (handle.includes('n')) top = bottom - 20;
            else bottom = top + 20;
          }
          next = { x: left, y: top, width: right - left, height: bottom - top };
        }
        item.rect = clampBox(next);
        positionItem(item);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', up, true);
        window.removeEventListener('pointercancel', cancel, true);
        s.overlay.classList.remove('dragging-annotation');
        item.box.classList.remove('active');
        if (target.hasPointerCapture?.(e.pointerId)) target.releasePointerCapture(e.pointerId);
      };
      const cancel = (ev) => {
        if (ev && ev.pointerId !== e.pointerId) return;
        item.rect = rect;
        positionItem(item);
        setSelecting(s, false);
      };
      const up = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        cleanup();
        s.drag = null;
        setSelecting(s, false);
        pinItem(s, item);
        // A box that crossed a page boundary now belongs to another page.
        const loc = locate(s, item.rect);
        if (loc) item.loc = loc;
        if (item.locEl) {
          item.locEl.textContent = locText(item.loc);
          item.locEl.hidden = !item.loc;
        }
        syncItem(s, item);
        scheduleCapture(s, item);
      };
      item.box.classList.add('active');
      s.drag = { item, mode, cleanup, cancel };
      s.overlay.classList.add('dragging-annotation');
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', up, true);
      window.addEventListener('pointercancel', cancel, true);
    }

    function createBox(s, rect, opts = {}) {
      if (!opts.id && (S.annotations || []).length >= 8) {
        toast(tr('最多同时放 8 条批注，先删掉一条再框选'), { kind: 'warn' });
        return null;
      }
      const item = {
        id: opts.id || `a_${Date.now()}_${(boxSeq += 1)}`,
        rect: opts.pins ? pinnedRect(opts.pins) : clampBox(rect),
        pins: opts.pins || [],
        note: opts.note || '',
        imagePath: opts.imagePath || '',
        pad: opts.pad ?? PAD,
        loc: opts.loc || null,
        _capTimer: 0
      };
      // Which page/slide the box sits on, in the document's own coordinates.
      // Drawn before the note is typed so the bubble can show it right away.
      if (!item.loc) item.loc = locate(s, item.rect);
      if (!opts.pins) pinItem(s, item);

      const box = h('div.fp-annot-box');
      const remove = h('button.fp-annot-remove', { type: 'button', title: tr('删除批注'), text: '×' });
      remove.addEventListener('pointerdown', (e) => e.stopPropagation());
      remove.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        removeItem(s, item);
      });
      box.appendChild(remove);
      for (const pos of ['nw', 'ne', 'sw', 'se']) {
        const handle = h('i.fp-handle', { class: pos, 'data-handle': pos });
        handle.addEventListener('pointerdown', (e) => startDrag(s, item, 'resize', pos, e));
        box.appendChild(handle);
      }
      box.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.fp-handle') || e.target.closest('.fp-annot-remove')) return;
        startDrag(s, item, 'move', '', e);
      });

      const bubble = h('div.fp-annot-bubble');
      const indexEl = h('span.fp-annot-index', { text: tr('批注 {0}', [s.items.length + 1]) });
      const locEl = h('span.fp-annot-loc', { text: locText(item.loc) });
      locEl.hidden = !item.loc;
      const bubbleX = h('button.fp-annot-bubble-x', { type: 'button', title: tr('删除批注'), text: '×' });
      bubbleX.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        removeItem(s, item);
      });
      const fold = h('button.fp-annot-fold', { type: 'button', text: '−', title: tr('收起批注'), 'aria-label': tr('收起批注'), 'aria-expanded': 'true' });
      fold.onclick = () => {
        const collapsed = bubble.classList.toggle('folded');
        box.classList.toggle('folded', collapsed);
        fold.textContent = collapsed ? '+' : '−';
        fold.title = collapsed ? tr('展开批注') : tr('收起批注');
        fold.setAttribute('aria-label', fold.title);
        fold.setAttribute('aria-expanded', String(!collapsed));
        positionBubble(item);
      };
      bubble.appendChild(h('div.fp-annot-bubble-head', null, indexEl, locEl, fold, bubbleX));
      const ta = h('textarea.fp-annot-note', {
        rows: 2,
        placeholder: tr('在这里添加批注'),
        spellcheck: false
      });
      ta.value = item.note;
      const stateEl = h('div.fp-annot-state');
      bubble.append(ta, stateEl);
      bubble.addEventListener('pointerdown', (e) => e.stopPropagation());

      item.box = box;
      item.bubble = bubble;
      item.indexEl = indexEl;
      item.locEl = locEl;
      item.stateEl = stateEl;
      item.ta = ta;
      if (window.ResizeObserver) {
        item._ro = new ResizeObserver(() => positionBubble(item));
        item._ro.observe(bubble);
      }
      s.annotations.append(box, bubble);
      s.items.push(item);
      positionItem(item);
      updateBubbleState(item);
      if (s.annotatable) captureItem(s, item);

      ta.addEventListener('input', () => {
        item.note = ta.value;
        syncItem(s, item);
        positionBubble(item);
      });
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          ta.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          ta.blur();
        }
      });

      if (!opts.restore) {
        setSelecting(s, false);
        setTimeout(() => ta.focus(), 0);
      }
      renumber(s);
      return item;
    }

    function restoreItems(s) {
      if (state !== s) return;
      const saved = (S.annotations || []).filter((a) => a && a.file === s.path && a.note && a.rect);
      const anchors = saved.length ? anchorsOf(s) : [];
      for (const a of saved) {
        // Without pins (a reloaded draft) the box returns to its old place in the panel.
        const pins = a.pins?.length === 2 && a.pins.every(({ index }) => anchors[index])
          ? a.pins.map((p) => ({ ...p, el: anchors[p.index] })) : null;
        const bounds = s.host && s.stage.getBoundingClientRect();
        const rect = bounds && a.panelOrigin ? { ...a.rect, x: a.rect.x + bounds.left - a.panelOrigin.x, y: a.rect.y + bounds.top - a.panelOrigin.y } : a.rect;
        const item = createBox(s, rect, {
          id: a.id,
          note: a.note,
          imagePath: a.imagePath,
          pad: a.pad,
          loc: a.loc || null,
          pins,
          restore: true
        });
        if (item && !item.imagePath) scheduleCapture(s, item);
      }
      renumber(s);
    }

    function clearAnnotations() {
      if (!state) return;
      for (const item of [...state.items]) {
        item.box.remove();
        item.bubble.remove();
        clearTimeout(item._capTimer);
        if (item._ro) item._ro.disconnect();
      }
      state.items = [];
    }

    function removeAnnotation(id) {
      if (!state) return;
      const item = state.items.find((x) => x.id === id);
      if (!item) return;
      item.box.remove();
      item.bubble.remove();
      clearTimeout(item._capTimer);
      state.items = state.items.filter((x) => x !== item);
      renumber(state);
    }

    function closeIn(host) {
      if (state && state.host && host && host.contains(state.host)) close({ immediate: true });
    }

    function refreshIn(host) {
      if (state && state.host && host && host.contains(state.host)) refreshLayout(state);
    }

    return { open, close, requestClose, dirty: () => Boolean(state?.textDraft), closeIn, refreshIn, isOpen, closedAt: () => lastClosedAt, removeAnnotation, clearAnnotations };
  };
})();

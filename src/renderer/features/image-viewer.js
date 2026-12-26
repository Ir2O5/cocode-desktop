'use strict';

/*
 * Full-window image viewer for pictures in the conversation (generated images,
 * attachments, screenshots): zoom, save, copy.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.imageViewer = function ({ api, h, toast, tr }) {
    /**
     * Full-window viewer for an image.
     *
     * Two kinds of picture end up here: a generated image, which exists only as a
     * base64 data URL inside the message, and a file on disk the user attached.
     * Both get the same treatment — a dark stage, a real toolbar with text on it,
     * and a save action that writes the bytes wherever the user chooses.
     *
     * The toolbar used to be `.mini-btn`s sized 24x24 holding full labels, so the
     * words wrapped into a vertical stack of single characters. Buttons here carry
     * their own class, not a size meant for icon-only controls.
     */
    const MIN_ZOOM = 0.25;
    const MAX_ZOOM = 4;
    // A click closes the fitted picture, but only once it is not half a double click.
    const DOUBLE_CLICK_MS = 260;
    let lastImageViewerClosedAt = 0;
  /** When the viewer last closed: the click that closes it must not reopen what is under it. */
  const imageViewerClosedAt = () => lastImageViewerClosedAt;

    function openImageViewer(src, { name = '' } = {}) {
      if (document.querySelector('.image-viewer:not(.leaving)')) return;
      const overlay = h('div.image-viewer');
      let closing = false;
      let zoom = null;
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          close(e);
        } else if (zoom && (e.metaKey || e.ctrlKey) && !e.altKey && ['+', '=', '-', '_', '0'].includes(e.key)) {
          e.preventDefault();
          if (e.key === '0') zoom.fit();
          else zoom.step(e.key === '-' || e.key === '_' ? -1 : 1);
        }
      };
      function close(e) {
        if (closing) return;
        closing = true;
        lastImageViewerClosedAt = Date.now();
        if (e && typeof e.stopPropagation === 'function') {
          e.stopPropagation();
        }
        document.removeEventListener('keydown', onKey);
        zoom?.destroy();
        overlay.classList.add('leaving');
        setTimeout(() => overlay.remove(), 120);
      }
      const actions = h('div.image-viewer-actions');
      actions.appendChild(h('button.image-viewer-btn.image-viewer-save-btn', {
        type: 'button',
        text: tr('保存图片'),
        onclick: async (e) => {
          e.stopPropagation();
          try {
            const saved = await api.saveImage(src);
            if (saved) toast(tr('已保存到 {0}', [saved]));
          } catch (err) {
            toast(tr('保存失败：{0}', [err.message]), { kind: 'error' });
          }
        }
      }));
      actions.appendChild(h('button.image-viewer-btn.image-viewer-close-btn', {
        type: 'button',
        text: tr('关闭'),
        onclick: (e) => close(e)
      }));
      const bar = h('div.image-viewer-bar', null,
        h('span.image-viewer-title', { text: name || tr('图片') }),
        actions);
      const img = h('img.image-viewer-img', { src, alt: '', draggable: false });
      overlay.append(bar, img);
      if (window.PanZoom && window.ViewportMath) {
        const stage = h('div.image-viewer-stage');
        img.replaceWith(stage);
        stage.appendChild(img);
        zoom = attachZoom(stage, img, close);
        actions.prepend(zoom.controls);
      }

      // Single click anywhere on the stage dismisses the viewer, keeping toolbar interactive.
      overlay.addEventListener('click', (e) => {
        if (e.target.closest('.image-viewer-bar') && !e.target.closest('.image-viewer-close-btn')) return;
        if (zoom?.keepsOpen(e)) return;
        close();
      });

      document.addEventListener('keydown', onKey);
      document.body.appendChild(overlay);
    }

    /** Zoom and drag for the picture; `keepsOpen()` separates those clicks from a dismissal. */
    function attachZoom(stage, img, close) {
      const { PanZoom, ViewportMath } = window;
      let scale = 1;
      let fitted = true;
      let hand = false;
      let dragged = false;
      let closeTimer = 0;

      const fitScale = () => Math.min(1, ViewportMath.fitScale(
        { width: img.naturalWidth, height: img.naturalHeight },
        { width: stage.clientWidth, height: stage.clientHeight }));
      const overflows = () => img.offsetWidth > stage.clientWidth + 1 || img.offsetHeight > stage.clientHeight + 1;
      const least = () => Math.min(MIN_ZOOM, scale);
      const syncPannable = () => stage.classList.toggle('pannable', hand || overflows());
      // A captured drag reports the stage as the click's target, so ask the geometry.
      const onPicture = (e) => {
        const r = img.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      };

      /** Show the picture at `next` ('fit' or a scale), keeping what is under `at` in place. */
      function show(next, at) {
        if (!img.naturalWidth) return;
        const box = stage.getBoundingClientRect();
        const point = at || { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        const before = img.getBoundingClientRect();
        fitted = next === 'fit';
        scale = fitted ? fitScale() : next;
        img.style.width = `${img.naturalWidth * scale}px`;
        const after = img.getBoundingClientRect();
        stage.scrollLeft += after.left + (point.x - before.left) / before.width * after.width - point.x;
        stage.scrollTop += after.top + (point.y - before.top) / before.height * after.height - point.y;
        syncPannable();
        controls.setZoom(scale);
      }

      const step = (dir) => show(ViewportMath.stepZoom(scale, dir, least(), MAX_ZOOM));
      const fit = () => show('fit');
      const controls = PanZoom.controls({
        h, tr, onStep: step, onReset: fit,
        onHand: (active) => {
          hand = active;
          controls.setHand(active);
          syncPannable();
        }
      });

      controls.setDisabled(true);
      img.addEventListener('load', () => {
        stage.classList.add('sized');
        controls.setDisabled(false);
        fit();
      }, { once: true });
      const observer = new ResizeObserver(() => { if (fitted) fit(); });
      observer.observe(stage);

      PanZoom.bindWheel(stage, (factor, at) => show(ViewportMath.clampZoom(scale * factor, least(), MAX_ZOOM), at));
      stage.addEventListener('pointerdown', () => { dragged = false; }, true);
      PanZoom.bindPan(stage, stage, { when: () => hand || overflows(), onEnd: (moved) => { dragged = moved; } });
      stage.addEventListener('dblclick', (e) => {
        clearTimeout(closeTimer);
        if (!dragged && onPicture(e)) show(fitted ? 1 : 'fit', { x: e.clientX, y: e.clientY });
      });

      return {
        controls: controls.element, step, fit,
        keepsOpen(e) {
          if (!stage.contains(e.target)) return false;
          if (dragged) return true;
          if (!onPicture(e)) return false;
          clearTimeout(closeTimer);
          if (fitted && !hand && e.detail < 2) closeTimer = setTimeout(close, DOUBLE_CLICK_MS);
          return true;
        },
        destroy() {
          clearTimeout(closeTimer);
          observer.disconnect();
        }
      };
    }

    return { openImageViewer, imageViewerClosedAt };
  };
})();

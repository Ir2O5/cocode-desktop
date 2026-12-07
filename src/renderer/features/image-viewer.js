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
    let lastImageViewerClosedAt = 0;
  /** When the viewer last closed: the click that closes it must not reopen what is under it. */
  const imageViewerClosedAt = () => lastImageViewerClosedAt;

    function openImageViewer(src, { name = '' } = {}) {
      if (document.querySelector('.image-viewer:not(.leaving)')) return;
      const overlay = h('div.image-viewer');
      let closing = false;
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          close(e);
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

      // Single click anywhere on the stage dismisses the viewer, keeping toolbar interactive.
      overlay.addEventListener('click', (e) => {
        if (e.target.closest('.image-viewer-bar') && !e.target.closest('.image-viewer-close-btn')) return;
        close();
      });

      document.addEventListener('keydown', onKey);
      document.body.appendChild(overlay);
    }

    return { openImageViewer, imageViewerClosedAt };
  };
})();

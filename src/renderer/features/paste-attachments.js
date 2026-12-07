(function () {
  'use strict';

  const features = typeof window !== 'undefined' ? (window.Features = window.Features || {}) : {};
  features.pasteAttachments = function ({ input, api, attachPaths, onError }) {
    input.addEventListener('paste', (event) => {
      const clipboard = event.clipboardData;
      let files = Array.from((clipboard && clipboard.files) || []);
      if (!files.length && clipboard && clipboard.items) {
        files = Array.from(clipboard.items)
          .filter((item) => item.kind === 'file')
          .map((item) => item.getAsFile()).filter(Boolean);
      }
      if (!files.length) return;
      event.preventDefault();
      const paths = [];
      const pending = [];
      for (const file of files) {
        const path = api.pathForFile(file);
        if (path) paths.push(path);
        else {
          pending.push((async () => {
            if (file.size > 25 * 1024 * 1024) throw new Error('粘贴的文件超过 25 MB');
            const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[file.type];
            const name = file.name || (extension ? `pasted-image.${extension}` : 'pasted-file');
            return api.savePastedFile(name, await file.arrayBuffer());
          })());
        }
      }
      Promise.allSettled(pending).then(async (results) => {
        for (const result of results) {
          if (result.status === 'fulfilled') paths.push(result.value);
          else onError(result.reason);
        }
        if (paths.length) await attachPaths(paths);
      }).catch(onError);
    });
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = { install: features.pasteAttachments };
})();

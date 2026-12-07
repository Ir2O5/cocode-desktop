'use strict';

/*
 * Where a clicked link or file goes. Settings › 链接打开方式 / 文件打开方式 are
 * read here and nowhere else: every left click in the conversation ends up here.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.openTargets = function ({ S, api, contextMenu, toast, tr }) {
    // ---- links & right-click -------------------------------------------------

    /** Where a clicked link goes: in-app browser, system browser, or ask each time. */
    function openLink(url) {
      const mode = S.settings.linkOpenMode || 'inapp';
      if (mode === 'external') {
        api.openExternal(url).catch((err) => toast(err.message, { kind: 'error' }));
        return;
      }
      if (mode === 'ask') {
        contextMenu(Math.round(window.innerWidth / 2) - 96, Math.round(window.innerHeight / 2) - 54, [
          { header: tr('打开链接') },
          { label: tr('应用内浏览器'), icon: 'globe', onClick: () => window.Panel.openBrowser(url) },
          { label: tr('默认浏览器'), icon: 'globe', onClick: () => api.openExternal(url) }
        ]);
        return;
      }
      window.Panel.openBrowser(url);
    }

    /**
     * Where a clicked file goes: a side-panel tab, the system's default app,
     * or a choice each time
     * (Settings › 文件打开方式). Every left click on a file comes through here;
     * right click always offers all of them.
     */
    function openFile(path, { x, y } = {}) {
      const view = S.views.get(S.activeThreadId);
      const mode = S.settings.fileOpenMode || 'panel';
      const inPanel = () => window.Panel.openOutputs(view, path);
      const inSystem = () => api.openPath(path).catch((err) => toast(err.message, { kind: 'error' }));
      if (mode === 'system') return inSystem();
      if (mode === 'ask') {
        const px = Number.isFinite(x) ? x : Math.round(window.innerWidth / 2) - 96;
        const py = Number.isFinite(y) ? y : Math.round(window.innerHeight / 2) - 54;
        contextMenu(px, py, [
          { header: tr('打开文件') },
          { label: tr('侧栏查看'), icon: 'file', onClick: inPanel },
          { label: tr('用默认应用打开'), icon: 'globe', onClick: inSystem }
        ]);
        return undefined;
      }
      return inPanel();
    }

    return { openLink, openFile };
  };
})();

'use strict';

(function () {
  window.UpdateStatus = function ({ h, tr, api, restart }) {
    const root = h('div.update-status-card');
    let revision = -1;
    const mb = (bytes) => `${(Math.max(0, Number(bytes) || 0) / 1024 / 1024).toFixed(1)} MB`;
    function paint(st, { checked = false } = {}) {
      if (Number.isFinite(st.revision)) {
        if (st.revision < revision) return;
        revision = st.revision;
      }
      root.innerHTML = '';
      const phase = st.phase || (st.installing ? 'downloading' : 'idle');
      const busy = ['downloading', 'installing', 'restarting'].includes(phase);
      const version = st.targetVersion || st.latest;
      const label = phase === 'downloading' ? tr('下载中')
        : phase === 'installing' ? tr('安装准备中')
          : phase === 'restarting' ? tr('正在重启…')
            : st.ready ? tr('安装准备完成，重启后完成更新')
              : phase === 'error' ? tr('更新失败：{0}', [st.error || ''])
                : st.available ? tr('发现新版本 {0}（当前 {1}）', [st.latest, st.current])
                  : checked ? tr('已是最新版本（{0}）', [st.current])
                    : tr('当前版本 {0}', [st.current]);
      const title = h('div.update-status-title', { text: label });
      root.appendChild(title);
      if (busy || st.ready) {
        if (version) root.appendChild(h('div.setting-note', { text: tr('目标版本 {0}', [version]) }));
        const known = Number.isFinite(st.progress) && st.progress !== null;
        const bar = h('progress.update-progress', { max: 100, 'aria-label': label });
        if (known) bar.value = Math.max(0, Math.min(100, st.progress));
        root.appendChild(bar);
        if (phase === 'downloading') {
          const count = st.totalBytes ? `${mb(st.downloadedBytes)} / ${mb(st.totalBytes)}` : mb(st.downloadedBytes);
          root.appendChild(h('div.setting-note', { text: known ? `${count} · ${st.progress}%` : count }));
        } else if (known && phase === 'installing') {
          root.appendChild(h('div.setting-note', { text: `${st.progress}%` }));
        }
      }
      if (st.ready && !busy) {
        root.appendChild(h('button.btn.small.primary', { type: 'button', text: tr('立即重启'), onclick: restart }));
        if (st.error) root.appendChild(h('div.setting-note', { text: st.error }));
      } else if (st.available && !busy) {
        root.appendChild(h('button.btn.small', {
          type: 'button', text: st.manual ? tr('下载新版本') : phase === 'error' ? tr('重试更新') : tr('立即更新'),
          onclick: async () => {
            paint({ ...st, phase: 'downloading', progress: 0 });
            try {
              const result = await api.updates.install();
              paint(await api.updates.state());
              if (result && result.manual) root.appendChild(h('div.setting-note', { text: tr('已在浏览器中打开下载，安装后重新打开 CoCode 即可') }));
            } catch (err) { paint({ ...st, phase: 'error', error: err.message }); }
          }
        }));
      }
    }
    return { root, paint };
  };
})();

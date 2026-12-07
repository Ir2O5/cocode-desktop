'use strict';

/*
 * The 「有新版本」 dot and manual restart affordance.
 * Background download/install/restart is owned by the main process.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.updateBadge = function ({ $, S, api, toast, tr, dialog }) {
    /**
     * Update badge. The dot means "a version newer than the one you last read about":
     * it sits on the settings button and on the About tab, survives a failed install
     * attempt and a restart, clears for good once About has been opened, and only
     * comes back when the server publishes something newer still.
     */
    let updateState = null;
    let readyNotified = null;

    async function restartForUpdate() {
      if (S.runningThreads.size) {
        const ok = await dialog({
          title: tr('重启完成更新'),
          body: tr('还有任务正在运行，立即重启会中断这些任务。确定现在重启吗？'),
          confirmText: tr('立即重启'), danger: true
        });
        if (!ok) return;
      }
      try { await api.updates.restart(); }
      catch (err) { toast(tr('重启失败：{0}', [err.message]), { kind: 'error' }); }
    }

    const updateDotOn = () => Boolean(updateState && updateState.available && updateState.latest !== (S.settings.lastSeenUpdate || ''));

    function paintUpdateDot() {
      const btn = $('btn-open-settings');
      const fresh = updateDotOn();
      if (btn) {
        btn.classList.toggle('has-update', fresh);
        btn.title = fresh ? tr('有新版本 {0}', [updateState.latest]) : '';
      }
      if (window.Settings && window.Settings.syncUpdateDot) window.Settings.syncUpdateDot();
    }

    /** About was opened: this version is read, so every dot for it goes. */
    function markUpdateSeen() {
      if (!updateState || !updateState.latest || !updateDotOn()) return;
      S.settings.lastSeenUpdate = updateState.latest;
      api.updates.seen(updateState.latest).catch(() => {});
      paintUpdateDot();
    }

    function onUpdateState(st) {
      updateState = st;
      if (window.Settings && window.Settings.updateStateChanged) window.Settings.updateStateChanged(st);
      // A push that lands while About is on screen is read the moment it arrives.
      if (window.Settings && window.Settings.aboutOpen && window.Settings.aboutOpen()) markUpdateSeen();
      paintUpdateDot();
      if (st && st.ready) {
        const version = st.targetVersion || st.latest;
        if (readyNotified !== version) {
          readyNotified = version;
          toast(tr('安装准备完成，重启后完成更新'), {
            kind: 'update', timeout: 8000,
            action: { label: tr('立即重启'), onClick: restartForUpdate }
          });
        }
      }
    }

    return { markUpdateSeen, onUpdateState, updateDotOn, restartForUpdate };
  };
})();

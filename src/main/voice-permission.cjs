'use strict';

/** Windows 10+ blocks the microphone through a desktop-app privacy switch. */
function windowsMicrophoneAllowed(systemPreferences) {
  try {
    const status = systemPreferences?.getMediaAccessStatus?.('microphone');
    return status !== 'denied' && status !== 'restricted';
  } catch (_) {
    return true;
  }
}

function createMicrophonePermission(platform, systemPreferences) {
  let pending;
  let requested = false;
  return async () => {
    if (platform === 'win32') return windowsMicrophoneAllowed(systemPreferences);
    if (platform !== 'darwin') return true;
    if (pending) return pending;
    const status = systemPreferences.getMediaAccessStatus('microphone');
    if (status === 'granted') return true;
    if (status !== 'not-determined' || requested) return false;
    requested = true;
    pending = Promise.resolve().then(() => systemPreferences.askForMediaAccess('microphone'))
      .then((allowed) => allowed && systemPreferences.getMediaAccessStatus('microphone') === 'granted');
    try { return await pending; }
    finally { pending = null; }
  };
}

const WINDOWS_MICROPHONE_SETTINGS = 'ms-settings:privacy-microphone';

/**
 * Windows offers no in-app prompt for the desktop-app microphone switch.
 * Open the right Settings page instead of telling the user to hunt for it.
 */
function createMicrophoneGuidance({ platform, dialog, shell, getWindow, t }) {
  let active = null;
  const translate = typeof t === 'function' ? t : (text) => text;
  return function showMicrophoneHelp() {
    if (platform !== 'win32' || !dialog || typeof shell?.openExternal !== 'function') return Promise.resolve(false);
    if (active) return active;
    active = (async () => {
      const options = {
        type: 'warning',
        title: 'CoCode',
        message: translate('Windows 已阻止 CoCode 访问麦克风'),
        detail: translate('请在 Windows 设置 › 隐私和安全性 › 麦克风中，打开「麦克风访问权限」和「允许桌面应用访问你的麦克风」。'),
        buttons: [translate('打开麦克风设置'), translate('取消')],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      };
      try {
        let win = null;
        try { win = typeof getWindow === 'function' ? getWindow() : null; } catch (_) {}
        const parent = win && typeof win.isDestroyed === 'function' && !win.isDestroyed() &&
          (typeof win.isVisible !== 'function' || win.isVisible()) ? win : null;
        const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
        if (result && result.response === 0) await shell.openExternal(WINDOWS_MICROPHONE_SETTINGS).catch(() => {});
        return true;
      } catch (_) {
        return false;
      } finally {
        active = null;
      }
    })();
    return active;
  };
}

module.exports = { createMicrophonePermission, createMicrophoneGuidance, WINDOWS_MICROPHONE_SETTINGS };

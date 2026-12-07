'use strict';

const LOCAL_BROWSER_PARTITION = 'cocode-local-preview';
const WEB_BROWSER_PARTITION = 'persist:cocode-browser';
const PAGE_PERMISSIONS = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write']);

function webOrigin(url) {
  try {
    const { protocol, origin } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' ? origin : null;
  } catch (_) {
    return null;
  }
}

function configureBrowserPermissions(webSession, allowPagePermissions = false) {
  const allows = (guest, permission, source, details) => {
    if (!allowPagePermissions || !PAGE_PERMISSIONS.has(permission) || details?.isMainFrame !== true ||
        !guest || guest.isDestroyed()) return false;
    const origin = webOrigin(source);
    return Boolean(origin && origin === webOrigin(guest.getURL()));
  };
  webSession.setPermissionCheckHandler(allows);
  webSession.setPermissionRequestHandler((guest, permission, callback, details) => {
    callback(allows(guest, permission, details?.requestingUrl, details));
  });
  webSession.setDevicePermissionHandler(() => false);
  webSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
}

function canNavigate(url, isMainFrame = true) {
  return /^https?:\/\//i.test(url) || url === 'about:blank' ||
    (!isMainFrame && /^(?:blob:|data:|about:srcdoc$)/i.test(url));
}

function protectBrowserGuests(contents, onAttach) {
  const guests = new Map();
  contents.on('will-attach-webview', (event, preferences, params) => {
    if (!canNavigate(params.src) || ![LOCAL_BROWSER_PARTITION, WEB_BROWSER_PARTITION].includes(params.partition)) {
      event.preventDefault();
      return;
    }
    delete preferences.preload;
    Object.assign(preferences, {
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    });
  });
  contents.on('did-attach-webview', (_event, guest) => {
    guests.set(guest.id, guest);
    guest.once('destroyed', () => guests.delete(guest.id));
    const guard = (event, url) => {
      if (!canNavigate(event.url || url, event.isMainFrame !== false)) event.preventDefault();
    };
    guest.on('will-frame-navigate', guard);
    guest.on('will-redirect', guard);
    onAttach(guest);
  });
  return guests;
}

function openGuestDevTools(guest, BrowserWindow, title) {
  if (guest.isDevToolsOpened()) {
    const existing = guest.devToolsWebContents;
    const win = existing && BrowserWindow.fromWebContents(existing);
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    return;
  }
  // Use a normal independent window: docked/owned popups from a guest can
  // appear behind the CoCode window when DevTools opens its overflow menu.
  const win = new BrowserWindow({
    width: 1000, height: 720, minWidth: 440, minHeight: 260, title,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const destroy = () => { if (!win.isDestroyed()) win.destroy(); };
  guest.once('destroyed', destroy);
  guest.once('devtools-closed', destroy);
  win.once('closed', () => {
    guest.removeListener('destroyed', destroy);
    guest.removeListener('devtools-closed', destroy);
    if (!guest.isDestroyed() && guest.isDevToolsOpened()) guest.closeDevTools();
  });
  guest.setDevToolsWebContents(win.webContents);
  guest.openDevTools({ mode: 'detach' });
}

module.exports = {
  configureBrowserPermissions, protectBrowserGuests, openGuestDevTools, LOCAL_BROWSER_PARTITION, WEB_BROWSER_PARTITION
};

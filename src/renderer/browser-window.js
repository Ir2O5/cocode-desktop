'use strict';

/*
 * The standalone browser window opened by the side panel's "独立窗口" action.
 * It owns a <webview> over the same session partition as the panel, sized to a
 * complete 1280×800 page viewport by the main process.
 */
window.browserWindow.load().then(({ url, partition, mobile, language, theme, palette }) => {
  window.ColorThemes.apply(document, palette);
  document.documentElement.dataset.theme = ['light', 'dark', 'system'].includes(theme) ? theme : 'system';
  if (language === 'en') {
    window.__COCODE_LANG__ = 'en';
    window.I18N.t = (text, args) => {
      const source = window.I18N_EN[text] || text;
      return String(source).replace(/\{(\d+)\}/g, (m, i) => (args && args[i] !== undefined ? args[i] : m));
    };
  }
  document.body.classList.add(`platform-${window.browserWindow.platform}`);
  const { h, icon } = window.UI;
  const tr = window.I18N.t;
  const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

  const back = h('button.mini-btn', { type: 'button', title: tr('后退'), 'aria-label': tr('后退'), html: icon('chevronRight', 'flip') });
  const fwd = h('button.mini-btn', { type: 'button', title: tr('前进'), 'aria-label': tr('前进'), html: icon('chevronRight') });
  const reload = h('button.mini-btn', { type: 'button', title: tr('刷新'), 'aria-label': tr('刷新'), html: icon('refresh') });
  const addr = h('input.browser-addr', {
    type: 'text', value: url === 'about:blank' ? '' : url, spellcheck: false,
    placeholder: tr('搜索或输入网址'), 'aria-label': tr('地址')
  });
  const ext = h('button.mini-btn', { type: 'button', title: tr('用默认浏览器打开'), 'aria-label': tr('用默认浏览器打开'), html: icon('external') });

  const view = document.createElement('webview');
  view.className = 'browser-view';
  view.setAttribute('partition', partition);
  view.setAttribute('allowpopups', '');
  view.setAttribute('src', url || 'about:blank');
  if (mobile) view.setAttribute('useragent', MOBILE_UA);
  const holder = h('div.browser-window-holder', null, view);
  const viewport = window.BrowserViewport.create({
    h, tr, holder, view,
    report: (payload) => window.browserWindow.viewport(payload)
  });
  const bar = h('div.browser-bar', null, back, fwd, reload, addr, viewport.bar, ext);
  document.body.append(bar, holder);
  new ResizeObserver(() => viewport.layout()).observe(holder);

  const syncNav = () => {
    try {
      back.disabled = !view.canGoBack();
      fwd.disabled = !view.canGoForward();
    } catch (_) {}
    let current = url;
    try { current = view.getURL() || url; } catch (_) {}
    ext.disabled = !/^https?:\/\//i.test(current);
    if (document.activeElement !== addr && current !== 'about:blank') addr.value = current;
  };
  const looksLikeAddress = (value) => {
    if (/\s/.test(value) || value.startsWith('?') || value.startsWith('#') || /^\d+$/.test(value)) return false;
    try {
      const parsed = new URL(`https://${value}`);
      const host = parsed.hostname.replace(/\.$/, '');
      return Boolean(host) && (host === 'localhost' || host.endsWith('.localhost') ||
        /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /\.[a-z\u00a1-\uffff]{2,24}$/i.test(host));
    } catch (_) { return false; }
  };
  const go = (raw) => {
    const value = String(raw || '').trim();
    if (!value) return;
    let target;
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) target = value;
    else if (looksLikeAddress(value)) target = `https://${value}`;
    else target = `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
    if (!/^https?:\/\//i.test(target)) target = `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
    try { view.loadURL(target).catch(() => {}); } catch (_) { view.setAttribute('src', target); }
  };

  addr.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    go(addr.value);
  });
  addr.addEventListener('focus', () => addr.select());
  back.addEventListener('click', () => { try { if (view.canGoBack()) view.goBack(); } catch (_) {} });
  fwd.addEventListener('click', () => { try { if (view.canGoForward()) view.goForward(); } catch (_) {} });
  reload.addEventListener('click', () => { try { view.reload(); } catch (_) {} });
  ext.addEventListener('click', () => {
    let current = url;
    try { current = view.getURL() || url; } catch (_) {}
    if (/^https?:\/\//i.test(current)) window.browserWindow.openExternal(current).catch(() => {});
  });

  view.addEventListener('did-stop-loading', syncNav);
  view.addEventListener('did-navigate', (e) => { if (e.url && e.url !== 'about:blank' && document.activeElement !== addr) addr.value = e.url; syncNav(); });
  view.addEventListener('did-navigate-in-page', (e) => { if (e.url && document.activeElement !== addr) addr.value = e.url; syncNav(); });
  view.addEventListener('page-title-updated', (e) => {
    const title = String((e && e.title) || '').trim();
    document.title = title ? `${title} — CoCode` : 'CoCode';
  });
  view.addEventListener('dom-ready', () => { syncNav(); viewport.invalidate(); viewport.layout(); });
  view.addEventListener('did-fail-load', (e) => {
    if (e && e.errorCode === -3) return; // aborted navigation
    syncNav();
  });
  syncNav();
}).catch((err) => {
  document.body.textContent = err && err.message ? err.message : String(err);
});

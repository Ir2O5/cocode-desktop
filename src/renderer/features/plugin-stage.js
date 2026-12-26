'use strict';

/*
 * The window side of the plugin stage (src/plugin-stage/).
 *
 * Installed DeepSeek Harness plugins whose UI code the user has switched on run
 * in one full-window, transparent, sandboxed iframe on cocode-plugin://. It
 * cannot reach window.agent, the file system or the network. This module:
 *   - creates / replaces the iframe when the set of plugins changes;
 *   - lets clicks through except where a plugin drew something (the stage
 *     answers "is there plugin UI under this point?" and the iframe takes
 *     pointer events only then);
 *   - forwards the conversation as DSH session/event records, the colours of
 *     the current theme, and the plugins' localStorage;
 *   - accepts a few requests back: colour themes a plugin offers, opening a
 *     conversation, and error reports for the settings page.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.pluginStage = function ({ S, api, onPluginEvent, addRuntimeTheme, openThreadAnywhere }) {
    const bridge = api.plugins;
    const STORE_KEY = 'cocode:plugin-stage-storage';
    const MAX_STORE = 1024 * 1024;
    let frame = null;
    let ready = false;
    let plugins = [];
    let signature = '';
    let lastFocus = null;
    let settingsPanel = null;
    let panelFrame = null; // the plugin window's own frame (see openSettings)
    let settingsDir = null;
    let settingsKind = 'settings';
    let previousFocus = null;
    const inertBefore = new Map();
    const tr = (s, args) => window.I18N && window.I18N.t ? window.I18N.t(s, args) : s.replace(/\{(\d+)\}/g, (_, i) => (args && args[i] != null ? args[i] : ''));
    const status = new Map(); // dir -> { loaded, error, unsupported:[] }
    // Slots a plugin draws into the window's own chrome (sidebar entry,
    // settings-card action, conversation-row leading icon). The stage renders
    // them and sends an HTML snapshot; this side only ever inserts a sanitised
    // copy, so plugin markup cannot bring handlers or remote resources along.
    const slotState = new Map(); // dir -> { nav, actions, leading, header, dock }
    const SLOT_TAGS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline', 'defs', 'mask', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'title', 'img', 'span', 'div', 'b', 'i', 'strong', 'em']);
    const SLOT_ATTRS = new Set(['class', 'width', 'height', 'viewbox', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-rule', 'clip-rule', 'opacity', 'transform', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'offset', 'stop-color', 'stop-opacity', 'mask', 'clip-path', 'gradientunits', 'id', 'aria-hidden', 'role', 'alt', 'src', 'focusable', 'xmlns']);
    const MAX_SLOT_HTML = 8 * 1024;
    const SLOT_ID_RE = new RegExp('^[\\w.:-]{1,80}$');

    function sanitizeSlotHtml(html) {
      if (typeof html !== 'string' || !html) return '';
      const doc = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
      const walk = (node) => {
        for (const child of [...node.children]) {
          if (!SLOT_TAGS.has(child.tagName.toLowerCase())) { child.remove(); continue; }
          for (const attr of [...child.attributes]) {
            const name = attr.name.toLowerCase();
            if (name.startsWith('on') || !SLOT_ATTRS.has(name)) { child.removeAttribute(attr.name); continue; }
            if (name === 'src' && !/^data:image\//i.test(attr.value)) child.removeAttribute(attr.name);
            if (name === 'id' && !SLOT_ID_RE.test(attr.value)) child.removeAttribute(attr.name);
          }
          walk(child);
        }
      };
      walk(doc.body);
      const root = doc.body.firstElementChild;
      return root ? root.innerHTML.slice(0, MAX_SLOT_HTML) : '';
    }
    // Plugins whose UI threw while applying or drawing. They stay out of the
    // stage for the rest of this window session: a broken theme must never
    // leave the app covered. Switching the plugin off and on retries it.
    const failed = new Map(); // dir -> message

    let storage = {};
    try {
      storage = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {};
    } catch (_) {
      storage = {};
    }
    let saveTimer = null;
    function saveStorage() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        const text = JSON.stringify(storage);
        if (text.length <= MAX_STORE) localStorage.setItem(STORE_KEY, text);
        else console.warn('[plugins] plugin storage over 1 MB; not saved');
      }, 300);
    }

    // ---- stylesheets a plugin mounts ---------------------------------------
    // A DSH theme is CSS written against the host's own page. It arrives here
    // as text from the isolated stage; this window filters it down to rules
    // that cannot fetch anything and mounts it beside the app's own sheet.
    // Each plugin owns its tags, so switching a theme off takes its rules away.
    function safeCss(css) {
      if (typeof css !== 'string') return '';
      let out = css.slice(0, 4 * 1024 * 1024);
      out = out.replace(/@import[^;]*;?/gi, '');
      out = out.replace(/url\(\s*(['"]?)(?!data:)[^)]*\1\s*\)/gi, 'none');
      out = out.replace(/expression\s*\(/gi, 'none(');
      out = out.replace(/javascript\s*:/gi, '');
      out = out.replace(/behavior\s*:/gi, 'blocked:');
      return out;
    }

    // Only one plugin's sheet paints the window at a time. Two themes both
    // writing body backgrounds and composer rules is how a page ends up with
    // half of each; the last one switched on wins, and switching it off gives
    // the one before it back. This is the runtime half of conflict prevention.
    const cssOwners = new Set();
    const themeDirs = new Set(); // plugins whose sheet paints the page, not their own overlay
    let cssOwner = null;
    // The interface theme the user picked in Settings (a plugin's page sheet).
    // It outranks whichever sheet happened to load last.
    let pinnedOwner = null;
    let themeSuspended = false;

    // A pet ships component styles (`.dsh-pet-*`) that only touch its own
    // overlay; a theme ships page rules (`body[data-dsh-…]`, `:root`). Only the
    // latter compete for the page.
    // Theme sheets can be long (a full skin is tens of KB); the marker is not
    // always in the first 60 KB. Pet styles are short and only name their own
    // elements, so widening the window does not turn them into page themes.
    const isPageSheet = (css) => /body\[data-dsh-|body\s*\{|:root\s*\{/.test(String(css).slice(0, 300000));

    function syncCssVisibility() {
      for (const el of document.querySelectorAll('style[data-plugin-css]')) {
        const owner = el.getAttribute('data-plugin-css');
        const pageSheet = themeDirs.has(owner);
        const active = pageSheet ? (!themeSuspended && owner === cssOwner) : !themeSuspended;
        if ((el.media || '') !== (active ? '' : 'not all')) el.media = active ? '' : 'not all';
      }
    }

    function applyPluginCss(dir, id, css) {
      if (!dir || typeof dir !== 'string') return;
      const key = dir + '::' + (id || 'sheet');
      let el = null;
      for (const node of document.querySelectorAll('style[data-plugin-css-key]')) {
        if (node.getAttribute('data-plugin-css-key') === key) { el = node; break; }
      }
      if (!el) {
        el = document.createElement('style');
        el.setAttribute('data-plugin-css-key', key);
        el.setAttribute('data-plugin-css', dir);
        document.head.appendChild(el);
      }
      cssOwners.add(dir);
      if (isPageSheet(css)) {
        themeDirs.add(dir);
        if (!pinnedOwner || pinnedOwner === dir) cssOwner = dir;
      }
      const text = safeCss(css);
      if (el.textContent !== text) el.textContent = text;
      syncCssVisibility();
      syncThemeVars();
      keepFileLinksVisible();
    }

    // A theme redefines DSH's colour tokens on <body>. CoCode's own sheet is
    // built on its own variables, so without this bridge the theme's palette
    // would sit in the page and change nothing. Read the tokens after each
    // sheet/mark change and copy them onto :root; removing the plugin puts the
    // original values back.
    const themedVars = new Set();
    // Reading a computed custom property is synchronous: the cascade has
    // already been recalculated by the time the mutation observer fires, so
    // there is no need to wait a frame. Waiting was the bug — in a throttled
    // window the frame could take a second, and the first colour flip painted
    // with the previous palette until the next flip.
    function syncThemeVars() {
      // Overwrite in place, never clear first: dropping every variable leaves
      // :root without a colour between two style recalcs, which is the white
      // flash seen when flipping the scheme. A variable the new palette does
      // not define is removed after the loop.
      const map = (window.DshTheme && window.DshTheme.MAP) || {};
      const cs = getComputedStyle(document.body);
      for (const [cocodeVar, tokens] of Object.entries(map)) {
        let value = '';
        for (const token of tokens) {
          const v = cs.getPropertyValue(token).trim();
          if (v && !/url\(|expression|javascript:/i.test(v)) { value = v; break; }
        }
        if (value) {
          document.documentElement.style.setProperty(cocodeVar, value);
          themedVars.add(cocodeVar);
        } else if (themedVars.has(cocodeVar)) {
          document.documentElement.style.removeProperty(cocodeVar);
          themedVars.delete(cocodeVar);
        }
      }
    }
    // CoCode flips data-theme; the stage writes data-ds-dark-theme a tick
    // later. Re-read after both, so one switch is enough.
    new MutationObserver(syncThemeVars).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    new MutationObserver(syncThemeVars).observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
    function clearThemeVars() {
      for (const v of themedVars) document.documentElement.style.removeProperty(v);
      themedVars.clear();
    }

    // Marks a theme writes on <body> (data-dsh-claude-style, palette, motion…).
    // Its sheet is gated on them, so they have to travel with the sheet.
    const bodyMarks = new Map(); // attribute -> plugin
    function applyBodyMark(dir, name, value) {
      if (!dir || !name.startsWith('data-dsh-') || /[^a-z0-9-]/i.test(name.slice(9))) return;
      if (value == null) {
        if (bodyMarks.get(name) === dir) {
          document.body.removeAttribute(name);
          bodyMarks.delete(name);
        }
        return;
      }
      bodyMarks.set(name, dir);
      document.body.setAttribute(name, String(value).slice(0, 200));
      syncThemeVars();
    }

    // A theme written for DSH's own page often restyles every `a` it finds. The
    // file references CoCode draws (`data-file*`) then lose their link colour
    // and read as plain text after a theme switch. Keep one rule after every
    // plugin sheet so those references always look clickable.
    function keepFileLinksVisible() {
      let el = document.getElementById('cocode-file-links');
      if (!el) {
        el = document.createElement('style');
        el.id = 'cocode-file-links';
        // A theme can also redefine --link itself (dsh-claude-style set it to the
        // page background, which made every file reference vanish). A private
        // variable, defined here, is out of the theme's reach; :root:root
        // outranks its `body[data-dsh-…] a` rules even with !important.
        el.textContent = [
          ':root{--cocode-file-link:#2563eb}',
          ':root[data-theme="dark"]{--cocode-file-link:#7aa7ff}',
          '@media (prefers-color-scheme: dark){:root[data-theme="system"]{--cocode-file-link:#7aa7ff}}',
          ':root:root [data-file-path] code,:root:root code[data-file-path],:root:root .md code.md-file,:root:root .md a.md-path,:root:root a[data-file]{color:var(--cocode-file-link) !important;text-decoration:underline !important;text-decoration-thickness:1px !important;text-underline-offset:2px !important}'
        ].join('');

      }
      if (document.head.lastElementChild !== el) document.head.appendChild(el);
    }

    /** Pick one plugin's page sheet as the interface theme, or '' for none. */
    function setThemeOwner(dir) {
      pinnedOwner = typeof dir === 'string' && dir ? dir : null;
      cssOwner = pinnedOwner || [...themeDirs].pop() || null;
      syncCssVisibility();
      syncThemeVars();
      keepFileLinksVisible();
    }

    const themeOwners = () => [...themeDirs];

    function clearPluginCss(dir) {
      for (const el of document.querySelectorAll('style[data-plugin-css]')) {
        if (el.getAttribute('data-plugin-css') === dir) el.remove();
      }
      cssOwners.delete(dir);
      themeDirs.delete(dir);
      if (pinnedOwner === dir) pinnedOwner = null;
      if (cssOwner === dir) cssOwner = pinnedOwner || [...themeDirs].pop() || null;
      syncCssVisibility();
      for (const [name, owner] of [...bodyMarks]) {
        if (owner !== dir) continue;
        document.body.removeAttribute(name);
        bodyMarks.delete(name);
      }
      clearThemeVars();
      keepFileLinksVisible();
    }

    function clearAllPluginCss() {
      cssOwners.clear();
      themeDirs.clear();
      cssOwner = null;
      for (const el of document.querySelectorAll('style[data-plugin-css]')) el.remove();
      for (const name of [...bodyMarks.keys()]) document.body.removeAttribute(name);
      bodyMarks.clear();
      clearThemeVars();
      keepFileLinksVisible();
    }

    /** localStorage writes from the stage and from an embedded settings frame. */
    function applyStorage(key, value) {
      if (typeof key !== 'string' || key.length > 200) return;
      if (value === null) delete storage[key];
      else if (typeof value === 'string' && value.length <= MAX_STORE) storage[key] = value;
      saveStorage();
    }

    function send(msg) {
      if (frame && frame.contentWindow) frame.contentWindow.postMessage(msg, '*');
    }

    function closeSettings() {
      if (!settingsPanel) return;
      settingsPanel.remove();
      settingsPanel = null;
      panelFrame = null;
      settingsDir = null;
      settingsKind = 'settings';
      for (const [el, inert] of inertBefore) el.inert = inert;
      inertBefore.clear();
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      previousFocus = null;
    }

    /**
     * The plugin window's content: its own frame, sized to the window body.
     * It used to be the shared full-window stage squeezed under the window's
     * header, which dragged every other plugin's overlay (pets, widgets) into
     * the window and laid the page out against the whole app instead of the
     * window. The shared stage now stays where it is; this frame runs the one
     * plugin in embed mode, so only its page is drawn here.
     */
    function panelFrameFor(plugin, kind) {
      const pf = document.createElement('iframe');
      pf.className = 'cc-plugin-panel-frame';
      pf.setAttribute('sandbox', 'allow-scripts');
      pf.src = `cocode-plugin://stage/stage.html?embed=1&modal=1&kind=${kind === 'main' ? 'main' : 'settings'}&plugin=${encodeURIComponent(plugin.dir)}`;
      pf.addEventListener('load', () => {
        if (!pf.contentWindow) return;
        pf.contentWindow.postMessage({
          __cocodeStage: true,
          type: 'init',
          plugins: [plugin],
          lang: (window.I18N && window.I18N.lang) || 'zh',
          storage,
          theme: themePayload(),
          focus: S.activeThreadId || null
        }, '*');
      });
      return pf;
    }

    /**
     * Why a plug-in's page cannot work yet, with the one action that fixes it.
     * IM pages (dsh-im, dsh-qqbot) load fine without their back-end and then
     * only report "management API unreachable" or wait for a QR code forever.
     */
    async function backendProblem(dir) {
      if (!api.plugins || !api.plugins.hostStatus) return null;
      const [list, settings, host] = await Promise.all([
        api.plugins.installed().catch(() => []),
        api.getSettings().catch(() => ({})),
        api.plugins.hostStatus().catch(() => ({ supported: false, procs: {} }))
      ]);
      const m = list.find((p) => p.dir === dir);
      if (!m || !m.hasHost) return null;
      if (!host.supported) return { text: tr('这台电脑上暂不支持运行插件的后台代码，页面里的连接、扫码等功能用不了。') };
      const hc = (settings.pluginHost || {})[dir] || {};
      if (!(hc.on && hc.approved === m.installedAt)) {
        return {
          text: hc.on ? tr('插件更新过，后台代码需要重新开启，页面里的连接、扫码等功能才能工作。') : tr('这个插件的后台代码还没开启，页面里的连接、扫码等功能需要它才能工作。'),
          label: tr('开启后台'),
          run: () => api.plugins.hostEnable(dir, true)
        };
      }
      if (m.compat && m.compat.network && !hc.network) {
        return { text: tr('这个插件需要联网，目前没有允许，扫码和收发消息都会失败。'), label: tr('允许联网'), run: () => api.plugins.hostNetwork(dir, true) };
      }
      const proc = host.procs[dir];
      if (proc && proc.status === 'error') return { text: tr('后台代码出错：{0}', [proc.error || '']) };
      if (proc && proc.status === 'blocked') return { text: tr('后台代码没有启动：缺少 CoCode 还没提供的能力（{0}）', [(proc.missing || []).join('、')]) };
      return null;
    }

    /** Wait for the back-end to come up, then load the page again. */
    async function reloadWhenRunning(dir, pf) {
      for (let i = 0; i < 40 && panelFrame === pf; i++) {
        const host = await api.plugins.hostStatus().catch(() => ({ procs: {} }));
        const st = host.procs[dir] && host.procs[dir].status;
        if (st === 'running' || st === 'error' || st === 'blocked') break;
        await new Promise((r) => setTimeout(r, 500));
      }
      // Reassigning src is the reliable way to reload the preview iframe here.
      // oxlint-disable-next-line no-self-assign
      if (panelFrame === pf) pf.src = pf.src;
    }

    async function showBackendNotice(dir, body, pf) {
      const problem = await backendProblem(dir).catch(() => null);
      const old = body.querySelector('.cc-plugin-backend-notice');
      if (old) old.remove();
      if (!problem || panelFrame !== pf) return;
      const bar = document.createElement('div');
      bar.className = 'cc-plugin-backend-notice';
      bar.setAttribute('role', 'status');
      const text = document.createElement('span');
      text.textContent = problem.text;
      bar.appendChild(text);
      if (problem.run) {
        const btn = document.createElement('button');
        btn.className = 'btn small primary';
        btn.type = 'button';
        btn.textContent = problem.label;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await problem.run();
            await showBackendNotice(dir, body, pf);
            await reloadWhenRunning(dir, pf);
          } catch (err) {
            text.textContent = err.message;
          } finally {
            btn.disabled = false;
          }
        });
        bar.appendChild(btn);
      }
      body.insertBefore(bar, body.firstChild);
    }

    async function openSettings(dir, kind = 'settings') {
      await refreshStage();
      const plugin = plugins.find((p) => p.dir === dir);
      if (!plugin || !frame) throw new Error(tr('请先开启插件界面；若加载失败，请关闭后重新开启。'));
      // A plugin usually has only one kind of page; open whichever it has.
      const st = status.get(dir) || {};
      const wanted = kind === 'main' ? (st.mainPages || []) : (st.settingsPages || []);
      const other = kind === 'main' ? (st.settingsPages || []) : (st.mainPages || []);
      const actual = !wanted.length && other.length ? (kind === 'main' ? 'settings' : 'main') : kind;
      closeSettings();
      previousFocus = document.activeElement;
      settingsDir = dir;
      settingsKind = actual;
      settingsPanel = document.createElement('div');
      settingsPanel.className = 'cc-plugin-settings-overlay';
      settingsPanel.dataset.cocodeOverlay = '';
      settingsPanel.setAttribute('role', 'dialog');
      settingsPanel.setAttribute('aria-modal', 'true');
      settingsPanel.setAttribute('aria-labelledby', 'cc-plugin-settings-title');
      settingsPanel.setAttribute('aria-owns', 'cc-plugin-stage-frame');
      const panel = document.createElement('div');
      panel.className = 'cc-plugin-settings-window';
      const header = document.createElement('div');
      header.className = 'cc-plugin-settings-header';
      const title = document.createElement('strong');
      title.id = 'cc-plugin-settings-title';
      title.textContent = tr(actual === 'main' ? '插件页面' : '插件设置') + ' · ' + (plugin.name || plugin.dir);
      const close = document.createElement('button');
      close.className = 'btn small';
      close.type = 'button';
      close.textContent = tr('关闭');
      close.addEventListener('click', closeSettings);
      header.append(title, close);
      panel.appendChild(header);
      const body = document.createElement('div');
      body.className = 'cc-plugin-settings-body';
      panelFrame = panelFrameFor(plugin, actual);
      panelFrame.title = title.textContent;
      body.appendChild(panelFrame);
      panel.appendChild(body);
      settingsPanel.appendChild(panel);
      settingsPanel.addEventListener('click', (e) => { if (e.target === settingsPanel) closeSettings(); });
      for (const el of document.body.children) {
        inertBefore.set(el, el.inert);
        el.inert = true;
      }
      document.body.appendChild(settingsPanel);
      close.focus();
      showBackendNotice(dir, body, panelFrame);
    }
    window.addEventListener('keydown', (e) => {
      if (settingsPanel && e.key === 'Escape') { e.preventDefault(); closeSettings(); }
    });

    /** The current colours as DSH tokens, read from the window's own variables. */
    function themePayload() {
      const cs = getComputedStyle(document.documentElement);
      const vars = {};
      for (const [cocodeVar, tokens] of Object.entries(window.DshTheme.MAP)) {
        const v = cs.getPropertyValue(cocodeVar).trim();
        if (!v) continue;
        for (const t of tokens) if (!(t in vars)) vars[t] = v;
      }
      return { dark: /dark/.test(cs.colorScheme || ''), vars };
    }

    function syncTheme() {
      if (!frame) return;
      const t = themePayload();
      // The iframe stays transparent only while its colour scheme matches the stage's.
      frame.style.colorScheme = t.dark ? 'dark' : 'light';
      if (ready) send({ type: 'theme', theme: t });
      if (panelFrame && panelFrame.contentWindow) panelFrame.contentWindow.postMessage({ __cocodeStage: true, type: 'theme', theme: t }, '*');
    }

    function syncFocus() {
      if (!ready || S.activeThreadId === lastFocus) return;
      lastFocus = S.activeThreadId || null;
      send({ type: 'focus', id: lastFocus });
    }

    function entry(dir) {
      if (!status.has(dir)) status.set(dir, { loaded: false, error: '', unsupported: [] });
      return status.get(dir);
    }

    async function refreshStage() {
      let list = [];
      try {
        list = bridge && bridge.stage ? await bridge.stage() : [];
      } catch (err) {
        console.warn('[plugins] stage list unavailable', err);
      }
      // A plugin that failed is skipped; once the user turns it off it leaves
      // the list and the next switch-on is a clean retry.
      const present = new Set(list.map((p) => p.dir));
      for (const dir of [...failed.keys()]) if (!present.has(dir)) failed.delete(dir);
      list = list.filter((p) => !failed.has(p.dir));
      const next = JSON.stringify(list.map((p) => [p.dir, p.client, p.version]));
      if (next === signature) return;
      signature = next;
      plugins = list;
      status.clear();
      // A plugin switched off must stop running: replace the whole stage.
      closeSettings();
      clearAllPluginCss();
      if (frame) frame.remove();
      frame = null;
      ready = false;
      lastFocus = null;
      if (!list.length) return;
      frame = document.createElement('iframe');
      frame.id = 'cc-plugin-stage-frame';
      frame.className = 'cc-plugin-stage';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('tabindex', '-1');
      frame.title = 'plugins';
      // The stage paints only plugin UI; the window below is the page.
      frame.style.background = 'transparent';
      frame.src = 'cocode-plugin://stage/stage.html';
      document.body.appendChild(frame);
      syncTheme();
    }

    // The plugin window's frame runs the same plugin a second time, so only the
    // messages about the page itself count. Its CSS, theme and body marks would
    // duplicate what the shared stage already applies.
    function onPanelMessage(m) {
      if (m.plugin !== settingsDir) return;
      switch (m.type) {
        case 'storage': applyStorage(m.key, m.value); break;
        case 'close-settings': closeSettings(); break;
        case 'settings-error': entry(settingsDir).settingsError = String(m.message || '').slice(0, 300); break;
        case 'open-page':
          if (m.kind === 'main' || m.kind === 'settings') openSettings(settingsDir, m.kind).catch(() => {});
          break;
        default: break;
      }
    }

    window.addEventListener('message', (e) => {
      if (panelFrame && e.source === panelFrame.contentWindow) {
        const pm = e.data;
        if (pm && pm.__cocodeStage === true && typeof pm.type === 'string') onPanelMessage(pm);
        return;
      }
      if (!frame || e.source !== frame.contentWindow) return;
      const m = e.data;
      if (!m || m.__cocodeStage !== true || typeof m.type !== 'string') return;
      const dir = typeof m.plugin === 'string' && plugins.some((p) => p.dir === m.plugin) ? m.plugin : null;
      switch (m.type) {
        case 'ready':
          ready = true;
          send({ type: 'init', plugins, lang: (window.I18N && window.I18N.lang) || 'zh', storage, theme: themePayload(), focus: S.activeThreadId || null });
          lastFocus = S.activeThreadId || null;
          break;
        case 'hit':
          frame.style.pointerEvents = m.hit ? 'auto' : 'none';
          break;
        case 'close-settings':
          closeSettings();
          break;
        case 'plugin-pages':
          if (dir && Array.isArray(m.pages)) {
            const pages = m.pages.filter((p) => typeof p === 'string').slice(0, 30).map((p) => p.slice(0, 120));
            if (m.kind === 'main') entry(dir).mainPages = pages;
            else entry(dir).settingsPages = pages;
          }
          break;
        case 'settings-pages':
          // Older stage bundles only knew about settings sections.
          if (dir && Array.isArray(m.pages)) entry(dir).settingsPages = m.pages.filter((p) => typeof p === 'string').slice(0, 30).map((p) => p.slice(0, 120));
          break;
        case 'settings-error':
          if (dir) entry(dir).settingsError = String(m.message || '').slice(0, 300);
          break;
        case 'storage':
          applyStorage(m.key, m.value);
          break;
        case 'theme':
          if (dir) addRuntimeTheme(dir, m);
          break;
        case 'css':
          if (dir) applyPluginCss(dir, String(m.id || '').slice(0, 120), m.css);
          break;
        case 'body-attr':
          if (dir) applyBodyMark(dir, String(m.name || ''), m.value == null ? null : m.value);
          break;
        case 'open-session':
          // Only a conversation the stage was told about, never an arbitrary id.
          if (typeof m.id === 'string' && seen.has(m.id)) openThreadAnywhere(m.id).catch(() => {});
          break;
        case 'loaded':
          if (dir) {
            entry(dir).loaded = true;
            failed.delete(dir);
          }
          break;
        case 'error':
          if (dir) {
            const message = String(m.message || '').slice(0, 300);
            entry(dir).error = message;
            if (!failed.has(dir)) {
              failed.set(dir, message);
              clearPluginCss(dir);
              // Rebuild without it. The stage cleans its own leftovers first,
              // so even the failing frame cannot keep covering the window.
              refreshStage().catch(() => {});
            }
          }
          console.warn('[plugins]', m.plugin, m.message);
          break;
        case 'unsupported':
          if (dir && typeof m.what === 'string') entry(dir).unsupported.push(m.what.slice(0, 80));
          break;
        case 'plugin-slots':
          if (dir) applySlots(dir, m);
          break;
        case 'open-page':
          if (dir && (m.kind === 'main' || m.kind === 'settings')) openSettings(dir, m.kind).catch(() => {});
          break;
        default:
          break;
      }
    });

    // File previews, image lightboxes and full-screen app pages are solid
    // surfaces over the themed page. A theme written for another host can hide
    // or re-lay-out them; they get the app's own sheet while they are open.
    function lendWindowToApp(enabled) {
      if (themeSuspended === enabled) return;
      themeSuspended = enabled;
      syncCssVisibility();
      if (!enabled) syncThemeVars();
    }
    (() => {
      const panel = document.getElementById('diff-panel');
      if (panel) {
        const sync = () => lendWindowToApp(!panel.hidden);
        new MutationObserver(sync).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
        sync();
      }
      const bodyWatch = new MutationObserver(() => {
        const overlay = document.querySelector('.image-viewer-overlay, .lightbox, [data-cocode-overlay]');
        lendWindowToApp(Boolean(overlay));
      });
      bodyWatch.observe(document.body, { childList: true });
    })();

    // Ask the stage whether a plugin drew something under the pointer. Only
    // while the iframe lets clicks through; once it has the pointer, the stage
    // reports on its own when the pointer leaves the plugin's UI.
    let pending = null;
    document.addEventListener('mousemove', (e) => {
      if (!frame || !ready || e.buttons || frame.style.pointerEvents === 'auto') return;
      if (pending) {
        pending.x = e.clientX;
        pending.y = e.clientY;
        return;
      }
      pending = { x: e.clientX, y: e.clientY };
      requestAnimationFrame(() => {
        const p = pending;
        pending = null;
        if (p) send({ type: 'pointer', x: p.x, y: p.y });
        syncFocus();
      });
    }, true);

    const seen = new Set();
    onPluginEvent((rec) => {
      if (rec.disposed) seen.delete(rec.sessionId);
      else seen.add(rec.sessionId);
      if (!ready) return;
      // The stage needs what happens, not where: no working directory.
      const header = rec.header ? { id: rec.header.id, title: rec.header.title, delegationDepth: rec.header.delegationDepth } : null;
      send({ type: 'event', rec: rec.disposed ? { sessionId: rec.sessionId, disposed: true } : { sessionId: rec.sessionId, header, event: rec.event } });
      syncFocus();
    });

    new MutationObserver(() => requestAnimationFrame(syncTheme))
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-plugin-theme', 'data-palette', 'class'] });

    function applySlots(dir, m) {
      const st = slotState.get(dir) || { nav: [], actions: [], leading: new Map(), header: [], dock: [] };
      if (Array.isArray(m.nav)) {
        st.nav = m.nav.filter((x) => x && typeof x.id === 'string').slice(0, 20).map((x) => ({
          id: x.id.slice(0, 80),
          label: typeof x.label === 'string' ? x.label.slice(0, 120) : x.id,
          order: Number(x.order) || 0,
          html: sanitizeSlotHtml(x.html)
        }));
      }
      if (Array.isArray(m.actions)) {
        st.actions = m.actions.filter((x) => x && typeof x.id === 'string' && typeof x.label === 'string' && x.label.trim()).slice(0, 20).map((x) => ({
          id: x.id.slice(0, 80),
          label: x.label.slice(0, 80),
          order: Number(x.order) || 0
        }));
      }
      if (Array.isArray(m.header) || Array.isArray(m.dock)) {
        for (const kind of ['header', 'dock']) {
          if (!Array.isArray(m[kind])) continue;
          st[kind] = m[kind].filter((x) => x && typeof x.id === 'string').slice(0, 12).map((x) => ({
            id: x.id.slice(0, 80),
            order: Number(x.order) || 0,
            html: sanitizeSlotHtml(x.html)
          })).filter((x) => x.html.trim());
        }
      }
      if (Array.isArray(m.leading)) {
        const map = new Map();
        for (const item of m.leading.slice(0, 300)) {
          if (!item || typeof item.sessionId !== 'string' || typeof item.html !== 'string') continue;
          const html = sanitizeSlotHtml(item.html);
          if (!html.trim()) continue;
          const list = map.get(item.sessionId) || [];
          if (list.length < 4) list.push({ id: String(item.id || '').slice(0, 80), html });
          map.set(item.sessionId, list);
        }
        st.leading = map;
      }
      slotState.set(dir, st);
      window.dispatchEvent(new CustomEvent('cocode:plugin-slots', { detail: { plugin: dir } }));
    }

    function navItems() {
      const out = [];
      for (const [dir, st] of slotState) for (const item of st.nav) out.push({ dir, ...item });
      return out.sort((a, b) => a.order - b.order);
    }

    function actionsFor(dir) {
      return (slotState.get(dir) || { actions: [] }).actions;
    }

    function chromeFor(kind) {
      const out = [];
      for (const [dir, st] of slotState) for (const item of st[kind] || []) out.push({ dir, ...item });
      return out.sort((a, b) => a.order - b.order);
    }

    function leadingFor(sessionId) {
      const out = [];
      for (const [dir, st] of slotState) for (const item of st.leading.get(sessionId) || []) out.push({ dir, ...item });
      return out;
    }

    function runAction(dir, id) {
      send({ type: 'run-action', plugin: dir, id: String(id || '') });
    }

    /** For the settings page: did each plugin's UI load, fail, or ask for something CoCode lacks? */
    function stageStatus() {
      const out = Object.fromEntries([...status.entries()].map(([k, v]) => [k, { loaded: v.loaded, error: v.error, unsupported: [...new Set(v.unsupported)], settingsPages: v.settingsPages || [], mainPages: v.mainPages || [], settingsError: v.settingsError || '' }]));
      for (const [dir, error] of failed) out[dir] = { loaded: false, error, unsupported: [], disabled: true };
      return out;
    }

    return { refreshStage, stageStatus, openSettings, openPanel: (dir) => openSettings(dir, 'main'), closeSettings, navItems, actionsFor, leadingFor, headerItems: () => chromeFor('header'), dockItems: () => chromeFor('dock'), runAction, sanitizeSlotHtml, setThemeOwner, themeOwners, storageSnapshot: () => ({ ...storage }), setStorage: applyStorage };
  };
})();

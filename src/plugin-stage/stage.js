'use strict';

/*
 * The plugin stage: a DeepSeek Harness-shaped host for plugin UI code.
 *
 * Runs inside a sandboxed iframe over the CoCode window (an opaque origin with
 * no network and no app APIs; see src/main/plugin-protocol.cjs). It provides the
 * small part of DSH's client API that theme / pet / ambience plugins use:
 *
 *   window.__ModuleLoader__.load({ id, factory(require) })   bundle format
 *   require('react' | 'react-dom' | 'react/jsx-runtime')     shared modules
 *   ctx.effect / get / inject / on / timeout / interval
 *   ctx.slots      shell.overlay and on-demand settings.section
 *   ctx.theme      overrideTokens / register / getTheme / setTheme
 *   ctx.sessions, uiSession, uiConversation, uiWorkspace, locale
 *   localStorage   (an opaque origin has none; persisted by the window)
 *
 * Everything it knows about the conversation arrives as translated DSH
 * `session/event` records from the window (shared/dsh-events.js).
 */
(function () {
  const React = window.React;
  const ReactDOM = window.ReactDOM;
  const convEvents = window.ConversationEvents.createConversationEvents({ onError: (err, _def, event) => console.warn('[stage] conversation event failed', event && event.type, err) });
  const post = (msg) => window.parent.postMessage(Object.assign({ __cocodeStage: true }, msg), '*');
  const overlayRoot = document.getElementById('dsh-overlay');
  const panelRoot = document.getElementById('dsh-settings');
  // `stage.html?embed=1&plugin=<dir>`: the settings page embeds one plugin's
  // settings section in its own scroll flow instead of opening the full stage.
  const embedParams = new URLSearchParams(location.search);
  const embedPlugin = embedParams.get('embed') ? String(embedParams.get('plugin') || '') : '';
  if (embedPlugin) document.body.classList.add('embed');
  // `&kind=main` opens the plugin's own page instead of its settings section;
  // `&modal=1` is the app's plugin window: a full-height page that scrolls
  // itself, instead of a block whose height the host follows.
  const embedKind = embedParams.get('kind') === 'main' ? 'main' : 'settings';
  const embedModal = Boolean(embedPlugin && embedParams.get('modal'));
  if (embedModal) document.body.classList.add('modal');
  // DSH pages a plugin can register: its settings section (surfaced under
  // Settings › Plugins) and its own main page (dsh-im's bot console).
  const PANEL_SLOTS = { 'settings.section': 'settings', main: 'main' };
  const panelEntries = { settings: new Set(), main: new Set() };
  let panelPlugin = null;
  let panelKind = '';

  /** The settings page sizes its iframe from this; called after every change. */
  function reportEmbedHeight() {
    if (!embedPlugin || embedModal || panelRoot.hidden) return;
    const height = Math.ceil(panelRoot.getBoundingClientRect().height);
    if (height > 0) post({ type: 'embed-height', height });
  }

  function panelLabel(entry) {
    try {
      const label = typeof entry.opts.label === 'function' ? entry.opts.label() : entry.opts.label;
      if (typeof label === 'string' && label) return label.slice(0, 120);
    } catch (_) { /* fall through to the plugin's other page */ }
    // A main page often carries no label (qqbot / dsh-im): reuse the label of
    // the same plugin's settings section instead of showing the package name.
    for (const set of [panelEntries.settings, panelEntries.main]) {
      for (const other of set) {
        if (other === entry || other.plugin.dir !== entry.plugin.dir) continue;
        try {
          const l = typeof other.opts.label === 'function' ? other.opts.label() : other.opts.label;
          if (typeof l === 'string' && l) return l.slice(0, 120);
        } catch (_) { /* ignore */ }
      }
    }
    return String(entry.opts.id || entry.plugin.name || entry.plugin.dir);
  }

  function reportPages(plugin, kind) {
    post({ type: 'plugin-pages', plugin: plugin.dir, kind, pages: [...panelEntries[kind]].filter((e) => e.plugin.dir === plugin.dir).map(panelLabel) });
  }

  function showPanel(dir, kind) {
    panelPlugin = typeof dir === 'string' && dir ? dir : null;
    // Opening a plugin without that kind of page falls back to the other one.
    if (panelPlugin && ![...(panelEntries[kind] || [])].some((e) => e.plugin.dir === panelPlugin)) {
      kind = kind === 'main' ? 'settings' : 'main';
    }
    panelKind = panelPlugin ? (panelEntries[kind] ? kind : '') : '';
    panelRoot.hidden = !panelPlugin;
    overlayRoot.hidden = Boolean(panelPlugin);
    // Only the open plugin's pages of this kind stay mounted: another plugin
    // (or the other page kind) must not sit hidden in the same container.
    for (const [entriesKind, entries] of Object.entries(panelEntries)) {
      for (const entry of entries) {
        if (panelPlugin && entriesKind === panelKind && entry.plugin.dir === panelPlugin) continue;
        if (entry.root) entry.root.unmount();
        entry.root = null;
        entry.el?.remove();
        entry.el = null;
      }
    }
    const shown = panelKind ? panelEntries[panelKind] : new Set();
    for (const entry of [...shown].sort((a, b) => (Number(a.opts.order) || 0) - (Number(b.opts.order) || 0))) {
      if (entry.plugin.dir !== panelPlugin) continue;
      if (!entry.el) {
        entry.el = document.createElement('section');
        entry.el.dataset.panelEntry = entry.plugin.dir;
        entry.el.dataset.panelKind = panelKind;
        const title = document.createElement('h2');
        title.textContent = panelLabel(entry);
        entry.el.appendChild(title);
        const content = document.createElement('div');
        entry.el.appendChild(content);
        entry.root = ReactDOM.createRoot(content);
        entry.root.render(React.createElement(Boundary, { plugin: entry.plugin.dir, settings: true },
          React.createElement(SlotHost, { Component: entry.Component, inject: typeof entry.opts.inject === 'function' ? entry.opts.inject : null })));
      }
      panelRoot.appendChild(entry.el);
    }
    let empty = panelRoot.querySelector('[data-settings-empty]');
    if (!empty) {
      empty = document.createElement('p');
      empty.dataset.settingsEmpty = '';
      panelRoot.appendChild(empty);
    }
    const has = [...shown].some((e) => e.plugin.dir === panelPlugin);
    empty.textContent = panelKind === 'main'
      ? (lang === 'en' ? 'This plugin has no page to open. Check that its UI and required backend are enabled.' : '这个插件没有可打开的主页面。请检查插件界面及所需后台是否已开启。')
      : (lang === 'en' ? 'No supported settings page has been registered. Check that the plugin UI and required backend are enabled.' : '尚未注册可显示的设置页。请检查插件界面及所需后台是否已开启。');
    empty.hidden = has;
    return { plugin: panelPlugin, kind: panelKind, shown: has };
  }

  // ---- the stage itself stays see-through ----------------------------------
  // A theme plugin legitimately paints the whole DSH page (dsh-bloom-theme puts
  // a fixed, opaque gradient on <body> and body::before). The stage is a
  // full-window overlay above CoCode, so that background would hide the app.
  // The rule in stage.html covers the usual selectors; re-append this copy
  // after plugins inject their CSS so order cannot make theirs win.
  const TRANSPARENT_RULE = 'html:root, body#dsh-stage { background: transparent !important; } body#dsh-stage::before, body#dsh-stage::after { background: transparent !important; }';
  let transparencyFrame = 0;
  function enforceTransparency() {
    if (transparencyFrame) return;
    transparencyFrame = requestAnimationFrame(() => {
      transparencyFrame = 0;
      let style = document.getElementById('cocode-stage-transparency');
      if (!style) {
        style = document.createElement('style');
        style.id = 'cocode-stage-transparency';
        document.head.appendChild(style);
      }
      if (style.textContent !== TRANSPARENT_RULE) style.textContent = TRANSPARENT_RULE;
      if (document.head.lastElementChild !== style) document.head.appendChild(style);
    });
  }
  new MutationObserver(enforceTransparency).observe(document.head, { childList: true });
  enforceTransparency();

  /** Undo what a plugin managed to inject before its apply() failed. */
  function cleanupPlugin(plugin) {
    for (const entries of Object.values(panelEntries)) for (const entry of [...entries]) if (entry.plugin.dir === plugin.dir) entry.dispose();
    for (const el of [...overlayRoot.children]) {
      const key = el.dataset && el.dataset.slotEntry;
      if (typeof key === 'string' && key.startsWith(`${plugin.dir}:`)) el.remove();
    }
    for (const el of [...document.querySelectorAll('style[data-plugin-css]')]) {
      const key = el.getAttribute('data-plugin-css') || '';
      if (key === plugin.dir || key.startsWith(`${plugin.dir}/`)) el.remove();
    }
    // A half-applied theme may also have written an inline background with
    // !important, which no stylesheet rule can override.
    for (const prop of ['background', 'background-color', 'background-image']) document.body.style.removeProperty(prop);
    enforceTransparency();
  }

  function failPlugin(plugin, err) {
    cleanupPlugin(plugin);
    post({ type: 'error', plugin: plugin.dir, message: String((err && err.message) || err) });
  }

  // dsh-whale-musume marks its own animation layer with data-running="false",
  // while its signal scanner uses [data-running] for DSH's terminal. The
  // scanner then matches the plugin's own layer and reports "tool" forever.
  // Treat an explicit false as absent for that one selector.
  (() => {
    const qsa = Document.prototype.querySelectorAll;
    const qs = Document.prototype.querySelector;
    Document.prototype.querySelectorAll = function (selector) {
      const list = qsa.call(this, selector);
      if (!String(selector).includes('[data-running]')) return list;
      return Array.prototype.filter.call(list, (n) => n.getAttribute('data-running') !== 'false' && !n.closest('[data-dsh-whale-root]'));
    };
    Document.prototype.querySelector = function (selector) {
      if (!String(selector).includes('[data-running]')) return qs.call(this, selector);
      const list = qsa.call(this, selector);
      for (const n of list) if (n.getAttribute('data-running') !== 'false') return n;
      return null;
    };
  })();

  // ---- small observable ------------------------------------------------------

  function observable(read) {
    const subs = new Set();
    return {
      getSnapshot: () => read(),
      subscribe(fn) {
        subs.add(fn);
        return () => subs.delete(fn);
      },
      notify() {
        for (const fn of [...subs]) {
          try { fn(read()); } catch (err) { console.warn(err); }
        }
      }
    };
  }

  function emitter() {
    const map = new Map();
    return {
      on(name, fn) {
        if (!map.has(name)) map.set(name, new Set());
        map.get(name).add(fn);
        return () => map.get(name).delete(fn);
      },
      emit(name, ...args) {
        for (const fn of [...(map.get(name) || [])]) {
          try { fn(...args); } catch (err) { console.warn(err); }
        }
      }
    };
  }
  const bus = emitter();

  // ---- no WebRTC ---------------------------------------------------------------
  // CSP does not cover peer connections, so plugin code could otherwise talk to
  // the network through them. Nothing a theme or pet does needs them.
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate', 'RTCRtpSender', 'RTCRtpReceiver', 'RTCRtpTransceiver']) {
    try {
      Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false });
    } catch (_) {}
  }

  // ---- localStorage ------------------------------------------------------------

  const store = new Map();
  const storage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem(k, v) {
      store.set(String(k), String(v));
      post({ type: 'storage', key: String(k), value: String(v) });
    },
    removeItem(k) {
      store.delete(String(k));
      post({ type: 'storage', key: String(k), value: null });
    },
    clear() {
      for (const k of store.keys()) post({ type: 'storage', key: k, value: null });
      store.clear();
    }
  };
  try {
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
    Object.defineProperty(window, 'sessionStorage', { value: storage, configurable: true });
  } catch (err) {
    console.warn('[stage] storage shim unavailable', err);
  }

  // ---- conversation model (fed by session/event records) -------------------

  const sessions = new Map(); // id -> state
  let focusId = null;
  let lang = 'zh';

  function sessionState(id) {
    let s = sessions.get(id);
    if (!s) {
      s = {
        id, title: '', parentId: null, running: false, lastAgentError: null,
        blocks: [], calls: new Map(), turnEnds: new Map(), pending: null, tokens: null, window: null,
        updatedAt: Date.now(), snap: null, chat: null
      };
      sessions.set(id, s);
    }
    return s;
  }

  // ---- DSH view-signal mirror ----------------------------------------------
  // Some overlay plugins read DSH's own DOM markers instead of subscribing to
  // events (dsh-whale-musume looks for [data-state="running"], [data-tool] and
  // [data-error]). Keep a 2x2, nearly transparent mirror in the stage and
  // update only those markers from the translated stream.
  const signalMirror = document.createElement('div');
  signalMirror.id = 'dsh-signal-mirror';
  signalMirror.setAttribute('aria-hidden', 'true');
  signalMirror.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;overflow:hidden;z-index:0';
  const mirrorThinking = document.createElement('b');
  mirrorThinking.setAttribute('data-state', 'running');
  const mirrorTool = document.createElement('i');
  const mirrorError = document.createElement('u');
  mirrorError.setAttribute('data-error', '');
  const mirrorSuccess = document.createElement('s');
  mirrorSuccess.setAttribute('data-state', 'success');
  for (const n of [mirrorThinking, mirrorTool, mirrorError, mirrorSuccess]) {
    n.style.display = 'none';
    signalMirror.appendChild(n);
  }
  document.body.appendChild(signalMirror);
  let mirrorPulseTimer = 0;
  const mirrorShow = (node, on) => { node.style.display = on ? 'block' : 'none'; };
  function mirrorPulse(node) {
    clearTimeout(mirrorPulseTimer);
    mirrorShow(mirrorError, false);
    mirrorShow(mirrorSuccess, false);
    mirrorShow(node, true);
    mirrorPulseTimer = setTimeout(() => mirrorShow(node, false), 4000);
  }
  function mirrorEvent(type, d, running) {
    switch (type) {
      case 'turn/start':
        mirrorShow(mirrorThinking, true);
        mirrorShow(mirrorTool, false);
        mirrorShow(mirrorError, false);
        mirrorShow(mirrorSuccess, false);
        break;
      case 'tool/call':
        mirrorTool.setAttribute('data-tool', String(d.name || 'tool'));
        mirrorTool.setAttribute('data-state', 'running');
        mirrorShow(mirrorTool, true);
        mirrorShow(mirrorThinking, false);
        break;
      case 'tool/result':
        mirrorShow(mirrorTool, false);
        if (running) mirrorShow(mirrorThinking, true);
        break;
      case 'turn/end':
        mirrorShow(mirrorThinking, false);
        mirrorShow(mirrorTool, false);
        mirrorPulse(d.reason && d.reason.kind === 'error' ? mirrorError : mirrorSuccess);
        break;
      default:
        break;
    }
  }

  function apply(rec) {
    if (!rec || typeof rec.sessionId !== 'string') return;
    if (rec.disposed) {
      sessions.delete(rec.sessionId);
      changed(rec.sessionId);
      return;
    }
    const s = sessionState(rec.sessionId);
    if (rec.header) {
      s.title = String(rec.header.title || s.title || '');
      s.parentId = rec.header.delegationDepth > 0 ? (s.parentId || 'parent') : null;
    }
    const { type, data } = rec.event || {};
    const d = data || {};
    switch (type) {
      case 'turn/start':
        s.running = true;
        s.lastAgentError = null;
        s.blocks = [];
        s.calls.clear();
        break;
      case 'step/start':
        s.blocks.push({ kind: 'reasoning', text: '' });
        break;
      case 'assistant/chunk': {
        const last = s.blocks[s.blocks.length - 1];
        if (last && last.kind === 'text') last.text += String(d.text || '');
        else s.blocks.push({ kind: 'text', text: String(d.text || '') });
        if (s.blocks.length > 50) s.blocks.splice(0, s.blocks.length - 50);
        break;
      }
      case 'tool/call':
        s.calls.set(d.callId, { callId: d.callId, name: d.name, toolName: d.name });
        s.blocks.push({ kind: 'tool-call', name: d.name, toolName: d.name, callId: d.callId, text: '' });
        break;
      case 'tool/result':
        s.calls.delete(d.callId);
        break;
      case 'approval/asked':
        s.pending = { kind: d.kind === 'question' ? 'question' : 'approval', requestId: d.requestId };
        break;
      case 'approval/decided':
        if (s.pending && s.pending.requestId === d.requestId) s.pending = null;
        break;
      case 'turn/end':
        s.running = false;
        s.calls.clear();
        s.pending = null;
        s.turnEnds.set(d.turn, d.reason || { kind: 'completed' });
        if (d.reason && d.reason.kind === 'error') s.lastAgentError = { message: 'turn failed', time: rec.event.time };
        break;
      default:
        break;
    }
    s.updatedAt = Date.now();
    mirrorEvent(type, d, s.running);
    bus.emit('session/event', { id: s.id, header: rec.header }, rec.event);
    convEvents.dispatch(rec.event);
    changed(s.id);
  }

  // Snapshots are rebuilt only on change: React's useSyncExternalStore needs a
  // stable object between changes.
  let listSnap = null;
  let statusSnap = null;
  const sessionObs = new Map();
  const chatObs = new Map();
  const listObs = observable(() => listSnap || (listSnap = buildList()));
  const statusObs = observable(() => statusSnap || (statusSnap = buildStatus()));

  function buildList() {
    const byId = {};
    for (const s of sessions.values()) {
      byId[s.id] = {
        id: s.id, title: s.title, displayTitle: s.title || s.id, parentId: s.parentId, origin: 'cocode',
        running: s.running, updatedAt: s.updatedAt, retainedBy: { mainView: s.id === focusId ? 1 : 0 }
      };
    }
    return { ids: Object.keys(byId), byId, current: focusId };
  }

  function buildStatus() {
    const map = new Map();
    // "Nothing pending" is undefined, not null: plugins test `!== undefined`.
    for (const s of sessions.values()) map.set(s.id, { running: s.running, pendingInteraction: s.pending || undefined });
    return map;
  }

  function sessionSnap(s) {
    if (!s.snap) {
      s.snap = {
        id: s.id, running: s.running, openState: 'open', lastAgentError: s.lastAgentError, openError: null,
        promptError: null, pendingSubmissions: [], title: s.title
      };
    }
    return s.snap;
  }

  function chatSnap(s) {
    if (!s.chat) {
      s.chat = {
        legacy: {
          partial: { blocks: s.blocks.map((b) => Object.assign({}, b)) },
          runningCalls: [...s.calls.values()],
          turnEnds: new Map(s.turnEnds),
          nodes: []
        }
      };
    }
    return s.chat;
  }

  function changed(id) {
    listSnap = null;
    statusSnap = null;
    const s = sessions.get(id);
    if (s) {
      s.snap = null;
      s.chat = null;
      s.pressure = null;
    }
    listObs.notify();
    statusObs.notify();
    if (sessionObs.has(id)) sessionObs.get(id).notify();
    if (chatObs.has(id)) chatObs.get(id).notify();
  }

  const idOf = (b) => (typeof b === 'string' ? b : b && (b.id || b.sessionId || (b.session && b.session.id))) || focusId;

  function sessionBinding(id) {
    if (!sessionObs.has(id)) sessionObs.set(id, observable(() => sessionSnap(sessionState(id))));
    const obs = sessionObs.get(id);
    return {
      id,
      session: {
        id,
        getSnapshot: obs.getSnapshot,
        subscribe: obs.subscribe,
        projections: {
          // Same object until the numbers change (useSyncExternalStore loops otherwise).
          faceOf: (name) => (name === 'contextPressure'
            ? {
                getSnapshot: () => {
                  const s = sessionState(id);
                  if (!s.pressure) s.pressure = { projectedTokens: s.tokens, contextWindow: s.window };
                  return s.pressure;
                },
                subscribe: obs.subscribe
              }
            : null)
        }
      }
    };
  }

  // ---- locale (DSH shape) -------------------------------------------------
  // DSH's locale.bind(ns) returns a translate function, not an object:
  // dsh-bloom-theme does `translate = locale.bind(ns)` and later `translate(key)`.
  // Returning { t } here made that call fail with "translate is not a function"
  // and left the theme half applied. Keep the dictionary and fallback chain the
  // way DSH plugins expect: active language → en → the key itself.
  const localeDicts = new Map();
  const localeAvailable = new Set(['zh', 'en']);

  function localeId(value) {
    const id = String(value || '').toLowerCase();
    if (id.startsWith('zh')) return 'zh';
    if (id.startsWith('ru')) return 'ru';
    return 'en';
  }

  function translateWith(ns) {
    return (key) => {
      const dicts = localeDicts.get(ns) || {};
      const text = String(key);
      const table = dicts[lang] || {};
      if (Object.prototype.hasOwnProperty.call(table, text)) return table[text];
      const en = dicts.en || {};
      if (Object.prototype.hasOwnProperty.call(en, text)) return en[text];
      return text;
    };
  }

  const localeService = {
    getSnapshot: () => ({ active: lang, available: [...localeAvailable] }),
    getLocale: () => ({ active: lang, available: [...localeAvailable] }),
    subscribe: (fn) => bus.on('locale/change', fn),
    register(ns, dicts) {
      if (typeof ns !== 'string' || !ns || !dicts || typeof dicts !== 'object') return () => {};
      const previous = localeDicts.get(ns);
      localeDicts.set(ns, dicts);
      for (const id of Object.keys(dicts)) localeAvailable.add(localeId(id));
      bus.emit('locale/change', lang);
      return () => {
        if (localeDicts.get(ns) !== dicts) return;
        if (previous) localeDicts.set(ns, previous);
        else localeDicts.delete(ns);
      };
    },
    bind: (ns) => translateWith(typeof ns === 'string' ? ns : ''),
    setLocale(value) {
      const id = localeId(value);
      if (!localeAvailable.has(id)) throw new Error(`locale "${value}" is not registered`);
      if (id === lang) return;
      lang = id;
      document.documentElement.lang = id === 'zh' ? 'zh-CN' : id;
      bus.emit('locale/change', id);
    },
    addLanguage(input) {
      const id = input && typeof input.id === 'string' ? input.id : '';
      if (!id) return () => {};
      const normalized = localeId(id);
      const existed = localeAvailable.has(normalized);
      localeAvailable.add(normalized);
      return () => { if (!existed) localeAvailable.delete(normalized); };
    }
  };

  // DSH's client-side connection: a plugin UI calls its own HTTP routes through
  // it (dsh-im's channel settings pages). The stage has no network of its own,
  // but `cocode-plugin://stage/api/...` is answered by the running plugin's
  // fetch routes (plugin-protocol.cjs → plugin-host.cjs), so a relative fetch
  // reaches exactly the handler the plugin registered for the real host.
  const connectionService = {
    rpc: {
      async call(base, endpoint, body, signal) {
        const name = String(endpoint || '')
        const path = `${String(base || '/api')}/${name}`.replace(/\/{2,}/g, '/')
        const rpcId = `cocode-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
        let res
        try {
          res = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'client-request', rpcId, method: name, payload: body }),
            signal
          })
        } catch (err) {
          if (signal && signal.aborted) throw err
          throw new Error(`transport failure for ${path}: network`)
        }
        if (!res.ok) throw new Error(`transport failure for ${path}: HTTP ${res.status}`)
        const json = await res.json().catch(() => null)
        if (!json || json.type !== 'server-response' || !json.result) throw new Error('invalid management response')
        return json.result
      }
    }
  }

  const services = {
    connection: connectionService,
    // Directory pickers stay unsupported: CoCode has no DSH workspace store.
    workspaces: {},
    // DSH's layout service: a theme reads whether the host's own panel is open.
    // CoCode's right panel is the diff/output pane, so that is the answer.
    layout: {
      panelInfo: observable(() => ({ activePanelId: document.getElementById('diff-panel') && !document.getElementById('diff-panel').hidden ? 'panel' : null })),
      // DSH's navigation call: open the plug-in's own page. The window owns the
      // panel frame, so ask it (dsh-im / qqbot call this from their action).
      selectPanel(id) {
        const want = String(id || '');
        const find = (set) => [...set].find((e) => String(e.opts.key || e.opts.id || '') === want);
        const main = find(panelEntries.main);
        const entry = main || find(panelEntries.settings);
        if (!entry) return false;
        post({ type: 'open-page', plugin: entry.plugin.dir, kind: main ? 'main' : 'settings' });
        return true;
      }
    },
    sessions: {
      list: listObs,
      binding: (id) => sessionBinding(idOf(id)),
      get: (id) => sessionBinding(idOf(id))
    },
    uiSession: { sessionStatus: statusObs },
    uiConversation: {
      binding(b) {
        const id = idOf(b);
        return {
          target() {
            if (!chatObs.has(id)) chatObs.set(id, observable(() => chatSnap(sessionState(id))));
            return chatObs.get(id);
          }
        };
      }
    },
    uiWorkspace: {
      openSession(id) {
        post({ type: 'open-session', id: String(idOf(id) || '') });
      }
    },
    locale: localeService,
    // DSH's fold engine, reduced to the routing an overlay needs.
    conversationEvents: convEvents,
    settingsScope: {
      bind: () => ({ getSnapshot: () => ({ value: {} }), subscribe: () => () => {} })
    }
  };

  // ---- theme -------------------------------------------------------------------

  let themeTokens = {};
  let dark = false;

  function setVars(vars) {
    for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, v);
  }

  function pick(v) {
    return v && typeof v === 'object' ? (dark ? v.dark : v.light) : v;
  }

  function themeService(plugin) {
    return {
      overrideTokens(id, tokens) {
        const flat = {};
        for (const [k, v] of Object.entries(tokens || {})) if (typeof pick(v) === 'string') flat[k] = pick(v);
        setVars(flat);
        post({ type: 'theme', plugin: plugin.dir, id: String(id), name: String(id), tokens });
        return () => {};
      },
      register(t) {
        if (t && t.id && t.tokens) post({ type: 'theme', plugin: plugin.dir, id: String(t.id), name: String(t.name || t.nameKey || t.id), colorScheme: t.colorScheme, tokens: t.tokens });
        return () => {};
      },
      getTheme: () => ({ active: { id: 'cocode', colorScheme: dark ? 'dark' : 'light', tokens: Object.assign({}, themeTokens) } }),
      // Only the user picks the theme (Settings › 常规); a plugin cannot switch it.
      setTheme() {}
    };
  }

  // ---- slots ---------------------------------------------------------------

  const unsupportedSlots = new Set();

  class Boundary extends React.Component {
    constructor(props) {
      super(props);
      this.state = { failed: false };
    }

    static getDerivedStateFromError() {
      return { failed: true };
    }

    componentDidCatch(err) {
      post({ type: this.props.settings ? 'settings-error' : 'error', plugin: this.props.plugin, message: String((err && err.message) || err) });
    }

    render() {
      return this.state.failed
        ? (this.props.settings ? React.createElement('p', { role: 'alert' }, lang === 'en' ? 'This settings page could not be displayed. Some DSH UI capabilities may be unsupported.' : '此设置页无法显示，可能依赖尚未适配的 DSH 界面能力。') : null)
        : this.props.children;
    }
  }

  const useStore = (obs) => React.useSyncExternalStore(obs.subscribe, obs.getSnapshot);
  // Standard props DSH hands every slot entry. Hooks the stage cannot back return
  // an empty value instead of throwing.
  const select = (value, selector) => (typeof selector === 'function' ? selector(value) : value);
  const STANDARD_PROPS = {
    useSessions: (selector) => select(useStore(listObs), selector),
    useSessionStatus: (selector) => select(useStore(statusObs), selector),
    useSessionRetainInfo: () => ({ mainView: focusId }),
    useSessionAccess: () => null,
    useWorkspaces: () => [],
    useWorkspaceAccess: () => null,
    usePanelInfo: () => ({}),
    useRemoteAccess: () => null,
    useResource: () => undefined,
    useContextMenu: () => () => {}
  };

  function SlotHost(props) {
    // A plug-in can pass an undefined component (a conditional export); an
    // invalid element type would throw React #130 and take the whole page down.
    if (typeof props.Component !== 'function' && !(props.Component && typeof props.Component === 'object')) return null;
    const extra = props.inject ? props.inject() : {};
    return React.createElement(props.Component, Object.assign({}, STANDARD_PROPS, extra));
  }

  // ---- slots drawn in the window's own chrome ------------------------------
  //
  // Three DSH slots belong to the host's sidebar and settings page, not to the
  // overlay this stage paints. The stage still owns the component: it renders
  // it off-screen, serialises what it drew, and the window puts a sanitised
  // copy into the sidebar / settings card / conversation row. Clicks come back
  // here, so the plug-in's own handler (layout.selectPanel, onOpen) runs.
  const slotEntries = { nav: new Map(), actions: new Map(), leading: new Map(), header: new Map(), dock: new Map() };
  const SLOT_KINDS = { 'sidebar.panellist': 'nav', 'plugins.detail.actions': 'actions', 'sidebar.session.row.leading': 'leading', 'conversation.session.header.utilities': 'header', 'conversation.input.dock': 'dock' };
  const slotHosts = new Map();
  const slotTimers = new Map();
  const MAX_SLOT_HTML = 8 * 1024;

  function slotEntriesOf(kind, plugin) {
    let m = slotEntries[kind].get(plugin.dir);
    if (!m) { m = new Map(); slotEntries[kind].set(plugin.dir, m); }
    return m;
  }

  function slotHost(key) {
    let host = slotHosts.get(key);
    if (host) return host;
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:-10000px;top:0;width:0;height:0;overflow:hidden;pointer-events:none';
    const root = ReactDOM.createRoot(el);
    document.body.appendChild(el);
    host = { el, root, watch: null };
    slotHosts.set(key, host);
    return host;
  }

  function dropSlotHost(key) {
    const host = slotHosts.get(key);
    if (!host) return;
    try { host.watch && host.watch.disconnect(); } catch (_) {}
    try { host.root.unmount(); } catch (_) {}
    host.el.remove();
    slotHosts.delete(key);
  }

  function watchSlot(key, plugin) {
    const host = slotHosts.get(key);
    if (!host || host.watch) return;
    host.watch = new MutationObserver(() => scheduleSlot(plugin));
    host.watch.observe(host.el, { childList: true, subtree: true, attributes: true, characterData: true });
  }

  function scheduleSlot(plugin) {
    clearTimeout(slotTimers.get(plugin.dir));
    slotTimers.set(plugin.dir, setTimeout(() => {
      slotTimers.delete(plugin.dir);
      reportSlots(plugin);
    }, 150));
  }

  /** Everything the three chrome slots currently draw, for one plugin. */
  function reportSlots(plugin) {
    const list = (kind) => [...(slotEntries[kind].get(plugin.dir) || new Map()).values()].sort((a, b) => a.order - b.order);
    const chrome = (kind) => list(kind).map((e) => ({ id: e.id, order: e.order, html: htmlOf(`${kind}:${plugin.dir}:${e.id}`) })).filter((x) => x.html.trim());
    const ids = (listObs.getSnapshot() || {}).ids || [];
    const htmlOf = (key) => {
      const host = slotHosts.get(key);
      return host ? host.el.innerHTML.slice(0, MAX_SLOT_HTML) : '';
    };
    post({
      type: 'plugin-slots',
      plugin: plugin.dir,
      nav: list('nav').map((e) => ({ id: e.id, label: e.label(), order: e.order, html: htmlOf(`nav:${plugin.dir}:${e.id}`) })),
      actions: list('actions').map((e) => {
        const host = slotHosts.get(`actions:${plugin.dir}:${e.id}`);
        return { id: e.id, order: e.order, label: host ? host.el.textContent.trim().slice(0, 80) : '' };
      }).filter((x) => x.label),
      leading: list('leading').flatMap((e) => ids.slice(0, 60).map((sessionId) => ({
        id: e.id,
        sessionId,
        html: htmlOf(`leading:${plugin.dir}:${e.id}:${sessionId}`)
      }))).filter((x) => x.html.trim()),
      header: chrome('header'),
      dock: chrome('dock')
    });
  }

  function slotsService(plugin) {
    return {
      inject(key, cb) {
        // DSH's slot registration runs inside a generator:
        //   ctx.slots.inject('shell.overlay', function* () {
        //     yield ctx.slots.register({ name: 'shell.overlay', id: 'pet' }, Pet)
        //   })
        // The yielded values are the disposers. Calling the generator without
        // walking it would register nothing (this is why dsh-pet stayed invisible).
        const out = cb();
        if (out && typeof out.next === 'function') {
          const stops = [];
          try {
            for (let step = out.next(); !step.done; step = out.next()) {
              if (typeof step.value === 'function') stops.push(step.value);
            }
          } catch (err) {
            post({ type: 'error', plugin: plugin.dir, message: String((err && err.message) || err) });
          }
          return () => {
            for (const stop of stops.reverse()) {
              try { stop(); } catch (_) {}
            }
          };
        }
        return typeof out === 'function' ? out : () => {};
      },
      register(opts, Component) {
        const name = opts && opts.name;
        const kind = PANEL_SLOTS[name];
        if (kind) {
          const entry = { plugin, opts, Component, root: null, el: null, kind };
          entry.dispose = () => {
            entry.root?.unmount();
            entry.el?.remove();
            panelEntries[kind].delete(entry);
            reportPages(plugin, kind);
            if (panelPlugin) showPanel(panelPlugin, panelKind || 'settings');
          };
          panelEntries[kind].add(entry);
          reportPages(plugin, kind);
          // The other kind may have registered first and lacked a label to
          // borrow (dsh-im's main page takes its settings label).
          reportPages(plugin, kind === 'main' ? 'settings' : 'main');
          if (panelPlugin) showPanel(panelPlugin, panelKind || 'settings');
          return entry.dispose;
        }
        const slotKind = SLOT_KINDS[name];
        if (slotKind) {
          const id = String(opts.id || opts.key || `${plugin.dir}:${slotKind}`);
          const order = Number(opts.order) || 0;
          const entry = { id, order, opts, Component, plugin, kind: slotKind, unwatch: null };
          if (slotKind === 'nav') {
            entry.label = () => {
              try {
                const l = typeof opts.label === 'function' ? opts.label() : opts.label;
                return typeof l === 'string' ? l.slice(0, 120) : String(id);
              } catch (_) { return String(id); }
            };
            const key = `nav:${plugin.dir}:${id}`;
            slotHost(key).root.render(React.createElement(Boundary, { plugin: plugin.dir }, React.createElement(Component, { size: 16 })));
            watchSlot(key, plugin);
          } else if (slotKind === 'actions') {
            const key = `actions:${plugin.dir}:${id}`;
            const propsOf = () => (typeof opts.inject === 'function' ? opts.inject() : {});
            const t = (text) => {
              try {
                const out = localeService.bind(opts.locale || '')(text);
                return typeof out === 'string' ? out : String(text);
              } catch (_) { return String(text); }
            };
            slotHost(key).root.render(React.createElement(Boundary, { plugin: plugin.dir }, React.createElement(Component, {
              subject: { kind: 'bundle', pkg: { name: plugin.name } },
              packageName: plugin.name,
              onOpen: () => {
                try {
                  const extra = propsOf();
                  if (typeof extra.onOpen === 'function') extra.onOpen();
                } catch (err) {
                  post({ type: 'error', plugin: plugin.dir, message: String((err && err.message) || err) });
                }
              },
              t
            })));
            watchSlot(key, plugin);
          } else if (slotKind === 'header' || slotKind === 'dock') {
            // These two are layout anchors, not component mounts. Plenty of
            // plug-ins (dsh-claude-style) mount their own React root under
            // [data-slot="conversation.input.dock"]; rendering their component
            // here would duplicate it, and when their internal component
            // registry is incomplete it throws React #130 and takes the page
            // down. The window marks the anchor; the plug-in fills it itself.
            entry.anchor = true;
          } else {
            entry.render = () => {
              const ids = (listObs.getSnapshot() || {}).ids || [];
              for (const sessionId of ids.slice(0, 60)) {
                const key = `leading:${plugin.dir}:${id}:${sessionId}`;
                slotHost(key).root.render(React.createElement(Boundary, { plugin: plugin.dir }, React.createElement(Component, { sessionId })));
                watchSlot(key, plugin);
              }
            };
            entry.render();
            entry.unwatch = listObs.subscribe(() => entry.render());
          }
          const entries = slotEntriesOf(slotKind, plugin);
          entries.set(id, entry);
          scheduleSlot(plugin);
          return () => {
            entries.delete(id);
            if (slotKind === 'leading') {
              try { entry.unwatch && entry.unwatch(); } catch (_) {}
              for (const sessionId of (listObs.getSnapshot() || {}).ids || []) dropSlotHost(`leading:${plugin.dir}:${id}:${sessionId}`);
            } else if (slotKind === 'header' || slotKind === 'dock') {
              // Nothing was mounted here; the anchor stays for whoever fills it.
            } else {
              dropSlotHost(`${slotKind}:${plugin.dir}:${id}`);
            }
            scheduleSlot(plugin);
          };
        }
        if (name !== 'shell.overlay') {
          if (!unsupportedSlots.has(`${plugin.dir}:${name}`)) {
            unsupportedSlots.add(`${plugin.dir}:${name}`);
            post({ type: 'unsupported', plugin: plugin.dir, what: `slot ${name}` });
          }
          return () => {};
        }
        const el = document.createElement('div');
        el.dataset.slotEntry = `${plugin.dir}:${opts.id || opts.key || ''}`;
        el.style.position = 'fixed';
        el.style.inset = '0';
        el.style.pointerEvents = 'none';
        el.style.zIndex = String(Number(opts.order) || 0);
        overlayRoot.appendChild(el);
        const root = ReactDOM.createRoot(el);
        root.render(React.createElement(Boundary, { plugin: plugin.dir }, React.createElement(SlotHost, { Component, inject: typeof opts.inject === 'function' ? opts.inject : null })));
        return () => {
          root.unmount();
          el.remove();
        };
      }
    };
  }

  // ---- the part of DSH's UI kit plugins import ------------------------------
  // DSH ships its design system as `@deepseek-ai/dsh-client-ui-primitives`.
  // Themes and pets require it for Button / Modal / Toast / icons. These draw
  // with the stage's own variables, so a plugin gets a working control instead
  // of a module-not-found error. Unknown names resolve to a plain icon so a
  // plugin that asks for one more glyph does not take the whole theme down.
  const prim = (props, extra) => {
    const out = Object.assign({}, props, extra);
    delete out.children;
    delete out.ui;
    return out;
  };
  const primStyle = {
    btn: { appearance: 'none', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'inherit', font: 'inherit', padding: '5px 12px', cursor: 'pointer' },
    input: { appearance: 'none', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', borderRadius: 8, background: 'transparent', color: 'inherit', font: 'inherit', padding: '6px 10px', minWidth: 0 },
    card: { background: 'var(--dsw-alias-bg-overlay, #fff)', color: 'var(--dsw-alias-label-primary, #111)', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', borderRadius: 14, boxShadow: '0 18px 50px rgba(0,0,0,.22)', padding: 16, maxWidth: 720, width: 'min(92vw, 720px)', maxHeight: '82vh', overflow: 'auto' }
  };
  const PrimButton = (p) => React.createElement('button', prim(p, { type: p.type || 'button', style: primStyle.btn }), p.children);
  const PrimInput = (p) => React.createElement('input', prim(p, { style: primStyle.input }));
  const PrimSwitch = (p) => React.createElement('button', prim(p, {
    type: 'button', role: 'switch', 'aria-checked': Boolean(p.checked),
    style: Object.assign({}, primStyle.btn, { width: 38, height: 22, padding: 0, borderRadius: 999, background: p.checked ? 'var(--dsw-alias-brand-primary, #4d6bfe)' : 'var(--dsw-alias-bg-layer-2, #e5e7eb)', position: 'relative' }),
    onClick: (e) => { e.stopPropagation(); if (typeof p.onChange === 'function') p.onChange(!p.checked); }
  }), React.createElement('span', {
    style: { position: 'absolute', top: 2, left: p.checked ? 18 : 2, width: 16, height: 16, borderRadius: '50%', background: '#fff', transition: 'left .16s ease' }
  }));
  const PrimModal = (p) => {
    const open = p.open !== false && p.visible !== false && p.show !== false;
    if (!open) return null;
    return React.createElement('div', {
      role: 'presentation',
      style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.32)', display: 'grid', placeItems: 'center', zIndex: 2147483000 },
      onClick: (e) => { if (e.target === e.currentTarget && typeof p.onClose === 'function') p.onClose(); }
    }, React.createElement('div', { role: 'dialog', 'aria-modal': 'true', style: primStyle.card }, p.children));
  };
  const PrimLightbox = (p) => {
    if (!p.src && !p.image && !p.url) return null;
    return React.createElement('div', {
      role: 'presentation',
      style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.72)', display: 'grid', placeItems: 'center', zIndex: 2147483001 },
      onClick: () => { if (typeof p.onClose === 'function') p.onClose(); }
    }, React.createElement('img', { src: p.src || p.image || p.url, alt: p.alt || '', style: { maxWidth: '92vw', maxHeight: '88vh', borderRadius: 10 } }));
  };
  const PrimToast = (p) => {
    React.useEffect(() => {
      const t = setTimeout(() => { if (typeof p.onDone === 'function') p.onDone(); }, Number(p.duration) || 2600);
      return () => clearTimeout(t);
    }, []);
    return React.createElement('div', {
      style: { position: 'fixed', left: '50%', bottom: 28, transform: 'translateX(-50%)', zIndex: 2147483002, background: 'var(--dsw-alias-bg-overlay, #111)', color: 'var(--dsw-alias-label-primary, #fff)', padding: '10px 16px', borderRadius: 10, fontSize: 13, boxShadow: '0 10px 30px rgba(0,0,0,.3)' }
    }, p.children || p.message || p.text || '');
  };
  const PrimTooltip = (p) => React.createElement('span', { title: p.title || p.label || '', style: { display: 'inline-flex' } }, p.children);
  const PrimMenuItem = (p) => React.createElement('button', prim(p, { type: 'button', style: Object.assign({}, primStyle.btn, { border: 0, background: 'transparent', textAlign: 'left', width: '100%' }) }), p.children);
  const PrimDisclosure = (p) => React.createElement('div', { 'data-disclosure-row': '', 'data-expandable': p.expandable === false ? 'false' : 'true' }, p.children);
  const PrimText = (p) => React.createElement('span', { 'data-shimmer': '', style: { opacity: .75 } }, p.children);
  const PrimBlock = (p) => React.createElement('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--ds-font-family-code, monospace)', fontSize: 12 } }, p.children || p.text || p.code || '');
  const PrimIcon = (p) => React.createElement('span', { style: { display: 'inline-block', width: p.size || 16, height: p.size || 16, borderRadius: 4, background: 'currentColor', opacity: .7 } });
  const primitives = new Proxy({
    Button: PrimButton,
    Input: PrimInput,
    Switch: PrimSwitch,
    Modal: PrimModal,
    ImageLightbox: PrimLightbox,
    Toast: PrimToast,
    Tooltip: PrimTooltip,
    MenuItemButton: PrimMenuItem,
    DisclosureRow: PrimDisclosure,
    TextShimmer: PrimText,
    DiffBlock: PrimBlock,
    ReadBlock: PrimBlock
  }, {
    get(table, key) {
      if (key in table) return table[key];
      if (typeof key !== 'string' || key === 'then' || key === '__esModule') return undefined;
      if (/^[A-Z]/.test(key)) return PrimIcon;
      return undefined;
    }
  });

  // ---- stylesheets a plugin mounts -----------------------------------------
  // A theme's rules describe the host's page, not this overlay: the window is
  // the only place they can take effect. Each <style> a plugin adds is passed
  // up as text; the window checks it and mounts its own copy. Rules the plugin
  // removes are removed there too on the next stage rebuild.
  const forwarded = new WeakMap();
  function forwardSheet(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === 'STYLE') {
      // The stage's own transparency rule is not a plugin's sheet.
      if (node.id === 'cocode-stage-transparency') return;
      const css = node.textContent || '';
      if (!css.trim() || css.length > 4 * 1024 * 1024) return;
      if (forwarded.get(node) === css) return;
      forwarded.set(node, css);
      post({ type: 'css', plugin: (current && current.dir) || node.dataset.plugin || '', id: node.id || '', css });
      return;
    }
    for (const child of node.querySelectorAll ? node.querySelectorAll('style') : []) forwardSheet(child);
  }
  // The theme marks the page it is running on (`data-dsh-claude-style`,
  // `data-dsh-claude-palette`, …) on <body>. Those marks gate almost every rule
  // in its sheet, so the window needs the same marks on its own body.
  const bodyMarks = new Map();
  let lastPlugin = null;
  function forwardBodyMarks() {
    const owner = (current && current.dir) || (lastPlugin && lastPlugin.dir) || '';
    for (const attr of document.body.attributes) {
      if (!/^data-dsh-[a-z0-9-]+$/i.test(attr.name)) continue;
      bodyMarks.set(attr.name, attr.value);
      post({ type: 'body-attr', plugin: owner, name: attr.name, value: attr.value });
    }
    for (const [name] of bodyMarks) {
      if (!document.body.hasAttribute(name)) {
        bodyMarks.delete(name);
        post({ type: 'body-attr', plugin: owner, name, value: null });
      }
    }
  }
  const bodyWatch = new MutationObserver(forwardBodyMarks);
  bodyWatch.observe(document.body, { attributes: true });

  const sheetWatch = new MutationObserver((records) => {
    for (const rec of records) {
      if (rec.type === 'childList') for (const n of rec.addedNodes) forwardSheet(n);
      else if (rec.type === 'characterData') forwardSheet(rec.target.parentElement);
      else if (rec.type === 'attributes') forwardSheet(rec.target);
    }
  });
  sheetWatch.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });

  // ---- module loader -------------------------------------------------------

  const jsxRuntime = {
    Fragment: React.Fragment,
    jsx(type, props, key) {
      const p = Object.assign({}, props);
      const children = p.children;
      delete p.children;
      if (key !== undefined) p.key = key;
      return children === undefined ? React.createElement(type, p) : React.createElement(type, p, children);
    },
    jsxs(type, props, key) {
      const p = Object.assign({}, props);
      const children = p.children;
      delete p.children;
      if (key !== undefined) p.key = key;
      return React.createElement(type, p, ...(Array.isArray(children) ? children : [children]));
    }
  };
  jsxRuntime.jsxDEV = jsxRuntime.jsx;

  const SHARED = {
    react: React,
    'react-dom': ReactDOM,
    'react-dom/client': ReactDOM,
    'react/jsx-runtime': jsxRuntime,
    'react/jsx-dev-runtime': jsxRuntime,
    '@deepseek-ai/dsh-client-ui-primitives': primitives
  };
  const loaded = new Map(); // module id -> exports

  function requireShared(name) {
    if (SHARED[name]) return SHARED[name];
    if (loaded.has(name)) return loaded.get(name);
    throw new Error(`CoCode 插件舞台没有提供模块 ${name}`);
  }

  function makeCtx(plugin) {
    const disposers = [];
    const ctx = {
      name: plugin.dir,
      config: plugin.config || {},
      effect(fn) {
        try {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
        } catch (err) {
          post({ type: 'error', plugin: plugin.dir, message: String((err && err.message) || err) });
        }
        return () => {};
      },
      get: (name) => (name === 'slots' ? ctx.slots : name === 'theme' ? ctx.theme : services[name]),
      inject(names, cb) {
        if (typeof cb === 'function') cb(ctx);
        return () => {};
      },
      on: (name, fn) => bus.on(name, fn),
      emit: () => {},
      timeout(fn, ms) {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      interval(fn, ms) {
        const t = setInterval(fn, ms);
        return () => clearInterval(t);
      },
      logger: (tag) => ({ info: () => {}, debug: () => {}, warn: (...a) => console.warn(`[${plugin.dir}:${tag}]`, ...a), error: (...a) => console.warn(`[${plugin.dir}:${tag}]`, ...a) }),
      slots: slotsService(plugin),
      theme: themeService(plugin),
      // Cordis: publish a service other plugins can look up with ctx.get(name).
      provide(name, value) {
        if (typeof name !== 'string' || !name) return () => {};
        services[name] = value;
        return () => { if (services[name] === value) delete services[name]; };
      }
    };
    Object.assign(ctx, services);
    ctx.timer = { setTimeout: ctx.timeout, setInterval: ctx.interval };
    return ctx;
  }

  let current = null; // the plugin whose script is executing

  window.__ModuleLoader__ = {
    load(entry) {
      const plugin = current;
      if (!plugin || !entry || typeof entry.factory !== 'function') return;
      try {
        const exports = entry.factory(requireShared) || {};
        loaded.set(String(entry.id || plugin.dir), exports);
        const fn = typeof exports.apply === 'function' ? exports.apply : exports.default && typeof exports.default.apply === 'function' ? exports.default.apply : null;
        if (fn) fn(makeCtx(plugin), plugin.config || {});
        post({ type: 'loaded', plugin: plugin.dir });
      } catch (err) {
        failPlugin(plugin, err);
      }
    }
  };

  function loadPlugin(plugin) {
    lastPlugin = plugin;
    return new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = `cocode-plugin://pkg/${encodeURIComponent(plugin.dir)}/${plugin.client.split('/').map(encodeURIComponent).join('/')}`;
      s.onload = () => {
        current = null;
        resolve();
      };
      s.onerror = () => {
        current = null;
        failPlugin(plugin, new Error('界面代码加载失败'));
        resolve();
      };
      current = plugin;
      document.body.appendChild(s);
    });
  }

  // ---- pointer: tell the window whether the pointer is over plugin UI -------

  function hitAt(x, y) {
    const el = document.elementFromPoint(x, y);
    return Boolean(el) && el !== document.documentElement && el !== document.body && el !== overlayRoot && !(el.dataset && el.dataset.slotEntry);
  }
  let lastHit = false;
  function report(hit) {
    if (hit === lastHit) return;
    lastHit = hit;
    post({ type: 'hit', hit });
  }
  document.addEventListener('pointermove', (e) => {
    if (e.buttons) return; // keep the pointer while dragging
    report(hitAt(e.clientX, e.clientY));
  }, true);
  document.addEventListener('pointerup', (e) => report(hitAt(e.clientX, e.clientY)), true);
  document.documentElement.addEventListener('pointerleave', () => report(false));

  // ---- messages from the window --------------------------------------------

  window.addEventListener('message', async (e) => {
    if (e.source !== window.parent) return;
    const m = e.data || {};
    switch (m.type) {
      case 'init':
        lang = m.lang === 'en' ? 'en' : 'zh';
        for (const [k, v] of Object.entries(m.storage || {})) store.set(k, String(v));
        if (m.theme) applyTheme(m.theme);
        focusId = m.focus || null;
        for (const p of m.plugins || []) await loadPlugin(p);
        if (embedPlugin) {
          showPanel(embedPlugin, embedKind);
          reportEmbedHeight();
          if (typeof ResizeObserver === 'function') new ResizeObserver(reportEmbedHeight).observe(panelRoot);
          new MutationObserver(reportEmbedHeight).observe(panelRoot, { childList: true, subtree: true, characterData: true });
        }
        break;
      case 'event':
        apply(m.rec);
        break;
      case 'focus':
        focusId = m.id || null;
        listSnap = null;
        listObs.notify();
        // A header/dock component may show something about the open conversation.
        for (const kind of ['header', 'dock']) {
          for (const entries of slotEntries[kind].values()) for (const e of entries.values()) e.render();
        }
        break;
      case 'settings':
        showPanel(m.plugin, m.kind === 'main' ? 'main' : 'settings');
        break;
      case 'run-action': {
        // The window's copy of a settings-card button was clicked. Run the
        // plug-in's own onOpen (usually layout.selectPanel), never a string.
        const entry = (slotEntries.actions.get(String(m.plugin || '')) || new Map()).get(String(m.id || ''));
        if (!entry) break;
        try {
          const extra = typeof entry.opts.inject === 'function' ? entry.opts.inject() : {};
          if (typeof extra.onOpen === 'function') extra.onOpen();
        } catch (err) {
          post({ type: 'error', plugin: entry.plugin.dir, message: String((err && err.message) || err) });
        }
        break;
      }
      case 'usage': {
        const s = sessionState(m.id);
        s.tokens = m.tokens;
        s.window = m.window;
        changed(m.id);
        break;
      }
      case 'theme':
        applyTheme(m.theme);
        break;
      case 'pointer':
        report(hitAt(m.x, m.y));
        break;
      default:
        break;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (panelPlugin && e.key === "Escape") post({ type: 'close-settings' });
  });

  function applyTheme(t) {
    dark = Boolean(t.dark);
    themeTokens = t.vars || {};
    setVars(themeTokens);
    // DSH marks dark mode on <body>; plugins also read the root colour scheme.
    if (dark) document.body.setAttribute('data-ds-dark-theme', '');
    else document.body.removeAttribute('data-ds-dark-theme');
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    bus.emit('theme/change', { colorScheme: dark ? 'dark' : 'light' });
  }

  post({ type: 'ready' });
})();

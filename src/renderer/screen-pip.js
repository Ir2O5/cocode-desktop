'use strict';

/*
 * Picture-in-picture preview of the app the agent is operating.
 *
 * A 250 x 250 square tied to one corner of the conversation (pip-layout.js
 * places it and keeps it off the composer, the conversation rail and the "back
 * to latest" button). It shows only in the conversation that is operating the
 * screen — open another conversation and it is gone — and marks where the agent
 * last pointed. It is the fallback for desktops that cannot draw the glow around
 * the screen (see screen-indicator.cjs), or an extra if the user asks for both.
 *
 * Controls (the "…" menu): hide now, hide for this conversation, hide for every
 * conversation that is working right now, always hide (settings.pipHidden) and
 * move to another corner (settings.pipCorner).
 *
 * Inputs: `screen:indicator` (whether to show, and which conversations are
 * operating the screen), `screen:frame` (latest screenshot, from the MCP relay
 * via the main process), `cocode:active-thread` (which conversation is open) and
 * the engine's own item notifications (the current action and where it points).
 */
(function () {
  const tr = window.I18N.t;
  const api = window.agent;
  const Layout = window.PipLayout;

  const HIDE_DELAY_MS = 1500;
  const POINT_VISIBLE_MS = 2400;
  const OBSTACLES = ['.composer-wrap', '#scrubber', '#scroll-bottom'];
  const CORNER_LABELS = {
    'top-left': '移到左上角',
    'top-right': '移到右上角',
    'bottom-left': '移到左下角',
    'bottom-right': '移到右下角'
  };
  const CORNER_ARROWS = { 'top-left': '↖', 'top-right': '↗', 'bottom-left': '↙', 'bottom-right': '↘' };

  let card = null;
  let imgEl = null;
  let videoEl = null; // live capture of the operated window (screen:source)
  let stream = null;
  let streamFor = null;
  let sourceId = null;
  let appEl = null;
  let actionEl = null;
  let pointEl = null;
  let menuEl = null;
  let enabled = false; // the main process says screen work is under way and a preview is wanted
  let windowHidden = false;
  let threads = []; // conversations operating the screen right now
  let activeThread = null; // the conversation on screen
  let runId = 0; // counts screen tasks, so "hide" can last until the next one
  let dismissedRun = -1;
  let hideTimer = null;
  let pointTimer = null;
  let app = '';
  let frameSize = { w: 0, h: 0 };
  let lastPoint = null; // { x, y } in the picture's own pixels
  let settings = { pipHidden: false, pipCorner: 'top-right' };
  let observer = null;
  const hiddenThreads = new Set(); // "hide for this conversation": until the app reloads
  const running = new Map(); // item id -> { tool, thread }

  // ---- whether to show ------------------------------------------------------

  function currentThread() {
    if (activeThread !== null) return activeThread;
    return window.App && typeof window.App.activeThreadId === 'function' ? window.App.activeThreadId() : null;
  }

  function wanted() {
    if (windowHidden || !enabled || settings.pipHidden || dismissedRun === runId) return false;
    // The main process could not tell which conversation is acting: show it
    // wherever the user is rather than nowhere.
    if (!threads.length) return true;
    const open = currentThread();
    return Boolean(open) && threads.includes(open) && !hiddenThreads.has(open);
  }

  // ---- building -------------------------------------------------------------

  function button(cls, label, text) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.textContent = text;
    return b;
  }

  function build() {
    if (card) return;
    card = document.createElement('div');
    card.className = 'screen-pip';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');

    const stage = document.createElement('div');
    stage.className = 'screen-pip-view';
    stage.dataset.empty = tr('等待画面…');
    imgEl = document.createElement('img');
    imgEl.alt = '';
    imgEl.draggable = false;
    pointEl = document.createElement('span');
    pointEl.className = 'screen-pip-point';
    videoEl = document.createElement('video');
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.addEventListener('loadeddata', () => {
      if (!card || !videoEl) return;
      // The driver's screenshot size is the space its coordinates use; only
      // without one is the stream's own size the best guess.
      if (!frameSize.w || !frameSize.h) frameSize = { w: videoEl.videoWidth, h: videoEl.videoHeight };
      card.classList.add('live', 'has-frame');
      if (lastPoint) paintPoint();
    });
    stage.append(imgEl, videoEl, pointEl);

    const bar = document.createElement('div');
    bar.className = 'screen-pip-bar';
    const dot = document.createElement('span');
    dot.className = 'screen-pip-dot';
    const text = document.createElement('span');
    text.className = 'screen-pip-text';
    appEl = document.createElement('strong');
    actionEl = document.createElement('span');
    text.append(appEl, actionEl);
    const more = button('screen-pip-btn', tr('更多选项'), '⋯');
    more.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(); });
    const close = button('screen-pip-btn', tr('隐藏'), '×');
    close.addEventListener('click', (e) => { e.stopPropagation(); dismissRun(); });
    bar.append(dot, text, more, close);

    menuEl = document.createElement('div');
    menuEl.className = 'screen-pip-menu';
    menuEl.hidden = true;

    card.append(stage, bar, menuEl);
    document.body.appendChild(card);
    watchLayout();
    if (sourceId) startLive();
  }

  // ---- live preview ---------------------------------------------------------

  /** Play the operated window at a few frames a second; screenshots stay as the fallback. */
  async function startLive() {
    if (!card || !videoEl || !sourceId || streamFor?.id === sourceId || !wanted()) return;
    stopLive();
    // A hide/show can request the same source twice before the first
    // getUserMedia resolves. Only the newest request may attach its tracks.
    const request = streamFor = { id: sourceId };
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: request.id, maxFrameRate: 4, maxWidth: 1280, maxHeight: 1280 } }
      });
      if (streamFor !== request || !card || !videoEl || !wanted()) {
        s.getTracks().forEach((t) => t.stop());
        if (streamFor === request) streamFor = null;
        return;
      }
      stream = s;
      videoEl.srcObject = s;
      videoEl.play().catch(() => {});
      const track = s.getVideoTracks()[0];
      if (track) track.addEventListener('ended', () => { if (stream === s) stopLive(); });
    } catch (_) {
      // No Screen Recording permission, or the window is gone: keep the screenshots.
      if (streamFor === request) streamFor = null;
    }
  }

  function stopLive() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    streamFor = null;
    if (videoEl) videoEl.srcObject = null;
    if (card) card.classList.remove('live');
  }

  function destroy() {
    if (!card) return;
    stopLive();
    unwatchLayout();
    card.remove();
    card = imgEl = videoEl = appEl = actionEl = pointEl = menuEl = null;
    app = '';
    frameSize = { w: 0, h: 0 };
    lastPoint = null;
  }

  // ---- text and pointer -----------------------------------------------------

  function paintText() {
    if (!card) return;
    appEl.textContent = app ? tr("正在操作 · {0}", [app]) : tr('正在操作屏幕');
    const open = currentThread();
    const mine = [...running.values()].filter((r) => !r.thread || !open || r.thread === open);
    const last = mine[mine.length - 1];
    const label = last && window.ThreadRender && window.ThreadRender.screenActionLabel ? window.ThreadRender.screenActionLabel(last.tool, true) : null;
    actionEl.textContent = label || tr('思考中…');
  }

  /** Mark where the agent last pointed; it fades out when the agent moves on. */
  function paintPoint() {
    if (!card || !pointEl) return;
    const at = lastPoint && Layout.pointOnStage(lastPoint.x, lastPoint.y, frameSize.w, frameSize.h, Layout.SIZE);
    clearTimeout(pointTimer);
    if (!at) {
      pointEl.classList.remove('on');
      return;
    }
    pointEl.style.left = `${at.left}px`;
    pointEl.style.top = `${at.top}px`;
    pointEl.classList.remove('on');
    void pointEl.offsetWidth; // restart the ping
    pointEl.classList.add('on');
    pointTimer = setTimeout(() => pointEl && pointEl.classList.remove('on'), POINT_VISIBLE_MS);
  }

  /** Where an action points, in the screenshot's pixels (drags end at to_x/to_y). */
  function pointOf(args) {
    const a = args || {};
    const x = Number.isFinite(a.to_x) ? a.to_x : a.x;
    const y = Number.isFinite(a.to_y) ? a.to_y : a.y;
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }

  // ---- placement ------------------------------------------------------------

  function place() {
    if (!card) return;
    const column = document.querySelector('.thread-column');
    if (!column) return;
    const r = column.getBoundingClientRect();
    if (r.width < Layout.SIZE + 2 * Layout.MARGIN || r.height < Layout.SIZE + 2 * Layout.MARGIN) {
      card.style.visibility = 'hidden'; // the window is too small to fit it without covering the work
      return;
    }
    const obstacles = OBSTACLES
      .map((sel) => document.querySelector(sel))
      .filter((el) => el && el.getClientRects().length)
      .map((el) => el.getBoundingClientRect());
    const at = Layout.place({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }, obstacles, settings.pipCorner);
    card.style.visibility = '';
    card.style.left = `${Math.round(at.left)}px`;
    card.style.top = `${Math.round(at.top)}px`;
  }

  let placeQueued = false;
  function queuePlace() {
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(() => { placeQueued = false; place(); });
  }

  function watchLayout() {
    window.addEventListener('resize', queuePlace);
    if (typeof ResizeObserver !== 'function') return;
    observer = new ResizeObserver(queuePlace);
    for (const sel of ['.thread-column', ...OBSTACLES]) {
      const el = document.querySelector(sel);
      if (el) observer.observe(el);
    }
  }

  function unwatchLayout() {
    window.removeEventListener('resize', queuePlace);
    if (observer) observer.disconnect();
    observer = null;
  }

  // ---- show / hide ----------------------------------------------------------

  function appear() {
    clearTimeout(hideTimer);
    build();
    if (sourceId && !streamFor) startLive();
    paintText();
    place();
    requestAnimationFrame(() => card && card.classList.add('on'));
  }

  function fadeOut(delay) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!card) return;
      const el = card;
      el.classList.remove('on');
      closeMenu();
      setTimeout(() => {
        // A new run may have started during the fade.
        if (card === el && !wanted()) destroy();
      }, 260);
    }, delay);
  }

  function refresh({ immediate = false } = {}) {
    if (wanted()) appear();
    else if (card) fadeOut(immediate ? 0 : HIDE_DELAY_MS);
  }

  // ---- the menu -------------------------------------------------------------

  function closeMenu() {
    if (menuEl) menuEl.hidden = true;
    document.removeEventListener('pointerdown', onOutside, true);
  }

  function onOutside(e) {
    if (menuEl && !menuEl.contains(e.target)) closeMenu();
  }

  function item(label, onClick, checked) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'screen-pip-item';
    b.setAttribute('role', 'menuitem');
    const mark = document.createElement('span');
    mark.className = 'screen-pip-check';
    mark.textContent = checked ? '✓' : '';
    const text = document.createElement('span');
    text.textContent = label;
    b.append(mark, text);
    b.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); onClick(); });
    return b;
  }

  /** The four corners as one row of arrows, so the menu stays inside the square. */
  function cornerRow() {
    const row = document.createElement('div');
    row.className = 'screen-pip-corners';
    row.setAttribute('role', 'group');
    for (const c of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
      const b = button('screen-pip-corner', tr(CORNER_LABELS[c]), CORNER_ARROWS[c]);
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', String(settings.pipCorner === c));
      b.classList.toggle('active', settings.pipCorner === c);
      b.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); moveTo(c); });
      row.appendChild(b);
    }
    return row;
  }

  function toggleMenu() {
    if (!menuEl) return;
    if (!menuEl.hidden) { closeMenu(); return; }
    menuEl.replaceChildren(
      item(tr('隐藏'), dismissRun),
      item(tr('仅隐藏本对话'), hideThisThread),
      item(tr('隐藏所有进行中的对话'), hideAllRunning),
      item(tr('总是隐藏'), hideAlways),
      Object.assign(document.createElement('div'), { className: 'screen-pip-sep' }),
      cornerRow()
    );
    menuEl.hidden = false;
    document.addEventListener('pointerdown', onOutside, true);
  }

  /** Hide until the agent starts its next screen task. */
  function dismissRun() {
    dismissedRun = runId;
    refresh({ immediate: true });
  }

  function hideThisThread() {
    const open = currentThread();
    if (open) hiddenThreads.add(open);
    else dismissedRun = runId;
    refresh({ immediate: true });
  }

  function hideAllRunning() {
    for (const id of threads) hiddenThreads.add(id);
    dismissedRun = runId;
    refresh({ immediate: true });
  }

  function save(patch) {
    return Promise.resolve(api.updateSettings(patch))
      .then((next) => { if (next) settings = { ...settings, pipHidden: next.pipHidden === true, pipCorner: next.pipCorner || settings.pipCorner }; })
      .catch(() => {});
  }

  function hideAlways() {
    settings.pipHidden = true;
    refresh({ immediate: true });
    save({ pipHidden: true }).then(() => {
      if (window.UI && window.UI.toast) window.UI.toast(tr('已关闭画中画，可在 设置 › 通用 › 屏幕操作 中重新打开'));
    });
  }

  function moveTo(corner) {
    settings.pipCorner = corner;
    place();
    save({ pipCorner: corner });
  }

  // ---- inputs ---------------------------------------------------------------

  api.on.windowHidden?.((hidden) => {
    windowHidden = hidden;
    if (hidden) {
      clearTimeout(hideTimer);
      clearTimeout(pointTimer);
      closeMenu();
      destroy();
    } else if (enabled) refresh();
  });

  function loadSettings() {
    return Promise.resolve(api.getSettings())
      .then((s) => { if (s) settings = { pipHidden: s.pipHidden === true, pipCorner: s.pipCorner || 'top-right' }; refresh(); })
      .catch(() => {});
  }

  api.on.screenIndicator((s) => {
    const wasOn = enabled;
    enabled = Boolean(s && s.active && s.pip);
    threads = enabled && Array.isArray(s.threads) ? s.threads.filter(Boolean) : [];
    // A conversation whose screen work ended is forgotten, so it shows again next time.
    for (const id of [...hiddenThreads]) if (enabled && threads.length && !threads.includes(id)) hiddenThreads.delete(id);
    if (enabled && !wasOn) {
      runId += 1;
      loadSettings();
    }
    refresh();
  });

  document.addEventListener('cocode:active-thread', (e) => {
    activeThread = (e.detail && e.detail.id) || null;
    refresh({ immediate: true });
    paintText();
  });

  api.on.screenFrame((f) => {
    if (!enabled || !f || !f.url || !wanted()) return;
    build();
    imgEl.src = f.url;
    if (f.app) app = f.app;
    frameSize = { w: Number(f.width) || 0, h: Number(f.height) || 0 };
    paintText();
    card.classList.add('has-frame');
    // The pointer may have been placed before the first picture arrived.
    if (lastPoint) paintPoint();
  });

  if (api.on.screenSource) {
    api.on.screenSource((s) => {
      sourceId = (s && s.id) || null;
      if (!sourceId) stopLive();
      else if (card) startLive();
    });
  }

  api.on.notification((msg) => {
    if (!enabled || !msg || !msg.params) return;
    const it = msg.params.item;
    if (!it || it.type !== 'mcpToolCall' || !/^(?:cocode[-_]cua|cua[-_]driver)$/.test(String(it.server || ''))) return;
    if (msg.method === 'item/started') running.set(it.id, { tool: it.tool, thread: msg.params.threadId || null });
    else if (msg.method === 'item/completed') running.delete(it.id);
    else return;
    if (msg.method === 'item/started') {
      // Tools that name their target tell us the app before any screenshot does.
      const a = it.arguments || {};
      const named = a.app_name || a.name || a.bundle_id;
      if (named && typeof named === 'string') app = named;
      const mine = !msg.params.threadId || !currentThread() || msg.params.threadId === currentThread();
      const at = pointOf(a);
      if (at && mine) {
        lastPoint = at;
        paintPoint();
      }
    }
    paintText();
  });

  window.ScreenPip = { isShowing: () => Boolean(card && enabled && wanted()) };
})();

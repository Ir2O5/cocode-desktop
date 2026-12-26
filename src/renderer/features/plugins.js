'use strict';

/*
 * DSH-compatible plugins, data-only layer.
 *
 *  - Every codex notification and approval request is translated into the DSH
 *    `session/event` shape (shared/dsh-events.js) and reduced to the agent's
 *    overall activity: idle / thinking / working / waiting / success / error.
 *  - A desktop pet from a Petdex / Codex pet package plays the row that matches
 *    that activity. It sits in the corner of the window, can be dragged, and
 *    waves when clicked.
 *  - A colour theme (DSH `--dsw-*` tokens or CoCode variables) is applied as
 *    scoped CSS variables.
 *
 * No third-party code runs here: pets and themes are JSON plus one image,
 * validated in the main process (main/plugins.cjs) and again on this side.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.plugins = function ({ S, api, tr, applyTheme }) {
    const bridge = api.plugins;
    const translator = window.DshEvents.createTranslator();
    const activity = window.DshEvents.createActivity();
    const listeners = new Set();

    const STATE_LABEL = {
      idle: tr('待机'),
      thinking: tr('正在思考'),
      working: tr('正在干活'),
      waiting: tr('等你批准'),
      success: tr('完成了'),
      error: tr('出错了')
    };

    // ---- events ----------------------------------------------------------

    function dispatch(records) {
      if (!records.length) return;
      for (const rec of records) {
        activity.apply(rec);
        for (const fn of listeners) {
          try { fn(rec); } catch (err) { console.warn('[plugins] listener failed', err); }
        }
      }
      petSync();
    }

    /** Every codex notification passes through here (before app.js filters it). */
    function pluginNotification(method, params) {
      try { dispatch(translator.notification(method, params)); } catch (err) { console.warn('[plugins] event translation failed', err); }
    }

    /** An approval or question the user has to answer. */
    function pluginRequest(method, params, id) {
      try { dispatch(translator.request(method, params, id)); } catch (err) { console.warn('[plugins] request translation failed', err); }
    }

    /** Subscribe to the translated stream; returns an unsubscribe function. */
    function onPluginEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }

    // ---- theme -----------------------------------------------------------

    let theme = null;
    // Themes a running plugin offered (theme.register / overrideTokens in the
    // plugin stage): listed in Settings for this session, applied only when chosen.
    const runtimeThemes = new Map();

    function addRuntimeTheme(dir, m) {
      // `dir` is an installed plugin's folder (checked by plugin-stage.js); normalize() cleans the id.
      if (typeof dir !== 'string' || !dir || !m || typeof m.id !== 'string') return;
      try {
        const th = window.DshTheme.normalize({ id: dir + '.' + m.id, name: String(m.name || m.id).slice(0, 40), colorScheme: m.colorScheme, tokens: m.tokens }, m.id);
        if (runtimeThemes.has(th.id)) return;
        runtimeThemes.set(th.id, Object.assign(th, { plugin: dir }));
        if (S.settings.pluginTheme === th.id && !theme) loadTheme();
      } catch (_) {
        // Not usable colours (e.g. computed values): nothing to offer.
      }
    }

    function themeStyle() {
      let el = document.getElementById('plugin-theme');
      if (!el) {
        el = document.createElement('style');
        el.id = 'plugin-theme';
        document.head.appendChild(el);
      }
      return el;
    }

    async function loadTheme() {
      const want = S.settings.pluginTheme || '';
      let next = null;
      const pinStage = (dir) => {
        try { if (window.App && window.App.setPluginThemeOwner) window.App.setPluginThemeOwner(dir); } catch (_) { /* App not ready */ }
      };
      // An interface theme: the plugin's own page sheet (dsh-claude-style),
      // picked in Settings. It is not a colour-token theme, so it never goes
      // through DshTheme — the stage decides which sheet paints the window.
      if (want.startsWith('plugin:')) {
        theme = null;
        const old = document.getElementById('plugin-theme');
        if (old) old.textContent = '';
        delete document.documentElement.dataset.pluginTheme;
        pinStage(want.slice('plugin:'.length));
        applyTheme();
        return;
      }
      pinStage('');
      // Built-in themes are painted by applyTheme() (shared/color-themes.js).
      if (want && bridge && !window.ColorThemes?.find(want)) {
        try {
          const found = (await bridge.themes()).find((t) => t.id === want && !t.error) || runtimeThemes.get(want);
          next = found ? window.DshTheme.revalidate(found) : null;
        } catch (err) {
          console.warn('[plugins] themes unavailable', err);
        }
      }
      theme = next;
      const root = document.documentElement;
      if (theme) {
        // Rebuilt here from the validated colours rather than trusting the CSS
        // string that came over IPC.
        themeStyle().textContent = window.DshTheme.css(theme);
        root.dataset.pluginTheme = theme.id;
      } else {
        const el = document.getElementById('plugin-theme');
        if (el) el.textContent = '';
        delete root.dataset.pluginTheme;
      }
      applyTheme();
    }

    /** A theme made for one scheme only ('light' | 'dark') forces it. */
    function pluginScheme() {
      return theme && theme.colorScheme ? theme.colorScheme : null;
    }

    // ---- pet -------------------------------------------------------------

    let pet = null; // { key, meta, sheet, el, canvas, row, frame, timer, transient }
    let pulseTimer = null;

    function petPrefs() {
      const p = S.settings.pet || {};
      return { key: p.key || '', right: Number.isFinite(p.right) ? p.right : 24, bottom: Number.isFinite(p.bottom) ? p.bottom : 24, scale: Number(p.scale) || 0.5 };
    }

    function loadImage(src) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(tr('精灵图无法解码')));
        img.src = src;
      });
    }

    /** Key out a solid background colour (the deepseek-harness-pets sheets use magenta). */
    function keyed(img, hex) {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const data = g.getImageData(0, 0, c.width, c.height);
      const [kr, kg, kb] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
      const px = data.data;
      for (let i = 0; i < px.length; i += 4) {
        if (Math.abs(px[i] - kr) < 40 && Math.abs(px[i + 1] - kg) < 40 && Math.abs(px[i + 2] - kb) < 40) px[i + 3] = 0;
      }
      g.putImageData(data, 0, 0);
      return c;
    }

    function removePet() {
      if (!pet) return;
      clearTimeout(pet.timer);
      pet.el.remove();
      pet = null;
    }

    async function loadPet() {
      const prefs = petPrefs();
      if (pet && pet.key === prefs.key) {
        placePet();
        return;
      }
      removePet();
      if (!prefs.key || !bridge) return;
      try {
        const meta = (await bridge.pets()).find((p) => p.key === prefs.key && !p.error);
        if (!meta) return;
        // Same checks as the main process: the manifest decides the grid.
        const checked = window.Petdex.normalize(meta, meta.id);
        const img = await loadImage(await bridge.petImage(meta.key));
        const need = window.Petdex.sheetSize(checked);
        if (img.naturalWidth < checked.cell.w || img.naturalHeight < checked.cell.h) throw new Error(tr('精灵图尺寸不对'));
        if (img.naturalWidth !== need.width || img.naturalHeight < need.height) {
          console.warn('[plugins] spritesheet size differs from the manifest grid', meta.id, [img.naturalWidth, img.naturalHeight], [need.width, need.height]);
        }
        if (petPrefs().key !== prefs.key) return; // changed while loading
        removePet();
        const sheet = checked.chromaKey ? keyed(img, checked.chromaKey) : img;
        mountPet(prefs.key, checked, sheet);
      } catch (err) {
        console.warn('[plugins] pet failed to load', err);
      }
    }

    function mountPet(key, meta, sheet) {
      const canvas = document.createElement('canvas');
      canvas.width = meta.cell.w;
      canvas.height = meta.cell.h;
      const el = document.createElement('div');
      el.className = 'cc-pet';
      el.setAttribute('aria-hidden', 'true');
      el.appendChild(canvas);
      document.body.appendChild(el);
      pet = { key, meta, sheet, el, canvas, row: null, frame: 0, timer: null, transient: null };
      placePet();
      bindDrag(el);
      petSync();
    }

    function placePet() {
      if (!pet) return;
      const { right, bottom, scale } = petPrefs();
      const w = Math.round(pet.meta.cell.w * scale);
      const h = Math.round(pet.meta.cell.h * scale);
      const maxR = Math.max(0, window.innerWidth - w);
      const maxB = Math.max(0, window.innerHeight - h);
      pet.el.style.width = w + 'px';
      pet.el.style.height = h + 'px';
      pet.el.style.right = Math.min(maxR, Math.max(0, right)) + 'px';
      pet.el.style.bottom = Math.min(maxB, Math.max(0, bottom)) + 'px';
    }

    function draw() {
      const st = pet.meta.states[pet.row];
      const g = pet.canvas.getContext('2d');
      const { w, h } = pet.meta.cell;
      g.clearRect(0, 0, w, h);
      g.drawImage(pet.sheet, (pet.frame % pet.meta.cols) * w, st.row * h, w, h, 0, 0, w, h);
    }

    function step() {
      if (!pet || document.hidden || window.UI.frames.hidden) return;
      const st = pet.meta.states[pet.row];
      draw();
      if (window.UI.motionReduced()) return;
      pet.timer = setTimeout(() => {
        if (!pet) return;
        pet.frame += 1;
        if (pet.frame >= st.frames.length) {
          pet.frame = 0;
          // A one-shot row (a wave after a click) plays once, then the activity takes over.
          if (pet.transient && pet.transient === pet.row) {
            pet.transient = null;
            petSync();
            return;
          }
        }
        step();
      }, st.frames[pet.frame] || 150);
    }

    function setRow(row) {
      if (!pet) return;
      const key = pet.meta.states[row] ? row : 'idle';
      if (key === pet.row && pet.timer) return;
      clearTimeout(pet.timer);
      pet.timer = null;
      pet.row = key;
      pet.frame = 0;
      step();
    }

    /** Point the pet at the current activity, and wake up again when a pulse ends. */
    function petSync() {
      clearTimeout(pulseTimer);
      const now = Date.now();
      const snap = activity.snapshot(now);
      const next = activity.nextChange(now);
      if (next) pulseTimer = setTimeout(petSync, next - now + 20);
      if (!pet) return;
      pet.el.title = pet.meta.name + ' · ' + (STATE_LABEL[snap.state] || snap.state);
      pet.el.dataset.state = snap.state;
      if (pet.transient || pet.dragging) return;
      setRow(window.Petdex.rowFor(pet.meta, snap.state));
    }

    function bindDrag(el) {
      let start = null;
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !pet) return;
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        const p = petPrefs();
        start = { x: e.clientX, y: e.clientY, right: p.right, bottom: p.bottom, lastX: e.clientX, moved: false };
      });
      el.addEventListener('pointermove', (e) => {
        if (!start || !pet) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (!start.moved && Math.hypot(dx, dy) < 4) return;
        start.moved = true;
        pet.dragging = true;
        S.settings.pet = { ...petPrefs(), right: Math.round(start.right - dx), bottom: Math.round(start.bottom - dy) };
        placePet();
        const dir = e.clientX - start.lastX;
        if (Math.abs(dir) > 1) setRow(dir > 0 ? 'running-right' : 'running-left');
        start.lastX = e.clientX;
      });
      const end = () => {
        if (!start || !pet) return;
        const moved = start.moved;
        start = null;
        pet.dragging = false;
        if (moved) {
          const { right, bottom } = petPrefs();
          // placePet clamps to the window; save what is actually on screen.
          S.settings.pet = { ...petPrefs(), right: parseInt(pet.el.style.right, 10) || right, bottom: parseInt(pet.el.style.bottom, 10) || bottom };
          api.updateSettings({ pet: S.settings.pet }).catch(() => {});
          petSync();
        } else if (pet.meta.states.waving) {
          pet.transient = 'waving';
          setRow('waving');
        }
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
    }

    window.addEventListener('resize', placePet);
    function syncPetMotion() {
      if (!pet) return;
      clearTimeout(pet.timer);
      pet.timer = null;
      step();
    }
    document.addEventListener('visibilitychange', syncPetMotion);
    document.addEventListener('cocode:window-visibility', syncPetMotion);
    new MutationObserver(syncPetMotion).observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });

    /** Settings changed (or first boot): re-read the chosen pet and theme. */
    function refreshPlugins() {
      return Promise.all([loadTheme(), loadPet()]);
    }

    const runtimeThemeList = () => [...runtimeThemes.values()].map((t) => ({ id: t.id, name: t.name, plugin: t.plugin, colorScheme: t.colorScheme }));

    return { pluginNotification, pluginRequest, onPluginEvent, pluginScheme, refreshPlugins, addRuntimeTheme, runtimeThemeList };
  };
})();

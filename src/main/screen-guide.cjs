'use strict';

const DISPLAY_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'];
const DEFAULT_TTL_MS = 6000;
const DEFAULT_COLOR = '#ffb020';
const COLOR_RE = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl)a?[(][0-9.,%+\-\s/]+[)]|[a-z]{3,24})$/i;

const GUIDE_HTML = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="dark"><style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none;user-select:none;-webkit-user-select:none}
#stage{position:fixed;inset:0;overflow:hidden}
.bubble{position:absolute;z-index:2;box-sizing:border-box;max-width:min(300px,calc(100vw - 20px));padding:8px 11px;border-radius:12px;border:1px solid rgba(255,255,255,.14);border-left:3px solid var(--c,#ffb020);background:rgba(24,24,28,.94);box-shadow:0 8px 26px rgba(0,0,0,.42);color:#fff;text-align:left}
.text{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;text-overflow:ellipsis;max-height:2.7em;overflow-wrap:anywhere;word-break:break-word;white-space:normal;font:500 13px/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
.pulse{position:absolute;z-index:1;width:44px;height:44px;overflow:visible;animation:breathe 1.8s ease-in-out infinite}
.pulse .ring{fill:none;stroke-width:2;transform-box:fill-box;transform-origin:center;animation:ring 1.7s ease-out infinite}
.pulse .ring.late{animation-delay:.85s}
.arrow-wrap{position:absolute;z-index:1;width:28px;height:32px}
.arrow-wrap.below{transform:rotate(180deg)}
.arrow-wrap .arrow{display:block;width:28px;height:32px;overflow:visible;animation:nudge 1s ease-in-out infinite}
@keyframes ring{0%{transform:scale(.45);opacity:.95}75%{opacity:.25}100%{transform:scale(1.15);opacity:0}}
@keyframes breathe{0%,100%{opacity:.85}50%{opacity:1}}
@keyframes nudge{0%,100%{transform:translateY(-2px)}50%{transform:translateY(3px)}}
</style><div id="stage" aria-hidden="true"></div>
<script>
(function () {
  'use strict';
  var stage = document.getElementById('stage');
  var NS = 'http://www.w3.org/2000/svg';
  var DEFAULT_COLOR = '#ffb020';
  var ARROW_SPACE = 54;
  var MARGIN = 10;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function safeColor(value) {
    if (typeof value !== 'string') return DEFAULT_COLOR;
    var c = value.trim();
    if (/^#[0-9a-f]{3,8}$/i.test(c) || /^[a-z]{3,24}$/i.test(c)) return c;
    if (/^(rgb|hsl)a?[(][0-9.,%+ /-]+[)]$/i.test(c)) return c;
    return DEFAULT_COLOR;
  }

  function svgEl(name, attrs) {
    var el = document.createElementNS(NS, name);
    if (attrs) {
      for (var key in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, key)) el.setAttribute(key, attrs[key]);
      }
    }
    return el;
  }

  function drawArrow(x, y, placeBelow, color) {
    var pulse = svgEl('svg', { class: 'pulse', viewBox: '0 0 44 44', width: '44', height: '44' });
    pulse.style.left = (x - 22) + 'px';
    pulse.style.top = (y - 22) + 'px';
    pulse.appendChild(svgEl('circle', { class: 'ring', cx: '22', cy: '22', r: '14', stroke: color }));
    pulse.appendChild(svgEl('circle', { class: 'ring late', cx: '22', cy: '22', r: '14', stroke: color }));
    pulse.appendChild(svgEl('circle', { cx: '22', cy: '22', r: '3.5', fill: color }));
    stage.appendChild(pulse);

    var wrap = document.createElement('div');
    wrap.className = 'arrow-wrap' + (placeBelow ? ' below' : ' above');
    wrap.style.left = (x - 14) + 'px';
    wrap.style.top = (placeBelow ? y + 22 : y - ARROW_SPACE) + 'px';
    var arrow = svgEl('svg', { class: 'arrow', viewBox: '0 0 28 32', width: '28', height: '32' });
    arrow.appendChild(svgEl('path', {
      d: 'M14 2 V25', fill: 'none', stroke: color, 'stroke-width': '3', 'stroke-linecap': 'round'
    }));
    arrow.appendChild(svgEl('path', { d: 'M6 20 L14 31 L22 20 Z', fill: color }));
    wrap.appendChild(arrow);
    stage.appendChild(wrap);
  }

  window.setAnnotations = function (input) {
    var list = Array.isArray(input) ? input : [];
    var vw = Math.max(1, window.innerWidth || 1);
    var vh = Math.max(1, window.innerHeight || 1);
    while (stage.firstChild) stage.removeChild(stage.firstChild);

    for (var i = 0; i < list.length; i++) {
      var a = list[i] && typeof list[i] === 'object' ? list[i] : {};
      var x = Number(a.x);
      var y = Number(a.y);
      if (!isFinite(x) || !isFinite(y)) continue;
      x = clamp(x, 0, vw);
      y = clamp(y, 0, vh);
      var color = safeColor(a.color);
      var showArrow = a.arrow !== false;

      var bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.style.setProperty('--c', color);
      var text = document.createElement('div');
      text.className = 'text';
      text.textContent = a.text === undefined || a.text === null ? '' : String(a.text);
      bubble.appendChild(text);
      stage.appendChild(bubble);

      var bw = bubble.offsetWidth || 0;
      var bh = bubble.offsetHeight || 0;
      var arrowSpace = showArrow ? ARROW_SPACE : 10;
      var need = arrowSpace + bh + 6;
      var roomAbove = y - 4;
      var roomBelow = vh - y - 4;
      var placeBelow = roomAbove < need && roomBelow > roomAbove;
      var left = clamp(x - bw / 2, MARGIN, Math.max(MARGIN, vw - bw - MARGIN));
      var top = placeBelow ? y + arrowSpace + 6 : y - arrowSpace - 6 - bh;
      top = clamp(top, MARGIN, Math.max(MARGIN, vh - bh - MARGIN));
      bubble.style.left = Math.round(left) + 'px';
      bubble.style.top = Math.round(top) + 'px';

      if (showArrow) drawArrow(x, y, placeBelow, color);
    }
  };
})();
</script>`;

/**
 * Skydive-style Guide overlay: click-through callouts drawn over the displays
 * that hold their target points. It only points at things and never takes input.
 */
class ScreenGuide {
  constructor({ electron, t = (s) => s } = {}) {
    if (!electron || typeof electron !== 'object') throw new TypeError('ScreenGuide requires electron');
    this.e = electron;
    this.t = t;
    this.annotations = new Map(); // id -> normalized annotation
    this.timers = new Map(); // id -> { timer, annotation }
    this.windows = new Map(); // display key -> { win, boundsKey, payload, protected }
    this.nextId = 0;
    this.disposed = false;
    this._displayBound = false;
    this._onDisplays = () => this._syncWindows();
    this._bindDisplays();
  }

  /** Replace all current guide annotations. Empty input never creates a window. */
  show({ annotations } = {}) {
    if (this.disposed) return;
    this._clearTimers();
    this.annotations.clear();
    const list = Array.isArray(annotations) ? annotations : [];
    for (const item of list) this._put(item);
    this._syncWindows();
  }

  /** Add or replace one annotation and return its id, or null when invalid. */
  add(annotation) {
    if (this.disposed) return null;
    const id = this._put(annotation);
    if (id === null) return null;
    this._syncWindows();
    return id;
  }

  /** Remove one annotation, or all annotations when no id is given. */
  clear(id) {
    if (this.disposed) return;
    if (id === undefined || id === null) {
      this._clearTimers();
      this.annotations.clear();
    } else {
      const key = String(id);
      this._dropAnnotation(key);
    }
    this._syncWindows();
  }

  /** A detached copy of the annotations currently on screen. */
  state() {
    return Array.from(this.annotations.values(), (a) => ({
      id: a.id, x: a.x, y: a.y, text: a.text, arrow: a.arrow, color: a.color, ttlMs: a.ttlMs
    }));
  }

  owns(win) {
    if (!win) return false;
    for (const entry of this.windows.values()) {
      if (entry.win === win) return true;
    }
    return false;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._unbindDisplays();
    this._clearTimers();
    this.annotations.clear();
    for (const entry of this.windows.values()) this._destroyEntry(entry);
    this.windows.clear();
  }

  _bindDisplays() {
    const screen = this.e.screen;
    if (!screen || typeof screen.on !== 'function') return;
    for (const event of DISPLAY_EVENTS) screen.on(event, this._onDisplays);
    this._displayBound = true;
  }

  _unbindDisplays() {
    if (!this._displayBound) return;
    this._displayBound = false;
    const screen = this.e.screen;
    if (!screen) return;
    const remove = typeof screen.removeListener === 'function'
      ? screen.removeListener.bind(screen)
      : (typeof screen.off === 'function' ? screen.off.bind(screen) : null);
    if (!remove) return;
    for (const event of DISPLAY_EVENTS) remove(event, this._onDisplays);
  }

  _normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.x === null || raw.x === '' || raw.y === null || raw.y === '') return null;
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    const rawId = raw.id;
    let id;
    if (rawId !== undefined && rawId !== null && String(rawId).trim()) id = String(rawId);
    else id = this._nextId();

    const text = raw.text === undefined || raw.text === null ? '' : String(raw.text);
    const arrow = raw.arrow === undefined ? true : Boolean(raw.arrow);
    let color = DEFAULT_COLOR;
    if (typeof raw.color === 'string' && COLOR_RE.test(raw.color.trim())) color = raw.color.trim();

    let ttlMs = DEFAULT_TTL_MS;
    if (raw.ttlMs !== undefined && raw.ttlMs !== null && raw.ttlMs !== '') {
      const n = Number(raw.ttlMs);
      if (Number.isFinite(n)) ttlMs = Math.max(0, n);
    }
    return { id, x, y, text, arrow, color, ttlMs };
  }

  _nextId() {
    let id;
    do { id = `guide-${++this.nextId}`; } while (this.annotations.has(id) || this.timers.has(id));
    return id;
  }

  _put(raw) {
    const annotation = this._normalize(raw);
    if (!annotation) return null;
    this._dropAnnotation(annotation.id);
    this.annotations.set(annotation.id, annotation);
    this._armTimer(annotation);
    return annotation.id;
  }

  _dropAnnotation(id) {
    const scheduled = this.timers.get(id);
    if (scheduled) clearTimeout(scheduled.timer);
    this.timers.delete(id);
    this.annotations.delete(id);
  }

  _clearTimers() {
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  _armTimer(annotation) {
    if (this.disposed || !(annotation.ttlMs > 0)) return;
    let timer;
    timer = setTimeout(() => {
      if (this.disposed) return;
      const current = this.timers.get(annotation.id);
      if (!current || current.timer !== timer || this.annotations.get(annotation.id) !== annotation) return;
      this.timers.delete(annotation.id);
      this.annotations.delete(annotation.id);
      this._syncWindows();
    }, annotation.ttlMs);
    timer?.unref?.();
    this.timers.set(annotation.id, { timer, annotation });
  }

  _displays() {
    const screen = this.e.screen;
    if (!screen) return [];
    let raw = [];
    try {
      if (typeof screen.getAllDisplays === 'function') raw = screen.getAllDisplays() || [];
      else if (typeof screen.getPrimaryDisplay === 'function') {
        const primary = screen.getPrimaryDisplay();
        raw = primary ? [primary] : [];
      }
    } catch (_) {
      raw = [];
    }
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const display = raw[i];
      const b = display && display.bounds;
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)
        || !Number.isFinite(b.width) || !Number.isFinite(b.height) || b.width <= 0 || b.height <= 0) continue;
      out.push({
        id: display.id !== undefined && display.id !== null ? String(display.id) : `display-${i}`,
        bounds: { x: b.x, y: b.y, width: b.width, height: b.height },
        scaleFactor: Number.isFinite(display.scaleFactor) ? display.scaleFactor : 1
      });
    }
    return out;
  }

  _chooseDisplay(x, y, displays) {
    for (const display of displays) {
      const b = display.bounds;
      if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) return display;
    }
    let best = displays[0];
    let bestDistance = Infinity;
    for (const display of displays) {
      const b = display.bounds;
      const dx = x < b.x ? b.x - x : (x >= b.x + b.width ? x - (b.x + b.width) : 0);
      const dy = y < b.y ? b.y - y : (y >= b.y + b.height ? y - (b.y + b.height) : 0);
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = display;
      }
    }
    return best;
  }

  _bounds(display) {
    const b = display.bounds;
    return {
      x: Math.round(b.x), y: Math.round(b.y),
      width: Math.max(1, Math.round(b.width)),
      height: Math.max(1, Math.round(b.height))
    };
  }

  _boundsKey(bounds) {
    return `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
  }

  _syncWindows() {
    if (this.disposed) return;
    const displays = this._displays();
    const live = new Set(displays.map((d) => d.id));
    for (const [id, entry] of [...this.windows]) {
      if (!live.has(id) || !entry.win || (typeof entry.win.isDestroyed === 'function' && entry.win.isDestroyed())) {
        this._destroyEntry(entry);
        this.windows.delete(id);
      }
    }
    if (!displays.length) return;

    const groups = new Map(displays.map((d) => [d.id, []]));
    for (const annotation of this.annotations.values()) {
      const display = this._chooseDisplay(annotation.x, annotation.y, displays);
      if (!display) continue;
      const b = display.bounds;
      groups.get(display.id).push({
        id: annotation.id,
        x: annotation.x - b.x,
        y: annotation.y - b.y,
        text: annotation.text,
        arrow: annotation.arrow,
        color: annotation.color
      });
    }

    for (const display of displays) {
      const items = groups.get(display.id);
      let entry = this.windows.get(display.id);
      if (!items.length) {
        if (entry) {
          this._render(entry, []);
          this._setVisible(entry, false);
        }
        continue;
      }
      if (!entry) {
        entry = this._createWindow(display);
        if (!entry) continue;
        this.windows.set(display.id, entry);
      }
      const bounds = this._bounds(display);
      const boundsKey = this._boundsKey(bounds);
      if (entry.boundsKey !== boundsKey) {
        entry.boundsKey = boundsKey;
        if (typeof entry.win.setBounds === 'function') {
          try { entry.win.setBounds(bounds); } catch (_) {}
        }
      }
      this._setVisible(entry, true);
      this._render(entry, items);
    }
  }

  _createWindow(display) {
    const BrowserWindow = this.e && this.e.BrowserWindow;
    if (typeof BrowserWindow !== 'function') return null;
    const bounds = this._bounds(display);
    let win;
    try {
      win = new BrowserWindow({
        ...bounds,
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        focusable: false,
        skipTaskbar: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        roundedCorners: false,
        ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false
        }
      });
    } catch (err) {
      console.error('[screen-guide] create window:', err && err.message ? err.message : err);
      return null;
    }
    if (typeof win.setIgnoreMouseEvents === 'function') win.setIgnoreMouseEvents(true);
    if (typeof win.setAlwaysOnTop === 'function') {
      win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver');
    }
    if (typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: false,
        skipTransformProcessType: true
      });
    }
    const entry = {
      win,
      boundsKey: this._boundsKey(bounds),
      payload: [],
      protected: false
    };
    if (win.webContents && typeof win.webContents.once === 'function') {
      win.webContents.once('did-finish-load', () => {
        if (this.disposed || this.windows.get(display.id) !== entry) return;
        this._render(entry, entry.payload);
      });
    }
    try {
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(GUIDE_HTML)}`);
    } catch (err) {
      console.error('[screen-guide] load page:', err && err.message ? err.message : err);
    }
    return entry;
  }

  _render(entry, list) {
    entry.payload = Array.isArray(list) ? list : [];
    const win = entry.win;
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
    const contents = win.webContents;
    if (!contents || typeof contents.executeJavaScript !== 'function') return;
    try {
      const pending = contents.executeJavaScript(`window.setAnnotations(${JSON.stringify(entry.payload)})`);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch (_) {}
  }

  _setVisible(entry, visible) {
    const win = entry.win;
    if (!win) return;
    const isVisible = typeof win.isVisible === 'function' ? Boolean(win.isVisible()) : false;
    if (visible) {
      if (!isVisible && typeof win.showInactive === 'function') win.showInactive();
      if (!entry.protected) entry.protected = this._protect(win);
    } else if (isVisible && typeof win.hide === 'function') {
      win.hide();
    }
  }

  _protect(win) {
    if (process.env.COCODE_GLOW_CAPTURABLE === '1') return false;
    if (win && typeof win.setContentProtection === 'function') win.setContentProtection(true);
    return true;
  }

  _destroyEntry(entry) {
    const win = entry && entry.win;
    if (win && !(typeof win.isDestroyed === 'function' && win.isDestroyed())) {
      try { win.destroy(); } catch (_) {}
    }
  }
}

module.exports = { ScreenGuide };

'use strict';

/*
 * The AI's route to the in-app browser.
 *
 * The right side panel already hosts web pages as <webview> guests. This module
 * lets the agent open and drive those pages instead of launching the system
 * browser or taking over the desktop with cocode-cua:
 *
 *   codex / Claude / Gemini ──MCP stdio──▶ mcp/browser-agent-mcp.cjs
 *        ──local socket──▶ this module ──IPC──▶ panel.js ──▶ <webview>
 *
 * A tab opened here is marked keepAlive in the window: folding the panel or
 * switching conversations does not tombstone it, so the agent keeps working in
 * the background and the user can open the panel at any moment to watch.
 *
 * The first time a conversation uses the in-app browser, the user is asked
 * once in the conversation (the same `item/tool/requestUserInput` card engines
 * use). Allowing it grants the whole conversation — every site and every
 * in-app browser tool — so later pages, redirects, tabs and screenshots never
 * ask again. The user can also allow it for all future conversations. A
 * refusal is final for that attempt: the model is told not to fall back to a
 * system browser or screen control, because quietly escaping a "no" is exactly
 * what the card exists to prevent.
 *
 * Every action runs through the guest's own webContents: CDP when a debugger can
 * attach, plain executeJavaScript when it cannot (DevTools already attached).
 * Nothing here raises or focuses the window. Text and keys are dispatched inside
 * the page rather than through CDP Input.insertText: the guest usually does not
 * own the keyboard focus while the user types in CoCode, and an insertText call
 * would land in the user's composer instead of the page.
 *
 * Each conversation can own several tabs. The panel reports every URL tab's
 * guest id after create / navigate, so the agent can switch to a page the user
 * opened by hand and drive it in the same background viewport.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { CONFIG_DIR } = require('./paths.cjs');
const { GuestViewports, metricsFor } = require('./guest-viewport.cjs');

const SERVER_NAME = 'cocode_browser';
const AGENT_VIEW = { width: 1280, height: 800 };
// A snapshot is a map for the model, not a transcript of the page: 120 rows are
// enough for the first screen and keep a single call near 2–4k tokens.
const MAX_ELEMENTS = 120;
const MAX_TEXT = 2500;
const MAX_BATCH = 20;
const OPEN_TIMEOUT = 30000;
const ASK_TIMEOUT = 5 * 60 * 1000;
const ACTION_TIMEOUT = 45000;
const LOAD_TIMEOUT = 20000;
const MAX_TABS_PER_THREAD = 12;
const MAX_TABS_TOTAL = 30;
const MAX_MESSAGE = 8 * 1024 * 1024;
const SETTLE_TIMEOUT = 1200;
const SETTLE_QUIET = 120;
const SETTLE_MIN = 60;
const SETTLE_INTERVAL = 40;
const EXPECT_TEXT_TIMEOUT = 1500;
// Chromium answers an Input event only after the page handled it. A background
// page can hold the answer to a mouse move back indefinitely, so it is never a
// reason to withhold the press that follows.
const MOVE_ACK_TIMEOUT = 250;
const PRESS_ACK_TIMEOUT = 2000;
const UNCROP_TIMEOUT = 1500;
const SCREENSHOT_MAX_DIMENSION = 1280;
const SCREENSHOT_MIN_DIMENSION = 256;
const SCREENSHOT_CEIL_DIMENSION = 2560;
const SCREENSHOT_DEFAULT_QUALITY = 72;
const SCREENSHOT_MIN_QUALITY = 30;
const SCREENSHOT_MAX_QUALITY = 90;
const APPROVE = '允许（本会话）';
const ALWAYS = '始终允许';
const SYSTEM = '改用系统浏览器';
const DENY = '拒绝';
const STORE_FILE = path.join(CONFIG_DIR, 'browser-agent.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function timeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
  ]).finally(() => clearTimeout(timer));
}

/** A user-typed address → an absolute http(s) URL, or a clear error. */
function normalizeUrl(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) throw new Error('网址不能为空');
  // Only an explicit "scheme://" is a complete URL; otherwise "localhost:3000"
  // and "example.com:8080" must stay host:port addresses rather than being
  // parsed as URL schemes.
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
  if (!hasScheme && /^[a-z][a-z\d+.-]*:(?!\d+(?:[/?#]|$))/i.test(value)) {
    throw new Error('只能在内置浏览器里打开 http/https 网页');
  }
  const withScheme = hasScheme ? value : `https://${value}`;
  let url;
  try { url = new URL(withScheme); } catch (_) { throw new Error(`不是有效的网址：${value}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只能在内置浏览器里打开 http/https 网页');
  if (url.username || url.password) throw new Error('网址里不能带用户名或密码');
  return url.href;
}

function hostOf(url) {
  try { return new URL(url).host; } catch (_) { return String(url || ''); }
}

function clip(value, n) {
  const text = String(value == null ? '' : value);
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

/**
 * Real pixel size of a JPEG buffer from its SOF header. NativeImage.getSize()
 * is in DIPs; on a Retina screen the encoded image can be twice that, and the
 * screenshot caption must give the agent a scale that matches the bytes it
 * actually sees.
 */
function jpegDimensions(buffer) {
  try {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xFF) { i += 1; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xFF) { i += 1; continue; }
      if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
      const len = bytes.readUInt16BE(i + 2);
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
      }
      if (len < 2) break;
      i += 2 + len;
    }
  } catch (_) {}
  return null;
}

function clampNumber(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function filterElements(elements, query) {
  const needle = String(query == null ? '' : query).trim().toLowerCase();
  const list = Array.isArray(elements) ? elements : [];
  if (!needle) return list;
  return list.filter((el) => el && [el.name, el.role, el.placeholder, el.href, el.type]
    .some((value) => value != null && String(value).toLowerCase().includes(needle)));
}

// ---- page scripts ---------------------------------------------------------------

// The model reads this map; the page keeps it. Refs are assigned once and kept
// on the element, so a small DOM update does not invalidate the whole snapshot
// and the model can keep clicking the same buttons across calls.
const snapshotScript = (maxElements, maxText) => `(() => {
  const MAX = ${Math.min(300, Math.max(1, Math.floor(Number(maxElements) || MAX_ELEMENTS)))};
  const TEXT = ${Math.min(12000, Math.max(0, Math.floor(Number(maxText == null ? MAX_TEXT : maxText))))};
  if (!window.__cocodeRefSeq) {
    let high = 0;
    for (const el of document.querySelectorAll('[data-cocode-ref]')) {
      high = Math.max(high, Number(el.getAttribute('data-cocode-ref')) || 0);
    }
    window.__cocodeRefSeq = high;
  }
  const clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none') return false;
    if (Number(s.opacity) === 0) return false;
    return true;
  };
  const roleOf = (el) => {
    const role = el.getAttribute('role');
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'submit' || t === 'button') return 'button';
      return ['checkbox', 'radio', 'range', 'file', 'color', 'date', 'time', 'number'].includes(t) ? t : 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag;
  };
  const nameOf = (el) => {
    const aria = clean(el.getAttribute('aria-label')).slice(0, 100);
    if (aria) return aria;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const labels = el.labels && el.labels.length
        ? clean([...el.labels].map((node) => node.innerText || node.textContent || '').join(' '))
        : '';
      if (labels) return labels.slice(0, 100);
      const labelledBy = clean(String(el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean).map((id) => {
        const node = document.getElementById(id);
        return node ? (node.innerText || node.textContent || '') : '';
      }).join(' '));
      if (labelledBy) return labelledBy.slice(0, 100);
      const placeholder = clean(el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || '').slice(0, 100);
      if (placeholder) return placeholder;
      return clean(el.getAttribute('title') || el.getAttribute('name') || '').slice(0, 100);
    }
    const text = clean(el.innerText || el.textContent || '');
    return (text || clean(el.getAttribute('title') || '')).slice(0, 100);
  };
  const selector = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[role="switch"],[role="option"],[contenteditable="true"],[onclick]';
  // Open shadow roots are part of the page too: Google Cloud Console and many
  // component libraries put their real <input> inside one. Query each root and
  // remember the element in a map, because document.querySelector cannot see it.
  if (!window.__cocodeRefs) window.__cocodeRefs = new Map();
  for (const [key, node] of [...window.__cocodeRefs]) {
    if (!node || !node.isConnected) window.__cocodeRefs.delete(key);
  }
  const roots = [document];
  const shadowSeen = new Set();
  const walkShadow = (root, depth) => {
    if (depth > 6) return;
    let nodes;
    try { nodes = root.querySelectorAll('*'); } catch (_) { return; }
    let count = 0;
    for (const node of nodes) {
      if (++count > 4000) break;
      if (node.shadowRoot && !shadowSeen.has(node.shadowRoot)) {
        shadowSeen.add(node.shadowRoot);
        roots.push(node.shadowRoot);
        walkShadow(node.shadowRoot, depth + 1);
      }
    }
  };
  walkShadow(document, 0);
  const all = [];
  for (const root of roots) {
    try { all.push(...root.querySelectorAll(selector)); } catch (_) {}
  }
  const elements = [];
  const inView = [];
  const rest = [];
  for (const el of all) {
    if (!visible(el) || el.disabled || el.getAttribute('aria-hidden') === 'true') continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && type === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) inView.push(el);
    else rest.push(el);
  }
  const take = (list) => {
    for (const el of list) {
      if (elements.length >= MAX) return;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      let ref = Number(el.getAttribute('data-cocode-ref')) || 0;
      if (!ref) { ref = ++window.__cocodeRefSeq; el.setAttribute('data-cocode-ref', String(ref)); }
      window.__cocodeRefs.set(String(ref), el);
      const item = {
        ref,
        role: roleOf(el),
        name: nameOf(el),
        tag,
        ...(type ? { type } : {}),
        ...(el.getAttribute('placeholder') ? { placeholder: clean(el.getAttribute('placeholder')).slice(0, 60) } : {}),
        ...(tag === 'a' && el.getAttribute('href') ? { href: el.href.slice(0, 160) } : {}),
        ...(['checkbox', 'radio'].includes(type) ? { checked: Boolean(el.checked) } : {}),
        ...(tag === 'select' ? { options: [...el.options].slice(0, 12).map((o) => ({ label: clean(o.label || o.textContent).slice(0, 40), value: String(o.value).slice(0, 60), selected: o.selected })) } : {})
      };
      elements.push(item);
    }
  };
  take(inView);
  take(rest);
  let text = '';
  if (TEXT) {
    const main = document.querySelector('main, [role="main"], article') || document.body;
    try { text = main ? main.innerText : ''; } catch (_) { text = document.body ? document.body.innerText : ''; }
    text = String(text || '').replace(/\\r/g, '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, TEXT);
  }
  return { title: document.title, url: location.href, text, elements, total: all.length };
})()`;

const SNAPSHOT_JS = snapshotScript(MAX_ELEMENTS, MAX_TEXT);

// MutationObserver-based settle: bump a page counter on every DOM change, then
// wait until the counter, URL and readyState stay quiet for a short window.
const SETTLE_INSTALL_JS = `(() => {
  try {
    if (window.__cocodeSettleObserver) return true;
    if (typeof MutationObserver === 'undefined' || !document.documentElement) return false;
    const observer = new MutationObserver(() => {
      window.__cocodeMutationSeq = (window.__cocodeMutationSeq || 0) + 1;
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    window.__cocodeSettleObserver = observer;
    if (typeof window.__cocodeMutationSeq !== 'number') window.__cocodeMutationSeq = 0;
    return true;
  } catch (_) {
    return false;
  }
})()`;

const SETTLE_STATE_JS = `(() => {
  try {
    return {
      seq: Number(window.__cocodeMutationSeq) || 0,
      href: String(location.href || ''),
      ready: String(document.readyState || '')
    };
  } catch (_) {
    return null;
  }
})()`;

// Shadow-root elements are not reachable from document.querySelector; the
// snapshot map is the authoritative ref -> element lookup for both worlds.
const findEl = (ref) => `((window.__cocodeRefs && window.__cocodeRefs.get(${JSON.stringify(String(ref))})) || document.querySelector('[data-cocode-ref="${ref}"]'))`;

/**
 * Where to press on an element. Scrolls only when it has to (scrolling closes
 * menus on many sites), waits for the element to stop moving, and picks a point
 * that really hits it: the centre of a wrapped link's box is often blank, and a
 * cookie banner may lie over a button. `arm` records whether the press that
 * follows reaches the page, for CLICK_STATE_JS.
 */
const ELEMENT_JS = (ref, arm = false) => `(async () => {
  const el = ${findEl(ref)};
  if (!el || !el.isConnected) return null;
  const view = () => {
    const v = window.visualViewport;
    return { w: v ? v.width : document.documentElement.clientWidth, h: v ? v.height : document.documentElement.clientHeight };
  };
  const frame = () => new Promise((resolve) => { requestAnimationFrame(resolve); setTimeout(resolve, 60); });
  const settle = async () => {
    let last = el.getBoundingClientRect();
    for (let i = 0, calm = 0; i < 16 && calm < 2; i++) {
      await frame();
      const now = el.getBoundingClientRect();
      const still = Math.abs(now.left - last.left) < 1 && Math.abs(now.top - last.top) < 1 &&
        Math.abs(now.width - last.width) < 1 && Math.abs(now.height - last.height) < 1;
      calm = still ? calm + 1 : 0;
      last = now;
    }
    return last;
  };
  const deepHit = (x, y) => {
    let node = document.elementFromPoint(x, y);
    while (node && node.shadowRoot) {
      const inner = node.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === node) break;
      node = inner;
    }
    return node;
  };
  const up = (node) => node.parentNode || node.host || null;
  const inside = (node, root) => { for (let n = node; n; n = up(n)) if (n === root) return true; return false; };
  // 2: the element itself, 1: its label or a wrapper that receives its clicks.
  const grade = (node) => {
    if (!node) return 0;
    if (inside(node, el)) return 2;
    const label = node.closest && node.closest('label');
    if (label && (label.control === el || label.contains(el))) return 1;
    return inside(el, node) && node !== document.body && node !== document.documentElement ? 1 : 0;
  };
  const pick = () => {
    const { w, h } = view();
    const boxes = [...el.getClientRects()].map((b) => ({
      left: Math.max(0, b.left), top: Math.max(0, b.top), right: Math.min(w, b.right), bottom: Math.min(h, b.bottom)
    })).filter((b) => b.right - b.left >= 1 && b.bottom - b.top >= 1)
      .sort((p, q) => (q.right - q.left) * (q.bottom - q.top) - (p.right - p.left) * (p.bottom - p.top)).slice(0, 3);
    let best = null;
    for (const b of boxes) {
      for (const [fx, fy] of [[.5, .5], [.25, .5], [.75, .5], [.5, .25], [.5, .75], [.1, .2], [.9, .8]]) {
        const x = b.left + (b.right - b.left) * fx;
        const y = b.top + (b.bottom - b.top) * fy;
        const node = deepHit(x, y);
        const g = grade(node);
        if (g === 2) return { x, y, grade: g };
        if (!best || g > best.grade) best = { x, y, grade: g, node };
      }
    }
    return best;
  };
  let r = await settle();
  if (r.width < 1 || r.height < 1) return null;
  let point = pick();
  if (!point || !point.grade) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    r = await settle();
    if (r.width < 1 || r.height < 1) return null;
    point = pick();
  }
  const brief = (node) => {
    const text = String(node.getAttribute && node.getAttribute('aria-label') || node.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    return node.tagName.toLowerCase() + (node.id ? '#' + node.id : '') + (text ? ' "' + text + '"' : '');
  };
  const labelText = el.labels && el.labels.length
    ? [...el.labels].map((node) => node.innerText || node.textContent || '').join(' ').replace(/\\s+/g, ' ').trim()
    : '';
  const name = String(el.getAttribute('aria-label') || labelText || el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.innerText || '')
    .replace(/\\s+/g, ' ').trim().slice(0, 80);
  if (${Boolean(arm)}) {
    const probe = window.__cocodeClick = { hit: false };
    const seen = (event) => { if (event.isTrusted) probe.hit = true; };
    for (const type of ['pointerdown', 'mousedown', 'click']) {
      window.addEventListener(type, seen, { capture: true, once: true });
      setTimeout(() => window.removeEventListener(type, seen, true), 5000);
    }
  }
  return {
    x: point ? point.x : r.left + r.width / 2,
    y: point ? point.y : r.top + r.height / 2,
    width: r.width,
    height: r.height,
    tag: el.tagName.toLowerCase(),
    type: (el.getAttribute('type') || '').toLowerCase(),
    name,
    ...(point && point.grade ? {} : { covered: point && point.node ? brief(point.node) : '' })
  };
})()`;

// { hit: false } only when the armed document is still there and saw nothing. A
// navigation replaces the document, which is itself proof the press arrived.
const CLICK_STATE_JS = '(window.__cocodeClick ? { hit: window.__cocodeClick.hit } : null)';

const SET_VALUE_JS = (ref, value) => `(() => {
  const el = ${findEl(ref)};
  if (!el || !el.isConnected) return { ok: false, error: '元素不存在或已失效，请重新调用 browser_snapshot' };
  const tag = el.tagName.toLowerCase();
  if (tag === 'select') {
    const opt = [...el.options].find((o) => o.value === ${JSON.stringify(value)} || o.label === ${JSON.stringify(value)});
    if (!opt) return { ok: false, error: 'select 中没有这个选项' };
    el.value = opt.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: el.value };
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (el.isContentEditable) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    let inserted = false;
    try { inserted = document.execCommand('insertText', false, ${JSON.stringify(value)}); } catch (_) {}
    if (!inserted) el.textContent = ${JSON.stringify(value)};
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(value)} }));
    const text = String(el.innerText || el.textContent || '');
    return { ok: true, value: text, matched: text.includes(${JSON.stringify(value)}) };
  }
  const inputType = (el.getAttribute('type') || 'text').toLowerCase();
  if (tag === 'input' && ['file', 'checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'date', 'time'].includes(inputType)) {
    return { ok: false, error: '这个输入框不能直接输入文本' };
  }
  el.focus();
  try { el.select(); } catch (_) {}
  // execCommand fires beforeinput/input exactly like a real keystroke, which is
  // what controlled React/Vue inputs listen to. The native setter is the
  // fallback for pages that block it.
  let inserted = false;
  try { inserted = document.execCommand('insertText', false, ${JSON.stringify(value)}); } catch (_) {}
  if (!inserted || String(el.value) !== ${JSON.stringify(value)}) {
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter) setter.call(el, ${JSON.stringify(value)});
    else el.value = ${JSON.stringify(value)};
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, value: el.value, matched: String(el.value) === ${JSON.stringify(value)} };
})()`;

const PRESS_JS = (ref, key) => `(() => {
  const el = ${ref ? findEl(ref) : 'document.activeElement'};
  if (!el || !el.isConnected) return { ok: false, error: '元素不存在或已失效，请重新调用 browser_snapshot' };
  const pressed = ${JSON.stringify(key)};
  const code = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Space: 32, ' ': 32 }[pressed] || 0;
  const down = new KeyboardEvent('keydown', { key: pressed, code: pressed === ' ' ? 'Space' : pressed, keyCode: code, which: code, bubbles: true, cancelable: true });
  el.dispatchEvent(down);
  const up = new KeyboardEvent('keyup', { key: pressed, code: pressed === ' ' ? 'Space' : pressed, keyCode: code, which: code, bubbles: true });
  el.dispatchEvent(up);
  if (down.defaultPrevented) return { ok: true, submitted: false };
  const tag = el.tagName.toLowerCase();
  const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  const textInput = tag === 'textarea' || (tag === 'input' && !['file', 'checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'date', 'time'].includes(inputType));
  const setValue = (next, caret) => {
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, next);
    else el.value = next;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    try { el.setSelectionRange(caret, caret); } catch (_) {}
  };
  if (pressed === 'Tab') {
    const focusables = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])')]
      .filter((node) => !node.disabled && node.offsetParent !== null);
    const i = focusables.indexOf(el);
    const next = focusables[(i + 1) % focusables.length];
    if (next) next.focus();
    return { ok: true };
  }
  if (textInput) {
    const value = String(el.value == null ? '' : el.value);
    let start = el.selectionStart;
    let end = el.selectionEnd;
    const hasSelection = typeof start === 'number' && typeof end === 'number';
    if (pressed === 'Backspace' || pressed === 'Delete') {
      if (hasSelection) {
        const from = pressed === 'Backspace' && start === end ? Math.max(0, start - 1) : start;
        const to = pressed === 'Delete' && start === end ? Math.min(value.length, end + 1) : end;
        if (from !== to) setValue(value.slice(0, from) + value.slice(to), from);
      } else if (pressed === 'Backspace' && value.length) {
        setValue(value.slice(0, -1), value.length - 1);
      }
      return { ok: true, submitted: false };
    }
    if (hasSelection && (pressed === 'ArrowLeft' || pressed === 'ArrowRight' || pressed === 'Home' || pressed === 'End')) {
      let caret = start;
      if (pressed === 'ArrowLeft') caret = start !== end ? start : Math.max(0, start - 1);
      else if (pressed === 'ArrowRight') caret = start !== end ? end : Math.min(value.length, end + 1);
      else if (pressed === 'Home') caret = 0;
      else if (pressed === 'End') caret = value.length;
      try { el.setSelectionRange(caret, caret); } catch (_) {}
      return { ok: true, submitted: false };
    }
    if (pressed === 'Enter' && tag === 'textarea') {
      const from = hasSelection ? start : value.length;
      const to = hasSelection ? end : value.length;
      setValue(value.slice(0, from) + String.fromCharCode(10) + value.slice(to), from + 1);
      return { ok: true, submitted: false };
    }
  }
  if (tag === 'select' && (pressed === 'ArrowDown' || pressed === 'ArrowUp')) {
    const prev = el.selectedIndex;
    const next = pressed === 'ArrowDown' ? Math.min(el.options.length - 1, prev + 1) : Math.max(0, prev - 1);
    if (next !== prev) {
      el.selectedIndex = next;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { ok: true, submitted: false };
  }
  if (pressed === 'Enter') {
    if (el.isContentEditable) {
      try { document.execCommand('insertParagraph'); } catch (_) {}
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertParagraph' }));
      return { ok: true, submitted: false };
    }
    if (tag === 'button' || tag === 'a') {
      if (typeof el.click === 'function') el.click();
      return { ok: true, submitted: false };
    }
    if (tag === 'input') {
      const form = el.form || (el.closest && el.closest('form'));
      if (form && typeof form.requestSubmit === 'function') {
        try { form.requestSubmit(); return { ok: true, submitted: true }; } catch (_) {}
      }
    }
    return { ok: true, submitted: false };
  }
  if ((pressed === 'Space' || pressed === ' ') && (tag === 'button' || inputType === 'checkbox' || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'checkbox')) {
    if (typeof el.click === 'function') el.click();
    return { ok: true, submitted: false };
  }
  return { ok: true, submitted: false };
})()`;

const SCROLL_JS = (amount, ref) => `(() => {
  const delta = ${Number(amount) || 0};
  const ref = ${ref ? JSON.stringify(String(ref)) : 'null'};
  const isDoc = (node) => node === document.scrollingElement || node === document.documentElement || node === document.body;
  const canScroll = (node) => {
    if (!node || node.nodeType !== 1 || isDoc(node)) return false;
    const style = getComputedStyle(node);
    if (!/(auto|scroll|overlay)/.test(style.overflowY)) return false;
    return node.scrollHeight > node.clientHeight + 1;
  };
  let target = null;
  if (ref) {
    const el = ${ref ? findEl(ref) : 'null'};
    if (!el || !el.isConnected) return { ok: false, error: '元素不存在或已失效，请重新调用 browser_snapshot' };
    let node = el;
    while (node && !isDoc(node)) {
      if (canScroll(node)) { target = node; break; }
      node = node.parentElement;
    }
  }
  if (!target) target = document.scrollingElement || document.documentElement;
  const docScroll = isDoc(target);
  const readTop = () => docScroll ? (window.scrollY || document.documentElement.scrollTop || 0) : target.scrollTop;
  const before = readTop();
  if (docScroll) window.scrollBy(0, delta);
  else target.scrollTop += delta;
  const after = readTop();
  return {
    ok: true,
    before,
    after,
    moved: after - before,
    scrollY: after,
    height: docScroll ? Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) : target.scrollHeight,
    viewport: docScroll ? window.innerHeight : target.clientHeight
  };
})()`;

// ---- tools ----------------------------------------------------------------------

const ACTION_ENUM = ['click', 'type', 'press', 'scroll', 'hover', 'select', 'check', 'wait'];
const ACTION_ITEM = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ACTION_ENUM, description: '动作类型' },
    ref: { type: 'number', description: 'browser_snapshot 返回的元素编号；scroll 时可用 ref 指定滚动该元素所在的滚动容器' },
    x: { type: 'number', description: 'click 的视口横坐标（CSS 像素）；没有 ref 的目标（图形验证码等）可用 x/y 点击' },
    y: { type: 'number', description: 'click 的视口纵坐标（CSS 像素）；与 browser_screenshot 返回的换算比例对应' },
    text: { type: 'string', description: 'type 输入的文本；select 的选项；wait 等待出现的页面文本' },
    key: { type: 'string', description: 'press 的按键名，如 Enter/Tab/Escape/Backspace/ArrowDown/Space' },
    amount: { type: 'number', description: 'scroll 像素；wait 的超时毫秒（默认 5000）' },
    expect_text: { type: 'string', description: '该步动作后等待页面出现这段文本；超时（默认 1500ms）则报错并停止' },
    expect_timeout: { type: 'number', description: 'expect_text 的超时毫秒（默认 1500，最多 15000）' }
  },
  required: ['action']
};

function toolDefs() {
  return [
    {
      name: 'browser_open',
      description: '在内置浏览器打开网页（右侧栏后台运行，不抢焦点），只用于需要主动操作网页的场景：点击、填表、登录、播放、多步流程。只读取、抓取、整理、总结正文不要用它，先用 webfetch 取正文。返回标题、URL、可交互元素和页面文本。首次使用内置浏览器会请用户确认一次；允许后本会话的所有内置浏览器操作直接放行，不再逐站或逐工具确认。拒绝时按卡片选项处理，不要擅自改用其他浏览器或屏幕操控。',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '网址（http/https，可只写域名）；只传 tab_id 访问已有标签页时可省略' },
          new_tab: { type: 'boolean', description: '在新标签页打开；默认复用本会话的 AI 标签页' },
          tab_id: { type: 'string', description: '在这个已有标签页里打开（browser_tabs 返回的 id）；只传 tab_id 时读取当前页面（未授权时先请求本次会话的浏览器授权）' }
        }
      }
    },
    {
      name: 'browser_snapshot',
      description: '读取标签页：标题、URL、可交互元素（ref 会复用）和页面文本。可用 query 只返回名称/角色/占位符/链接/类型匹配的可交互元素；用 since:"latest" 只返回与上一次同 URL 快照相比新增或变化的元素和文本（省 token）。需要完整页面或 ref 失效时省略 since 调用；用 tab_id 读后台标签页。未获浏览器授权的会话读取用户打开的标签页时会先请求授权一次；允许后本会话完全放行。',
      inputSchema: {
        type: 'object',
        properties: {
          tab_id: { type: 'string', description: '标签页 id；不传则用当前标签页' },
          query: { type: 'string', description: '只返回名称/角色/占位符/链接/类型包含该文本（不区分大小写）的可交互元素；页面文本仍按 text/max_text 处理' },
          since: { type: 'string', enum: ['latest'], description: '增量模式：只返回与上一次同 URL 快照相比新增或变化的元素和文本；没有上一次快照或 URL 变化时返回完整快照' },
          max_elements: { type: 'number', description: '最多返回多少个可交互元素（默认 120，最多 300）' },
          text: { type: 'boolean', description: '是否返回页面文本（默认 true）' },
          max_text: { type: 'number', description: '文本最多多少字（默认 2500，最多 12000）' }
        }
      }
    },
    {
      name: 'browser_act',
      description: '操作标签页。先用 browser_snapshot 拿 ref。可一次传 actions 批量执行（点击→输入→回车等，最多 20 个；每步可加 expect_text 等文本出现），动作后返回页面变化摘要，通常不必再 snapshot。没有 ref 的目标（图形验证码、画布等）用 click 的 x/y 视口坐标（CSS 像素，换算见 browser_screenshot）。scroll 可传 ref 指定滚动容器；本会话已获浏览器授权后，跳到新网站不再单独请求授权。涉及密码、验证码、支付或提交订单时先征得用户明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          tab_id: { type: 'string', description: '标签页 id；不传则用当前标签页' },
          action: { type: 'string', enum: ACTION_ENUM, description: '单个动作；批量时改用 actions' },
          ref: { type: 'number', description: 'browser_snapshot 返回的元素编号；scroll 时可用 ref 指定滚动该元素所在的滚动容器' },
          x: { type: 'number', description: 'click 的视口横坐标（CSS 像素）；没有 ref 的目标（图形验证码等）可用 x/y 点击' },
          y: { type: 'number', description: 'click 的视口纵坐标（CSS 像素）；与 browser_screenshot 返回的换算比例对应' },
          text: { type: 'string', description: 'type 输入的文本；select 的选项；wait 等待出现的文本' },
          key: { type: 'string', description: 'press 的按键名，如 Enter/Tab/Escape/Backspace/ArrowLeft/ArrowDown/Space' },
          amount: { type: 'number', description: 'scroll 像素（默认 600）；wait 的超时毫秒（默认 5000）' },
          expect_text: { type: 'string', description: '动作后等待页面出现这段文本；超时（默认 1500ms）则报错' },
          expect_timeout: { type: 'number', description: 'expect_text 的超时毫秒（默认 1500，最多 15000）' },
          actions: { type: 'array', description: '按顺序执行的批量动作，最多 20 个', items: ACTION_ITEM }
        }
      }
    },
    {
      name: 'browser_tabs',
      description: '管理本会话的侧栏标签页：list 列出本对话的全部标签页（AI 和用户打开的都能看到，标签页按对话隔离）、switch 切换、new 新建、close 关闭 AI 打开的标签页。未获浏览器授权的会话读取或操作用户打开的标签页前会请求授权一次；允许后本会话内完全放行。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'switch', 'new', 'close'], description: '要执行的操作' },
          tab_id: { type: 'string', description: 'switch/close 的标签页 id' },
          url: { type: 'string', description: 'new 要打开的网址；不传则新建空白标签页' }
        },
        required: ['action']
      }
    },
    {
      name: 'browser_screenshot',
      description: '截取标签页视口（JPEG）。只在需要核对布局、图片或视觉结果时用；文字信息用 browser_snapshot 更省 token。可传 max_dimension 缩小尺寸、quality 调整画质以省 token。返回的文字带有视口和截图的像素尺寸，用来把图中坐标换算成 browser_act click 的 x/y。',
      inputSchema: {
        type: 'object',
        properties: {
          tab_id: { type: 'string', description: '标签页 id；不传则用当前标签页' },
          max_dimension: { type: 'number', description: '截图最长边像素（256–2560，默认 1280）；只等比缩小，不放大' },
          quality: { type: 'number', description: 'JPEG 质量（30–90，默认 72）' }
        }
      }
    }
  ];
}

// ---- the agent ------------------------------------------------------------------

class BrowserAgent {
  /**
   * @param {object} deps
   * @param {(channel: string, payload: any) => void} deps.send  main window IPC
   * @param {(id: string, method: string, params: object) => void} deps.serverRequest  show a card
   * @param {(method: string, params: object) => void} deps.notify
   * @param {() => object} deps.settings
   * @param {(s: string) => string} [deps.t]
   * @param {object} deps.webContents  electron.webContents
   */
  constructor(deps) {
    this.deps = deps;
    this.t = deps.t || ((s) => s);
    this.webContents = deps.webContents;
    // Several tabs per conversation, because the panel is a browser: the user
    // may have three pages open and the agent must be able to switch between
    // them instead of owning a single hidden page.
    this.tabs = new Map(); // threadId -> Map<tabId, { tabId, guestId, url, title, agent }>
    this.activeTabs = new Map(); // threadId -> tabId the agent is driving
    this.opening = new Map(); // requestId -> { resolve, reject, timer, threadId }
    this.pendingCalls = []; // { tool, threadId, at }
    this.questions = new Map(); // requestId -> { threadId, resolve, timer }
    this.allowedThreads = new Set(); // conversations that allowed the in-app browser in full
    this.alwaysAllow = false; // persisted: every future conversation is allowed in full
    this.alwaysHosts = new Set(); // legacy per-site grants kept when upgrading
    this.pendingAccess = new Map(); // threadId -> Promise of the one in-flight approval card
    this.busy = new Map(); // threadId -> number of in-flight AI calls (focus guard)
    this.usedThreads = new Map(); // turn tokens invalidate pending clicks on completion
    this.guestBindings = new WeakMap();
    this.guestInputUntil = 0;
    this.viewports = new GuestViewports();
    this.pressing = new Map(); // guestId -> in-flight agent presses, to tell them from the user's
    this.lastSnapshots = new Map(); // `${threadId}:${tabId}` -> { url, title, elements, text, sigs }
    this.activeThreadId = '';
    this.seq = 0;
    this.server = null;
    this.clients = new Set();
    this.token = crypto.randomBytes(24).toString('hex');
    this.socketPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\cocode-browser-agent-${process.pid}`
      : path.join(CONFIG_DIR, 'run', `browser-agent-${process.pid}.sock`);
    this.loadGrants();
  }

  // ---- persistent grants ------------------------------------------------------

  loadGrants() {
    try {
      const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      const hosts = Array.isArray(data.alwaysHosts)
        ? data.alwaysHosts.filter((h) => typeof h === 'string' && h) : [];
      // Older versions remembered "always allow" per site. That consent now
      // means the browser itself is allowed in full, so do not ask again.
      this.alwaysAllow = data.alwaysAllow === true || hosts.length > 0;
      if (this.alwaysAllow && hosts.length) {
        this.alwaysHosts.clear();
        this.saveGrants();
      } else {
        this.alwaysHosts = new Set(hosts);
      }
    } catch (_) {}
  }

  saveGrants() {
    try {
      fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
      fs.writeFileSync(STORE_FILE, `${JSON.stringify({ alwaysAllow: this.alwaysAllow, alwaysHosts: [...this.alwaysHosts].sort() }, null, 2)}\n`);
    } catch (err) {
      console.error('[browser-agent] could not save grants:', err.message);
    }
  }

  // ---- MCP / socket ----------------------------------------------------------

  mcpServer(settings) {
    const conf = (settings && settings.browserAgent) || {};
    if (conf.enabled === false) return null;
    return {
      name: SERVER_NAME,
      title: '内置浏览器',
      enabled: true,
      transport: 'stdio',
      command: process.execPath,
      args: [path.join(__dirname, 'mcp', 'browser-agent-mcp.cjs')],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        COCODE_BROWSER_AGENT: this.socketPath,
        COCODE_BROWSER_AGENT_TOKEN: this.token
      },
      toolTimeoutSec: Math.ceil(ASK_TIMEOUT / 1000) + 60
    };
  }

  listen() {
    if (this.server) return Promise.resolve();
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
      try { fs.rmSync(this.socketPath, { force: true }); } catch (_) {}
    }
    this.server = net.createServer((sock) => this.accept(sock));
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => {
        if (process.platform !== 'win32') { try { fs.chmodSync(this.socketPath, 0o600); } catch (_) {} }
        resolve();
      });
    });
  }

  close() {
    this.usedThreads.clear();
    for (const sock of this.clients) sock.destroy();
    if (this.server) this.server.close();
    for (const q of this.questions.values()) {
      clearTimeout(q.timer);
      q.resolve(false);
    }
    this.questions.clear();
    for (const op of this.opening.values()) {
      clearTimeout(op.timer);
      op.reject(new Error('CoCode 已退出'));
    }
    this.opening.clear();
    if (process.platform !== 'win32') { try { fs.rmSync(this.socketPath, { force: true }); } catch (_) {} }
  }

  accept(sock) {
    let buf = '';
    let authed = false;
    sock.setEncoding('utf-8');
    sock.on('error', () => {});
    sock.on('close', () => this.clients.delete(sock));
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > MAX_MESSAGE) { sock.destroy(); return; }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch (_) { continue; }
        if (!authed) {
          if (msg.op !== 'hello' || typeof msg.token !== 'string' || msg.token.length !== this.token.length ||
              !crypto.timingSafeEqual(Buffer.from(msg.token), Buffer.from(this.token))) {
            sock.destroy();
            return;
          }
          authed = true;
          this.clients.add(sock);
          this.push(sock, { id: msg.id, ok: true });
          continue;
        }
        this.answer(msg).then(
          (value) => this.push(sock, { id: msg.id, ok: true, value }),
          (err) => this.push(sock, { id: msg.id, ok: false, error: err.message })
        );
      }
    });
  }

  push(sock, msg) {
    if (!sock.destroyed) sock.write(`${JSON.stringify(msg)}\n`);
  }

  async answer(msg) {
    if (msg.op === 'list') return toolDefs();
    if (msg.op === 'call') return this.callTool(String(msg.name || ''), msg.arguments || {});
    throw new Error(`unknown op ${msg.op}`);
  }

  // ---- engine events: which conversation called the tool ----------------------

  notification(method, params) {
    if (!params) return;
    if (method === 'turn/completed' && this.usedThreads.delete(params.threadId)) {
      this.deps.send('browser:agent-busy', { threadId: params.threadId, busy: false, release: true });
      return;
    }
    if (method !== 'item/started') return;
    const item = params.item || {};
    if (item.type !== 'mcpToolCall') return;
    const server = String(item.server || '').replace(/_/g, '-').toLowerCase();
    if (server !== SERVER_NAME.replace(/_/g, '-') && server !== 'cocode-browser') return;
    const now = Date.now();
    this.pendingCalls = this.pendingCalls.filter((p) => now - p.at < 120000);
    this.pendingCalls.push({ tool: String(item.tool || '').replace(/^.*__/, ''), threadId: params.threadId || '', at: now });
  }

  setActiveThread(id) {
    this.activeThreadId = typeof id === 'string' ? id : '';
  }

  async callerOf(tool) {
    // The engine's item/started can arrive a moment after the MCP call itself
    // (plugin tools wait the same way). Give it a few short rounds, then fall
    // back to the conversation the user is looking at.
    const matches = (p) => p.tool === tool || p.tool.endsWith(`__${tool}`) || p.tool.endsWith(`.${tool}`);
    for (let i = 0; i < 6; i++) {
      const candidates = this.pendingCalls.filter(matches);
      if (candidates.length) {
        let pick = null;
        if (this.activeThreadId) {
          const active = candidates.filter((p) => p.threadId === this.activeThreadId);
          if (active.length === 1) pick = active[0];
        }
        if (!pick) pick = candidates[0];
        const idx = this.pendingCalls.indexOf(pick);
        if (idx >= 0) this.pendingCalls.splice(idx, 1);
        if (pick.threadId) return pick.threadId;
        continue;
      }
      await sleep(50);
    }
    return this.activeThreadId || '';
  }

  // ---- IPC from the window ----------------------------------------------------

  upsertTab(threadId, rec) {
    let map = this.tabs.get(threadId);
    if (!map) { map = new Map(); this.tabs.set(threadId, map); }
    const tabId = String(rec.tabId || '');
    if (!tabId) return null;
    const old = map.get(tabId) || {};
    const next = { ...old, ...rec, tabId };
    map.set(tabId, next);
    return next;
  }

  onReady(payload) {
    const p = payload || {};
    const op = this.opening.get(String(p.requestId || ''));
    if (!op) return false;
    if (p.threadId && p.threadId !== op.threadId) return false;
    const guestId = Number(p.guestId);
    if (!Number.isFinite(guestId) || guestId <= 0) {
      clearTimeout(op.timer);
      this.opening.delete(String(p.requestId));
      op.reject(new Error('内置浏览器没有返回有效的页面'));
      return false;
    }
    clearTimeout(op.timer);
    this.opening.delete(String(p.requestId));
    const rec = this.upsertTab(op.threadId, {
      tabId: String(p.tabId || `tab_${guestId}`), guestId, url: String(p.url || op.url), title: String(p.title || ''), agent: true
    });
    if (!rec) return false;
    this.bindGuestFocus(op.threadId, guestId);
    this.activeTabs.set(op.threadId, rec.tabId);
    op.resolve(rec);
    return true;
  }

  /**
   * The panel reports every URL tab after create / navigate / title change.
   * This is how the agent learns about tabs the user opened by hand, and how
   * each one's guest id was obtained without the user doing anything.
   */
  onTabs(payload) {
    const p = payload || {};
    const threadId = String(p.threadId || '');
    if (!threadId) return false;
    const list = Array.isArray(p.tabs) ? p.tabs : [];
    let map = this.tabs.get(threadId);
    if (!map && !list.length) return true;
    if (!map) { map = new Map(); this.tabs.set(threadId, map); }
    const seen = new Set();
    for (const item of list) {
      const tabId = String(item.tabId || '');
      if (!tabId) continue;
      seen.add(tabId);
      const old = map.get(tabId) || {};
      const guestId = Number(item.guestId);
      const validGuestId = Number.isFinite(guestId) && guestId > 0 ? guestId : 0;
      if (old.guestId && old.guestId !== validGuestId) this.lastSnapshots.delete(this.tabKey(threadId, tabId));
      map.set(tabId, {
        ...old,
        tabId,
        guestId: validGuestId,
        url: String(item.url || old.url || ''),
        title: String(item.title || old.title || ''),
        agent: Boolean(item.agent || old.agent)
      });
      if (validGuestId && old.guestId !== validGuestId) this.bindGuestFocus(threadId, validGuestId);
    }
    for (const tabId of [...map.keys()]) {
      if (seen.has(tabId)) continue;
      map.delete(tabId);
      this.lastSnapshots.delete(`${threadId}:${tabId}`);
    }
    if (!map.size) this.tabs.delete(threadId);
    // activeTabId is the tab the *user* is looking at. The agent's working tab
    // is chosen by its own open/switch calls and must survive the user clicking
    // around the strip: otherwise the next snapshot or screenshot silently
    // reads whatever page the user switched to. Only seed it (or recover when
    // it was closed) from the panel.
    if (!this.activeTabs.get(threadId) || !map.has(this.activeTabs.get(threadId))) {
      const active = String(p.activeTabId || '');
      const next = active && map.has(active) ? active : [...map.keys()][0];
      if (next) this.activeTabs.set(threadId, next);
      else this.activeTabs.delete(threadId);
    }
    return true;
  }

  onState(payload) {
    const p = payload || {};
    const threadId = String(p.threadId || '');
    const map = this.tabs.get(threadId);
    if (!map) return false;
    const tabId = String(p.tabId || this.activeTabs.get(threadId) || '');
    const rec = map.get(tabId);
    if (!rec) return false;
    if (p.url) rec.url = String(p.url);
    if (p.title) rec.title = String(p.title);
    return true;
  }

  /**
   * The panel reports the frame a page is shown in and the CSS viewport it wants
   * (see guest-viewport.cjs). AI tabs keep a 1280×800 desktop layout.
   */
  async onViewport(payload) {
    const p = payload || {};
    const guest = this.webContents.fromId(Number(p.guestId) || 0);
    if (!guest || guest.isDestroyed()) return false;
    return this.viewports.apply(guest, p);
  }

  onClosed(payload) {
    const p = payload || {};
    const threadId = String(p.threadId || '');
    const map = this.tabs.get(threadId);
    if (!map) return false;
    const tabId = String(p.tabId || '');
    if (tabId) {
      map.delete(tabId);
      this.lastSnapshots.delete(`${threadId}:${tabId}`);
      if (!map.size) this.tabs.delete(threadId);
      if (this.activeTabs.get(threadId) === tabId) {
        const first = [...map.keys()][0];
        if (first) this.activeTabs.set(threadId, first);
        else this.activeTabs.delete(threadId);
      }
    } else {
      for (const id of map.keys()) this.lastSnapshots.delete(this.tabKey(threadId, id));
      this.tabs.delete(threadId);
      this.activeTabs.delete(threadId);
    }
    return true;
  }

  // ---- approval ---------------------------------------------------------------

  askEnabled() {
    const conf = (this.deps.settings() || {}).browserAgent || {};
    return conf.ask !== false;
  }

  isAllowed(threadId) {
    return this.alwaysAllow || this.allowedThreads.has(threadId);
  }

  async ensureAllowed(threadId, url) {
    if (!this.askEnabled()) return true;
    if (this.isAllowed(threadId)) return true;
    const host = hostOf(url);
    if (this.alwaysHosts.has(host)) return true;
    const pending = this.pendingAccess.get(threadId);
    if (pending) return pending;
    const request = this.askBrowserAccess(threadId).finally(() => {
      if (this.pendingAccess.get(threadId) === request) this.pendingAccess.delete(threadId);
    });
    this.pendingAccess.set(threadId, request);
    return request;
  }

  async askBrowserAccess(threadId) {
    const id = `ba_${process.pid}_${++this.seq}`;
    const question = this.t('AI 想使用内置浏览器并替你操作网页。\n\n它会在右侧栏后台运行，不会抢走焦点；你随时可以打开右侧栏看它正在做什么。页面内容和截图会提供给模型。允许后，本会话不再对打开网页、跨站跳转、读取、点击或截图单独询问。允许吗？');
    const card = {
      threadId,
      turnId: null,
      itemId: id,
      questions: [{
        id: 'allow',
        header: this.t('内置浏览器'),
        question,
        options: [
          { label: this.t(APPROVE), description: this.t('本会话内，AI 可以完全使用内置浏览器，所有网站和操作不再逐一询问') },
          { label: this.t(ALWAYS), description: this.t('以后所有会话都允许 AI 使用内置浏览器，不再询问') },
          { label: this.t(SYSTEM), description: this.t('用系统浏览器打开，你能看到操作过程（需要屏幕操作权限）') },
          { label: this.t(DENY), description: this.t('不打开网页，也不再尝试其他浏览器') }
        ],
        isOther: false,
        isSecret: false
      }]
    };
    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.questions.delete(id);
        this.deps.notify('serverRequest/resolved', { threadId, requestId: id });
        resolve('');
      }, ASK_TIMEOUT);
      this.questions.set(id, { threadId, resolve, timer });
      try {
        this.deps.serverRequest(id, 'item/tool/requestUserInput', card);
      } catch (err) {
        clearTimeout(timer);
        this.questions.delete(id);
        resolve('');
      }
    });
    if (answer === SYSTEM) return SYSTEM;
    if (answer === DENY || !answer) return false;
    this.allowedThreads.add(threadId);
    if (answer === ALWAYS) {
      this.alwaysAllow = true;
      this.saveGrants();
    }
    return true;
  }

  owns(id) {
    return this.questions.has(String(id));
  }

  respond(id, result) {
    const q = this.questions.get(String(id));
    if (!q) return false;
    this.questions.delete(String(id));
    clearTimeout(q.timer);
    const answers = (result && result.answers) || {};
    const picked = ((answers.allow && answers.allow.answers) || []).map(String);
    const normalize = (v) => {
      if (v === APPROVE || v === this.t(APPROVE)) return APPROVE;
      if (v === ALWAYS || v === this.t(ALWAYS)) return ALWAYS;
      if (v === SYSTEM || v === this.t(SYSTEM)) return SYSTEM;
      if (v === DENY || v === this.t(DENY)) return DENY;
      return '';
    };
    q.resolve(picked.map(normalize).find(Boolean) || '');
    return true;
  }

  decline(id) {
    const q = this.questions.get(String(id));
    if (!q) return false;
    this.questions.delete(String(id));
    clearTimeout(q.timer);
    q.resolve(DENY);
    return true;
  }

  // ---- tabs -------------------------------------------------------------------

  tabFor(threadId, tabId) {
    const map = this.tabs.get(threadId);
    if (!map || !map.size) return null;
    const wanted = String(tabId || this.activeTabs.get(threadId) || '');
    let rec = wanted ? map.get(wanted) : null;
    if (!rec && !tabId) {
      rec = [...map.values()].find((t) => t.agent) || [...map.values()][0];
    }
    if (!rec) return null;
    const guestId = Number(rec.guestId);
    const guest = guestId > 0 ? this.webContents.fromId(guestId) : null;
    return { rec, guest: guest && !guest.isDestroyed() ? guest : null };
  }

  async activateTab(threadId, tabId) {
    const map = this.tabs.get(threadId);
    if (!map || !map.has(String(tabId))) throw new Error(this.t('没有这个标签页，请先用 browser_tabs list 查看'));
    this.activeTabs.set(threadId, String(tabId));
    // The renderer brings the tab on stage and rebuilds its guest if it was
    // tombstoned; browser:agent-tabs carries the new guest id back.
    this.deps.send('browser:agent-activate', { threadId, tabId: String(tabId) });
    return true;
  }

  // A direct tab_id operation can borrow a live user page without a preceding
  // switch. Wait for its desktop metrics before measuring refs or taking a shot.
  async prepareViewport(threadId, { rec, guest }, activating = false) {
    if (!guest.hostWebContents || this.viewports.get(guest.id)?.fixed) return;
    // Agent-owned guests queue their metrics before ready. A user guest
    // needs the renderer to switch ownership and report a new frame first.
    if (rec.agent) return this.viewports.exclusive(guest.id, () => {});
    if (!activating) {
      this.deps.send('browser:agent-activate', { threadId, tabId: rec.tabId, background: true });
    }
    const until = Date.now() + 3000;
    while (!this.viewports.get(guest.id)?.fixed) {
      if (guest.isDestroyed() || Date.now() >= until) throw new Error(this.t('标签页还没有加载完成，请稍后再试'));
      await sleep(20);
    }
  }

  async resolveTab(threadId, tabId) {
    let tab = this.tabFor(threadId, tabId);
    if (!tab) throw new Error(this.t('没有这个标签页，请先用 browser_tabs list 查看'));
    if (tab.guest) return tab;
    const targetId = tab.rec.tabId;
    await this.activateTab(threadId, targetId);
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      tab = this.tabFor(threadId, targetId);
      if (tab && tab.guest) return tab;
    }
    throw new Error(this.t('标签页还没有加载完成，请稍后再试'));
  }

  assertTabCapacity(threadId) {
    const own = this.tabs.get(threadId);
    if (own && own.size >= MAX_TABS_PER_THREAD) {
      throw new Error(this.t('标签页数量已达上限（{0}），请先关闭不再需要的标签页', [MAX_TABS_PER_THREAD]));
    }
    let total = 0;
    for (const map of this.tabs.values()) total += map.size;
    if (total >= MAX_TABS_TOTAL) {
      throw new Error(this.t('标签页数量已达上限（{0}），请先关闭不再需要的标签页', [MAX_TABS_TOTAL]));
    }
  }

  async openTab(threadId, url, { newTab = false, tabId = '' } = {}) {
    if (!threadId) throw new Error(this.t('还没有活动的会话，无法确定内置浏览器标签页属于哪个对话'));
    if (tabId) {
      const tab = await this.resolveTab(threadId, tabId);
      if (url && tab.rec.url !== url) await this.navigateGuest(tab.guest, url);
      this.activeTabs.set(threadId, tab.rec.tabId);
      return tab;
    }
    if (!newTab) {
      const existing = this.tabFor(threadId);
      if (existing && existing.rec.agent) {
        const tab = existing.guest ? existing : await this.resolveTab(threadId, existing.rec.tabId);
        if (url && tab.rec.url !== url) await this.navigateGuest(tab.guest, url);
        this.activeTabs.set(threadId, tab.rec.tabId);
        return tab;
      }
    }
    this.assertTabCapacity(threadId);
    const requestId = `bo_${process.pid}_${++this.seq}`;
    const rec = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.opening.delete(requestId);
        reject(new Error(this.t('内置浏览器标签页没有在预期时间内创建。请确认 CoCode 窗口没有最小化到托盘。')));
      }, OPEN_TIMEOUT);
      this.opening.set(requestId, { resolve, reject, timer, threadId, url, newTab });
      try {
        this.deps.send('browser:agent-open', { threadId, url, requestId, newTab: Boolean(newTab) });
      } catch (err) {
        clearTimeout(timer);
        this.opening.delete(requestId);
        reject(err);
      }
    });
    const guest = this.webContents.fromId(rec.guestId);
    if (!guest || guest.isDestroyed()) throw new Error(this.t('内置浏览器页面已经关闭'));
    await this.waitForLoad(guest);
    rec.url = guest.getURL() || url;
    rec.title = guest.getTitle() || '';
    return { rec, guest };
  }

  async closeTab(threadId, tabId) {
    const map = this.tabs.get(threadId);
    const id = String(tabId || this.activeTabs.get(threadId) || '');
    const rec = map && map.get(id);
    if (!rec) return false;
    // A page the user opened stays theirs. The agent may read it, but closing
    // it must remain a user action.
    if (!rec.agent) throw new Error(this.t('这个标签页是用户打开的，AI 不能关闭它'));
    map.delete(id);
    this.lastSnapshots.delete(`${threadId}:${id}`);
    if (!map.size) this.tabs.delete(threadId);
    if (this.activeTabs.get(threadId) === id) {
      const next = [...map.values()].find((t) => t.agent) || [...map.values()][0];
      if (next) this.activeTabs.set(threadId, next.tabId);
      else this.activeTabs.delete(threadId);
    }
    this.deps.send('browser:agent-close', { threadId, tabId: id });
    return true;
  }

  listTabs(threadId) {
    const map = this.tabs.get(threadId);
    if (!map) return [];
    const active = this.activeTabs.get(threadId) || '';
    return [...map.values()].map((rec) => ({
      tabId: rec.tabId,
      url: rec.url,
      title: rec.title,
      agent: Boolean(rec.agent),
      active: rec.tabId === active
    }));
  }

  async waitForLoad(guest, ms = LOAD_TIMEOUT) {
    if (guest.isLoading && guest.isLoading()) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          guest.removeListener('did-stop-loading', finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        guest.once('did-stop-loading', finish);
      });
    }
    await this.settle(guest);
  }

  /**
   * Wait until DOM mutations, URL and readyState are quiet for a short window.
   * Falls back to a small safety delay when the page cannot be read (for
   * instance a guest without a debugger, or a page that blocks evaluate).
   */
  async settle(guest, opts = {}) {
    const timeoutMs = clampNumber(opts.timeout, SETTLE_TIMEOUT, 20, 10000);
    const quietMs = clampNumber(opts.quiet, SETTLE_QUIET, 0, timeoutMs);
    const minMs = clampNumber(opts.minWait, SETTLE_MIN, 0, timeoutMs);
    const intervalMs = clampNumber(opts.interval, SETTLE_INTERVAL, 5, 500);
    const started = Date.now();
    if (!guest) return;
    try {
      const installed = await timeout(this.evaluate(guest, SETTLE_INSTALL_JS), Math.min(500, Math.max(100, timeoutMs)), this.t('页面脚本执行超时'));
      if (installed !== true) {
        await sleep(minMs);
        return;
      }
    } catch (_) {
      await sleep(minMs);
      return;
    }
    let last = null;
    let lastChangeAt = started;
    let unreadable = false;
    while (true) {
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) break;
      let state;
      try {
        state = await timeout(this.evaluate(guest, SETTLE_STATE_JS), Math.min(400, Math.max(100, remaining)), this.t('页面脚本执行超时'));
      } catch (_) {
        unreadable = true;
        break;
      }
      const readable = state && typeof state === 'object'
        && typeof state.seq === 'number' && Number.isFinite(state.seq)
        && typeof state.href === 'string' && typeof state.ready === 'string';
      if (!readable) {
        unreadable = true;
        break;
      }
      const readAt = Date.now();
      if (!last) {
        last = state;
        lastChangeAt = readAt;
      } else if (state.seq !== last.seq || state.href !== last.href || state.ready !== last.ready) {
        last = state;
        lastChangeAt = readAt;
      }
      const elapsed = readAt - started;
      if (state.ready !== 'loading' && readAt - lastChangeAt >= quietMs && elapsed >= minMs) return;
      const left = timeoutMs - (Date.now() - started);
      if (left <= 0) break;
      await sleep(Math.min(intervalMs, Math.max(1, left)));
    }
    if (unreadable) {
      const elapsed = Date.now() - started;
      if (elapsed < minMs) await sleep(minMs - elapsed);
    }
  }

  // ---- page driving -----------------------------------------------------------

  debuggerFor(guest) {
    return this.viewports.attach(guest);
  }

  async evaluate(guest, expression, { userGesture = false } = {}) {
    const dbg = await this.debuggerFor(guest);
    if (dbg) {
      const res = await timeout(dbg.sendCommand('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, userGesture
      }), ACTION_TIMEOUT, this.t('页面脚本执行超时'));
      if (res && res.exceptionDetails) {
        const text = (res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text || '脚本出错';
        throw new Error(String(text).split('\n')[0]);
      }
      return res && res.result ? res.result.value : undefined;
    }
    return guest.executeJavaScript(expression, userGesture);
  }

  async snapshot(guest, maxElements = MAX_ELEMENTS, maxText = MAX_TEXT, key = '') {
    // The summary after an action is a snapshot too; the user cares about the action.
    if (maxText) this.activity(guest, 'read');
    const data = await this.evaluate(guest, snapshotScript(maxElements, maxText));
    const result = data && typeof data === 'object'
      ? data
      : { title: guest.getTitle(), url: guest.getURL(), text: '', elements: [] };
    this.rememberSnapshot(key, result, { textKnown: Number(maxText) > 0 });
    return result;
  }

  formatSnapshot(data, header, opts = {}) {
    const lines = [];
    if (header) lines.push(header);
    lines.push(`${this.t('标题')}：${clip(data.title || '', 120)}`);
    lines.push(`URL：${clip(data.url || '', 300)}`);
    const allElements = Array.isArray(data.elements) ? data.elements : [];
    const query = String(opts.query || '').trim();
    const elements = query ? filterElements(allElements, query) : allElements;
    if (query) {
      const reportedTotal = Number.isFinite(Number(data.total)) ? Math.max(Number(data.total), allElements.length) : allElements.length;
      lines.push('', this.t('可交互元素（匹配 “{0}”：{1} / 共 {2} 个；ref 会复用；用 browser_act 操作）：', [clip(query, 60), elements.length, reportedTotal]));
      if (elements.length) {
        for (const el of elements) lines.push(this.formatElement(el));
      } else {
        lines.push(this.t('（没有匹配的可交互元素）'));
      }
    } else if (allElements.length) {
      lines.push('', this.t('可交互元素（ref 会复用；用 browser_act 操作）：'));
      for (const el of allElements) lines.push(this.formatElement(el));
    } else {
      lines.push('', this.t('（没有发现可交互元素）'));
    }
    if (data.text) {
      lines.push('', this.t('页面文本：'), String(data.text));
    }
    return lines.join('\n');
  }

  async pageState(guest) {
    try {
      const state = await this.evaluate(guest, '({ title: document.title, url: location.href })');
      if (state) {
        for (const map of this.tabs.values()) {
          for (const rec of map.values()) {
            if (rec.guestId === guest.id) { rec.url = state.url; rec.title = state.title; }
          }
        }
      }
      return state || { title: guest.getTitle(), url: guest.getURL() };
    } catch (_) {
      return { title: guest.getTitle(), url: guest.getURL() };
    }
  }

  currentUrl(tab, fallback = '') {
    if (!tab) return String(fallback || '');
    if (tab.guest && typeof tab.guest.getURL === 'function') {
      try {
        const live = tab.guest.getURL();
        if (live) return String(live);
      } catch (_) {}
    }
    return String((tab.rec && tab.rec.url) || fallback || '');
  }

  async authorizeUrl(threadId, url) {
    const target = String(url || '');
    if (!target || target === 'about:blank') return { ok: true, url: target };
    const allowed = await this.ensureAllowed(threadId, target);
    if (allowed === true) return { ok: true, url: target };
    return { ok: false, url: target, result: allowed === SYSTEM ? this.systemFallback(target) : this.refusal(target) };
  }

  /** Tell the window what the AI is doing, so the user can follow it on the page. */
  activity(guest, action, detail = {}) {
    for (const [threadId, map] of this.tabs) {
      for (const rec of map.values()) {
        if (rec.guestId !== guest.id) continue;
        this.deps.send('browser:agent-activity', { threadId, tabId: rec.tabId, action, ...detail });
        return;
      }
    }
  }

  /** Dispatch mouse events at a CSS viewport point without waiting forever for a slow page. */
  async mouse(guest, dbg, x, y, types) {
    const point = this.viewports.toInput(guest.id, x, y);
    // CDP rounds fractional frame coordinates to floats before Chromium
    // floors clientX/Y. Stay just inside the requested CSS pixel.
    const scale = this.viewports.get(guest.id)?.scale || 1;
    if (Number.isInteger(x) && !Number.isInteger(point.x)) point.x += scale / 1024;
    if (Number.isInteger(y) && !Number.isInteger(point.y)) point.y += scale / 1024;
    const pressing = types.includes('mousePressed');
    if (pressing) this.pressing.set(guest.id, (this.pressing.get(guest.id) || 0) + 1);
    try {
      for (const type of types) {
        const move = type === 'mouseMoved';
        const sent = dbg.sendCommand('Input.dispatchMouseEvent', {
          type, ...point, ...(move ? {} : { button: 'left', clickCount: 1 })
        });
        await timeout(sent, move ? MOVE_ACK_TIMEOUT : PRESS_ACK_TIMEOUT, 'unacknowledged').catch((err) => {
          if (err.message !== 'unacknowledged') throw err;
        });
      }
    } finally {
      if (pressing) {
        const left = this.pressing.get(guest.id) - 1;
        if (left > 0) this.pressing.set(guest.id, left);
        else this.pressing.delete(guest.id);
      }
    }
  }

  /** Whether the armed press reached the page; unknown counts as delivered. */
  async pressArrived(guest) {
    for (let i = 0; i < 8; i++) {
      const state = await timeout(this.evaluate(guest, CLICK_STATE_JS), 1000, 'busy').catch(() => null);
      if (!state || state.hit !== false) return true;
      await sleep(50);
    }
    return false;
  }

  async domClick(guest, ref) {
    const ok = await this.evaluate(guest, `(() => { const el = ${findEl(ref)}; if (!el || !el.isConnected) return false; el.click(); return true; })()`, { userGesture: true });
    if (!ok) throw new Error(this.t('找不到 ref={0} 的元素，请重新调用 browser_snapshot', [ref]));
  }

  // Wait outside the viewport lock so resizing and switching tabs still work.
  // Re-check after the move ACK, before the one irreversible mouse press.
  async clickWhenIdle(guest, ref, point) {
    const host = guest.hostWebContents;
    const binding = this.guestBindings.get(guest);
    const thread = binding?.threadId;
    const navigation = binding?.navigation;
    const turn = this.usedThreads.get(thread);
    const url = guest.getURL();
    const deadline = Date.now() + ACTION_TIMEOUT;
    const busy = this.t('用户仍在输入，本次未点击，请稍后重试');
    const inputDelay = async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(busy);
      const delay = host ? await timeout(host.executeJavaScript('window.Panel?.browserInputDelay?.() ?? 0'), remaining, busy) : 0;
      if (guest.isDestroyed() || guest.getURL() !== url || binding?.navigation !== navigation ||
          (turn && this.usedThreads.get(thread) !== turn)) {
        throw new Error(this.t('等待期间页面或任务已变化，本次未点击'));
      }
      return Math.max(delay, this.guestInputUntil - Date.now(), 0);
    };

    for (;;) {
      const delay = await inputDelay();
      if (delay) {
        await sleep(Math.min(delay, 500));
        continue;
      }
      const result = await this.viewports.exclusive(guest.id, async () => {
        const record = this.viewports.get(guest.id);
        if (point && record && (point.x >= record.viewWidth || point.y >= record.viewHeight)) {
          throw new Error(this.t('坐标超出页面视口（{0}×{1}），请重新截图后再点击', [record.viewWidth, record.viewHeight]));
        }
        const info = point || await this.evaluate(guest, ELEMENT_JS(ref, true), { userGesture: true });
        if (!info) throw new Error(this.t('找不到 ref={0} 的元素，请重新调用 browser_snapshot', [ref]));
        const dbg = await this.debuggerFor(guest);
        const native = dbg && info.covered === undefined;
        if (native) await this.mouse(guest, dbg, info.x, info.y, ['mouseMoved']);
        if (await inputDelay()) return null; // Re-measure the target once the user pauses.
        this.activity(guest, 'click', { name: clip(info.name, 40), x: info.x, y: info.y });
        if (native) {
          await this.mouse(guest, dbg, info.x, info.y, ['mousePressed', 'mouseReleased']);
          if (ref && !(await this.pressArrived(guest))) await this.domClick(guest, ref);
        } else if (ref) {
          await this.domClick(guest, ref);
          if (info.covered !== undefined) {
            info.note = info.covered
              ? this.t('目标被 {0} 遮挡，已改为直接触发它的点击；如果没有反应，请先关闭遮挡内容', [info.covered])
              : this.t('目标不在可见区域，已改为直接触发它的点击');
          }
        } else {
          const ok = await this.evaluate(guest,
            `(() => { const el = document.elementFromPoint(${point.x}, ${point.y}); if (!el) return false; el.click(); return true; })()`,
            { userGesture: true });
          if (!ok) throw new Error(this.t('这个坐标上没有可点击的元素'));
        }
        return info;
      });
      if (result) return result;
    }
  }

  click(guest, ref) {
    return this.clickWhenIdle(guest, ref, null);
  }

  /** Click a CSS viewport point on a canvas or another target without a ref. */
  clickAt(guest, x, y) {
    const cx = Math.max(0, Math.round(Number(x)));
    const cy = Math.max(0, Math.round(Number(y)));
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) throw new Error('坐标必须是数字');
    return this.clickWhenIdle(guest, null, { x: cx, y: cy });
  }

  hover(guest, ref) {
    return this.viewports.exclusive(guest.id, async () => {
      const info = await this.evaluate(guest, ELEMENT_JS(ref), { userGesture: true });
      if (!info) throw new Error(this.t('找不到 ref={0} 的元素，请重新调用 browser_snapshot', [ref]));
      this.activity(guest, 'hover', { name: clip(info.name, 40), x: info.x, y: info.y });
      const dbg = await this.debuggerFor(guest);
      if (dbg) {
        await this.mouse(guest, dbg, info.x, info.y, ['mouseMoved']);
      } else {
        await this.evaluate(guest, `(() => {
          const el = ${findEl(ref)};
          if (!el || !el.isConnected) return false;
          for (const type of ['mouseover', 'mouseenter', 'mousemove']) {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
          }
          return true;
        })()`, { userGesture: true });
      }
      return info;
    });
  }

  async type(guest, ref, text) {
    // Text goes through the page's own input pipeline, never CDP Input.insertText.
    // The guest often does not own the window's keyboard focus while the user is
    // typing in CoCode; insertText would then land in the user's composer.
    const expected = String(text);
    const res = await this.evaluate(guest, SET_VALUE_JS(ref, expected), { userGesture: true });
    if (res && res.ok === false) throw new Error(res.error || '输入失败');
    const actual = res && res.value != null ? String(res.value) : '';
    if (res && res.matched === false && actual !== expected && !actual.includes(expected)) {
      // Do not echo the value: it may be a password. Tell the model the truth
      // so it can retry instead of assuming the field was filled.
      throw new Error(this.t('输入没有生效，页面输入框仍是空的或被页面改写了'));
    }
  }

  async press(guest, ref, key) {
    const name = String(key || 'Enter');
    // Same rule as type(): a synthetic key event inside the guest cannot reach
    // the host renderer, while a CDP key event can when the guest is unfocused.
    const res = await this.evaluate(guest, PRESS_JS(ref, name), { userGesture: true });
    if (res && res.ok === false) throw new Error(res.error || '按键失败');
  }

  async waitForText(guest, text, ms) {
    const needle = String(text || '').trim();
    if (!needle) return;
    const started = Date.now();
    while (true) {
      const found = await this.evaluate(guest, `Boolean(document.body && document.body.innerText.includes(${JSON.stringify(needle)}))`).catch(() => false);
      if (found) return;
      const left = ms - (Date.now() - started);
      if (left <= 0) break;
      await sleep(Math.min(150, Math.max(20, left)));
    }
    throw new Error(this.t('等待文本超时：{0}', [clip(needle, 60)]));
  }

  async act(guest, args) {
    const action = String(args.action || '').toLowerCase();
    const ref = args.ref === undefined || args.ref === null ? '' : String(args.ref);
    // refs are inserted into a page selector; only digits can come from here.
    if (ref && !/^\d+$/.test(ref)) throw new Error('ref 必须是 browser_snapshot 返回的数字');
    let output = '';
    let shouldSettle = true;
    // Clicks and hovers report themselves once their point is known. Typed text
    // may be a password: only the fact of typing is shown.
    if (['type', 'press', 'scroll', 'select', 'wait'].includes(action)) {
      this.activity(guest, action, action === 'press' ? { name: clip(args.key || 'Enter', 20) } : {});
    }
    if (action === 'click') {
      const hasPoint = args.x !== undefined && args.x !== null && args.y !== undefined && args.y !== null &&
        Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y));
      if (!ref && !hasPoint) throw new Error('click 需要 ref，或 x 和 y 坐标（CSS 像素，用于图形验证码等没有 ref 的目标）');
      if (ref) {
        const info = await this.click(guest, ref);
        output = `${this.t('已点击')} [${ref}] ${info.tag} "${clip(info.name, 80)}"${info.note ? `（${info.note}）` : ''}`;
      } else {
        const point = await this.clickAt(guest, args.x, args.y);
        output = `${this.t('已点击坐标')} (${point.x}, ${point.y})`;
      }
    } else if (action === 'hover') {
      if (!ref) throw new Error('hover 需要 ref');
      const info = await this.hover(guest, ref);
      output = `${this.t('已悬停')} [${ref}] ${info.tag} "${clip(info.name, 80)}"`;
    } else if (action === 'check') {
      if (!ref) throw new Error('check 需要 ref');
      const state = await this.evaluate(guest, `(() => {
        const el = ${findEl(ref)};
        if (!el || !el.isConnected) return null;
        return { checked: Boolean(el.checked) };
      })()`);
      if (!state) throw new Error(this.t('找不到 ref={0} 的元素，请重新调用 browser_snapshot', [ref]));
      if (state.checked) {
        output = `${this.t('已经是选中状态')} [${ref}]`;
        shouldSettle = false;
      } else {
        const info = await this.click(guest, ref);
        output = `${this.t('已勾选')} [${ref}] ${info.tag} "${clip(info.name, 80)}"`;
      }
    } else if (action === 'type') {
      if (!ref) throw new Error('type 需要 ref');
      const text = args.text == null ? '' : String(args.text);
      await this.type(guest, ref, text);
      output = `${this.t('已在')} [${ref}] ${this.t('输入')} ${text.length} ${this.t('个字符')}`;
    } else if (action === 'press') {
      await this.press(guest, ref, args.key || 'Enter');
      output = `${this.t('已按键')} ${args.key || 'Enter'}`;
    } else if (action === 'scroll') {
      const amount = Number.isFinite(Number(args.amount)) ? Number(args.amount) : 600;
      const res = await this.evaluate(guest, SCROLL_JS(amount, ref));
      if (res && res.ok === false) throw new Error(res.error || '滚动失败');
      const moved = res && Number.isFinite(Number(res.moved)) ? Number(res.moved) : 0;
      const scrollY = res && res.scrollY != null ? res.scrollY : 0;
      output = `${this.t('已滚动')} ${moved}px（scrollY=${scrollY}）`;
    } else if (action === 'select') {
      if (!ref) throw new Error('select 需要 ref');
      const res = await this.evaluate(guest, SET_VALUE_JS(ref, String(args.text == null ? '' : args.text)), { userGesture: true });
      if (res && res.ok === false) throw new Error(res.error || '选择失败');
      output = `${this.t('已选择')} [${ref}] = ${clip(res && res.value, 120)}`;
    } else if (action === 'wait') {
      shouldSettle = false;
      const text = String(args.text || '').trim();
      const ms = Math.min(30000, Math.max(200, Number(args.amount) || 5000));
      if (!text) {
        await sleep(ms);
        output = `${this.t('已等待')} ${ms}ms`;
      } else {
        await this.waitForText(guest, text, ms);
        output = `${this.t('已等到文本')} "${clip(text, 60)}"`;
      }
    } else {
      throw new Error(`不支持的动作：${action}`);
    }
    if (shouldSettle) await this.settle(guest);
    return output;
  }

  async runActions(guest, args, afterAction) {
    const list = Array.isArray(args.actions) && args.actions.length ? args.actions.slice(0, MAX_BATCH) : [args];
    const done = [];
    for (const item of list) {
      if (!item || !item.action) throw new Error('actions 里每一项都需要 action');
      done.push(await this.act(guest, item));
      if (guest.isLoading && guest.isLoading()) await this.waitForLoad(guest, 10000);
      if (afterAction) {
        const blocked = await afterAction();
        if (blocked) return { text: done.join('\n'), blocked };
      }
      const expectText = item.expect_text == null ? '' : String(item.expect_text).trim();
      if (expectText) {
        const ms = clampNumber(item.expect_timeout, EXPECT_TEXT_TIMEOUT, 50, 15000);
        await this.waitForText(guest, expectText, ms);
      }
    }
    return { text: done.join('\n'), blocked: null };
  }

  screenshotOptions(args = {}) {
    return {
      maxDimension: Math.round(clampNumber(args.max_dimension, SCREENSHOT_MAX_DIMENSION, SCREENSHOT_MIN_DIMENSION, SCREENSHOT_CEIL_DIMENSION)),
      quality: Math.round(clampNumber(args.quality, SCREENSHOT_DEFAULT_QUALITY, SCREENSHOT_MIN_QUALITY, SCREENSHOT_MAX_QUALITY))
    };
  }

  resizeImage(image, maxDimension) {
    if (!image || typeof image.resize !== 'function' || typeof image.getSize !== 'function') return image;
    let size = null;
    try { size = image.getSize(); } catch (_) { return image; }
    const width = Number(size && size.width);
    const height = Number(size && size.height);
    if (!(width > 0) || !(height > 0)) return image;
    const longest = Math.max(width, height);
    if (!(longest > maxDimension)) return image;
    const scale = maxDimension / longest;
    const target = {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'good'
    };
    try {
      const resized = image.resize(target);
      return resized && typeof resized.toJPEG === 'function' ? resized : image;
    } catch (_) {
      return image;
    }
  }

  imageSize(image) {
    try {
      const size = image && typeof image.getSize === 'function' ? image.getSize() : null;
      if (size && size.width > 0 && size.height > 0) return { width: Number(size.width), height: Number(size.height) };
    } catch (_) {}
    return { width: 0, height: 0 };
  }

  /**
   * capturePage only returns the part of a guest that is on screen. When the user
   * has zoomed in, ask the window to show the whole page for the shot; the page's
   * own viewport does not change, so nothing reflows.
   */
  async uncrop(guest) {
    if (!this.viewports.get(guest.id)?.cropped) return () => {};
    this.deps.send('browser:agent-capture', { guestId: guest.id, active: true });
    const until = Date.now() + UNCROP_TIMEOUT;
    while (this.viewports.get(guest.id)?.cropped && Date.now() < until) await sleep(25);
    await timeout(this.evaluate(guest, 'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))'), 500, 'busy').catch(() => {});
    return () => this.deps.send('browser:agent-capture', { guestId: guest.id, active: false });
  }

  async screenshot(guest, args = {}) {
    this.activity(guest, 'screenshot');
    const restore = await this.uncrop(guest);
    try { return await this.captureGuest(guest, args); }
    finally { restore(); }
  }

  /**
   * For a few frames after the page was resized, moved or uncropped, the
   * compositor still hands out the previous visible part. Its proportions give
   * it away; coordinates read off such an image would be wrong.
   */
  async capturePageWhole(guest) {
    const until = Date.now() + UNCROP_TIMEOUT;
    while (true) {
      const image = await timeout(guest.capturePage(), 5000, this.t('截图超时'));
      const record = this.viewports.get(guest.id);
      const { width, height } = this.imageSize(image);
      if (!record || !width || !height || Date.now() >= until) return image;
      if (Math.abs((width / height) / (record.viewWidth / record.viewHeight) - 1) < 0.02) return image;
      await sleep(60);
    }
  }

  async captureGuest(guest, args) {
    const { maxDimension, quality } = this.screenshotOptions(args);
    // capturePage reads the guest's own compositor frame: it is the fast path
    // and keeps working while the tab is parked behind a folded panel. CDP is
    // only the fallback, because Page.captureScreenshot can wait for a frame
    // that a background guest never produces.
    try {
      const image = await this.capturePageWhole(guest);
      if (image && (typeof image.isEmpty !== 'function' || !image.isEmpty())
          && typeof image.toJPEG === 'function') {
        const out = this.resizeImage(image, maxDimension);
        if (out && typeof out.toJPEG === 'function') {
          const jpeg = out.toJPEG(quality);
          const real = jpegDimensions(jpeg);
          const size = real || this.imageSize(out);
          return { data: jpeg.toString('base64'), mimeType: 'image/jpeg', imageWidth: size.width, imageHeight: size.height };
        }
      }
    } catch (_) {}
    const dbg = await this.debuggerFor(guest);
    if (dbg) {
      // Page.captureScreenshot ignores the emulated scale and would return a
      // corner of the page, so it is taken at 1:1.
      const record = this.viewports.get(guest.id);
      const scaled = Boolean(record && record.scale !== 1);
      const metrics = (scale) => dbg.sendCommand('Emulation.setDeviceMetricsOverride', metricsFor({ ...record, scale })).catch(() => {});
      if (scaled) await metrics(1);
      const shot = await timeout(dbg.sendCommand('Page.captureScreenshot', {
        format: 'jpeg', quality, fromSurface: true, captureBeyondViewport: false
      }), 10000, this.t('截图超时')).catch(() => null);
      if (scaled) await metrics(this.viewports.get(guest.id)?.scale || record.scale);
      if (shot && shot.data) {
        let data = shot.data;
        let imageWidth = 0;
        let imageHeight = 0;
        const real = jpegDimensions(Buffer.from(shot.data, 'base64'));
        if (real) { imageWidth = real.width; imageHeight = real.height; }
        try {
          const electron = require('electron');
          const nativeImage = electron && electron.nativeImage;
          if (nativeImage && typeof nativeImage.createFromBuffer === 'function') {
            const image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
            const out = this.resizeImage(image, maxDimension);
            if (out !== image && out && typeof out.toJPEG === 'function') {
              const jpeg = out.toJPEG(quality);
              data = jpeg.toString('base64');
              const resized = jpegDimensions(jpeg);
              if (resized) { imageWidth = resized.width; imageHeight = resized.height; }
            } else if (!real) {
              const size = this.imageSize(out || image);
              imageWidth = size.width;
              imageHeight = size.height;
            }
          }
        } catch (_) {}
        return { data, mimeType: 'image/jpeg', imageWidth, imageHeight };
      }
    }
    throw new Error(this.t('截图是空的。等页面加载完再试。'));
  }

  async navigateGuest(guest, rawUrl) {
    const url = normalizeUrl(rawUrl);
    this.activity(guest, 'open', { name: hostOf(url) });
    await timeout(guest.loadURL(url), LOAD_TIMEOUT + 10000, this.t('页面加载超时'));
    await this.waitForLoad(guest);
    const state = await this.pageState(guest);
    return { url, state };
  }

  // ---- tool dispatch ----------------------------------------------------------

  text(text, isError = false) {
    return { content: [{ type: 'text', text }], isError };
  }

  setBusy(threadId, busy) {
    if (!threadId) return;
    if (busy && !this.usedThreads.has(threadId)) this.usedThreads.set(threadId, Symbol());
    const next = (this.busy.get(threadId) || 0) + (busy ? 1 : -1);
    if (next > 0) this.busy.set(threadId, next);
    else this.busy.delete(threadId);
    // The renderer uses this to put the caret back when a new <webview> tries
    // to take the window focus while the user is typing in the composer.
    this.deps.send('browser:agent-busy', { threadId, busy: next > 0 });
  }

  bindGuestFocus(threadId, guestId) {
    const guest = this.webContents.fromId(guestId);
    if (!guest || this.guestBindings.has(guest)) return;
    const binding = { threadId, navigation: 0 };
    this.guestBindings.set(guest, binding);
    if (typeof guest.on !== 'function') return;
    guest.on('did-start-navigation', (details) => {
      if (details.isMainFrame) binding.navigation++;
    });
    guest.on('before-input-event', (_event, input) => {
      if (input?.type === 'keyDown') this.guestInputUntil = Date.now() + 1200;
    });
    guest.on('focus', () => {
      // A second safety net: even if the <webview> element never fires focus
      // in the renderer, the guest tells us it took the keyboard.
      if (this.busy.has(threadId)) this.deps.send('browser:agent-refocus', { threadId, pressing: this.pressing.has(guestId) });
    });
    // Pointer events inside a guest never reach the window's own document. Say
    // when a press was the user's, or the focus guard would pull the caret back
    // to the composer every time they try to use the page.
    guest.on('input-event', (_event, input) => {
      if (input?.type === 'mouseDown' && !this.pressing.has(guestId)) {
        this.deps.send('browser:agent-user-input', { threadId, guestId });
      }
    });
  }

  tabKey(threadId, tabId) {
    return `${threadId}:${tabId || this.activeTabs.get(threadId) || ''}`;
  }

  rememberSnapshot(key, data, opts = {}) {
    if (!key || !data) return;
    const elements = Array.isArray(data.elements) ? data.elements.slice() : [];
    const url = String(data.url || '');
    const previous = this.lastSnapshots.get(key);
    let text = null;
    if (opts.textKnown !== false) {
      text = String(data.text || '');
    } else if (previous && String(previous.url || '') === url && typeof previous.text === 'string') {
      text = previous.text;
    }
    this.lastSnapshots.set(key, {
      url,
      title: String(data.title || ''),
      elements,
      text,
      sigs: new Set(elements.map((el) => this.elementSig(el)))
    });
  }

  elementSig(el) {
    const options = Array.isArray(el.options)
      ? el.options.map((o) => `${o.label || ''}:${o.value == null ? '' : o.value}:${o.selected ? 1 : 0}`).join(',')
      : '';
    return [
      el.ref, el.role, el.name, el.href || '', el.type || '', el.placeholder || '',
      el.checked === undefined ? '' : el.checked, options
    ].join('|');
  }

  buildSnapshotDiff(prev, data) {
    const prevElements = Array.isArray(prev && prev.elements) ? prev.elements : [];
    const elements = Array.isArray(data && data.elements) ? data.elements : [];
    const prevByRef = new Map(prevElements.map((el) => [String(el.ref), el]));
    const prevSigs = prev && prev.sigs instanceof Set
      ? prev.sigs
      : new Set(prevElements.map((el) => this.elementSig(el)));
    const currentRefs = new Set();
    const fresh = [];
    let added = 0;
    let changed = 0;
    for (const el of elements) {
      const ref = String(el.ref);
      currentRefs.add(ref);
      if (!prevSigs.has(this.elementSig(el))) {
        fresh.push(el);
        if (prevByRef.has(ref)) changed += 1;
        else added += 1;
      }
    }
    let disappeared = 0;
    for (const el of prevElements) {
      if (!currentRefs.has(String(el.ref))) disappeared += 1;
    }
    return {
      fresh,
      added,
      changed,
      disappeared,
      titleChanged: String((prev && prev.title) || '') !== String((data && data.title) || '')
    };
  }

  formatIncremental(prev, data, opts = {}) {
    const query = String(opts.query || '').trim();
    const withText = opts.withText !== false;
    const diff = this.buildSnapshotDiff(prev, data);
    const matched = query ? filterElements(diff.fresh, query) : diff.fresh;
    const text = String(data.text || '');
    const textKnown = prev && typeof prev.text === 'string';
    const textChanged = withText && (!textKnown || prev.text !== text);
    const changed = diff.fresh.length > 0 || diff.disappeared > 0 || diff.titleChanged || textChanged;
    if (!changed) return this.t('页面没有变化');
    const lines = [];
    if (diff.titleChanged) lines.push(this.t('标题已变化：{0}', [clip(data.title || '', 120)]));
    lines.push(this.t('元素变化：新增 {0} 个，变化 {1} 个，消失 {2} 个', [diff.added, diff.changed, diff.disappeared]));
    if (diff.fresh.length) {
      lines.push('', this.t('新增或变化的元素（共 {0} 个）：', [diff.fresh.length]));
      if (query) lines.push(this.t('匹配 “{0}”：{1} / {2} 个', [clip(query, 60), matched.length, diff.fresh.length]));
      if (matched.length) {
        for (const el of matched.slice(0, 24)) lines.push(this.formatElement(el));
        if (matched.length > 24) lines.push(this.t('…（还有 {0} 个未列出）', [matched.length - 24]));
      }
    } else {
      lines.push('', this.t('（没有新增或变化的元素）'));
    }
    if (withText) {
      if (textChanged) {
        if (text) lines.push('', this.t('页面文本：'), text);
        else lines.push('', this.t('页面文本已变化，当前为空。'));
      } else {
        lines.push('', this.t('页面文本没有变化。'));
      }
    }
    return lines.join('\n');
  }

  formatElement(el) {
    const bits = [`[${el.ref}]`, el.role || el.tag];
    if (el.name) bits.push(`"${clip(el.name, 90)}"`);
    if (el.placeholder && el.placeholder !== el.name) bits.push(`placeholder=${clip(el.placeholder, 60)}`);
    if (el.href) bits.push(clip(el.href, 100));
    if (el.type && el.type !== 'text') bits.push(`type=${el.type}`);
    if (typeof el.checked === 'boolean') bits.push(el.checked ? 'checked' : 'unchecked');
    if (el.options) bits.push(`options=${el.options.slice(0, 6).map((o) => o.label || o.value).join('|')}`);
    return bits.join(' ');
  }

  async changeSummary(guest, key, before) {
    const prev = this.lastSnapshots.get(key);
    const data = await this.snapshot(guest, MAX_ELEMENTS, 0, key);
    const fresh = (data.elements || []).filter((el) => !prev || !prev.sigs.has(this.elementSig(el)));
    const lines = [];
    if (before && (before.url !== data.url || before.title !== data.title)) {
      lines.push(this.t('页面已变化：{0}（{1}）', [clip(data.title, 120), clip(data.url, 300)]));
    }
    if (fresh.length) {
      lines.push(this.t('新出现或变化的元素：'));
      for (const el of fresh.slice(0, 24)) lines.push(this.formatElement(el));
      if (fresh.length > 24) lines.push(`…（还有 ${fresh.length - 24} 个）`);
    } else {
      lines.push(this.t('（页面没有明显变化）'));
    }
    return lines.join('\n');
  }

  formatTabs(threadId) {
    const tabs = this.listTabs(threadId);
    if (!tabs.length) return this.t('这个会话还没有打开的网页标签页。');
    const lines = [this.t('标签页（共 {0} 个）：', [tabs.length])];
    for (const tab of tabs) {
      const mark = tab.active ? '*' : ' ';
      const kind = tab.agent ? this.t('AI') : this.t('用户');
      lines.push(`${mark} [${tab.tabId}] ${kind} ${clip(tab.title || this.t('无标题'), 80)} — ${clip(tab.url || 'about:blank', 160)}`);
    }
    lines.push(this.t('用 browser_tabs switch tab_id 切换；用户打开的标签页也可以读取和操作。'));
    return lines.join('\n');
  }

  async callTool(name, args) {
    let threadId = '';
    try {
      if (!toolDefs().some((t) => t.name === name)) throw new Error(`没有这个工具：${name}`);
      threadId = await this.callerOf(name);
      if (!threadId) {
        return this.text(this.t('没有找到发起调用的会话。请让用户先在 CoCode 里打开一个对话再使用内置浏览器。'), true);
      }
      this.setBusy(threadId, true);

      if (name === 'browser_tabs') {
        const action = String(args.action || 'list').toLowerCase();
        if (action === 'list') return this.text(this.formatTabs(threadId));
        if (action === 'new') {
          const url = args.url ? normalizeUrl(args.url) : '';
          if (url) {
            const auth = await this.authorizeUrl(threadId, url);
            if (!auth.ok) return auth.result;
          }
          const { rec, guest } = await this.openTab(threadId, url, { newTab: true });
          await this.waitForLoad(guest);
          await this.prepareViewport(threadId, { rec, guest });
          const key = this.tabKey(threadId, rec.tabId);
          const finalUrl = this.currentUrl({ rec, guest }) || url || rec.url || '';
          const finalAuth = await this.authorizeUrl(threadId, finalUrl);
          if (!finalAuth.ok) return finalAuth.result;
          const data = await this.snapshot(guest, MAX_ELEMENTS, MAX_TEXT, key);
          const postAuth = await this.authorizeUrl(threadId, data && data.url ? String(data.url) : finalUrl);
          if (!postAuth.ok) { this.lastSnapshots.delete(key); return postAuth.result; }
          return this.text(this.formatSnapshot(data, this.t('已新建标签页 {0}', [rec.tabId])));
        }
        if (action === 'switch') {
          const tabId = String(args.tab_id || '');
          if (!tabId) throw new Error('switch 需要 tab_id');
          const found = this.tabFor(threadId, tabId);
          if (!found) throw new Error(this.t('没有这个标签页，请先用 browser_tabs list 查看'));
          const foundUrl = this.currentUrl(found);
          const auth = await this.authorizeUrl(threadId, foundUrl);
          if (!auth.ok) return auth.result;
          const wasLive = Boolean(found.guest);
          const tab = await this.resolveTab(threadId, tabId);
          // resolveTab only activates dormant tabs; a live tab still needs the
          // renderer activation so activeTabs and agent bounds follow the switch.
          if (wasLive) await this.activateTab(threadId, tab.rec.tabId);
          await this.prepareViewport(threadId, tab, true);
          const liveUrl = this.currentUrl(tab) || foundUrl;
          const liveAuth = await this.authorizeUrl(threadId, liveUrl);
          if (!liveAuth.ok) return liveAuth.result;
          const key = this.tabKey(threadId, tabId);
          const data = await this.snapshot(tab.guest, MAX_ELEMENTS, MAX_TEXT, key);
          const postAuth = await this.authorizeUrl(threadId, data && data.url ? String(data.url) : liveUrl);
          if (!postAuth.ok) { this.lastSnapshots.delete(key); return postAuth.result; }
          return this.text(this.formatSnapshot(data, this.t('已切换到标签页 {0}', [tabId])));
        }
        if (action === 'close') {
          const closed = await this.closeTab(threadId, args.tab_id);
          return this.text(closed ? this.t('已关闭标签页') : this.t('没有找到要关闭的标签页'));
        }
        throw new Error(`browser_tabs 不支持：${action}`);
      }

      if (name === 'browser_open') {
        const tabIdArg = args.tab_id ? String(args.tab_id) : '';
        const found = tabIdArg ? this.tabFor(threadId, tabIdArg) : null;
        const url = args.url ? normalizeUrl(args.url) : '';
        if (!url && !found) {
          if (tabIdArg) throw new Error(this.t('没有这个标签页，请先用 browser_tabs list 查看'));
          throw new Error('browser_open 需要 url');
        }
        if (url) {
          const auth = await this.authorizeUrl(threadId, url);
          if (!auth.ok) return auth.result;
        } else {
          const current = this.currentUrl(found);
          const auth = await this.authorizeUrl(threadId, current);
          if (!auth.ok) return auth.result;
        }
        const { rec, guest } = await this.openTab(threadId, url, { newTab: Boolean(args.new_tab), tabId: tabIdArg });
        await this.waitForLoad(guest);
        await this.prepareViewport(threadId, { rec, guest });
        const key = this.tabKey(threadId, rec.tabId);
        const finalUrl = this.currentUrl({ rec, guest }) || url || rec.url || '';
        const finalAuth = await this.authorizeUrl(threadId, finalUrl);
        if (!finalAuth.ok) return finalAuth.result;
        const data = await this.snapshot(guest, MAX_ELEMENTS, MAX_TEXT, key);
        const postAuth = await this.authorizeUrl(threadId, data && data.url ? String(data.url) : finalUrl);
        if (!postAuth.ok) { this.lastSnapshots.delete(key); return postAuth.result; }
        return this.text(this.formatSnapshot(data, this.t('已在内置浏览器打开（标签页 {0}）', [rec.tabId])));
      }

      const tabId = args.tab_id ? String(args.tab_id) : '';
      const tab = await this.resolveTab(threadId, tabId);
      const key = this.tabKey(threadId, tab.rec.tabId);
      const current = this.currentUrl(tab) || tab.rec.url || '';

      if (name === 'browser_snapshot') {
        const auth = await this.authorizeUrl(threadId, current);
        if (!auth.ok) return auth.result;
        await this.prepareViewport(threadId, tab);
        const withText = args.text !== false;
        const query = args.query == null ? '' : String(args.query).trim();
        const since = String(args.since || '').trim().toLowerCase();
        const prev = this.lastSnapshots.get(key);
        const data = await this.snapshot(tab.guest, Number(args.max_elements) || MAX_ELEMENTS, withText ? (Number(args.max_text) || MAX_TEXT) : 0, key);
        const postAuth = await this.authorizeUrl(threadId, data && data.url ? String(data.url) : current);
        if (!postAuth.ok) { this.lastSnapshots.delete(key); return postAuth.result; }
        if (since === 'latest') {
          if (!prev || !Array.isArray(prev.elements)) {
            return this.text(this.formatSnapshot(data, this.t('没有上一次快照，返回完整快照。'), { query }));
          }
          if (String(prev.url || '') !== String(data.url || '')) {
            return this.text(this.formatSnapshot(data, this.t('页面 URL 已变化，返回完整快照。'), { query }));
          }
          return this.text(this.formatIncremental(prev, data, { query, withText }));
        }
        return this.text(this.formatSnapshot(data, '', { query }));
      }
      if (name === 'browser_act') {
        const startAuth = await this.authorizeUrl(threadId, current);
        if (!startAuth.ok) return startAuth.result;
        await this.prepareViewport(threadId, tab);
        const before = await this.pageState(tab.guest);
        const liveStart = before && before.url ? String(before.url) : current;
        if (liveStart !== current) {
          const liveAuth = await this.authorizeUrl(threadId, liveStart);
          if (!liveAuth.ok) return liveAuth.result;
        }
        const run = await this.runActions(tab.guest, args, async () => {
          const state = await this.pageState(tab.guest);
          const now = state && state.url ? String(state.url) : this.currentUrl(tab);
          const auth = await this.authorizeUrl(threadId, now);
          return auth.ok ? null : auth.result;
        });
        if (run.blocked) return run.blocked;
        this.activeTabs.set(threadId, tab.rec.tabId);
        await this.waitForLoad(tab.guest, 8000);
        const afterState = await this.pageState(tab.guest);
        const afterUrl = afterState && afterState.url ? String(afterState.url) : this.currentUrl(tab);
        const afterAuth = await this.authorizeUrl(threadId, afterUrl);
        if (!afterAuth.ok) return afterAuth.result;
        const changes = await this.changeSummary(tab.guest, key, before);
        return this.text(`${run.text}\n${changes}`);
      }
      if (name === 'browser_screenshot') {
        const auth = await this.authorizeUrl(threadId, current);
        if (!auth.ok) return auth.result;
        await this.prepareViewport(threadId, tab);
        const shot = await this.screenshot(tab.guest, args);
        const viewport = await this.evaluate(tab.guest, '({ w: innerWidth, h: innerHeight })').catch(() => null);
        const afterUrl = this.currentUrl(tab) || current;
        const postAuth = await this.authorizeUrl(threadId, afterUrl);
        if (!postAuth.ok) return postAuth.result;
        let caption = this.t('当前页面截图：{0}', [clip(tab.guest.getTitle() || tab.rec.title || '', 120)]);
        const vw = viewport && Number(viewport.w);
        const vh = viewport && Number(viewport.h);
        if (vw > 0 && vh > 0 && shot.imageWidth > 0 && shot.imageHeight > 0) {
          const sx = vw / shot.imageWidth;
          const sy = vh / shot.imageHeight;
          const same = Math.abs(sx - 1) < 0.005 && Math.abs(sy - 1) < 0.005;
          caption += '\n' + (same
            ? this.t('视口 {0}×{1} CSS 像素，截图 {2}×{3} 像素（1:1，图中坐标即视口坐标）。', [vw, vh, shot.imageWidth, shot.imageHeight])
            : this.t('视口 {0}×{1} CSS 像素，截图 {2}×{3} 像素；按坐标点击时 x = 图中x×{4}，y = 图中y×{5}（从图片左上角量起）。',
              [vw, vh, shot.imageWidth, shot.imageHeight, Number(sx.toFixed(4)), Number(sy.toFixed(4))]));
        }
        return {
          content: [
            { type: 'text', text: caption },
            { type: 'image', data: shot.data, mimeType: shot.mimeType }
          ],
          isError: false
        };
      }
      throw new Error(`没有这个工具：${name}`);
    } catch (err) {
      return this.text(this.t('内置浏览器操作失败：{0}', [err.message]), true);
    } finally {
      this.setBusy(threadId, false);
    }
  }

  systemFallback(url) {
    // The user explicitly asked to watch the work in the system browser. That
    // is the only path on which cocode-cua / an external browser is allowed.
    return this.text(this.t('用户选择改用系统浏览器打开 {0}。可以用系统浏览器或 cocode-cua 继续；如果屏幕操作或系统浏览器权限还没开启，先请用户开启。不要再尝试内置浏览器。', [hostOf(url)]));
  }

  refusal(url) {
    // A "no" is not a reason to reach for a different browser behind the
    // user's back. The user may simply prefer to watch the work; ask which
    // they want instead of deciding for them.
    return this.text(this.t('用户没有批准在内置浏览器中打开 {0}。不要擅自改用系统浏览器、cocode-cua 或 Playwright。请问用户：是取消这个网页任务，还是改用能看到操作过程的系统浏览器/屏幕操作继续？只有用户明确选择后者时才可以用。', [hostOf(url)]), true);
  }
}

module.exports = {
  BrowserAgent, SERVER_NAME, toolDefs, normalizeUrl, hostOf, filterElements, SNAPSHOT_JS, snapshotScript, ELEMENT_JS, PRESS_JS, SCROLL_JS, APPROVE, ALWAYS, SYSTEM, DENY, jpegDimensions
};

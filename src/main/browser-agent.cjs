'use strict';

/*
 * The AI's route to the in-app browser.
 *
 * The right side panel already hosts web pages as <webview> guests. This module
 * lets the agent open and drive those pages instead of launching the system
 * browser or taking over the desktop with cua-driver:
 *
 *   codex / Claude / Gemini ──MCP stdio──▶ mcp/browser-agent-mcp.cjs
 *        ──local socket──▶ this module ──IPC──▶ panel.js ──▶ <webview>
 *
 * A tab opened here is marked keepAlive in the window: folding the panel or
 * switching conversations does not tombstone it, so the agent keeps working in
 * the background and the user can open the panel at any moment to watch.
 *
 * Before the first navigation to a site, the user is asked in the conversation
 * (the same `item/tool/requestUserInput` card engines use). The answer grants
 * that site for the session, forever, or not at all. A refusal is final for the
 * tool: the model is told not to fall back to a system browser or screen
 * control, because quietly escaping a "no" is exactly what the card exists to
 * prevent.
 *
 * Every action runs through the guest's own webContents: CDP when a debugger can
 * attach, plain executeJavaScript when it cannot (DevTools already attached).
 * Nothing here raises or focuses the window.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { CONFIG_DIR } = require('./paths.cjs');

const SERVER_NAME = 'cocode_browser';
const MAX_ELEMENTS = 180;
const OPEN_TIMEOUT = 30000;
const ASK_TIMEOUT = 5 * 60 * 1000;
const ACTION_TIMEOUT = 45000;
const LOAD_TIMEOUT = 20000;
const MAX_MESSAGE = 8 * 1024 * 1024;
const APPROVE = '允许（本会话）';
const ALWAYS = '始终允许';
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
  const withScheme = /^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`;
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

// ---- page scripts ---------------------------------------------------------------

const SNAPSHOT_JS = `(() => {
  const MAX = ${MAX_ELEMENTS};
  document.querySelectorAll('[data-cocode-ref]').forEach((el) => el.removeAttribute('data-cocode-ref'));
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
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria).slice(0, 120);
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'password') return clean(el.getAttribute('placeholder') || el.getAttribute('name') || '密码输入框').slice(0, 120);
      return clean(el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.value || '').slice(0, 120);
    }
    const text = clean(el.innerText || el.textContent || '');
    return (text || clean(el.getAttribute('title') || '')).slice(0, 120);
  };
  const selector = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[role="switch"],[role="option"],[contenteditable="true"],[onclick]';
  const elements = [];
  let ref = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= MAX) break;
    if (!visible(el) || el.disabled || el.getAttribute('aria-hidden') === 'true') continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && type === 'hidden') continue;
    ref += 1;
    el.setAttribute('data-cocode-ref', String(ref));
    const item = {
      ref,
      role: roleOf(el),
      name: nameOf(el),
      tag,
      ...(type ? { type } : {}),
      ...(el.getAttribute('placeholder') ? { placeholder: clean(el.getAttribute('placeholder')).slice(0, 80) } : {}),
      ...(tag === 'a' && el.getAttribute('href') ? { href: el.href.slice(0, 300) } : {}),
      ...(['checkbox', 'radio'].includes(type) ? { checked: Boolean(el.checked) } : {}),
      ...(tag === 'select' ? { options: [...el.options].slice(0, 20).map((o) => ({ label: clean(o.label || o.textContent).slice(0, 60), value: String(o.value).slice(0, 80), selected: o.selected })) } : {})
    };
    elements.push(item);
  }
  const main = document.querySelector('main, [role="main"], article') || document.body;
  let text = '';
  try { text = main ? main.innerText : ''; } catch (_) { text = document.body ? document.body.innerText : ''; }
  text = clean_lines(text);
  function clean_lines(s) {
    return String(s || '').replace(/\\r/g, '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 6000);
  }
  return { title: document.title, url: location.href, text, elements };
})()`;

const ELEMENT_JS = (ref) => `(() => {
  const el = document.querySelector('[data-cocode-ref="${ref}"]');
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  return {
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    width: r.width,
    height: r.height,
    tag: el.tagName.toLowerCase(),
    type: (el.getAttribute('type') || '').toLowerCase(),
    name: String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
  };
})()`;

const FOCUS_JS = (ref) => `(() => {
  const el = document.querySelector('[data-cocode-ref="${ref}"]');
  if (!el) return false;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  el.focus();
  if (typeof el.select === 'function') { try { el.select(); } catch (_) {} }
  else if (el.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
  return document.activeElement === el || el.isContentEditable;
})()`;

const SET_VALUE_JS = (ref, value) => `(() => {
  const el = document.querySelector('[data-cocode-ref="${ref}"]');
  if (!el) return { ok: false, error: '元素不存在' };
  const tag = el.tagName.toLowerCase();
  if (tag === 'select') {
    const opt = [...el.options].find((o) => o.value === ${JSON.stringify(value)} || o.label === ${JSON.stringify(value)});
    if (!opt) return { ok: false, error: 'select 中没有这个选项' };
    el.value = opt.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: el.value };
  }
  const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
  if (setter) setter.call(el, ${JSON.stringify(value)});
  else el.value = ${JSON.stringify(value)};
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, value: el.value };
})()`;

const PRESS_JS = (ref, key) => `(() => {
  const el = ${ref ? `document.querySelector('[data-cocode-ref="${ref}"]')` : 'document.activeElement'};
  if (!el) return { ok: false, error: '没有可聚焦的元素' };
  const code = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39 }[${JSON.stringify(key)}] || 0;
  const down = new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, keyCode: code, which: code, bubbles: true, cancelable: true });
  el.dispatchEvent(down);
  const up = new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, keyCode: code, which: code, bubbles: true });
  el.dispatchEvent(up);
  if (${JSON.stringify(key)} === 'Enter') {
    const form = el.form || (el.closest && el.closest('form'));
    if (form && typeof form.requestSubmit === 'function') { try { form.requestSubmit(); return { ok: true, submitted: true }; } catch (_) {} }
  }
  return { ok: true, submitted: false };
})()`;

const SCROLL_JS = (amount) => `(() => {
  window.scrollBy(0, ${Number(amount) || 0});
  return { scrollY: window.scrollY, height: document.documentElement.scrollHeight, viewport: window.innerHeight };
})()`;

// ---- tools ----------------------------------------------------------------------

const PRIORITY = '网页任务优先使用这组内置浏览器工具：页面在 CoCode 右侧栏里打开，后台操作，不抢焦点，也不要改用系统默认浏览器、cua-driver 的屏幕操控或 Playwright 打开外部窗口。';

function toolDefs() {
  return [
    {
      name: 'browser_open',
      description: `${PRIORITY}\n\n打开一个 http/https 网页并返回页面摘要与可交互元素。第一次打开某个网站会先请用户在对话里确认；用户同意之前不会有任何窗口出现。确认后标签页留在右侧栏，用户随时可以打开查看。`,
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要打开的网址（http/https，可以是域名，自动补 https://）' }
        },
        required: ['url']
      }
    },
    {
      name: 'browser_snapshot',
      description: `${PRIORITY}\n\n读取当前内置浏览器标签页：标题、URL、可见文本，以及带编号（ref）的可交互元素。点击/输入前先调用它；页面内容或结构变化后要重新调用，旧的 ref 会失效。`,
      inputSchema: {
        type: 'object',
        properties: {
          max_elements: { type: 'number', description: '最多返回多少个可交互元素（默认 180，最多 300）' }
        }
      }
    },
    {
      name: 'browser_act',
      description: `${PRIORITY}\n\n对当前页面执行一个动作。先 browser_snapshot 拿到 ref。动作：click（点击）、type（清空并输入文本）、press（按键，如 Enter/Tab/Escape/ArrowDown）、scroll（滚动）、hover（悬停）、select（选择原生下拉框选项）、check（勾选）。动作完成后会返回新的 URL/标题；若页面结构改变，重新 snapshot 再继续。涉及密码、验证码、支付或提交订单时，先向用户说明并获得明确同意，不要自行填写或提交。`,
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['click', 'type', 'press', 'scroll', 'hover', 'select', 'check'], description: '动作类型' },
          ref: { type: 'number', description: 'browser_snapshot 返回的元素编号' },
          text: { type: 'string', description: 'type 要输入的文本；select 要选择的选项值或文字' },
          key: { type: 'string', description: 'press 的按键名' },
          amount: { type: 'number', description: 'scroll 的像素数，正数向下，负数向上（默认 600）' }
        },
        required: ['action']
      }
    },
    {
      name: 'browser_navigate',
      description: `${PRIORITY}\n\n让当前内置浏览器标签页跳转到另一个网址（保留同一个标签页）。`,
      inputSchema: {
        type: 'object',
        properties: { url: { type: 'string', description: '目标网址' } },
        required: ['url']
      }
    },
    {
      name: 'browser_screenshot',
      description: `${PRIORITY}\n\n截取当前内置浏览器页面（视口截图，JPEG）。需要核对布局、图片或视觉结果时使用；纯文字信息用 browser_snapshot 更省上下文。`,
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'browser_close',
      description: '关闭 AI 在当前会话里打开的内置浏览器标签页。任务完成、或用户要求收起网页时调用。',
      inputSchema: { type: 'object', properties: {} }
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
    this.tabs = new Map(); // threadId -> { tabId, guestId, url, title, openedAt }
    this.opening = new Map(); // requestId -> { resolve, reject, timer, threadId }
    this.pendingCalls = []; // { tool, threadId, at }
    this.questions = new Map(); // requestId -> { threadId, host, resolve, timer }
    this.sessionGrants = new Map(); // threadId -> Set(host)
    this.alwaysHosts = new Set();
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
      if (Array.isArray(data.alwaysHosts)) this.alwaysHosts = new Set(data.alwaysHosts.filter((h) => typeof h === 'string' && h));
    } catch (_) {}
  }

  saveGrants() {
    try {
      fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
      fs.writeFileSync(STORE_FILE, `${JSON.stringify({ alwaysHosts: [...this.alwaysHosts].sort() }, null, 2)}\n`);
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
    for (let i = 0; i < 6; i++) {
      const idx = this.pendingCalls.findIndex((p) => p.tool === tool || p.tool.endsWith(`__${tool}`) || p.tool.endsWith(`.${tool}`));
      if (idx >= 0) {
        const found = this.pendingCalls.splice(idx, 1)[0];
        if (found.threadId) return found.threadId;
      }
      await sleep(50);
    }
    return this.activeThreadId || '';
  }

  // ---- IPC from the window ----------------------------------------------------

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
    const rec = { tabId: String(p.tabId || ''), guestId, url: String(p.url || op.url), title: String(p.title || '') };
    this.tabs.set(op.threadId, rec);
    const guest = this.webContents.fromId(guestId);
    if (guest) {
      guest.once('destroyed', () => {
        const cur = this.tabs.get(op.threadId);
        if (cur && cur.guestId === guestId) this.tabs.delete(op.threadId);
      });
    }
    op.resolve(rec);
    return true;
  }

  onState(payload) {
    const p = payload || {};
    const rec = this.tabs.get(String(p.threadId || ''));
    if (!rec) return false;
    if (p.tabId && rec.tabId && String(p.tabId) !== rec.tabId) return false;
    if (p.url) rec.url = String(p.url);
    if (p.title) rec.title = String(p.title);
    return true;
  }

  onClosed(payload) {
    const p = payload || {};
    const threadId = String(p.threadId || '');
    const rec = this.tabs.get(threadId);
    if (!rec) return false;
    if (p.tabId && rec.tabId && String(p.tabId) !== rec.tabId) return false;
    this.tabs.delete(threadId);
    return true;
  }

  // ---- approval ---------------------------------------------------------------

  askEnabled() {
    const conf = (this.deps.settings() || {}).browserAgent || {};
    return conf.ask !== false;
  }

  async ensureAllowed(threadId, url) {
    if (!this.askEnabled()) return true;
    const host = hostOf(url);
    if (this.alwaysHosts.has(host)) return true;
    const granted = this.sessionGrants.get(threadId);
    if (granted && granted.has(host)) return true;
    const id = `ba_${process.pid}_${++this.seq}`;
    const question = this.t('AI 想在内置浏览器中打开 {0} 并替你操作这个网页。\n\n它会在右侧栏后台运行，不会抢走焦点；你随时可以打开右侧栏看它正在做什么。页面内容和截图会提供给模型。允许吗？', [host]);
    const card = {
      threadId,
      turnId: null,
      itemId: id,
      questions: [{
        id: 'allow',
        header: this.t('内置浏览器'),
        question,
        options: [
          { label: APPROVE, description: this.t('这个会话里，该网站后续操作不再询问') },
          { label: ALWAYS, description: this.t('以后一直允许 AI 操作这个网站') },
          { label: DENY, description: this.t('不打开网页，也不再尝试其他浏览器') }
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
      this.questions.set(id, { threadId, host, resolve, timer });
      try {
        this.deps.serverRequest(id, 'item/tool/requestUserInput', card);
      } catch (err) {
        clearTimeout(timer);
        this.questions.delete(id);
        resolve('');
      }
    });
    if (answer === DENY || !answer) return false;
    if (answer === ALWAYS) {
      this.alwaysHosts.add(host);
      this.saveGrants();
    }
    const set = this.sessionGrants.get(threadId) || new Set();
    set.add(host);
    this.sessionGrants.set(threadId, set);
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
    q.resolve(picked.find((v) => v === APPROVE || v === ALWAYS || v === DENY) || '');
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

  tabFor(threadId) {
    const rec = this.tabs.get(threadId);
    if (!rec) return null;
    const guest = this.webContents.fromId(rec.guestId);
    if (!guest || guest.isDestroyed()) {
      this.tabs.delete(threadId);
      return null;
    }
    return { rec, guest };
  }

  async openTab(threadId, url) {
    if (!threadId) throw new Error(this.t('还没有活动的会话，无法确定内置浏览器标签页属于哪个对话'));
    const existing = this.tabFor(threadId);
    if (existing) {
      if (url && existing.rec.url !== url) await this.navigateGuest(existing.guest, url);
      return existing;
    }
    const requestId = `bo_${process.pid}_${++this.seq}`;
    const rec = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.opening.delete(requestId);
        reject(new Error(this.t('内置浏览器标签页没有在预期时间内创建。请确认 CoCode 窗口没有最小化到托盘。')));
      }, OPEN_TIMEOUT);
      this.opening.set(requestId, { resolve, reject, timer, threadId, url });
      try {
        this.deps.send('browser:agent-open', { threadId, url, requestId });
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

  async closeTab(threadId) {
    const rec = this.tabs.get(threadId);
    if (!rec) return false;
    this.tabs.delete(threadId);
    this.deps.send('browser:agent-close', { threadId, tabId: rec.tabId });
    return true;
  }

  async waitForLoad(guest, ms = LOAD_TIMEOUT) {
    if (!guest.isLoading()) { await sleep(250); return; }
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
    await sleep(250);
  }

  // ---- page driving -----------------------------------------------------------

  async debuggerFor(guest) {
    try {
      const dbg = guest.debugger;
      if (!dbg) return null;
      if (!dbg.isAttached()) dbg.attach('1.3');
      return dbg;
    } catch (_) {
      return null;
    }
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

  async snapshot(guest, maxElements) {
    const script = maxElements && maxElements !== MAX_ELEMENTS
      ? SNAPSHOT_JS.replace(`const MAX = ${MAX_ELEMENTS};`, `const MAX = ${Math.min(300, Math.max(1, Math.floor(maxElements)))};`)
      : SNAPSHOT_JS;
    const data = await this.evaluate(guest, script);
    return data && typeof data === 'object' ? data : { title: guest.getTitle(), url: guest.getURL(), text: '', elements: [] };
  }

  formatSnapshot(data, header) {
    const lines = [];
    if (header) lines.push(header);
    lines.push(`${this.t('标题')}：${clip(data.title || '', 120)}`);
    lines.push(`URL：${clip(data.url || '', 300)}`);
    const elements = Array.isArray(data.elements) ? data.elements : [];
    if (elements.length) {
      lines.push('', this.t('可交互元素（用 ref 操作；页面变化后重新调用 browser_snapshot）：'));
      for (const el of elements) {
        const bits = [`[${el.ref}]`, el.role || el.tag];
        if (el.name) bits.push(`"${clip(el.name, 100)}"`);
        if (el.type) bits.push(`type=${el.type}`);
        if (el.placeholder && el.placeholder !== el.name) bits.push(`placeholder="${clip(el.placeholder, 60)}"`);
        if (el.href) bits.push(`href=${clip(el.href, 160)}`);
        if (typeof el.checked === 'boolean') bits.push(el.checked ? 'checked' : 'unchecked');
        if (el.options) bits.push(`options=${el.options.map((o) => o.label || o.value).join(' | ').slice(0, 200)}`);
        lines.push(bits.join(' '));
      }
    } else {
      lines.push('', this.t('（没有发现可交互元素）'));
    }
    if (data.text) {
      lines.push('', this.t('页面文本：'), clip(data.text, 6000));
    }
    return lines.join('\n');
  }

  async pageState(guest) {
    try {
      const state = await this.evaluate(guest, '({ title: document.title, url: location.href })');
      const rec = this.tabs.get([...this.tabs.keys()].find((k) => this.tabs.get(k).guestId === guest.id));
      if (rec && state) { rec.url = state.url; rec.title = state.title; }
      return state || { title: guest.getTitle(), url: guest.getURL() };
    } catch (_) {
      return { title: guest.getTitle(), url: guest.getURL() };
    }
  }

  async click(guest, ref) {
    const info = await this.evaluate(guest, ELEMENT_JS(ref), { userGesture: true });
    if (!info) throw new Error(this.t('找不到 ref={0} 的元素，请重新调用 browser_snapshot', [ref]));
    const dbg = await this.debuggerFor(guest);
    if (dbg) {
      const x = Math.round(info.x);
      const y = Math.round(info.y);
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    } else {
      const ok = await this.evaluate(guest, `(() => { const el = document.querySelector('[data-cocode-ref="${ref}"]'); if (!el) return false; el.click(); return true; })()`, { userGesture: true });
      if (!ok) throw new Error(this.t('找不到 ref={0} 的元素，请重新调用 browser_snapshot', [ref]));
    }
    await sleep(600);
    return info;
  }

  async type(guest, ref, text) {
    const focused = await this.evaluate(guest, FOCUS_JS(ref), { userGesture: true });
    if (!focused) throw new Error(this.t('ref={0} 的元素无法聚焦', [ref]));
    const dbg = await this.debuggerFor(guest);
    if (dbg) {
      await dbg.sendCommand('Input.insertText', { text: String(text) });
    } else {
      const res = await this.evaluate(guest, SET_VALUE_JS(ref, String(text)), { userGesture: true });
      if (res && res.ok === false) throw new Error(res.error || '输入失败');
    }
    await sleep(150);
  }

  async press(guest, ref, key) {
    const name = String(key || 'Enter');
    const dbg = await this.debuggerFor(guest);
    if (dbg) {
      const map = {
        Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
        Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
        Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
        Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
        ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
        ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
        ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
        ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 }
      };
      const keyInfo = map[name] || (/^[A-Za-z0-9]$/.test(name) ? { code: `Key${name.toUpperCase()}`, windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0), text: name } : { code: name, windowsVirtualKeyCode: 0 });
      await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: keyInfo.code, windowsVirtualKeyCode: keyInfo.windowsVirtualKeyCode, ...(keyInfo.text ? { text: keyInfo.text } : {}) });
      await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: keyInfo.code, windowsVirtualKeyCode: keyInfo.windowsVirtualKeyCode });
    } else {
      const res = await this.evaluate(guest, PRESS_JS(ref, name), { userGesture: true });
      if (res && res.ok === false) throw new Error(res.error || '按键失败');
    }
    await sleep(300);
  }

  async act(guest, args) {
    const action = String(args.action || '').toLowerCase();
    const ref = args.ref === undefined || args.ref === null ? '' : String(args.ref);
    if (action === 'click' || action === 'hover' || action === 'check') {
      if (!ref) throw new Error('这个动作需要 ref');
      const info = await this.click(guest, ref);
      return `${this.t('已点击')} [${ref}] ${info.tag} "${clip(info.name, 80)}"`;
    }
    if (action === 'type') {
      if (!ref) throw new Error('type 需要 ref');
      const text = args.text == null ? '' : String(args.text);
      await this.type(guest, ref, text);
      return `${this.t('已在')} [${ref}] ${this.t('输入')} ${text.length} ${this.t('个字符')}`;
    }
    if (action === 'press') {
      await this.press(guest, ref, args.key || 'Enter');
      return `${this.t('已按键')} ${args.key || 'Enter'}`;
    }
    if (action === 'scroll') {
      const amount = Number.isFinite(Number(args.amount)) ? Number(args.amount) : 600;
      const res = await this.evaluate(guest, SCROLL_JS(amount));
      return `${this.t('已滚动')} ${amount}px（scrollY=${res && res.scrollY}）`;
    }
    if (action === 'select') {
      if (!ref) throw new Error('select 需要 ref');
      const res = await this.evaluate(guest, SET_VALUE_JS(ref, String(args.text == null ? '' : args.text)), { userGesture: true });
      if (res && res.ok === false) throw new Error(res.error || '选择失败');
      return `${this.t('已选择')} [${ref}] = ${clip(res && res.value, 120)}`;
    }
    throw new Error(`不支持的动作：${action}`);
  }

  async screenshot(guest) {
    // capturePage reads the guest's own compositor frame: it is the fast path
    // and keeps working while the tab is parked behind a folded panel. CDP is
    // only the fallback, because Page.captureScreenshot can wait for a frame
    // that a background guest never produces.
    try {
      const image = await timeout(guest.capturePage(), 5000, this.t('截图超时'));
      if (image && !image.isEmpty()) {
        return { data: image.toJPEG(72).toString('base64'), mimeType: 'image/jpeg' };
      }
    } catch (_) {}
    const dbg = await this.debuggerFor(guest);
    if (dbg) {
      const shot = await timeout(dbg.sendCommand('Page.captureScreenshot', {
        format: 'jpeg', quality: 72, fromSurface: true, captureBeyondViewport: false
      }), 10000, this.t('截图超时')).catch(() => null);
      if (shot && shot.data) return { data: shot.data, mimeType: 'image/jpeg' };
    }
    throw new Error(this.t('截图是空的。等页面加载完再试。'));
  }

  async navigateGuest(guest, rawUrl) {
    const url = normalizeUrl(rawUrl);
    await guest.loadURL(url);
    await this.waitForLoad(guest);
    const state = await this.pageState(guest);
    return { url, state };
  }

  // ---- tool dispatch ----------------------------------------------------------

  text(text, isError = false) {
    return { content: [{ type: 'text', text }], isError };
  }

  async callTool(name, args) {
    try {
      if (!toolDefs().some((t) => t.name === name)) throw new Error(`没有这个工具：${name}`);
      const threadId = await this.callerOf(name);
      if (!threadId) {
        return this.text(this.t('没有找到发起调用的会话。请让用户先在 CoCode 里打开一个对话再使用内置浏览器。'), true);
      }
      if (name === 'browser_open') {
        const url = normalizeUrl(args.url);
        const allowed = await this.ensureAllowed(threadId, url);
        if (!allowed) {
          return this.text(this.t('用户没有批准在内置浏览器中打开 {0}。不要再打开系统浏览器、cua-driver 或 Playwright 绕过这个决定；请向用户说明任务需要网页访问。', [hostOf(url)]), true);
        }
        const { rec, guest } = await this.openTab(threadId, url);
        await this.waitForLoad(guest);
        const data = await this.snapshot(guest);
        return this.text(this.formatSnapshot(data, this.t('已在内置浏览器打开（右侧栏标签页 {0}）', [rec.tabId || 'URL'])));
      }
      const tab = this.tabFor(threadId);
      if (!tab) {
        if (name === 'browser_close') return this.text(this.t('当前会话没有 AI 打开的内置浏览器标签页'));
        return this.text(this.t('当前会话还没有内置浏览器标签页。先用 browser_open 打开一个网址。'), true);
      }
      if (name === 'browser_close') {
        await this.closeTab(threadId);
        return this.text(this.t('已关闭内置浏览器标签页'));
      }
      if (name === 'browser_snapshot') {
        const data = await this.snapshot(tab.guest, Number(args.max_elements) || undefined);
        return this.text(this.formatSnapshot(data));
      }
      if (name === 'browser_act') {
        const before = await this.pageState(tab.guest);
        const done = await this.act(tab.guest, args);
        await sleep(350);
        const after = await this.pageState(tab.guest);
        const changed = before && after && (before.url !== after.url || before.title !== after.title)
          ? this.t('\n页面已变化：{0}（{1}）', [clip(after.title, 120), clip(after.url, 300)])
          : '';
        return this.text(`${done}${changed}\n${this.t('需要继续操作时重新调用 browser_snapshot 获取新的 ref。')}`);
      }
      if (name === 'browser_navigate') {
        const { state } = await this.navigateGuest(tab.guest, args.url);
        const data = await this.snapshot(tab.guest);
        return this.text(this.formatSnapshot(data, this.t('已跳转到 {0}（{1}）', [clip(state.title, 120), clip(state.url, 300)])));
      }
      if (name === 'browser_screenshot') {
        const shot = await this.screenshot(tab.guest);
        return {
          content: [
            { type: 'text', text: this.t('当前页面截图：{0}', [clip(tab.guest.getTitle() || tab.rec.title || '', 120)]) },
            { type: 'image', data: shot.data, mimeType: shot.mimeType }
          ],
          isError: false
        };
      }
      throw new Error(`没有这个工具：${name}`);
    } catch (err) {
      return this.text(this.t('内置浏览器操作失败：{0}', [err.message]), true);
    }
  }
}

module.exports = {
  BrowserAgent, SERVER_NAME, toolDefs, normalizeUrl, hostOf, SNAPSHOT_JS, ELEMENT_JS, APPROVE, ALWAYS, DENY
};

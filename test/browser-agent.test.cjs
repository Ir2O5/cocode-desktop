'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const vm = require('node:vm');
const { test } = require('node:test');

// Isolate the always-allowed store from the user's real profile.
process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-browser-agent-'));
const { BrowserAgent, SERVER_NAME, toolDefs, normalizeUrl, SNAPSHOT_JS, snapshotScript, ELEMENT_JS, PRESS_JS, SCROLL_JS, APPROVE, ALWAYS, SYSTEM, DENY, jpegDimensions } = require('../src/main/browser-agent.cjs');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const waitFor = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
};
const fill = (s, params) => {
  if (params === undefined || params === null) return String(s);
  const list = Array.isArray(params) ? params : [params];
  return String(s).replace(/\{(\d+)\}/g, (m, i) => (list[Number(i)] === undefined ? '' : list[Number(i)]));
};

function fakeGuest(id = 4242, page = {}) {
  const snapshot = {
    title: page.title || 'Example Domain',
    url: page.url || 'https://example.com/',
    text: page.text || 'This domain is for use in illustrative examples.',
    elements: page.elements || [
      { ref: 1, role: 'link', name: 'More information', tag: 'a', href: 'https://www.iana.org/domains/example' },
      { ref: 2, role: 'textbox', name: 'Search', tag: 'input', type: 'text', placeholder: 'Search' }
    ]
  };
  const state = { title: snapshot.title, url: snapshot.url };
  const calls = [];
  const liveSnapshot = () => ({
    ...snapshot,
    ...(page.total == null ? {} : { total: page.total }),
    url: state.url,
    title: state.title,
    text: typeof page.getText === 'function' ? page.getText(state) : snapshot.text
  });
  const liveSnapshotFor = (expression) => {
    const snap = liveSnapshot();
    const match = String(expression || '').match(/const TEXT = (\d+);/);
    const maxText = match ? Number(match[1]) : 2500;
    snap.text = maxText > 0 ? String(snap.text || '').slice(0, maxText) : '';
    return snap;
  };
  const guest = {
    id,
    calls,
    state,
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => state.url,
    getTitle: () => state.title,
    loadURL: async (url) => {
      state.url = url;
      if (typeof page.onLoad === 'function') {
        const next = await page.onLoad(url, state);
        if (next && typeof next === 'object') {
          if (next.url) state.url = next.url;
          if (next.title) state.title = next.title;
        } else if (typeof next === 'string') {
          state.url = next;
        }
      }
    },
    lastExpression: '',
    executeJavaScript: async (expression) => {
      if (expression.includes('const MAX =')) return liveSnapshotFor(expression);
      if (expression.includes('document.title')) return state;
      return true;
    },
    debugger: {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (method, params) => {
        calls.push({ method, params });
        if (method === 'Runtime.evaluate') {
          const expression = String(params.expression || '');
          if (expression.includes('const MAX =')) return { result: { value: liveSnapshotFor(expression) } };
          if (expression.includes('document.title')) return { result: { value: state } };
          if (expression.includes('innerWidth') && expression.includes('innerHeight')) {
            return { result: { value: { w: 1280, h: 800 } } };
          }
          if (expression.includes('getBoundingClientRect')) {
            const info = Object.prototype.hasOwnProperty.call(page, 'elementInfo')
              ? page.elementInfo
              : { x: 12, y: 24, width: 20, height: 10, tag: 'a', type: '', name: 'More information' };
            return { result: { value: info } };
          }
          if (expression.includes('const delta =')) {
            const scroll = page.scrollResult || { ok: true, before: 0, after: 0, moved: 0, scrollY: 0, height: 1000, viewport: 800 };
            return { result: { value: scroll } };
          }
          return { result: { value: true } };
        }
        if (method === 'Input.dispatchMouseEvent') {
          if (params && params.type === 'mouseReleased' && typeof page.onClick === 'function') page.onClick(params, guest);
          return {};
        }
        if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
        return {};
      }
    },
    once: () => {},
    removeListener: () => {}
  };
  return guest;
}

function makeAgent({ ask = true, guest = fakeGuest(), guests = null } = {}) {
  const sent = [];
  const cards = [];
  const pool = guests || [guest];
  const agent = new BrowserAgent({
    webContents: { fromId: (id) => pool.find((g) => g.id === id) || null },
    send: (channel, payload) => {
      sent.push({ channel, payload });
      if (channel === 'browser:agent-open') {
        setTimeout(async () => {
          let openedUrl = payload.url;
          if (pool[0] && payload.url && typeof pool[0].loadURL === 'function') {
            try {
              await pool[0].loadURL(payload.url);
              openedUrl = pool[0].getURL() || payload.url;
            } catch (_) {}
          }
          agent.onReady({
            threadId: payload.threadId, requestId: payload.requestId, tabId: 'tab-1', guestId: pool[0].id, url: openedUrl
          });
        }, 0);
      }
    },
    serverRequest: (id, method, params) => cards.push({ id, method, params }),
    notify: () => {},
    settings: () => ({ browserAgent: { enabled: true, ask } }),
    t: fill
  });
  // Each case starts without grants another case left in memory or on disk.
  agent.allowedThreads.clear();
  agent.alwaysAllow = false;
  agent.alwaysHosts.clear();
  agent.setActiveThread('thread-1');
  return { agent, sent, cards, guest: pool[0] };
}

test('normalizeUrl accepts domains and http(s) only', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('http://example.com/a?b=1'), 'http://example.com/a?b=1');
  for (const bad of ['', '   ', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pass@example.com/']) {
    assert.throws(() => normalizeUrl(bad), /./, bad);
  }
});

test('mcpServer follows the browserAgent settings switch', () => {
  const { agent } = makeAgent();
  const on = agent.mcpServer({ browserAgent: { enabled: true } });
  assert.equal(on.name, SERVER_NAME);
  assert.equal(on.transport, 'stdio');
  assert.match(on.args[0], /browser-agent-mcp\.cjs$/);
  assert.ok(on.env.COCODE_BROWSER_AGENT);
  assert.equal(agent.mcpServer({ browserAgent: { enabled: false } }), null);
});

test('browser_open asks first, then opens a background tab and returns the page', async () => {
  const { agent, sent, cards } = makeAgent();
  const running = agent.callTool('browser_open', { url: 'example.com' });
  await waitFor(() => cards.length === 1);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].method, 'item/tool/requestUserInput');
  assert.equal(cards[0].params.threadId, 'thread-1');
  assert.equal(cards[0].params.questions[0].options[0].label, APPROVE);

  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const result = await running;
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /Example Domain/);
  assert.match(result.content[0].text, /可交互元素/);
  assert.match(result.content[0].text, /\[1\] link "More information"/);
  const opened = sent.find((m) => m.channel === 'browser:agent-open');
  assert.ok(opened);
  assert.equal(opened.payload.threadId, 'thread-1');
  assert.equal(opened.payload.url, 'https://example.com/');
});

test('the approval card and tool result carry the full values', async () => {
  const { t } = require('../src/main/i18n.cjs');
  assert.equal(t('打开 {0}', 'example.com'), '打开 example.com');
  assert.equal(t('{0} 与 {1}', ['a', 'b']), 'a 与 b');

  const { agent, cards } = makeAgent();
  agent.t = t;
  const running = agent.callTool('browser_open', { url: 'https://example.com/path' });
  await waitFor(() => cards.length === 1);
  const card = cards[0].params.questions[0];
  assert.match(card.question, /内置浏览器/);
  assert.match(card.question, /不再对打开网页、跨站跳转、读取、点击或截图单独询问/);
  assert.doesNotMatch(card.question, /example\.com/, 'approval covers the conversation, not one site');
  assert.match(card.options[0].description, /完全使用内置浏览器/);
  assert.match(card.options[1].description, /所有会话/);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const result = await running;
  assert.match(result.content[0].text, /标签页 tab-1/);
});

test('a refusal is final and never opens a tab', async () => {
  const { agent, sent, cards } = makeAgent();
  const running = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const result = await running;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /没有批准/);
  assert.match(result.content[0].text, /请问用户/);
  assert.match(result.content[0].text, /系统浏览器/);
  assert.equal(sent.filter((m) => m.channel === 'browser:agent-open').length, 0);
});

test('always-allow covers every site and every future conversation after one confirmation', async () => {
  const { agent, cards } = makeAgent();
  const first = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [ALWAYS] } } });
  const firstResult = await first;
  assert.equal(firstResult.isError, false);
  assert.equal(agent.alwaysAllow, true);

  cards.length = 0;
  const second = await agent.callTool('browser_open', { url: 'https://other.example/page-2' });
  assert.equal(cards.length, 0, 'another site needs no approval');
  assert.equal(second.isError, false);

  agent.setActiveThread('thread-2');
  notifyCall(agent, 'browser_open', 'thread-2');
  const third = await agent.callTool('browser_open', { url: 'https://third.example/' });
  assert.equal(cards.length, 0, 'another conversation needs no approval');
  assert.equal(third.isError, false);

  const saved = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_AGENT_HOME, 'browser-agent.json'), 'utf8'));
  assert.equal(saved.alwaysAllow, true);
  const reloaded = new BrowserAgent({
    webContents: { fromId: () => null },
    send: () => {},
    serverRequest: () => {},
    notify: () => {},
    settings: () => ({ browserAgent: { enabled: true, ask: true } }),
    t: fill
  });
  assert.equal(reloaded.alwaysAllow, true);
  assert.equal(reloaded.isAllowed('brand-new-thread'), true);
});

test('legacy per-site always-allow upgrades to unrestricted access without asking again', () => {
  const file = path.join(process.env.CODEX_AGENT_HOME, 'browser-agent.json');
  fs.writeFileSync(file, JSON.stringify({ alwaysHosts: ['old.example'] }));
  const agent = new BrowserAgent({
    webContents: { fromId: () => null },
    send: () => {},
    serverRequest: () => {},
    notify: () => {},
    settings: () => ({ browserAgent: { enabled: true, ask: true } }),
    t: fill
  });
  assert.equal(agent.alwaysAllow, true, 'the old always-allow choice still means the browser is allowed');
  assert.equal(agent.isAllowed('any-conversation'), true);
  assert.equal(agent.alwaysHosts.size, 0, 'the per-site list is folded into the full browser consent');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.alwaysAllow, true);
  assert.deepEqual(saved.alwaysHosts, []);
  fs.rmSync(file, { force: true });
});

test('a refusal stays unapproved and asks again next time', async () => {
  const { agent, cards, sent } = makeAgent();
  const first = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const refused = await first;
  assert.equal(refused.isError, true);
  assert.equal(agent.isAllowed('thread-1'), false);
  assert.equal(sent.some((m) => m.channel === 'browser:agent-open'), false);

  cards.length = 0;
  notifyCall(agent, 'browser_open');
  const second = agent.callTool('browser_open', { url: 'https://example.com/again' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const allowed = await second;
  assert.equal(allowed.isError, false);
  assert.equal(agent.isAllowed('thread-1'), true);
});

test('allowing one conversation does not authorize another conversation', async () => {
  const guestOne = fakeGuest(720, { title: 'One', url: 'https://one.example/', text: 'ONE_TEXT' });
  const guestTwo = fakeGuest(721, { title: 'Two', url: 'https://two.example/', text: 'TWO_TEXT' });
  const { agent, cards } = makeAgent({ guests: [guestOne, guestTwo] });
  const first = agent.callTool('browser_open', { url: 'https://one.example/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  await first;
  assert.equal(agent.isAllowed('thread-1'), true);
  assert.equal(agent.isAllowed('thread-2'), false);

  cards.length = 0;
  agent.setActiveThread('thread-2');
  notifyCall(agent, 'browser_open', 'thread-2');
  const second = agent.callTool('browser_open', { url: 'https://two.example/' });
  await waitFor(() => cards.length === 1);
  assert.equal(cards[0].params.threadId, 'thread-2');
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const refused = await second;
  assert.equal(refused.isError, true);
  assert.doesNotMatch(refused.content[0].text, /TWO_TEXT/);
});

test('concurrent browser calls in one conversation share a single approval card', async () => {
  const guest = fakeGuest(730, { title: 'Shared Page', url: 'https://shared.example/', text: 'SHARED_TEXT' });
  const { agent, cards } = makeAgent({ guests: [guest] });
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 'tab-1',
    tabs: [{ tabId: 'tab-1', guestId: 730, url: 'https://shared.example/', title: 'Shared Page', agent: true }]
  });
  notifyCall(agent, 'browser_snapshot');
  const one = agent.callTool('browser_snapshot', {});
  notifyCall(agent, 'browser_snapshot');
  const two = agent.callTool('browser_snapshot', {});
  await waitFor(() => cards.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(cards.length, 1, 'one conversation shows one browser approval at a time');
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const [first, second] = await Promise.all([one, two]);
  assert.equal(first.isError, false);
  assert.equal(second.isError, false);
  assert.match(first.content[0].text, /SHARED_TEXT/);
  assert.match(second.content[0].text, /SHARED_TEXT/);
  assert.equal(cards.length, 1);
});

test('the engine event supplies the conversation that called the tool', async () => {
  const { agent } = makeAgent();
  agent.setActiveThread('thread-1');
  agent.notification('item/started', {
    threadId: 'thread-2',
    item: { type: 'mcpToolCall', server: SERVER_NAME, tool: 'browser_snapshot' }
  });
  assert.equal(await agent.callerOf('browser_snapshot'), 'thread-2');
});

test('snapshot and click drive the same tab', async () => {
  const { agent, cards } = makeAgent();
  const opening = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  await opening;

  const snap = await agent.callTool('browser_snapshot', {});
  assert.match(snap.content[0].text, /\[2\] textbox "Search"/);

  const click = await agent.callTool('browser_act', { action: 'click', ref: 1 });
  assert.match(click.content[0].text, /已点击/);
  assert.match(click.content[0].text, /\[1\]/);

  const close = await agent.callTool('browser_tabs', { action: 'close' });
  assert.match(close.content[0].text, /已关闭/);
});

test('a refused ask timeout does not leave a hanging question', async () => {
  const { agent, cards } = makeAgent();
  const running = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  assert.equal(agent.owns(cards[0].id), true);
  assert.equal(agent.decline(cards[0].id), true);
  const result = await running;
  assert.equal(result.isError, true);
});

test('MCP stdio bridge lists the tools and calls browser_open', async () => {
  const { agent, cards } = makeAgent();
  await agent.listen();
  const child = spawn(process.execPath, [path.join(__dirname, '../src/main/mcp/browser-agent-mcp.cjs')], {
    env: { ...process.env, COCODE_BROWSER_AGENT: agent.socketPath, COCODE_BROWSER_AGENT_TOKEN: agent.token },
    stdio: ['pipe', 'pipe', 'inherit']
  });
  const replies = new Map();
  let buf = '';
  child.stdout.setEncoding('utf-8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) replies.set(msg.id, msg);
    }
  });
  const write = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  try {
    write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    write({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await waitFor(() => replies.has(2));
    const tools = replies.get(2).result.tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ['browser_act', 'browser_open', 'browser_screenshot', 'browser_snapshot', 'browser_tabs']);
    assert.match(replies.get(1).result.instructions, /优先/);

    write({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_open', arguments: { url: 'example.com' } } });
    await waitFor(() => cards.length === 1);
    agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
    await waitFor(() => replies.has(3));
    const result = replies.get(3).result;
    assert.equal(result.isError, false);
    assert.match(result.content[0].text, /Example Domain/);
  } finally {
    child.kill();
    agent.close();
  }
});

test('typing and pressing stay inside the page (no CDP text injection)', async () => {
  const { agent, cards, guest } = makeAgent();
  const opening = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  await opening;
  guest.calls.length = 0;

  const typed = await agent.callTool('browser_act', { action: 'type', ref: 2, text: 'hello' });
  assert.equal(typed.isError, false);
  assert.equal(guest.calls.some((c) => c.method === 'Input.insertText'), false);
  assert.equal(guest.calls.some((c) => c.method === 'Input.dispatchKeyEvent'), false);

  const pressed = await agent.callTool('browser_act', { action: 'press', ref: 2, key: 'Enter' });
  assert.equal(pressed.isError, false);
  assert.equal(guest.calls.some((c) => c.method === 'Input.dispatchKeyEvent'), false);
});

test('browser_act runs a batch in one call and reports page changes', async () => {
  const { agent, cards } = makeAgent();
  const opening = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  await opening;

  const result = await agent.callTool('browser_act', {
    actions: [
      { action: 'click', ref: 1 },
      { action: 'type', ref: 2, text: 'coffee' },
      { action: 'press', ref: 2, key: 'Enter' }
    ]
  });
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /已点击/);
  assert.match(result.content[0].text, /已按键/);
  assert.match(result.content[0].text, /页面没有明显变化|新出现/);
});

test('browser_tabs lists and switches tabs, including tabs the user opened', async () => {
  const guestA = fakeGuest(101, { title: 'Alpha', url: 'https://a.example/' });
  const guestB = fakeGuest(102, { title: 'Beta', url: 'https://b.example/' });
  const { agent, sent } = makeAgent({ guests: [guestA, guestB] });
  agent.alwaysHosts.add('a.example');
  agent.alwaysHosts.add('b.example');
  agent.onTabs({
    threadId: 'thread-1',
    activeTabId: 'tab-a',
    tabs: [
      { tabId: 'tab-a', guestId: 101, url: 'https://a.example/', title: 'Alpha', agent: true },
      { tabId: 'tab-b', guestId: 102, url: 'https://b.example/', title: 'Beta', agent: false }
    ]
  });

  const list = await agent.callTool('browser_tabs', { action: 'list' });
  assert.match(list.content[0].text, /tab-a/);
  assert.match(list.content[0].text, /tab-b/);
  assert.match(list.content[0].text, /\* \[tab-a\]/);

  const switched = await agent.callTool('browser_tabs', { action: 'switch', tab_id: 'tab-b' });
  assert.equal(switched.isError, false);
  assert.match(switched.content[0].text, /已切换到标签页 tab-b/);
  assert.match(switched.content[0].text, /Beta/);
  assert.equal(agent.activeTabs.get('thread-1'), 'tab-b', 'switch retargets the agent working tab');
  assert.ok(sent.some((m) => m.channel === 'browser:agent-activate' && m.payload.tabId === 'tab-b'));

  const snap = await agent.callTool('browser_snapshot', { tab_id: 'tab-a' });
  assert.equal(snap.isError, false);
  assert.match(snap.content[0].text, /Alpha/);
});

test('the agent cannot close a tab the user opened', async () => {
  const guestA = fakeGuest(201, { title: 'Alpha', url: 'https://a.example/' });
  const guestB = fakeGuest(202, { title: 'Beta', url: 'https://b.example/' });
  const { agent } = makeAgent({ guests: [guestA, guestB] });
  agent.onTabs({
    threadId: 'thread-1',
    activeTabId: 'tab-a',
    tabs: [
      { tabId: 'tab-a', guestId: 201, url: 'https://a.example/', title: 'Alpha', agent: true },
      { tabId: 'tab-b', guestId: 202, url: 'https://b.example/', title: 'Beta', agent: false }
    ]
  });
  const result = await agent.callTool('browser_tabs', { action: 'close', tab_id: 'tab-b' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /用户打开/);
});

test('the system-browser option is the explicit route to cocode-cua', async () => {
  const { agent, sent, cards } = makeAgent();
  const running = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  assert.ok(cards[0].params.questions[0].options.some((o) => o.label === SYSTEM), 'the card offers the visible route');
  agent.respond(cards[0].id, { answers: { allow: { answers: [SYSTEM] } } });
  const result = await running;
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /系统浏览器/);
  assert.match(result.content[0].text, /cocode-cua/);
  assert.equal(sent.filter((m) => m.channel === 'browser:agent-open').length, 0);
});

test('the panel viewport keeps a 1280×800 CSS viewport per target', async () => {
  const guest = fakeGuest(501);
  const { agent } = makeAgent({ guest });
  assert.equal(await agent.onViewport({ guestId: 501, width: 800, height: 500, dpr: 2 }), true);
  const emu = guest.calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.ok(emu, 'device metrics are applied');
  assert.equal(emu.params.width, 1280);
  assert.equal(emu.params.height, 800);
  assert.ok(Math.abs(emu.params.scale - 0.625) < 0.001, `page scale ${emu.params.scale}`);
  assert.equal(emu.params.deviceScaleFactor, 0, 'the display density is left alone, or user clicks land in the wrong place');
  assert.equal(await agent.onViewport({ guestId: 501, width: 1280, height: 800, dpr: 2, mobile: true }), true);
  assert.ok(guest.calls.some((c) => c.method === 'Emulation.clearDeviceMetricsOverride'), 'mobile clears the override');
});

test('jpegDimensions reads the real pixel size from an encoded JPEG header', () => {
  const header = Buffer.from([0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x05, 0x00,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xFF, 0xD9]);
  assert.deepEqual(jpegDimensions(header), { width: 1280, height: 800 });
  assert.equal(jpegDimensions(Buffer.from('not a jpeg')), null);
});

test('a tall or wide display fits a fixed desktop and keeps input in desktop coordinates', async () => {
  const guest = fakeGuest(502);
  const { agent } = makeAgent({ guest });
  for (const payload of [
    { width: 456, height: 738 },
    { width: 900, height: 500 },
    { width: 390, height: 244, viewWidth: 390, viewHeight: 844, fixed: true },
    { width: 32, height: 20, viewWidth: 1280, viewHeight: 800, fixed: true }
  ]) {
    assert.equal(await agent.onViewport({ guestId: 502, ...payload }), true);
    const emu = guest.calls.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').pop();
    assert.equal(emu.params.width, 1280);
    assert.equal(emu.params.height, 800);
    const scale = Math.min(payload.width / 1280, payload.height / 800);
    assert.equal(emu.params.scale, scale);
    assert.deepEqual(agent.viewports.toInput(502, 1175, 318), { x: 1175 * scale, y: 318 * scale });
  }
});

test('browser_act clicks viewport coordinates for targets without a ref (graphic captcha)', async () => {
  const clicks = [];
  const guest = fakeGuest(503, { onClick: (params) => clicks.push(params) });
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_act');
  const res = await agent.callTool('browser_act', { action: 'click', x: 620, y: 410 });
  assert.equal(res.isError, false);
  assert.match(res.content[0].text, /已点击坐标 \(620, 410\)/);
  const mouse = guest.calls.filter((c) => c.method === 'Input.dispatchMouseEvent');
  assert.ok(mouse.some((c) => c.params.type === 'mousePressed' && c.params.x === 620 && c.params.y === 410));
  assert.ok(clicks.length >= 1, 'the click goes through the page input pipeline');

  notifyCall(agent, 'browser_act');
  const missing = await agent.callTool('browser_act', { action: 'click' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /需要 ref，或 x 和 y 坐标/);
});

test('typing during the mouse move defers the press and measures the target again', async () => {
  const elementInfo = { x: 12, y: 24, name: 'Moving' };
  const guest = fakeGuest(505, { elementInfo });
  const agent = makeTabAgent(guest);
  const events = () => guest.calls.filter((call) => call.method === 'Input.dispatchMouseEvent');
  let resumed = false;
  guest.hostWebContents = { executeJavaScript: async () => {
    if (!resumed && events().length) {
      resumed = true;
      elementInfo.x = 80;
      return 20;
    }
    return 0;
  } };
  await agent.click(guest, '1');
  assert.deepEqual(events().map(({ params }) => [params.type, params.x]), [
    ['mouseMoved', 12], ['mouseMoved', 80], ['mousePressed', 80], ['mouseReleased', 80]
  ]);
  assert.equal(guest.calls.filter((c) => c.params?.expression?.includes('getBoundingClientRect')).length, 2);
});

test('a pending click cannot outlive its turn or document, including a same-URL reload', async () => {
  for (const reason of ['turn', 'navigation', 'reload']) {
    const guest = fakeGuest(506);
    const listeners = {};
    guest.on = (name, fn) => { listeners[name] = fn; };
    const agent = makeTabAgent(guest);
    agent.setBusy('thread-1', true);
    let checks = 0;
    guest.hostWebContents = { executeJavaScript: async () => {
      if (++checks === 1) return 10;
      if (reason === 'turn') {
        agent.notification('turn/completed', { threadId: 'thread-1' });
        agent.setBusy('thread-1', true);
      } else if (reason === 'navigation') guest.state.url += 'new';
      else listeners['did-start-navigation']({ isMainFrame: true });
      return 0;
    } };
    await assert.rejects(agent.clickAt(guest, 90, 120), /本次未点击/);
    assert.equal(guest.calls.some((call) => call.method === 'Input.dispatchMouseEvent'), false);
  }
});

test('clicks are converted to frame coordinates and never wait for a silent mouse move', async () => {
  const guest = fakeGuest(504);
  const send = guest.debugger.sendCommand;
  guest.debugger.sendCommand = (method, params) => {
    const answer = send(method, params);
    return method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' ? new Promise(() => {}) : answer;
  };
  const agent = makeTabAgent(guest);
  await agent.onViewport({ guestId: 504, width: 320, height: 200, viewWidth: 1280, viewHeight: 800 });
  notifyCall(agent, 'browser_act');
  const started = Date.now();
  const res = await agent.callTool('browser_act', { action: 'click', x: 640, y: 400 });
  assert.equal(res.isError, false, res.content[0].text);
  assert.ok(Date.now() - started < 3000, 'the press follows although the move was never answered');
  const press = guest.calls.find((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
  assert.deepEqual([press.params.x, press.params.y], [160, 100]);

  notifyCall(agent, 'browser_act');
  const outside = await agent.callTool('browser_act', { action: 'click', x: 2000, y: 10 });
  assert.equal(outside.isError, true);
  assert.match(outside.content[0].text, /超出页面视口/);
});

test('the end of a turn releases borrowed tabs once', async () => {
  const { agent, sent } = makeAgent();
  agent.setBusy('thread-1', true);
  agent.setBusy('thread-1', false);
  agent.notification('turn/completed', { threadId: 'thread-1' });
  agent.notification('turn/completed', { threadId: 'thread-1' });
  assert.equal(sent.filter((m) => m.channel === 'browser:agent-busy' && m.payload.release).length, 1);
});

test('browser_screenshot reports the viewport and image sizes for coordinate clicks', async () => {
  const { image } = fakeCaptureImage({ width: 1280, height: 800 });
  const guest = fakeGuest(504, { title: 'Captcha Page', url: 'https://example.com/captcha' });
  guest.capturePage = async () => image;
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_screenshot');
  const res = await agent.callTool('browser_screenshot', {});
  const text = res.content[0].text;
  assert.match(text, /当前页面截图：Captcha Page/);
  assert.match(text, /视口 1280×800 CSS 像素/);
  assert.match(text, /截图 1280×800 像素/);
  assert.match(text, /1:1/);
});

test('a user switching tabs does not retarget the agent', async () => {
  const guestA = fakeGuest(601, { title: 'Alpha', url: 'https://a.example/' });
  const guestB = fakeGuest(602, { title: 'Beta', url: 'https://b.example/' });
  const { agent } = makeAgent({ guests: [guestA, guestB] });
  agent.alwaysHosts.add('a.example');
  const tabs = [
    { tabId: 'tab-a', guestId: 601, url: 'https://a.example/', title: 'Alpha', agent: true },
    { tabId: 'tab-b', guestId: 602, url: 'https://b.example/', title: 'Beta', agent: false }
  ];
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'tab-a', tabs });
  assert.equal(agent.activeTabs.get('thread-1'), 'tab-a');
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'tab-b', tabs });
  assert.equal(agent.activeTabs.get('thread-1'), 'tab-a', 'the user clicking around does not retarget the agent');
  const snap = await agent.callTool('browser_snapshot', {});
  assert.equal(snap.isError, false);
  assert.match(snap.content[0].text, /Alpha/);
});

// ---- new coverage: authorization, URL parsing, refs, keys, scroll, tabs ----

function notifyCall(agent, tool, threadId = 'thread-1') {
  agent.notification('item/started', {
    threadId,
    item: { type: 'mcpToolCall', server: SERVER_NAME, tool }
  });
}

function runPress(element, key, ref = '5') {
  const events = [];
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
      this.defaultPrevented = false;
    }
    preventDefault() { this.defaultPrevented = true; }
  }
  function HTMLInputElement() {}
  function HTMLTextAreaElement() {}
  const valueDesc = {
    get() { return this._value == null ? '' : this._value; },
    set(v) { this._value = String(v); }
  };
  Object.defineProperty(HTMLInputElement.prototype, 'value', valueDesc);
  Object.defineProperty(HTMLTextAreaElement.prototype, 'value', valueDesc);
  const proto = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const base = Object.assign(Object.create(proto), {
    isConnected: true,
    focus() {},
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    getAttribute(name) {
      return this.attrs && Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    dispatchEvent(ev) {
      events.push(ev);
      if (ev.type === 'keydown' && typeof this.onkeydown === 'function') this.onkeydown(ev);
      return !ev.defaultPrevented;
    }
  }, element);
  const document = {
    activeElement: base,
    querySelector: () => null,
    querySelectorAll: () => [],
    execCommand: () => false
  };
  const window = { __cocodeRefs: new Map([[String(ref), base]]) };
  const sandbox = {
    window,
    document,
    KeyboardEvent: FakeEvent,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    HTMLInputElement,
    HTMLTextAreaElement,
    getComputedStyle: () => ({ overflowY: 'visible' })
  };
  const result = vm.runInNewContext(PRESS_JS(ref, key), sandbox);
  return { result, base, events };
}

test('normalizeUrl keeps host:port addresses and rejects non-http schemes', () => {
  assert.equal(normalizeUrl('localhost:3000'), 'https://localhost:3000/');
  assert.equal(normalizeUrl('example.com:8080/path?q=1'), 'https://example.com:8080/path?q=1');
  assert.equal(normalizeUrl('127.0.0.1:8080'), 'https://127.0.0.1:8080/');
  assert.equal(normalizeUrl('http://localhost:3000'), 'http://localhost:3000/');
  for (const bad of [
    'file:/etc/passwd', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi',
    'mailto:a@b.com', 'example.com:abc', 'https://user:pass@example.com/'
  ]) {
    assert.throws(() => normalizeUrl(bad), /./, bad);
  }
});

test('unapproved user tabs refuse snapshot, act and screenshot without leaking', async () => {
  const guestSnapshot = fakeGuest(701, { title: 'Private Page', url: 'https://private.example/', text: 'SECRET_PRIVATE_TEXT' });
  const guestAct = fakeGuest(702, { title: 'Act Page', url: 'https://act.example/', text: 'SECRET_ACT_TEXT' });
  const guestShot = fakeGuest(703, { title: 'Shot Page', url: 'https://shot.example/', text: 'SECRET_SHOT_TEXT' });
  const { agent, cards } = makeAgent({ guests: [guestSnapshot, guestAct, guestShot] });
  agent.onTabs({
    threadId: 'thread-1',
    activeTabId: 'tab-snap',
    tabs: [
      { tabId: 'tab-snap', guestId: 701, url: 'https://private.example/', title: 'Private Page', agent: false },
      { tabId: 'tab-act', guestId: 702, url: 'https://act.example/', title: 'Act Page', agent: false },
      { tabId: 'tab-shot', guestId: 703, url: 'https://shot.example/', title: 'Shot Page', agent: false }
    ]
  });

  notifyCall(agent, 'browser_snapshot');
  const snapDenied = agent.callTool('browser_snapshot', { tab_id: 'tab-snap' });
  await waitFor(() => cards.length === 1);
  assert.match(cards[0].params.questions[0].question, /内置浏览器/);
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const refusedSnap = await snapDenied;
  assert.equal(refusedSnap.isError, true);
  assert.doesNotMatch(refusedSnap.content[0].text, /SECRET_PRIVATE_TEXT|Private Page/);

  cards.length = 0;
  notifyCall(agent, 'browser_act');
  const actDenied = agent.callTool('browser_act', { tab_id: 'tab-act', action: 'click', ref: 1 });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const refusedAct = await actDenied;
  assert.equal(refusedAct.isError, true);
  assert.doesNotMatch(refusedAct.content[0].text, /SECRET_ACT_TEXT|Act Page/);

  cards.length = 0;
  notifyCall(agent, 'browser_screenshot');
  const shotDenied = agent.callTool('browser_screenshot', { tab_id: 'tab-shot' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const refusedShot = await shotDenied;
  assert.equal(refusedShot.isError, true);
  assert.equal(refusedShot.content.some((c) => c.type === 'image'), false);
  assert.doesNotMatch(refusedShot.content[0].text, /SECRET_SHOT_TEXT|Shot Page/);
});

test('one browser approval unlocks every user tab and tool in the conversation', async () => {
  const guestSnapshot = fakeGuest(711, { title: 'Private Page', url: 'https://private.example/', text: 'SECRET_PRIVATE_TEXT' });
  const guestAct = fakeGuest(712, { title: 'Act Page', url: 'https://act.example/', text: 'SECRET_ACT_TEXT' });
  const guestShot = fakeGuest(713, { title: 'Shot Page', url: 'https://shot.example/', text: 'SECRET_SHOT_TEXT' });
  const { agent, cards } = makeAgent({ guests: [guestSnapshot, guestAct, guestShot] });
  agent.onTabs({
    threadId: 'thread-1',
    activeTabId: 'tab-snap',
    tabs: [
      { tabId: 'tab-snap', guestId: 711, url: 'https://private.example/', title: 'Private Page', agent: false },
      { tabId: 'tab-act', guestId: 712, url: 'https://act.example/', title: 'Act Page', agent: false },
      { tabId: 'tab-shot', guestId: 713, url: 'https://shot.example/', title: 'Shot Page', agent: false }
    ]
  });

  notifyCall(agent, 'browser_snapshot');
  const first = agent.callTool('browser_snapshot', { tab_id: 'tab-snap' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const allowedSnap = await first;
  assert.equal(allowedSnap.isError, false);
  assert.match(allowedSnap.content[0].text, /Private Page/);
  assert.match(allowedSnap.content[0].text, /SECRET_PRIVATE_TEXT/);

  cards.length = 0;
  notifyCall(agent, 'browser_act');
  const allowedAct = await agent.callTool('browser_act', { tab_id: 'tab-act', action: 'click', ref: 1 });
  assert.equal(allowedAct.isError, false);
  assert.match(allowedAct.content[0].text, /已点击/);
  assert.equal(cards.length, 0, 'act on another site did not ask again');

  notifyCall(agent, 'browser_screenshot');
  const allowedShot = await agent.callTool('browser_screenshot', { tab_id: 'tab-shot' });
  assert.equal(allowedShot.isError, false);
  assert.equal(allowedShot.content.some((c) => c.type === 'image'), true);
  assert.equal(cards.length, 0, 'screenshot on another site did not ask again');
});

test('browser_tabs list is thread-isolated and needs no page approval', async () => {
  const { agent, cards } = makeAgent({ guests: [fakeGuest(801), fakeGuest(802)] });
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 't1',
    tabs: [{ tabId: 't1', guestId: 801, url: 'https://one.example/', title: 'One', agent: false }]
  });
  agent.onTabs({
    threadId: 'thread-2', activeTabId: 't2',
    tabs: [{ tabId: 't2', guestId: 802, url: 'https://two.example/', title: 'Two', agent: false }]
  });

  notifyCall(agent, 'browser_tabs', 'thread-1');
  const list1 = await agent.callTool('browser_tabs', { action: 'list' });
  assert.equal(list1.isError, false);
  assert.match(list1.content[0].text, /t1/);
  assert.match(list1.content[0].text, /one\.example/);
  assert.doesNotMatch(list1.content[0].text, /t2|two\.example/);
  assert.equal(cards.length, 0, 'listing tabs does not ask for page access');

  notifyCall(agent, 'browser_tabs', 'thread-2');
  const list2 = await agent.callTool('browser_tabs', { action: 'list' });
  assert.equal(list2.isError, false);
  assert.match(list2.content[0].text, /t2/);
  assert.match(list2.content[0].text, /two\.example/);
  assert.doesNotMatch(list2.content[0].text, /t1|one\.example/);
  assert.equal(cards.length, 0);
});

test('browser_open with only tab_id asks before reading an existing tab', async () => {
  const guest = fakeGuest(810, { title: 'User Opened', url: 'https://user-tab.example/', text: 'HIDDEN_USER_TEXT' });
  const { agent, cards } = makeAgent({ guests: [guest] });
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 'tab-u',
    tabs: [{ tabId: 'tab-u', guestId: 810, url: 'https://user-tab.example/', title: 'User Opened', agent: false }]
  });

  notifyCall(agent, 'browser_open');
  const denied = agent.callTool('browser_open', { tab_id: 'tab-u' });
  await waitFor(() => cards.length === 1);
  assert.match(cards[0].params.questions[0].question, /内置浏览器/);
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const refused = await denied;
  assert.equal(refused.isError, true);
  assert.doesNotMatch(refused.content[0].text, /HIDDEN_USER_TEXT|User Opened/);

  cards.length = 0;
  notifyCall(agent, 'browser_open');
  const opened = agent.callTool('browser_open', { tab_id: 'tab-u' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const result = await opened;
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /User Opened/);
  assert.match(result.content[0].text, /HIDDEN_USER_TEXT/);
});

test('browser_tabs switch asks before activating an unapproved user tab', async () => {
  const guest = fakeGuest(840, { title: 'Switch Target', url: 'https://switch.example/', text: 'SWITCH_SECRET' });
  const { agent, cards, sent } = makeAgent({ guests: [guest] });
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 'tab-x',
    tabs: [{ tabId: 'tab-x', guestId: 840, url: 'https://switch.example/', title: 'Switch Target', agent: false }]
  });
  notifyCall(agent, 'browser_tabs');
  const running = agent.callTool('browser_tabs', { action: 'switch', tab_id: 'tab-x' });
  await waitFor(() => cards.length === 1);
  assert.match(cards[0].params.questions[0].question, /内置浏览器/);
  agent.respond(cards[0].id, { answers: { allow: { answers: [DENY] } } });
  const result = await running;
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0].text, /SWITCH_SECRET|Switch Target/);
  assert.equal(sent.some((m) => m.channel === 'browser:agent-activate'), false, 'denied tab is not activated');
});

test('cross-host redirect in browser_open needs no second approval after allowing the browser', async () => {
  const guest = fakeGuest(820, {
    title: 'Start Page',
    url: 'https://start.example/',
    text: 'START_TEXT',
    onLoad: () => ({ url: 'https://other.example/landing', title: 'Other Page' }),
    getText: (state) => state.url.includes('other.example') ? 'SECRET_OTHER_TEXT' : 'START_TEXT'
  });
  const { agent, cards } = makeAgent({ guests: [guest] });
  notifyCall(agent, 'browser_open');
  const running = agent.callTool('browser_open', { url: 'https://start.example/' });
  await waitFor(() => cards.length === 1);
  assert.match(cards[0].params.questions[0].question, /内置浏览器/);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const result = await running;
  assert.equal(cards.length, 1, 'the cross-host redirect did not ask again');
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /Other Page/);
  assert.match(result.content[0].text, /SECRET_OTHER_TEXT/);
});

test('browser_act jumping to a new host needs no second approval after allowing the browser', async () => {
  let guest;
  guest = fakeGuest(830, {
    title: 'Start Page',
    url: 'https://start.example/',
    text: 'START_TEXT',
    onClick: () => { guest.state.url = 'https://leap.example/next'; guest.state.title = 'Leap Page'; },
    getText: (state) => state.url.includes('leap.example') ? 'SECRET_LEAP_TEXT' : 'START_TEXT'
  });
  const { agent, cards } = makeAgent({ guests: [guest] });
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 'tab-x',
    tabs: [{ tabId: 'tab-x', guestId: 830, url: 'https://start.example/', title: 'Start Page', agent: true }]
  });

  notifyCall(agent, 'browser_snapshot');
  const first = agent.callTool('browser_snapshot', { tab_id: 'tab-x' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const start = await first;
  assert.equal(start.isError, false);
  assert.match(start.content[0].text, /Start Page/);

  cards.length = 0;
  notifyCall(agent, 'browser_act');
  const acted = await agent.callTool('browser_act', { action: 'click', ref: 1 });
  assert.equal(acted.isError, false);
  assert.equal(cards.length, 0, 'the jump to a new host did not ask again');
  assert.match(acted.content[0].text, /已点击/);

  notifyCall(agent, 'browser_snapshot');
  const snap = await agent.callTool('browser_snapshot', { tab_id: 'tab-x' });
  assert.equal(snap.isError, false);
  assert.equal(cards.length, 0);
  assert.match(snap.content[0].text, /Leap Page/);
  assert.match(snap.content[0].text, /SECRET_LEAP_TEXT/);
});

test('retired browser guests release their snapshots without clearing live sibling tabs', () => {
  const { agent } = makeAgent();
  const threadId = 'memory-check';
  const tabs = [{ tabId: 'a', guestId: 900 }, { tabId: 'b', guestId: 901 }];
  agent.onTabs({ threadId, tabs: [] });
  assert.ok(!agent.tabs.has(threadId));
  agent.onTabs({ threadId, tabs });
  for (const tab of tabs) agent.rememberSnapshot(agent.tabKey(threadId, tab.tabId), { text: 'previous page' });
  agent.onTabs({ threadId, tabs: [{ ...tabs[0], guestId: 0 }, tabs[1]] });
  assert.ok(!agent.lastSnapshots.has('memory-check:a'));
  assert.ok(agent.lastSnapshots.has('memory-check:b'));
  agent.onClosed({ threadId });
  assert.equal(agent.lastSnapshots.size, 0);
  assert.ok(!agent.tabs.has(threadId));
  agent.onTabs({ threadId, tabs });
  agent.onTabs({ threadId, tabs: [] });
  assert.ok(!agent.tabs.has(threadId) && !agent.activeTabs.has(threadId));
});

test('dormant guestId 0 is cleared and resolveTab activates and polls the requested tab', async () => {
  const guestA = fakeGuest(901, { title: 'Alpha', url: 'https://a.example/' });
  const guestB = fakeGuest(902, { title: 'Beta', url: 'https://b.example/' });
  const { agent, sent } = makeAgent({ guests: [guestA, guestB] });
  agent.alwaysHosts.add('a.example');
  const tabs = (guestIdA) => [
    { tabId: 'tab-a', guestId: guestIdA, url: 'https://a.example/', title: 'Alpha', agent: true },
    { tabId: 'tab-b', guestId: 902, url: 'https://b.example/', title: 'Beta', agent: true }
  ];
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'tab-a', tabs: tabs(901) });
  assert.equal(agent.tabs.get('thread-1').get('tab-a').guestId, 901);

  // The panel reports the guest went away (0). The stale id must not survive.
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'tab-b', tabs: tabs(0) });
  assert.equal(agent.tabs.get('thread-1').get('tab-a').guestId, 0);
  assert.equal(agent.tabFor('thread-1', 'tab-a').guest, null);

  const activateCount = () => sent.filter((m) => m.channel === 'browser:agent-activate' && m.payload.tabId === 'tab-a').length;
  notifyCall(agent, 'browser_snapshot');
  // No tab_id: resolveTab must still activate tab-a and keep polling tab-a,
  // even if the user switches the panel's active tab while it wakes up.
  const running = agent.callTool('browser_snapshot', {});
  await waitFor(() => activateCount() === 1);
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'tab-b', tabs: tabs(901) });
  const result = await running;
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /Alpha/);
  assert.doesNotMatch(result.content[0].text, /Beta/);

  // Explicit tab_id on another dormant tab also triggers activation.
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'tab-b', tabs: tabs(0) });
  notifyCall(agent, 'browser_snapshot');
  const explicit = agent.callTool('browser_snapshot', { tab_id: 'tab-a' });
  await waitFor(() => activateCount() === 2);
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'tab-b', tabs: tabs(901) });
  const explicitResult = await explicit;
  assert.equal(explicitResult.isError, false);
  assert.match(explicitResult.content[0].text, /Alpha/);
});

test('stale refs fail clearly and never click at (0,0)', async () => {
  const guest = fakeGuest(910, {
    url: 'https://example.com/',
    elementInfo: null
  });
  const { agent } = makeAgent({ guests: [guest] });
  agent.alwaysHosts.add('example.com');
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 'tab-1',
    tabs: [{ tabId: 'tab-1', guestId: 910, url: 'https://example.com/', title: 'Example Domain', agent: true }]
  });
  guest.calls.length = 0;
  notifyCall(agent, 'browser_act');
  const result = await agent.callTool('browser_act', { action: 'click', ref: 99 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /找不到 ref=99 的元素/);
  assert.match(result.content[0].text, /browser_snapshot/);
  assert.equal(guest.calls.some((c) => c.method === 'Input.dispatchMouseEvent'), false);
  assert.match(SNAPSHOT_JS, /isConnected/);
  assert.match(ELEMENT_JS(99), /isConnected/);
  assert.match(ELEMENT_JS(99), /r\.width < 1/);
});

test('snapshot script drops detached refs and does not use input values as names', () => {
  const makeEl = (tag, extra = {}) => {
    const attrs = new Map(Object.entries(extra.attrs || {}));
    const { attrs: _attrs, ...rest } = extra;
    return {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      disabled: false,
      labels: [],
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      setAttribute(name, value) { attrs.set(name, value); },
      getBoundingClientRect() { return { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 }; },
      ...rest
    };
  };
  const input1 = makeEl('input', { value: 'secret1@example.com', attrs: { type: 'text', placeholder: '邮箱地址' } });
  const input2 = makeEl('input', { value: 'secret2@example.com', attrs: { type: 'email' } });
  const textarea = makeEl('textarea', { value: 'card 1234' });
  const refs = new Map([['99', { isConnected: false }]]);
  const document = {
    title: 'Form',
    body: { innerText: '正文' },
    querySelectorAll(selector) {
      if (selector === '*' || selector === '[data-cocode-ref]') return [];
      if (selector.includes('a[href]')) return [input1, input2, textarea];
      return [];
    },
    querySelector: () => null,
    getElementById: () => null
  };
  const sandbox = {
    window: { __cocodeRefs: refs },
    document,
    location: { href: 'https://example.com/form' },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    innerHeight: 800,
    innerWidth: 1280
  };
  const result = vm.runInNewContext(snapshotScript(20, 0), sandbox);
  assert.equal(refs.has('99'), false, 'detached refs are cleaned up');
  assert.equal(result.elements.length, 3);
  assert.equal(result.elements[0].name, '邮箱地址');
  assert.equal(result.elements[1].name, '');
  assert.equal(result.elements[2].name, '');
  const serialized = JSON.stringify(result.elements);
  assert.doesNotMatch(serialized, /secret1@example\.com|secret2@example\.com|card 1234/);
});

test('press script handles native input keys and never submits a textarea on Enter', () => {
  let submits = 0;
  const form = { requestSubmit() { submits++; } };
  const ta = runPress({
    tagName: 'TEXTAREA', _value: 'hello', selectionStart: 5, selectionEnd: 5, form, attrs: {}
  }, 'Enter');
  assert.equal(ta.base.value, 'hello\n');
  assert.equal(ta.base.selectionStart, 6);
  assert.equal(submits, 0, 'Enter in a textarea must not submit the form');
  assert.ok(ta.events.some((e) => e.type === 'input'));

  const blocked = runPress({
    tagName: 'TEXTAREA', _value: 'hello', selectionStart: 5, selectionEnd: 5, attrs: {},
    onkeydown: (ev) => ev.preventDefault()
  }, 'Enter');
  assert.equal(blocked.base.value, 'hello', 'preventDefault disables the default action');

  const del = runPress({
    tagName: 'INPUT', _value: 'hello', selectionStart: 1, selectionEnd: 4, attrs: { type: 'text' }
  }, 'Backspace');
  assert.equal(del.base.value, 'ho');
  assert.equal(del.base.selectionStart, 1);
  assert.ok(del.events.some((e) => e.type === 'input'));

  const arrow = runPress({
    tagName: 'INPUT', _value: 'abcd', selectionStart: 2, selectionEnd: 2, attrs: { type: 'text' }
  }, 'ArrowLeft');
  assert.equal(arrow.base.selectionStart, 1);

  const sel = runPress({ tagName: 'SELECT', options: [{}, {}, {}], selectedIndex: 0, attrs: {} }, 'ArrowDown');
  assert.equal(sel.base.selectedIndex, 1);
  assert.ok(sel.events.some((e) => e.type === 'change'));

  let clicked = 0;
  const cb = runPress({
    tagName: 'INPUT', attrs: { type: 'checkbox' },
    click() { clicked++; this.checked = !this.checked; }
  }, 'Space');
  assert.equal(clicked, 1);
  assert.equal(cb.base.checked, true);

  let buttonClicks = 0;
  runPress({ tagName: 'BUTTON', attrs: {}, click() { buttonClicks++; } }, 'Enter');
  assert.equal(buttonClicks, 1);
});

test('scroll script finds the nearest scrollable ancestor and reports real movement', () => {
  const docEl = { scrollHeight: 2000, scrollTop: 0, clientHeight: 800 };
  const document = { scrollingElement: docEl, documentElement: docEl, body: docEl, querySelector: () => null };
  const window = { scrollY: 100, innerHeight: 800, __cocodeRefs: new Map(), scrollBy(x, y) { this.scrollY += y; } };
  const sandbox = {
    window,
    document,
    getComputedStyle: (node) => node.style || { overflowY: 'visible' }
  };

  const docRes = vm.runInNewContext(SCROLL_JS(300, ''), sandbox);
  assert.deepEqual(
    { before: docRes.before, after: docRes.after, moved: docRes.moved, scrollY: docRes.scrollY, height: docRes.height, viewport: docRes.viewport },
    { before: 100, after: 400, moved: 300, scrollY: 400, height: 2000, viewport: 800 }
  );

  const inner = { isConnected: true, nodeType: 1, scrollTop: 50, scrollHeight: 1000, clientHeight: 200, style: { overflowY: 'auto' }, parentElement: null };
  window.__cocodeRefs.set('7', inner);
  const innerRes = vm.runInNewContext(SCROLL_JS(120, '7'), sandbox);
  assert.equal(innerRes.before, 50);
  assert.equal(innerRes.after, 170);
  assert.equal(innerRes.moved, 120);
  assert.equal(innerRes.scrollY, 170);
  assert.equal(innerRes.height, 1000);
  assert.equal(innerRes.viewport, 200);

  const parent = { isConnected: true, nodeType: 1, scrollTop: 10, scrollHeight: 500, clientHeight: 100, style: { overflowY: 'scroll' }, parentElement: null };
  const child = { isConnected: true, nodeType: 1, scrollTop: 0, scrollHeight: 30, clientHeight: 30, style: { overflowY: 'visible' }, parentElement: parent };
  window.__cocodeRefs.set('8', child);
  const parentRes = vm.runInNewContext(SCROLL_JS(60, '8'), sandbox);
  assert.equal(parentRes.before, 10);
  assert.equal(parentRes.moved, 60);
  assert.equal(parent.scrollTop, 70);

  window.__cocodeRefs.set('9', { isConnected: false });
  const detachedRes = vm.runInNewContext(SCROLL_JS(60, '9'), sandbox);
  assert.equal(detachedRes.ok, false);
});

test('browser_act scroll reports actual moved pixels rather than the requested amount', async () => {
  const page = { url: 'https://example.com/', scrollResult: { ok: true, before: 0, after: 0, moved: 0, scrollY: 0, height: 1000, viewport: 800 } };
  const guest = fakeGuest(930, page);
  const { agent } = makeAgent({ guests: [guest] });
  agent.alwaysHosts.add('example.com');
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 'tab-1',
    tabs: [{ tabId: 'tab-1', guestId: 930, url: 'https://example.com/', title: 'Example Domain', agent: true }]
  });

  notifyCall(agent, 'browser_act');
  const stuck = await agent.callTool('browser_act', { action: 'scroll', amount: 300 });
  assert.equal(stuck.isError, false);
  assert.match(stuck.content[0].text, /已滚动 0px/);
  assert.doesNotMatch(stuck.content[0].text, /已滚动 300px/);

  page.scrollResult = { ok: true, before: 100, after: 220, moved: 120, scrollY: 220, height: 1000, viewport: 800 };
  notifyCall(agent, 'browser_act');
  const moved = await agent.callTool('browser_act', { action: 'scroll', amount: 300 });
  assert.equal(moved.isError, false);
  assert.match(moved.content[0].text, /已滚动 120px/);
  assert.doesNotMatch(moved.content[0].text, /已滚动 300px/);
});

test('callerOf matches the tool name and prefers the active conversation without dropping other pending calls', async () => {
  const { agent } = makeAgent();
  agent.setActiveThread('thread-1');
  notifyCall(agent, 'browser_snapshot', 'thread-2');
  notifyCall(agent, 'browser_open', 'thread-1');
  notifyCall(agent, 'browser_snapshot', 'thread-1');
  assert.equal(await agent.callerOf('browser_snapshot'), 'thread-1');
  assert.equal(agent.pendingCalls.length, 2);
  assert.equal(await agent.callerOf('browser_snapshot'), 'thread-2');
  assert.deepEqual(agent.pendingCalls.map((p) => p.tool), ['browser_open']);
  assert.equal(await agent.callerOf('browser_open'), 'thread-1');
  assert.equal(agent.pendingCalls.length, 0);
});

test('concurrent calls from two conversations read their own tabs', async () => {
  const guestOne = fakeGuest(711, { title: 'One', url: 'https://one.example/', text: 'ONE_TEXT' });
  const guestTwo = fakeGuest(712, { title: 'Two', url: 'https://two.example/', text: 'TWO_TEXT' });
  const { agent } = makeAgent({ guests: [guestOne, guestTwo] });
  agent.alwaysHosts.add('one.example');
  agent.alwaysHosts.add('two.example');
  agent.onTabs({
    threadId: 'thread-1', activeTabId: 't1',
    tabs: [{ tabId: 't1', guestId: 711, url: 'https://one.example/', title: 'One', agent: true }]
  });
  agent.onTabs({
    threadId: 'thread-2', activeTabId: 't2',
    tabs: [{ tabId: 't2', guestId: 712, url: 'https://two.example/', title: 'Two', agent: true }]
  });
  agent.setActiveThread('thread-1');
  notifyCall(agent, 'browser_snapshot', 'thread-2');
  notifyCall(agent, 'browser_snapshot', 'thread-1');
  const [first, second] = await Promise.all([
    agent.callTool('browser_snapshot', {}),
    agent.callTool('browser_snapshot', {})
  ]);
  assert.match(first.content[0].text, /ONE_TEXT/);
  assert.doesNotMatch(first.content[0].text, /TWO_TEXT/);
  assert.match(second.content[0].text, /TWO_TEXT/);
  assert.doesNotMatch(second.content[0].text, /ONE_TEXT/);
});

test('approval labels are translated and English answers are accepted as well as the constants', async () => {
  const { EN } = require('../src/main/i18n.cjs');
  assert.equal(EN[APPROVE], 'Allow (this conversation)');
  assert.equal(EN[ALWAYS], 'Always allow');
  assert.equal(EN[DENY], 'Deny');

  const { agent, cards } = makeAgent();
  const enLabels = {
    [APPROVE]: 'Allow (this conversation)',
    [ALWAYS]: 'Always allow',
    [SYSTEM]: 'Use the system browser',
    [DENY]: 'Deny'
  };
  const en = (source, params) => Object.prototype.hasOwnProperty.call(enLabels, source)
    ? enLabels[source]
    : fill(source, params);
  agent.t = en;
  notifyCall(agent, 'browser_open');
  const running = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  assert.deepEqual(
    cards[0].params.questions[0].options.map((o) => o.label),
    ['Allow (this conversation)', 'Always allow', 'Use the system browser', 'Deny']
  );
  agent.respond(cards[0].id, { answers: { allow: { answers: ['Allow (this conversation)'] } } });
  const result = await running;
  assert.equal(result.isError, false);
  assert.equal(agent.allowedThreads.has('thread-1'), true);
  assert.equal(agent.isAllowed('thread-1'), true);

  // Chinese constants still answer cards even when the active t returns Chinese.
  agent.t = fill;
  agent.allowedThreads.clear();
  cards.length = 0;
  notifyCall(agent, 'browser_open');
  const running2 = agent.callTool('browser_open', { url: 'https://example.com/again' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [APPROVE] } } });
  const result2 = await running2;
  assert.equal(result2.isError, false);
});

test('tab creation enforces per-conversation and global limits', async () => {
  const { agent, sent } = makeAgent();
  agent.alwaysHosts.add('limit.example');
  const makeTabs = (prefix, count) => Array.from({ length: count }, (_, i) => ({
    tabId: `${prefix}${i}`, guestId: 0, url: `https://limit.example/${prefix}${i}`, title: `${prefix}${i}`, agent: false
  }));
  agent.onTabs({ threadId: 'thread-1', activeTabId: 'a0', tabs: makeTabs('a', 12) });
  notifyCall(agent, 'browser_tabs', 'thread-1');
  const perThread = await agent.callTool('browser_tabs', { action: 'new', url: 'https://limit.example/new' });
  assert.equal(perThread.isError, true);
  assert.match(perThread.content[0].text, /标签页数量已达上限（12）/);
  assert.equal(sent.some((m) => m.channel === 'browser:agent-open'), false);

  agent.onTabs({ threadId: 'thread-2', activeTabId: 'b0', tabs: makeTabs('b', 10) });
  agent.onTabs({ threadId: 'thread-3', activeTabId: 'c0', tabs: makeTabs('c', 8) });
  notifyCall(agent, 'browser_tabs', 'thread-3');
  const globalLimit = await agent.callTool('browser_tabs', { action: 'new', url: 'https://limit.example/new2' });
  assert.equal(globalLimit.isError, true);
  assert.match(globalLimit.content[0].text, /标签页数量已达上限（30）/);
  assert.equal(sent.some((m) => m.channel === 'browser:agent-open'), false);
});

// ---- browser optimization: query, incremental snapshot, settle, screenshot ----

function makeTabAgent(guest) {
  const { agent } = makeAgent({ guests: [guest] });
  const url = guest.state ? guest.state.url : guest.getURL();
  agent.allowedThreads.add('thread-1');
  agent.onTabs({
    threadId: 'thread-1',
    activeTabId: 'tab-1',
    tabs: [{ tabId: 'tab-1', guestId: guest.id, url, title: guest.getTitle(), agent: true }]
  });
  return agent;
}

function fakeCaptureImage({ width = 2560, height = 1600, resize = true, getSize = true } = {}) {
  const events = { resizes: [], toJPEG: [] };
  const makeResult = (w, h) => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    toJPEG: (quality) => {
      events.toJPEG.push({ width: w, height: h, quality });
      return Buffer.from(`jpeg:${w}x${h}:${quality}`);
    }
  });
  const image = makeResult(width, height);
  if (!getSize) delete image.getSize;
  if (resize) {
    image.resize = (opts) => {
      events.resizes.push({ ...opts });
      return makeResult(opts.width, opts.height);
    };
  } else {
    delete image.resize;
  }
  return { image, events };
}

async function screenshotWith(image, args = {}) {
  const guest = fakeGuest(1500, { title: 'Shot Page', url: 'https://example.com/' });
  guest.capturePage = async () => image;
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_screenshot');
  const result = await agent.callTool('browser_screenshot', args);
  const imagePart = result.content.find((part) => part.type === 'image');
  return { result, bytes: imagePart ? Buffer.from(imagePart.data, 'base64').toString() : '' };
}

function fakeSettleGuest({ seqAt = () => 0, readyAt = () => 'complete', hrefAt = () => 'https://example.com/', failInstall = false, failState = false, invalidState = false } = {}) {
  let stateIndex = 0;
  const guest = {
    id: 1510,
    isDestroyed: () => false,
    calls: [],
    debugger: {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (method, params) => {
        if (method !== 'Runtime.evaluate') return {};
        const expression = String((params && params.expression) || '');
        guest.calls.push(expression);
        if (expression.includes('__cocodeSettleObserver')) {
          if (failInstall) throw new Error('install failed');
          return { result: { value: true } };
        }
        if (expression.includes('__cocodeMutationSeq')) {
          if (failState) throw new Error('state failed');
          if (invalidState) return { result: { value: true } };
          const i = stateIndex++;
          return { result: { value: { seq: seqAt(i), href: hrefAt(i), ready: readyAt(i) } } };
        }
        return { result: { value: true } };
      }
    }
  };
  return guest;
}

test('tool definitions expose snapshot query/since, batch expect_text and screenshot sizing', () => {
  const defs = toolDefs();
  const snap = defs.find((d) => d.name === 'browser_snapshot');
  assert.ok(snap.inputSchema.properties.query);
  assert.deepEqual(snap.inputSchema.properties.since.enum, ['latest']);
  assert.match(snap.description, /query/);
  assert.match(snap.description, /since/);
  const act = defs.find((d) => d.name === 'browser_act');
  assert.ok(act.inputSchema.properties.expect_text);
  assert.ok(act.inputSchema.properties.x && act.inputSchema.properties.y, 'coordinate clicks are exposed');
  assert.ok(act.inputSchema.properties.actions.items.properties.x && act.inputSchema.properties.actions.items.properties.y);
  assert.ok(act.inputSchema.properties.actions.items.properties.expect_text);
  const shot = defs.find((d) => d.name === 'browser_screenshot');
  assert.ok(shot.inputSchema.properties.max_dimension);
  assert.ok(shot.inputSchema.properties.quality);
});

test('browser_snapshot query filters elements case-insensitively and keeps page text', async () => {
  const elements = [
    { ref: 1, role: 'link', name: 'More Information', tag: 'a', href: 'https://www.iana.org/domains/example' },
    { ref: 2, role: 'textbox', name: 'Email Address', tag: 'input', type: 'email', placeholder: 'you@example.com' },
    { ref: 3, role: 'button', name: 'Submit Order', tag: 'button', type: 'submit' },
    { ref: 4, role: 'textbox', name: 'Search docs', tag: 'input', type: 'text', placeholder: 'Find anything' }
  ];
  const guest = fakeGuest(1101, { title: 'Search Page', url: 'https://example.com/', text: 'PAGE_TEXT_SHOULD_STAY', elements, total: 42 });
  const agent = makeTabAgent(guest);
  const cases = [
    ['seArCh', '[4]', 1],
    ['EMAIL', '[2]', 1],
    ['textbox', '[2]', 2],
    ['iana.org', '[1]', 1],
    ['SUBMIT', '[3]', 1]
  ];
  for (const [query, expected, count] of cases) {
    notifyCall(agent, 'browser_snapshot');
    const res = await agent.callTool('browser_snapshot', { query });
    assert.equal(res.isError, false, query);
    const text = res.content[0].text;
    assert.match(text, new RegExp(`匹配 “${query}”：${count} / 共 42 个`), query);
    assert.ok(text.includes(expected), `${query} should include ${expected}`);
    assert.match(text, /PAGE_TEXT_SHOULD_STAY/);
  }

  notifyCall(agent, 'browser_snapshot');
  const none = await agent.callTool('browser_snapshot', { query: 'no-such-target' });
  assert.match(none.content[0].text, /匹配 “no-such-target”：0 \/ 共 42 个/);
  assert.match(none.content[0].text, /没有匹配的可交互元素/);
  assert.match(none.content[0].text, /PAGE_TEXT_SHOULD_STAY/);

  notifyCall(agent, 'browser_snapshot');
  const noText = await agent.callTool('browser_snapshot', { query: 'EMAIL', text: false });
  assert.match(noText.content[0].text, /匹配 “EMAIL”：1 \/ 共 42 个/);
  assert.doesNotMatch(noText.content[0].text, /PAGE_TEXT_SHOULD_STAY/);
});

test('browser_snapshot since latest returns unchanged hint and concise diffs with query', async () => {
  const elements = [
    { ref: 1, role: 'link', name: 'Home', tag: 'a', href: 'https://example.com/' },
    { ref: 2, role: 'textbox', name: 'Search', tag: 'input', type: 'text' },
    { ref: 3, role: 'button', name: 'Old Action', tag: 'button' }
  ];
  let pageText = 'Initial page text.';
  const guest = fakeGuest(1102, { title: 'Diff Page', url: 'https://example.com/diff', text: pageText, elements, getText: () => pageText });
  const agent = makeTabAgent(guest);

  // No previous snapshot for this tab: falls back to a full snapshot.
  notifyCall(agent, 'browser_snapshot');
  const first = await agent.callTool('browser_snapshot', { since: 'latest' });
  assert.match(first.content[0].text, /没有上一次快照，返回完整快照。/);
  assert.match(first.content[0].text, /可交互元素（ref 会复用/);
  assert.match(first.content[0].text, /\[3\] button "Old Action"/);
  assert.match(first.content[0].text, /Initial page text\./);

  // Unchanged page: one short line, no repeated elements or text.
  notifyCall(agent, 'browser_snapshot');
  const same = await agent.callTool('browser_snapshot', { since: 'latest' });
  assert.equal(same.content[0].text.trim(), '页面没有变化');

  // Elements added/changed/removed, title and text changed.
  elements.splice(0, elements.length,
    { ref: 2, role: 'textbox', name: 'Search docs', tag: 'input', type: 'text' },
    { ref: 4, role: 'button', name: 'New Action', tag: 'button' }
  );
  pageText = 'Updated page text.';
  guest.state.title = 'Diff Page v2';
  notifyCall(agent, 'browser_snapshot');
  const diff = await agent.callTool('browser_snapshot', { since: 'latest' });
  const diffText = diff.content[0].text;
  assert.match(diffText, /标题已变化：Diff Page v2/);
  assert.match(diffText, /新增 1 个，变化 1 个，消失 2 个/);
  assert.match(diffText, /新增或变化的元素（共 2 个）：/);
  assert.match(diffText, /\[2\] textbox "Search docs"/);
  assert.match(diffText, /\[4\] button "New Action"/);
  assert.doesNotMatch(diffText, /\[1\] link "Home"/);
  assert.match(diffText, /页面文本：\nUpdated page text\./);

  // Text-only change: reports zero element changes and returns the new text.
  pageText = 'Only the text moved.';
  notifyCall(agent, 'browser_snapshot');
  const textOnly = await agent.callTool('browser_snapshot', { since: 'latest' });
  assert.match(textOnly.content[0].text, /新增 0 个，变化 0 个，消失 0 个/);
  assert.match(textOnly.content[0].text, /没有新增或变化的元素/);
  assert.match(textOnly.content[0].text, /Only the text moved\./);

  // Query filters the changed elements instead of the whole page.
  elements.push(
    { ref: 5, role: 'button', name: 'Save Draft', tag: 'button' },
    { ref: 6, role: 'button', name: 'Publish Now', tag: 'button' }
  );
  notifyCall(agent, 'browser_snapshot');
  const filtered = await agent.callTool('browser_snapshot', { since: 'latest', query: 'SAVE' });
  const filteredText = filtered.content[0].text;
  assert.match(filteredText, /新增 2 个，变化 0 个，消失 0 个/);
  assert.match(filteredText, /新增或变化的元素（共 2 个）：/);
  assert.match(filteredText, /匹配 “SAVE”：1 \/ 2 个/);
  assert.match(filteredText, /\[5\] button "Save Draft"/);
  assert.doesNotMatch(filteredText, /\[6\] button "Publish Now"/);
  assert.match(filteredText, /页面文本没有变化。/);

  // After the diff snapshot is stored, the next unchanged call stays short.
  notifyCall(agent, 'browser_snapshot');
  const settled = await agent.callTool('browser_snapshot', { since: 'latest', query: 'SAVE' });
  assert.equal(settled.content[0].text.trim(), '页面没有变化');
});

test('browser_snapshot since latest lists at most 24 changed elements and reports the total', async () => {
  const elements = [{ ref: 1, role: 'link', name: 'Home', tag: 'a', href: 'https://example.com/' }];
  const guest = fakeGuest(1103, { title: 'Many', url: 'https://example.com/many', text: 'same', elements });
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_snapshot');
  await agent.callTool('browser_snapshot', { text: false });
  for (let i = 0; i < 30; i++) {
    elements.push({ ref: 100 + i, role: 'button', name: `Action ${i}`, tag: 'button' });
  }
  notifyCall(agent, 'browser_snapshot');
  const res = await agent.callTool('browser_snapshot', { since: 'latest', text: false });
  const text = res.content[0].text;
  assert.match(text, /新增 30 个，变化 0 个，消失 0 个/);
  assert.match(text, /新增或变化的元素（共 30 个）：/);
  const listed = text.split('\n').filter((line) => /^\[\d+\]/.test(line));
  assert.equal(listed.length, 24);
  assert.match(text, /还有 6 个未列出/);
  assert.doesNotMatch(text, /页面文本/);
});

test('browser_snapshot since latest falls back to a full snapshot when the URL changes', async () => {
  const elements = [
    { ref: 1, role: 'link', name: 'First', tag: 'a', href: 'https://example.com/a' },
    { ref: 2, role: 'button', name: 'Second', tag: 'button' }
  ];
  const guest = fakeGuest(1104, { title: 'Page A', url: 'https://example.com/a', text: 'PAGE_A_TEXT', elements });
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_snapshot');
  await agent.callTool('browser_snapshot', {});
  guest.state.url = 'https://example.com/b';
  guest.state.title = 'Page B';
  elements.push({ ref: 3, role: 'button', name: 'Third', tag: 'button' });
  notifyCall(agent, 'browser_snapshot');
  const res = await agent.callTool('browser_snapshot', { since: 'latest' });
  const text = res.content[0].text;
  assert.match(text, /页面 URL 已变化，返回完整快照。/);
  assert.match(text, /可交互元素（ref 会复用/);
  assert.match(text, /\[1\] link "First"/);
  assert.match(text, /\[3\] button "Third"/);
  assert.match(text, /PAGE_A_TEXT/);
  assert.doesNotMatch(text, /元素变化：/);
});

test('browser_screenshot resizes via NativeImage methods and clamps options', async () => {
  {
    const { image, events } = fakeCaptureImage({ width: 2560, height: 1600 });
    const { result, bytes } = await screenshotWith(image, {});
    assert.equal(result.isError, false);
    assert.equal(bytes, 'jpeg:1280x800:72');
    assert.deepEqual(events.resizes, [{ width: 1280, height: 800, quality: 'good' }]);
  }
  {
    const { image, events } = fakeCaptureImage({ width: 2560, height: 1600 });
    const { result, bytes } = await screenshotWith(image, { max_dimension: 512, quality: 85 });
    assert.equal(result.isError, false);
    assert.equal(bytes, 'jpeg:512x320:85');
    assert.equal(events.resizes[0].width, 512);
  }
  {
    const { image, events } = fakeCaptureImage({ width: 2560, height: 1600 });
    const { bytes } = await screenshotWith(image, { max_dimension: 100, quality: 5 });
    assert.equal(bytes, 'jpeg:256x160:30');
    assert.equal(events.resizes[0].width, 256);
  }
  {
    const { image, events } = fakeCaptureImage({ width: 2560, height: 1600 });
    const { bytes } = await screenshotWith(image, { max_dimension: 99999, quality: 200 });
    assert.equal(bytes, 'jpeg:2560x1600:90');
    assert.equal(events.resizes.length, 0);
  }
  {
    const { image, events } = fakeCaptureImage({ width: 800, height: 600 });
    const { bytes } = await screenshotWith(image, {});
    assert.equal(bytes, 'jpeg:800x600:72');
    assert.equal(events.resizes.length, 0);
  }
});

test('browser_screenshot skips scaling safely when the captured image cannot be resized', async () => {
  {
    const { image, events } = fakeCaptureImage({ width: 2560, height: 1600, resize: false });
    const { result, bytes } = await screenshotWith(image, { max_dimension: 512, quality: 66 });
    assert.equal(result.isError, false);
    assert.equal(bytes, 'jpeg:2560x1600:66');
    assert.equal(events.resizes.length, 0);
  }
  {
    const { image, events } = fakeCaptureImage({ width: 2560, height: 1600, getSize: false });
    const { result, bytes } = await screenshotWith(image, { max_dimension: 512, quality: 66 });
    assert.equal(result.isError, false);
    assert.equal(bytes, 'jpeg:2560x1600:66');
    assert.equal(events.resizes.length, 0);
  }
});

test('browser_screenshot CDP fallback receives the requested JPEG quality', async () => {
  const guest = fakeGuest(1105, { title: 'Fallback', url: 'https://example.com/' });
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_screenshot');
  const res = await agent.callTool('browser_screenshot', { quality: 55 });
  assert.equal(res.isError, false);
  const shot = guest.calls.find((c) => c.method === 'Page.captureScreenshot');
  assert.ok(shot);
  assert.equal(shot.params.quality, 55);
});

test('settle waits for DOM mutations to stay quiet and caps at the timeout', async () => {
  const { agent } = makeAgent();
  const quietGuest = fakeSettleGuest({ seqAt: (i) => (i < 2 ? 0 : 1) });
  const t0 = Date.now();
  await agent.settle(quietGuest, { quiet: 40, timeout: 400, interval: 10, minWait: 10 });
  const quietElapsed = Date.now() - t0;
  assert.ok(quietElapsed >= 40 && quietElapsed < 350, `quiet settle took ${quietElapsed}ms`);

  const busyGuest = fakeSettleGuest({ seqAt: (i) => i + 1 });
  const t1 = Date.now();
  await agent.settle(busyGuest, { quiet: 30, timeout: 120, interval: 10, minWait: 10 });
  const busyElapsed = Date.now() - t1;
  assert.ok(busyElapsed >= 90 && busyElapsed < 400, `timeout settle took ${busyElapsed}ms`);
});

test('settle degrades quickly without throwing when the page cannot be observed', async () => {
  const { agent } = makeAgent();
  const fakeStart = Date.now();
  await agent.settle(fakeGuest(1201), { timeout: 1000, quiet: 100, minWait: 20, interval: 10 });
  assert.ok(Date.now() - fakeStart < 300, 'fakeGuest degrades quickly');

  for (const options of [{ failInstall: true }, { failState: true }, { invalidState: true }]) {
    const guest = fakeSettleGuest(options);
    const started = Date.now();
    await agent.settle(guest, { timeout: 1000, quiet: 100, minWait: 20, interval: 10 });
    assert.ok(Date.now() - started < 300, JSON.stringify(options));
  }
});

test('browser_act uses settle polling after an action and still returns the action result', async () => {
  const guest = fakeGuest(1202, { title: 'Settle Page', url: 'https://example.com/', text: 'TEXT' });
  const original = guest.debugger.sendCommand;
  let polls = 0;
  guest.debugger.sendCommand = async (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expression = String((params && params.expression) || '');
      if (expression.includes('__cocodeSettleObserver')) return { result: { value: true } };
      if (expression.includes('__cocodeMutationSeq')) {
        polls += 1;
        return { result: { value: { seq: 0, href: guest.state.url, ready: 'complete' } } };
      }
    }
    return original(method, params);
  };
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_act');
  const res = await agent.callTool('browser_act', { action: 'click', ref: 1 });
  assert.equal(res.isError, false);
  assert.match(res.content[0].text, /已点击/);
  assert.ok(polls >= 2, `expected settle polls, got ${polls}`);
});

test('browser_act batch steps accept expect_text and stop on timeout', async () => {
  let clicks = 0;
  const guest = fakeGuest(1203, { title: 'Expect Page', url: 'https://example.com/', onClick: () => { clicks += 1; } });
  const original = guest.debugger.sendCommand;
  guest.debugger.sendCommand = async (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expression = String((params && params.expression) || '');
      if (expression.includes('innerText.includes')) {
        return { result: { value: !expression.includes('MISSING_TEXT') } };
      }
    }
    return original(method, params);
  };
  const agent = makeTabAgent(guest);
  notifyCall(agent, 'browser_act');
  const ok = await agent.callTool('browser_act', {
    actions: [
      { action: 'click', ref: 1, expect_text: 'READY_TEXT' },
      { action: 'type', ref: 2, text: 'abc', expect_text: 'READY_TEXT' }
    ]
  });
  assert.equal(ok.isError, false);
  assert.match(ok.content[0].text, /已点击/);
  assert.match(ok.content[0].text, /输入/);

  clicks = 0;
  notifyCall(agent, 'browser_act');
  const failed = await agent.callTool('browser_act', {
    actions: [
      { action: 'click', ref: 1, expect_text: 'MISSING_TEXT', expect_timeout: 120 },
      { action: 'click', ref: 1 }
    ]
  });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /等待文本超时：MISSING_TEXT/);
  assert.equal(clicks, 1, 'the batch stops at the failed step');
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { test } = require('node:test');

// Isolate the always-allowed store from the user's real profile.
process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-browser-agent-'));
const { BrowserAgent, SERVER_NAME, normalizeUrl, APPROVE, ALWAYS, DENY } = require('../src/main/browser-agent.cjs');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const waitFor = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
};
const fill = (s, ...args) => String(s).replace(/\{(\d)\}/g, (_, i) => (args[i] === undefined ? '' : args[i]));

function fakeGuest(id = 4242) {
  const snapshot = {
    title: 'Example Domain',
    url: 'https://example.com/',
    text: 'This domain is for use in illustrative examples.',
    elements: [
      { ref: 1, role: 'link', name: 'More information', tag: 'a', href: 'https://www.iana.org/domains/example' },
      { ref: 2, role: 'textbox', name: 'Search', tag: 'input', type: 'text', placeholder: 'Search' }
    ]
  };
  const state = { title: 'Example Domain', url: 'https://example.com/' };
  return {
    id,
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => state.url,
    getTitle: () => state.title,
    loadURL: async (url) => { state.url = url; },
    lastExpression: '',
    executeJavaScript: async (expression) => {
      if (expression.includes('const MAX =')) return snapshot;
      if (expression.includes('document.title')) return state;
      return true;
    },
    debugger: {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (method, params) => {
        if (method === 'Runtime.evaluate') {
          const expression = String(params.expression || '');
          if (expression.includes('const MAX =')) return { result: { value: snapshot } };
          if (expression.includes('document.title')) return { result: { value: state } };
          if (expression.includes('getBoundingClientRect')) return { result: { value: { x: 12, y: 24, tag: 'a', type: '', name: 'More information' } } };
          return { result: { value: true } };
        }
        if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
        return {};
      }
    },
    once: () => {},
    removeListener: () => {}
  };
}

function makeAgent({ ask = true, guest = fakeGuest() } = {}) {
  const sent = [];
  const cards = [];
  const agent = new BrowserAgent({
    webContents: { fromId: (id) => (id === guest.id ? guest : null) },
    send: (channel, payload) => {
      sent.push({ channel, payload });
      if (channel === 'browser:agent-open') {
        setTimeout(() => agent.onReady({
          threadId: payload.threadId, requestId: payload.requestId, tabId: 'tab-1', guestId: guest.id, url: payload.url
        }), 0);
      }
    },
    serverRequest: (id, method, params) => cards.push({ id, method, params }),
    notify: () => {},
    settings: () => ({ browserAgent: { enabled: true, ask } }),
    t: fill
  });
  // Each case starts without the always-allow grants another case persisted.
  agent.alwaysHosts.clear();
  agent.sessionGrants.clear();
  agent.setActiveThread('thread-1');
  return { agent, sent, cards, guest };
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
  assert.match(cards[0].params.questions[0].question, /打开 example\.com 并/);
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
  assert.equal(sent.filter((m) => m.channel === 'browser:agent-open').length, 0);
});

test('always-allow remembers the host and skips the next question', async () => {
  const { agent, cards } = makeAgent();
  const first = agent.callTool('browser_open', { url: 'https://example.com/' });
  await waitFor(() => cards.length === 1);
  agent.respond(cards[0].id, { answers: { allow: { answers: [ALWAYS] } } });
  await first;
  cards.length = 0;
  const second = await agent.callTool('browser_open', { url: 'https://example.com/page-2' });
  assert.equal(cards.length, 0);
  assert.equal(second.isError, false);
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

  const close = await agent.callTool('browser_close', {});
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
    assert.deepEqual(tools.map((t) => t.name).sort(), ['browser_act', 'browser_close', 'browser_navigate', 'browser_open', 'browser_screenshot', 'browser_snapshot']);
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

'use strict';

/*
 * Built-in MCP server for CoCode's in-app browser (see ../browser-agent.cjs).
 *
 *   ELECTRON_RUN_AS_NODE=1 <electron> browser-agent-mcp.cjs
 *   env: COCODE_BROWSER_AGENT=<socket path>, COCODE_BROWSER_AGENT_TOKEN=<token>
 *
 * The window owns the <webview>; this process only forwards MCP calls over a
 * local socket, so every engine (codex, Claude, Gemini) gets the same tools and
 * the page keeps living in the panel the user can open at any time.
 *
 * Zero dependencies: newline-delimited JSON-RPC over stdio.
 */

const net = require('net');

const SOCKET = process.env.COCODE_BROWSER_AGENT || '';
const TOKEN = process.env.COCODE_BROWSER_AGENT_TOKEN || '';
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = [
  '这些工具操作 CoCode 右侧栏的内置浏览器，用于 AI 需要主动操作网页的场景（点击、填表、登录、播放、多步流程）：页面在后台运行，不抢焦点，用户可以在右侧栏旁观。只读取、抓取、整理、总结网页内容时不要用它——先用 websearch 搜索，再用 webfetch 或 curl 取正文，更快也更省。只有当页面必须真实渲染（JS 站点、登录态）或必须操作时，才用这里打开。确实要用浏览器时优先用这些工具，不要改用系统默认浏览器、cocode-cua 的屏幕操控或 Playwright，除非用户明确要求用外部浏览器。',
  '标签页：browser_tabs 可以列出、切换、新建和关闭当前会话的标签页；标签页按对话隔离，AI 能看到本对话的全部标签页（包括用户手动打开的）。首次使用内置浏览器时用户会授权一次；允许后本会话内所有站点与浏览器工具完全放行，不再逐站或逐工具请求授权；未获授权时不会读取页面，拒绝后按卡片选项处理。AI 只能关闭自己打开的标签页。',
  '省 token：browser_snapshot 支持 query 只返回匹配元素、since:"latest" 只返回与上一次同 URL 快照相比的变化；browser_act 支持 actions 批量执行（点击→输入→回车等，每步可加 expect_text 等文本出现），动作后会返回页面变化摘要，通常不必再 snapshot；需要完整页面或 ref 失效时再调用 browser_snapshot。',
  '图形验证码、画布等没有 ref 的目标：用 browser_act 的 click 传 x/y 视口坐标（CSS 像素）；browser_screenshot 的文字会给出视口与截图的实际像素尺寸用于换算。不要为了读取或点击内置浏览器页面去截图 CoCode 窗口、操作屏幕或触发屏幕操作光晕。',
  '如果用户拒绝内置浏览器授权：不要擅自改用系统浏览器或屏幕操控；先问用户是取消这个网页任务，还是改用能看到操作过程的系统浏览器/屏幕操作继续。只有用户明确选择后者时才可以用。'
].join('\n');

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

// ---- link to the app ------------------------------------------------------------

let link = null;
let linkId = 1;
const waiting = new Map();

function connect() {
  if (link) return link;
  link = new Promise((resolve, reject) => {
    if (!SOCKET || !TOKEN) { reject(new Error('CoCode 没有提供内置浏览器的连接信息')); return; }
    let tries = 0;
    const attempt = () => {
      const sock = net.createConnection(SOCKET);
      let buf = '';
      let connected = false;
      sock.setEncoding('utf-8');
      sock.once('connect', () => {
        connected = true;
        const id = linkId++;
        waiting.set(id, { resolve: () => resolve(sock), reject });
        sock.write(`${JSON.stringify({ op: 'hello', id, token: TOKEN })}\n`);
      });
      sock.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          let m;
          try { m = JSON.parse(buf.slice(0, nl)); } catch (_) { m = null; }
          buf = buf.slice(nl + 1);
          if (!m) continue;
          const w = waiting.get(m.id);
          if (!w) continue;
          waiting.delete(m.id);
          if (m.ok) w.resolve(m.value);
          else w.reject(new Error(m.error || 'failed'));
        }
      });
      sock.once('error', (err) => {
        if (!connected && ++tries < 40) setTimeout(attempt, 250);
        else if (!connected) { link = null; reject(err); }
      });
      sock.once('close', () => {
        if (!connected) return;
        link = null;
        for (const w of waiting.values()) w.reject(new Error('与 CoCode 的连接断开了'));
        waiting.clear();
      });
    };
    attempt();
  });
  link.catch(() => { link = null; });
  return link;
}

async function ask(op, extra = {}) {
  const sock = await connect();
  const id = linkId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    sock.write(`${JSON.stringify({ op, id, ...extra })}\n`);
  });
}

// ---- MCP ------------------------------------------------------------------------

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notifications
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion;
        reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'cocode-browser', version: '1.0.0' },
          instructions: INSTRUCTIONS
        });
        return;
      }
      case 'ping':
        reply({});
        return;
      case 'tools/list': {
        const tools = await ask('list').catch(() => []);
        reply({ tools: Array.isArray(tools) ? tools : [] });
        return;
      }
      case 'tools/call': {
        const name = String((params && params.name) || '');
        const res = await ask('call', { name, arguments: (params && params.arguments) || {} })
          .catch((err) => ({ content: [{ type: 'text', text: `内置浏览器不可用：${err.message}` }], isError: true }));
        reply(Array.isArray(res && res.content)
          ? { content: res.content, isError: Boolean(res.isError) }
          : { content: [{ type: 'text', text: String((res && res.text) || '') }], isError: Boolean(res && res.isError) });
        return;
      }
      default:
        fail(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    fail(-32603, err.message || String(err));
  }
}

if (require.main === module) {
  let buf = '';
  const inflight = new Set();
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (_) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      const job = handle(msg).finally(() => inflight.delete(job));
      inflight.add(job);
    }
  });
  process.stdin.on('end', () => Promise.allSettled([...inflight]).then(() => process.exit(0)));
}

module.exports = { handle, INSTRUCTIONS };

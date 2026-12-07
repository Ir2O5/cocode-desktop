'use strict';

/*
 * Built-in MCP server for tools that DSH plugin back-ends register (see
 * plugin-bridge.cjs).
 *
 *   ELECTRON_RUN_AS_NODE=1 <electron> plugin-tools-mcp.cjs
 *   env: COCODE_PLUGIN_TOOLS=<socket path>, COCODE_PLUGIN_TOOLS_TOKEN=<token>
 *
 * The engine starts this; it holds no tools itself. It asks the app over a local
 * socket for the current list and forwards each call, so the plugins stay in
 * their sandboxes and the engines need no plugin-specific code. When the set of
 * tools changes the app says so and this sends notifications/tools/list_changed.
 *
 * Zero dependencies: newline-delimited JSON-RPC over stdio.
 */

const net = require('net');

const SOCKET = process.env.COCODE_PLUGIN_TOOLS || '';
const TOKEN = process.env.COCODE_PLUGIN_TOOLS_TOKEN || '';
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

// ---- link to the app ------------------------------------------------------------

let link = null;
let linkId = 1;
const waiting = new Map();

function connect() {
  if (link) return link;
  link = new Promise((resolve, reject) => {
    if (!SOCKET || !TOKEN) { reject(new Error('CoCode 没有提供插件工具的连接信息')); return; }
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
          if (m.op === 'changed') { send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }); continue; }
          const w = waiting.get(m.id);
          if (!w) continue;
          waiting.delete(m.id);
          if (m.ok) w.resolve(m.value);
          else w.reject(new Error(m.error || 'failed'));
        }
      });
      sock.once('error', (err) => {
        // The app may still be starting its side; try for a few seconds.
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
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'cocode-plugin-tools', version: '1.0.0' },
          instructions: '这些工具来自用户在 CoCode 里安装并开启的 DeepSeek Harness 插件。'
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
          .catch((err) => ({ text: `插件工具不可用：${err.message}`, isError: true }));
        reply({ content: [{ type: 'text', text: String((res && res.text) || '') }], isError: Boolean(res && res.isError) });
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

module.exports = { handle };

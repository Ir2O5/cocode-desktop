'use strict';

/*
 * Built-in MCP server for 企业微信, on top of WeCom's official CLI (see wecom.cjs).
 *
 *   ELECTRON_RUN_AS_NODE=1 <electron> wecom-mcp.cjs
 *   env: COCODE_WECOM_CLI=<path to wecom-cli>, WECOM_CLI_CONFIG_DIR=<credentials>
 *
 * The CLI fronts a gateway with ~170 methods discovered at run time, so instead
 * of 170 tools (which would drown every conversation's context) the model gets
 * four: browse the catalog, read one method's schema, call a read-only method,
 * call a method that changes something. Reads and writes are separate tools so
 * the connector's "写操作需要我确认" switch can gate exactly the writes.
 *
 * Zero dependencies: newline-delimited JSON-RPC over stdio.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CLI = process.env.COCODE_WECOM_CLI || 'wecom-cli';
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_OUTPUT = 120000;

/** Last segment of a method name that only reads (download only writes a local file). */
const READ_VERBS = new Set(['get', 'list', 'search', 'find', 'query', 'download', 'whoami']);
const isReadMethod = (method) => READ_VERBS.has(String(method).split('.').pop());
const METHOD = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

function downloadsDir() {
  const dir = path.join(os.homedir(), 'Downloads');
  return fs.existsSync(dir) ? dir : os.tmpdir();
}

function cli(args, timeout = 120000) {
  return new Promise((resolve) => {
    execFile(CLI, args, { timeout, cwd: downloadsDir(), env: process.env, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '').trim() || (err ? err.message : '') });
    });
  });
}

let catalogCache = null;
async function catalog() {
  if (catalogCache && Date.now() - catalogCache.at < 60000) return catalogCache.data;
  const res = await cli(['schema', 'list'], 60000);
  if (!res.ok) throw new Error(res.err || '获取企业微信能力目录失败');
  const data = JSON.parse(res.out);
  catalogCache = { at: Date.now(), data };
  return data;
}

const TOOLS = [
  {
    name: 'wecom_catalog',
    title: '企业微信能力目录',
    description: '列出企业微信可用的服务和方法（日程 calendar、会议 meeting、文档 doc、在线表格 sheet、智能表格 smartsheet、智能文档 smartpage、待办 todo、微盘 disk、邮件 mail、消息 message、会话 chat、通讯录 contact 等）。不传 service 时只返回服务概览；传 service 返回该服务的全部方法。调用任何方法前先用它找到准确的方法名。',
    inputSchema: { type: 'object', properties: { service: { type: 'string', description: '服务名，例如 calendar、doc、smartsheet' } } },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'wecom_schema',
    title: '查看方法参数',
    description: '获取某个企业微信方法的请求与响应 JSON Schema（含字段说明）。调用 wecom_query / wecom_write 前用它确认参数。',
    inputSchema: { type: 'object', properties: { method: { type: 'string', description: '完整方法名，例如 calendar.schedules.list' } }, required: ['method'] },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'wecom_query',
    title: '查询企业微信',
    description: '调用只读方法（方法名以 get、list、search、find、query、download、whoami 结尾），例如查日程、搜文档、读表格、搜通讯录、列微盘文件。下载类方法会把文件存到用户的「下载」文件夹。',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: '完整方法名，例如 doc.search' },
        params: { type: 'object', description: '请求体，字段见 wecom_schema' }
      },
      required: ['method']
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'wecom_write',
    title: '在企业微信里操作',
    description: '调用会改变数据的方法：发消息、发邮件、建日程/会议、新建或编辑文档与表格、建待办、上传文件、删除等。操作以授权用户的身份进行，执行前务必确认用户真的要这么做。',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: '完整方法名，例如 calendar.schedules.create' },
        params: { type: 'object', description: '请求体，字段见 wecom_schema' }
      },
      required: ['method']
    },
    annotations: { readOnlyHint: false, destructiveHint: true }
  }
];

const text = (s, isError = false) => ({ content: [{ type: 'text', text: s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n…（结果过长，已截断）` : s }], ...(isError ? { isError: true } : {}) });

async function callTool(name, args = {}) {
  if (name === 'wecom_catalog') {
    const data = await catalog();
    const service = String(args.service || '').trim();
    if (!service) {
      return text(JSON.stringify(data.map((s) => ({ service: s.name, description: s.description, methods: s.methods.length })), null, 1));
    }
    const hit = data.find((s) => s.name === service);
    if (!hit) return text(`没有服务 ${service}。可用的服务：${data.map((s) => s.name).join('、')}`, true);
    return text(JSON.stringify({ service: hit.name, description: hit.description, methods: hit.methods.map((m) => ({ method: m.name, description: m.description, kind: isReadMethod(m.name) ? 'read' : 'write' })) }, null, 1));
  }

  const method = String(args.method || '').trim();
  if (!METHOD.test(method)) return text('method 需要是完整方法名，例如 calendar.schedules.list（可先用 wecom_catalog 查找）', true);

  if (name === 'wecom_schema') {
    const res = await cli(['schema', 'get', method], 60000);
    return res.ok ? text(res.out) : text(res.err || `获取 ${method} 的参数失败`, true);
  }

  if (name === 'wecom_query' || name === 'wecom_write') {
    const read = isReadMethod(method);
    if (name === 'wecom_query' && !read) return text(`${method} 会修改数据，请改用 wecom_write`, true);
    if (name === 'wecom_write' && read) return text(`${method} 是只读方法，请改用 wecom_query`, true);
    const params = args.params && typeof args.params === 'object' ? args.params : {};
    const res = await cli([...method.split('.'), '--json', JSON.stringify(params)]);
    if (res.ok) return text(res.out.trim() || '完成');
    if (/unauthori|未授权|853004|auth init/i.test(res.err)) return text('企业微信授权已失效，请到 CoCode「设置 › 连接器 › 企业微信」重新扫码连接。', true);
    return text(res.err || `调用 ${method} 失败`, true);
  }

  return text(`未知工具 ${name}`, true);
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  if (id === undefined || id === null) return; // notifications need no answer
  try {
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion;
        reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'cocode-wecom', version: '1.0.0' },
          instructions: '企业微信：先用 wecom_catalog 找方法，用 wecom_schema 看参数，再用 wecom_query（只读）或 wecom_write（会修改数据）调用。'
        });
        return;
      }
      case 'ping':
        reply({});
        return;
      case 'tools/list':
        reply({ tools: TOOLS });
        return;
      case 'tools/call':
        reply(await callTool(params && params.name, (params && params.arguments) || {}).catch((err) => text(err.message || String(err), true)));
        return;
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
  // Answer what is already running before leaving; the client may close stdin right after asking.
  process.stdin.on('end', () => Promise.allSettled([...inflight]).then(() => process.exit(0)));
}

module.exports = { TOOLS, isReadMethod, callTool };

'use strict';

/*
 * Built-in MCP server for a local SQLite database.
 *
 *   node sqlite-mcp.cjs <database file>
 *
 * Replaces the third-party `mcp-server-sqlite` package, which needs the native
 * better-sqlite3 module: a prebuilt binary from GitHub (often unreachable from
 * mainland China) or a C++ toolchain to compile it, which most users lack.
 * This uses Node's own `node:sqlite` (Node 22.13+), so it runs on CoCode's
 * private Node runtime with nothing to download or build.
 *
 * Reads go through a read-only connection, so a "query" can never change data;
 * changes go through `sqlite_execute`, a separate tool the connector's approval
 * setting can hold for confirmation. The file must already exist: a mistyped
 * path is reported instead of silently creating an empty database.
 *
 * Zero dependencies: newline-delimited JSON-RPC over stdio. Runs outside the
 * app bundle (servers.cjs copies it to the data folder), so it requires nothing
 * from the app.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_ROWS = 500;
const MAX_OUTPUT = 120000;

function expand(p) {
  const s = String(p || '').trim();
  return s === '~' || s.startsWith('~/') || s.startsWith('~\\') ? path.join(os.homedir(), s.slice(1)) : s;
}

const DB_PATH = path.resolve(expand(process.argv[2]));

let sqlite = null;
let loadError = null;
try {
  // Quiet the "SQLite is an experimental feature" line on Node 22.
  process.removeAllListeners('warning');
  sqlite = require('node:sqlite');
} catch (err) {
  loadError = `这台电脑上的 Node.js ${process.versions.node} 不支持内置 SQLite（需要 22.13 或更新）。`;
}

let reader = null;
let writer = null;
function open(readOnly) {
  if (!sqlite) throw new Error(loadError);
  if (!process.argv[2]) throw new Error('没有指定数据库文件，请在连接器的「参数」里填写 .db 文件路径。');
  if (!fs.existsSync(DB_PATH)) throw new Error(`找不到数据库文件：${DB_PATH}`);
  if (readOnly) return reader || (reader = new sqlite.DatabaseSync(DB_PATH, { readOnly: true }));
  return writer || (writer = new sqlite.DatabaseSync(DB_PATH));
}

/** BigInt and Uint8Array are not JSON. */
function plain(value) {
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return `<${value.length} 字节二进制>`;
  return value;
}

const rowsOf = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, plain(v)])));

const TOOLS = [
  {
    name: 'sqlite_tables',
    title: '列出表',
    description: '列出数据库里的所有表和视图，以及每张表的行数。先用它了解数据库结构。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'sqlite_schema',
    title: '查看表结构',
    description: '查看一张表的字段（名称、类型、是否主键、是否可空）、索引和建表语句。',
    inputSchema: { type: 'object', properties: { table: { type: 'string', description: '表名' } }, required: ['table'] },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'sqlite_query',
    title: '查询数据',
    description: `执行只读 SQL（SELECT、WITH、PRAGMA、EXPLAIN）并返回结果，最多 ${MAX_ROWS} 行。连接是只读的，不会改动任何数据。可用 ? 占位并通过 params 传参。`,
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SQL 语句' },
        params: { type: 'array', description: '按顺序替换 ? 的参数', items: {} }
      },
      required: ['sql']
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'sqlite_execute',
    title: '修改数据',
    description: '执行会改变数据库的 SQL（INSERT、UPDATE、DELETE、CREATE、ALTER、DROP 等），返回受影响的行数。会直接改动用户的数据库文件，执行前务必确认用户真的要这么做。',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SQL 语句（一次一条）' },
        params: { type: 'array', description: '按顺序替换 ? 的参数', items: {} }
      },
      required: ['sql']
    },
    annotations: { readOnlyHint: false, destructiveHint: true }
  }
];

const text = (s, isError = false) => ({ content: [{ type: 'text', text: s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n…（结果过长，已截断）` : s }], ...(isError ? { isError: true } : {}) });
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;
const params = (args) => (Array.isArray(args.params) ? args.params : []);

function callTool(name, args = {}) {
  if (name === 'sqlite_tables') {
    const db = open(true);
    const list = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
    const out = list.map((t) => {
      let rows = null;
      try {
        rows = plain(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(t.name)}`).get().n);
      } catch (_) {}
      return { name: t.name, type: t.type, rows };
    });
    return text(JSON.stringify({ database: DB_PATH, tables: out }, null, 1));
  }
  if (name === 'sqlite_schema') {
    const db = open(true);
    const table = String(args.table || '');
    const def = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(table);
    if (!def) return text(`没有表 ${table}，可以先用 sqlite_tables 查看`, true);
    const columns = rowsOf(db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all());
    const indexes = rowsOf(db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all());
    return text(JSON.stringify({ table, columns, indexes, sql: def.sql }, null, 1));
  }
  if (name === 'sqlite_query') {
    const sql = String(args.sql || '').trim();
    if (!sql) return text('sql 不能为空', true);
    let rows;
    try {
      rows = open(true).prepare(sql).all(...params(args));
    } catch (err) {
      if (/readonly/i.test(err.message)) return text('这条语句会修改数据，请改用 sqlite_execute', true);
      throw err;
    }
    const truncated = rows.length > MAX_ROWS;
    return text(JSON.stringify({ rows: rowsOf(rows.slice(0, MAX_ROWS)), rowCount: rows.length, ...(truncated ? { note: `只返回了前 ${MAX_ROWS} 行，请加 LIMIT 或条件缩小范围` } : {}) }, null, 1));
  }
  if (name === 'sqlite_execute') {
    const sql = String(args.sql || '').trim();
    if (!sql) return text('sql 不能为空', true);
    const res = open(false).prepare(sql).run(...params(args));
    return text(JSON.stringify({ changes: plain(res.changes), lastInsertRowid: plain(res.lastInsertRowid) }));
  }
  return text(`未知工具 ${name}`, true);
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handle(msg) {
  const { id, method, params: p } = msg;
  if (id === undefined || id === null) return;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  try {
    switch (method) {
      case 'initialize': {
        const asked = p && p.protocolVersion;
        reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'cocode-sqlite', version: '1.0.0' },
          instructions: `SQLite 数据库 ${DB_PATH}：先用 sqlite_tables 和 sqlite_schema 了解结构，再用 sqlite_query 查询；改数据用 sqlite_execute。`
        });
        return;
      }
      case 'ping':
        reply({});
        return;
      case 'tools/list':
        reply({ tools: TOOLS });
        return;
      case 'tools/call': {
        let result;
        try {
          result = callTool(p && p.name, (p && p.arguments) || {});
        } catch (err) {
          result = text(err.message || String(err), true);
        }
        reply(result);
        return;
      }
      default:
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message || String(err) } });
  }
}

if (require.main === module) {
  let buf = '';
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
      handle(msg);
    }
  });
  process.stdin.on('end', () => {
    for (const db of [reader, writer]) if (db) try { db.close(); } catch (_) {}
    process.exit(0);
  });
}

module.exports = { TOOLS, callTool };

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { CONFIG_DIR } = require('./paths.cjs');
const { safeAcpDiagnostic } = require('./claude-engine/acp-connection.cjs');

/*
 * One-click feedback from an error.
 *
 * collect() gathers what is useful for diagnosing the error the user clicked:
 * when it happened, the app and system versions, the model and conversation it
 * belongs to, and the tail of the local logs. Everything is redacted here,
 * before the renderer shows it, so the preview the user confirms is exactly
 * what is sent. send() posts that plus the user's own note.
 */

const GATEWAY_LOG = path.join(CONFIG_DIR, 'logs', 'gateway.log');
const CODEX_LOG_DB = path.join(CONFIG_DIR, 'codex_home', 'logs_2.sqlite');
const OPENCODE_LOG_DIR = path.join(CONFIG_DIR, 'engines', 'opencode', 'home', 'data', 'opencode', 'log');
const GEMINI_LOG = path.join(CONFIG_DIR, 'engines', 'gemini', 'updates.log');
const LOG_LINES = 40;
const RECENT_MS = 30 * 60 * 1000;
const MAX_TEXT = 4000;
const MAX_CONTEXT = 44 * 1024; // the server accepts 48 KiB

const SECRET_PATTERNS = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [已隐藏]'],
  [/\b(sk|ccsk|cca|pk|rk|ghp|gho|ghu|xox[bpas])[-_][A-Za-z0-9_-]{8,}/g, '[已隐藏的密钥]'],
  [/\b(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[已隐藏的令牌]'],
  [/("?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|cookie)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1[已隐藏]'],
  [/([?&](?:key|token|access_token|sig|signature)=)[^&\s"]+/gi, '$1[已隐藏]'],
  [/\b[A-Fa-f0-9]{40,}\b/g, '[已隐藏的长串]']
];

/** Secrets out, home folder shortened. Applied to every string that leaves the machine. */
function redact(text) {
  let out = String(text == null ? '' : text);
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  const home = os.homedir();
  if (home && home.length > 1) {
    out = out.split(home).join('~');
    // Windows paths also travel with forward slashes (a `C:/Users` prefix);
    // either form must lose the account name before the report leaves the machine.
    const slashHome = home.replace(/\\/g, '/');
    if (slashHome !== home) out = out.split(slashHome).join('~');
  }
  return out;
}

function tailLines(file, n, maxBytes = 64 * 1024) {
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - maxBytes);
    const buf = Buffer.alloc(stat.size - start);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    return buf.toString('utf8').split('\n').filter(Boolean).slice(-n).join('\n');
  } catch (_) {
    return '';
  }
}

// Diagnostic sources can contain model text, tool arguments and paths. Report
// only recognized metadata and fixed error categories, never raw engine lines.
const ERROR_KINDS = [
  ['permission-denied', /\b(?:EACCES|EPERM|permission denied|access is denied|SQLITE_READONLY)\b/i],
  ['missing-file', /\b(?:ENOENT|ENOTDIR|file not found|no such file)\b/i],
  ['storage-error', /\b(?:SQLITE_[A-Z_]+|database is locked|ENOSPC|constraint failed|disk full)\b/i],
  ['connection-reset', /\b(?:ECONNRESET|EPIPE|unexpected EOF|premature close|stream disconnected)\b/i],
  ['connection-failed', /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|connection refused|network error)\b/i],
  ['timeout', /\b(?:ETIMEDOUT|UND_ERR_[A-Z_]*TIMEOUT|timed? ?out|timeout)\b/i],
  ['invalid-json', /\b(?:JSONParseError|JSON parse error|invalid JSON|SyntaxError)\b/i],
  ['runtime-type-error', /\b(?:TypeError|ReferenceError|RangeError|ZodError)\b/i],
  ['service-failure', /\bOpenCode service failure\b/i],
];
const errorKind = (value) => ERROR_KINDS.find(([, pattern]) => pattern.test(String(value || '')))?.[0];
const timestamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/;
const recent = (value, now) => {
  const t = Date.parse(value);
  return t >= now - RECENT_MS && t <= now;
};
const number = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const pickNumbers = (o, keys) => Object.fromEntries(keys.filter((k) => number(o?.[k])).map((k) => [k, o[k]]));
const json = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };

function gatewayLine(line, now) {
  const m = /^(\S+) model=([\w./+-]{1,80}) status=(\d{1,3}) dur=(\d+(?:\.\d+)?)s bytes=(\d+) end=([\w-]{1,32})\b/.exec(line);
  if (!m || !recent(m[1], now)) return '';
  const timing = json(/ timing=(\{[^}]*\})/.exec(line)?.[1]);
  const channels = json(/ channels=(\{.*\})(?: note=|$)/.exec(line)?.[1]);
  const blockTypes = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result']);
  const blocks = Array.isArray(channels?.blocks) ? channels.blocks.slice(0, 8).filter((b) => blockTypes.has(b?.type))
    .map((b) => ({ type: b.type, ...pickNumbers(b, ['chars', 'mismatches']) })) : [];
  const channelStats = channels && {
    ...pickNumbers(channels, ['parseErrors', 'droppedEvents', 'droppedBlocks']),
    ...(typeof channels.incomplete === 'boolean' ? { incomplete: channels.incomplete } : {}),
    first: pickNumbers(channels.first, ['thinkingMs', 'textMs', 'toolMs']),
    blocks,
  };
  const reason = errorKind(/ note=(.*)$/.exec(line)?.[1]);
  return redact(m[0] + (timing ? ` timing=${JSON.stringify(pickNumbers(timing, ['attempts', 'headersMs', 'bodyMs']))}` : '')
    + (channelStats ? ` channels=${JSON.stringify(channelStats)}` : '') + (reason ? ` reason=${reason}` : ''));
}

function matchingFiles(dir, pattern) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && pattern.test(e.name)).map((e) => path.join(dir, e.name)); }
  catch (_) { return []; }
}

function recentLines(files, parse, limit = LOG_LINES, maxBytes) {
  return files.flatMap((file) => tailLines(file, Infinity, maxBytes).split('\n').map(parse).filter(Boolean)).sort().slice(-limit).join('\n');
}

function eventLine(line, now, threadId) {
  const row = json(line);
  if (!row || !recent(row.t, now)) return '';
  const events = {
    engine: ['spawn', 'exit', 'initialize-failed'],
    turn: ['start', 'finish', 'idle-timeout', 'persistence-failed'],
    approval: ['child-poll-failed', 'denied-by-turn-end'],
    files: ['reveal-missing', 'reveal-recovered', 'preview-missing', 'preview-recovered'],
  };
  if (!Object.hasOwn(events, row.scope) || !events[row.scope].includes(row.event)) return '';
  if (row.thread && row.thread !== threadId) return '';
  const out = { ...pickNumbers(row, ['durationMs', 'silentMs', 'openItems', 'pendingApprovals', 'sessions', 'matches']) };
  // A file action that failed is only diagnosable with the path it asked for;
  // redact() turns the home folder into `~` before this reaches the server.
  if (row.scope === 'files' && typeof row.path === 'string') out.path = redact(row.path);
  if (typeof row.engine === 'string' && /^(codex|gemini|claude)$/.test(row.engine)) out.engine = row.engine;
  if (['failed', 'completed', 'interrupted'].includes(row.status)) out.status = row.status;
  const reason = row.scope === 'engine' && row.event === 'initialize-failed' && row.reason === 'startup-failure'
    ? row.reason : errorKind(row.error || row.reason);
  if (reason) out.reason = reason;
  return `${row.t} ${row.scope}/${row.event} ${JSON.stringify(out)}`;
}

function openCodeLine(line, now, threadId) {
  const ts = timestamp.exec(line)?.[0];
  const level = /^(WARN|ERROR)\b|\blevel=(WARN|ERROR)\b/.exec(line);
  if (!level || !recent(ts, now)) return '';
  const session = /\b(?:sessionID|sessionId)=(ses_[\w]+)\b/.exec(line)?.[1];
  if (session && session !== threadId) return '';
  const service = /\bservice=([\w.-]{1,48})(?:\s|$)/.exec(line)?.[1];
  const reason = errorKind(line);
  return redact(`${ts} ${level[1] || level[2]} OpenCode${service ? ` service=${service}` : ''}${reason ? ` reason=${reason}` : ''}`);
}

async function codexWarnings(now) {
  if (!fs.existsSync(CODEX_LOG_DB)) return '';
  const sql = 'SELECT ts, level, target, substr(feedback_log_body, 1, 1200) AS body FROM logs '
    + `WHERE ts BETWEEN ${Math.floor((now - RECENT_MS) / 1000)} AND ${Math.floor(now / 1000)} `
    + "AND level IN ('WARN','ERROR') ORDER BY ts DESC LIMIT 30";
  const format = (rows) => rows.reverse().map((row) => {
    const reason = errorKind(row.body);
    return redact(`${new Date(row.ts * 1000).toISOString()} ${row.level} Codex`
      + (/^[\w:.-]{1,80}$/.test(row.target) ? ` target=${row.target}` : '') + (reason ? ` reason=${reason}` : ''));
  }).join('\n');
  try {
    if (process.versions.node.split('.')[0] >= 22) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(CODEX_LOG_DB, { readOnly: true });
      try { return format(db.prepare(sql).all()); } finally { db.close(); }
    }
  } catch (_) {}
  // Electron 33 uses Node 20. Reuse a verified private runtime if one already
  // exists; the feedback dialog must not install or download anything.
  const privateNode = require('./node-runtime.cjs').privateNode();
  const reader = 'const {DatabaseSync}=require("node:sqlite");'
    + 'const db=new DatabaseSync(process.argv[1],{readOnly:true});'
    + 'try{console.log(JSON.stringify(db.prepare(process.argv[2]).all()))}finally{db.close()}';
  const exe = privateNode || (process.platform !== 'win32' && '/usr/bin/sqlite3');
  if (!exe) return '';
  const args = privateNode ? ['-e', reader, CODEX_LOG_DB, sql] : ['-readonly', '-json', CODEX_LOG_DB, sql];
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: 2500, maxBuffer: 256 * 1024 }, (err, stdout) => {
      try { resolve(err ? '' : format(json(stdout) || [])); } catch (_) { resolve(''); }
    });
  });
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const dateKey = (ms) => {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};

async function recentLogs(now, threadId) {
  const eventFiles = [...new Set([dateKey(now - RECENT_MS), dateKey(now)])]
    .map((date) => path.join(path.dirname(GATEWAY_LOG), `events-${date}.jsonl`));
  const opencodeFiles = matchingFiles(OPENCODE_LOG_DIR, /^(?:opencode|\d{4}-\d{2}-\d{2}T\d{6})\.log$/)
    .map((file) => { try { return { file, mtime: fs.statSync(file).mtimeMs }; } catch (_) { return null; } })
    .filter(Boolean).filter((entry) => entry.mtime >= now - RECENT_MS)
    .sort((a, b) => b.mtime - a.mtime).slice(0, 4).map((entry) => entry.file);
  const opencode = recentLines(opencodeFiles, (line) => openCodeLine(line, now, threadId), 24, 512 * 1024);
  const gemini = recentLines([GEMINI_LOG], (line) => {
    const m = /^(\S+) (agent_message_chunk|agent_thought_chunk|tool_call|tool_call_update|plan|usage_update|config_option_update|available_commands_update|current_mode_update)$/.exec(line);
    return m && recent(m[1], now) ? `${m[1]} Gemini ${m[2]}` : '';
  }, 12);
  return {
    gateway: recentLines([GATEWAY_LOG], (line) => gatewayLine(line, now)),
    internal: recentLines(eventFiles, (line) => eventLine(line, now, threadId), 32),
    engine: [await codexWarnings(now), opencode, gemini].filter(Boolean).join('\n')
  };
}

/**
 * @param {{ source?: string, message?: string, details?: string, threadId?: string, turnId?: string, model?: string, acp?: Record<string, unknown> }} ctx
 * @param {{ appVersion: string, authMode?: string }} env
 */
async function collect(ctx = {}, env = {}) {
  const now = Date.now();
  const logs = await recentLogs(now, String(ctx.threadId || '').slice(0, 80));
  const acp = safeAcpDiagnostic(ctx.acp);
  if (acp) logs.engine = [logs.engine, `${new Date(now).toISOString()} ACP session/prompt ${JSON.stringify(acp)}`].filter(Boolean).join('\n');
  // IPC payload fields the preload dropped to keep a call cloneable. The channel
  // name is the only way to find the offending call after the fact.
  const drops = Array.isArray(ctx.ipcDrops)
    ? ctx.ipcDrops.slice(0, 8).map((line) => redact(String(line)).slice(0, 240)) : [];
  const details = [ctx.details, drops.length ? `IPC: ${drops.join(' | ')}` : ''].filter(Boolean).join('\n');
  const context = {
    time: new Date(now).toISOString(),
    localTime: new Date(now).toLocaleString('zh-CN', { hour12: false }),
    app: env.appVersion || '',
    platform: `${process.platform} ${os.release()} ${process.arch}`,
    electron: process.versions.electron || '',
    login: env.authMode || '',
    model: redact(ctx.model || ''),
    threadId: String(ctx.threadId || '').slice(0, 80),
    turnId: String(ctx.turnId || '').slice(0, 80),
    details: clip(redact(details), MAX_TEXT),
    logs
  };
  // Keep the whole thing under what the server stores; logs give way first.
  let json = JSON.stringify(context);
  for (const key of ['gateway', 'internal', 'engine']) {
    while (Buffer.byteLength(json) > MAX_CONTEXT && context.logs[key]) {
      context.logs[key] = context.logs[key].split('\n').slice(Math.ceil(context.logs[key].split('\n').length / 4)).join('\n');
      if (context.logs[key].length < 10) context.logs[key] = '';
      json = JSON.stringify(context);
    }
  }
  return {
    source: String(ctx.source || 'client').slice(0, 40),
    message: clip(redact(ctx.message || ''), MAX_TEXT),
    context
  };
}

module.exports = { collect, redact, tailLines, MAX_TEXT, MAX_CONTEXT };

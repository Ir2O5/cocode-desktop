'use strict';

/*
 * How much of a DeepSeek Harness plugin's back-end CoCode can run, read from its
 * source text before anything is executed.
 *
 * Signals, all from the files the back-end entry reaches (installer hostGraph):
 *   - `inject` declarations (Cordis): array = required; `{ required, optional }`;
 *     or a map `{ name: { required: false } }`. `ctx.inject([...], cb)` is a
 *     feature-scoped, optional dependency.
 *   - direct use: `ctx.<service>` for known DSH services, `ctx.get('<name>')`.
 *   - `@deepseek-ai/*` imports, `node:sqlite`.
 *   - network: URLs in the source, WebSocket / HTTP client libraries, and IM SDKs
 *     among the dependencies.
 *
 * Result levels for the back-end: 'full' (everything it uses is provided),
 * 'partial' (it starts, some features stay off), 'blocked' (a required service
 * is missing, so CoCode does not call its apply()). A static scan is a hint:
 * the runner also reports, at run time, the services a plugin reached for.
 */

const caps = require('./plugin-capabilities.cjs');

const MAX_FILE = 12 * 1024 * 1024;
const MAX_TOTAL = 40 * 1024 * 1024;

const IDENT = /^[A-Za-z_$][\w$.-]*$/;
/** Part of every Cordis context, not a service a host has to provide. */
const CORDIS_BUILTIN = new Set(['schema', 'scope', 'events', 'plugin', 'model', 'registry', 'lifecycle', 'reflect', 'root', 'runtime']);
const QUOTED = /(["'`])([^"'`\n]{1,80})\1/g;
/** DSH packages the runner answers with a stand-in (src/plugin-host/shims, hooks.mjs). */
const SHIMMED = new Set(['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-home-paths', '@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session/fork']);

/** Hosts that appear in licences, schemas and doc comments, not in requests. */
const NOT_NETWORK = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|(www\.)?w3\.org|json-schema\.org|(www\.)?example\.(com|org|net)|opensource\.org|spdx\.org|creativecommons\.org|(www\.)?apache\.org|(www\.)?gnu\.org|github\.com|(www\.)?npmjs\.(com|org)|nodejs\.org|developer\.mozilla\.org|reactjs\.org|react\.dev|semver\.org|cordis\.run|deepseek\.com|(www\.)?deepseek\.com)$/i;
const NET_LIBS = /\bnew\s+WebSocket\s*\(|(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](?:ws|undici|axios|node-fetch|got|socket\.io-client|mqtt)["']/;
const NET_DEPS = /^(ws|undici|axios|node-fetch|got|socket\.io-client|mqtt|@tencent-connect\/.+|@wecom\/.+|dingtalk-stream|@larksuiteoapi\/.+|telegraf|node-telegram-bot-api|discord\.js|@slack\/.+|imapflow|nodemailer)$/;

/** The bracketed text that starts at `open` (`[` or `{`), balanced, or ''. */
function balanced(src, open) {
  const close = src[open] === '[' ? ']' : '}';
  let depth = 0;
  const end = Math.min(src.length, open + 3000);
  for (let i = open; i < end; i++) {
    const ch = src[i];
    if (ch === src[open]) depth++;
    else if (ch === close && --depth === 0) return src.slice(open + 1, i);
  }
  return '';
}

function quoted(text) {
  const out = [];
  let m;
  QUOTED.lastIndex = 0;
  while ((m = QUOTED.exec(text))) if (IDENT.test(m[2]) && !m[2].startsWith('@')) out.push(m[2]);
  return out;
}

/** One `inject` value (the text inside its brackets) → { required, optional }. */
function parseInject(kind, body) {
  if (kind === '[') return { required: quoted(body), optional: [] };
  const req = /\brequired\s*:\s*\[([^\]]*)\]/.exec(body);
  const opt = /\boptional\s*:\s*\[([^\]]*)\]/.exec(body);
  if (req || opt) return { required: req ? quoted(req[1]) : [], optional: opt ? quoted(opt[1]) : [] };
  // { name: { required: false }, other: true }
  const required = [];
  const optional = [];
  const re = /(?:^|[,{\s])["']?([A-Za-z_$][\w$]*)["']?\s*:\s*(\{[^}]*\}|true|false)/g;
  let m;
  while ((m = re.exec(body))) {
    const off = m[2] === 'false' || /\brequired\s*:\s*false\b/.test(m[2]);
    (off ? optional : required).push(m[1]);
  }
  return { required, optional };
}

/** Raw signals from source text. */
function scanSource(src, into) {
  const r = into || { required: new Set(), optional: new Set(), used: new Set(), provided: new Set(), modules: new Set(), sqlite: false, domains: new Set(), netLibs: false };
  const known = new Set(caps.knownServices());
  let m;

  const decl = /\binject\s*(?:=|:)\s*([[{])/g;
  while ((m = decl.exec(src))) {
    const open = m.index + m[0].length - 1;
    const body = balanced(src, open);
    // Client-side declarations list module ids ("@deepseek-ai/dsh-client-…"): not host services.
    if (!body || /@deepseek-ai\/dsh-client-/.test(body)) continue;
    const { required, optional } = parseInject(m[1], body);
    for (const s of required) r.required.add(s);
    for (const s of optional) r.optional.add(s);
  }
  const scoped = /\bctx\.inject\s*\(\s*\[([^\]]*)\]/g;
  while ((m = scoped.exec(src))) for (const s of quoted(m[1])) r.optional.add(s);

  const direct = /\bctx\.([A-Za-z_$][\w$]*)/g;
  while ((m = direct.exec(src))) if (known.has(m[1])) r.used.add(m[1]);
  // A lookup by name returns undefined when absent, and plugins check for that.
  const lookup = /\bctx\.get\(\s*["']([\w$.-]+)["']\s*\)/g;
  while ((m = lookup.exec(src))) r.optional.add(m[1]);
  // A service the plug-in publishes itself (Cordis `ctx.provide` / `ctx.set`) is
  // never a host requirement, even if it reads it back with ctx.get later.
  const own = /\bctx\.(?:provide|set)\(\s*["']([\w$.-]+)["']/g;
  while ((m = own.exec(src))) r.provided.add(m[1]);
  // `sessions` itself is the read-only event source; opening one is session control.
  if (/\bsessions\.create\s*\(/.test(src)) r.used.add('sessionController');

  // Root and subpath (`@deepseek-ai/dsh-session/fork`) are judged separately:
  // a CoCode stand-in covers a package's root only.
  const mods = /["'](@deepseek-ai\/[\w-]+(?:\/[\w./-]+)?)["']/g;
  while ((m = mods.exec(src))) if (!SHIMMED.has(m[1])) r.modules.add(m[1]);
  // Built-ins Electron's Node 20 lacks: node:sqlite, zlib's zstd (Node 22.15+).
  if (/["']node:sqlite["']|\bzstd(?:Compress|Decompress)(?:Sync)?\b/.test(src)) r.sqlite = true;

  const urls = /\b(?:https?|wss?):\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?/gi;
  while ((m = urls.exec(src))) {
    const host = m[1].toLowerCase();
    if (!NOT_NETWORK.test(host) && !/\.(js|mjs|cjs|json|md|png|svg)$/.test(host)) r.domains.add(host);
  }
  if (NET_LIBS.test(src)) r.netLibs = true;
  return r;
}

/**
 * Raw signals → the report.
 * @param {object} raw scanSource result
 * @param {object} [opts]
 * @param {object} [opts.dependencies] the package's dependencies
 */
function evaluate(raw, { dependencies = {} } = {}) {
  // A name the plug-in publishes itself is internal plumbing, not a host gap.
  const own = raw.provided || new Set();
  const counted = (s) => !CORDIS_BUILTIN.has(s) && !own.has(s);
  const required = new Set([...raw.required].filter(counted));
  for (const s of raw.used) if (counted(s) && !raw.optional.has(s)) required.add(s);
  const optional = [...raw.optional].filter((s) => counted(s) && !required.has(s));
  const missingRequired = [...required].filter((s) => !caps.isReady(s)).sort();
  const missingOptional = optional.filter((s) => !caps.isReady(s)).sort();
  // A module CoCode does not stand in for, from a capability it lacks.
  for (const mod of raw.modules) {
    const cap = caps.capabilityOfModule(mod);
    if (cap && !cap.ready && !cap.services.some((s) => missingRequired.includes(s) || missingOptional.includes(s))) missingOptional.push(cap.services[0] || mod);
  }
  const netDeps = Object.keys(dependencies || {}).filter((d) => NET_DEPS.test(d));
  const domains = [...raw.domains].sort().slice(0, 20);
  const network = Boolean(domains.length || raw.netLibs || netDeps.length);

  // Network is granted per plugin in Settings, so it does not lower the level.
  let level = 'full';
  if (missingRequired.length) level = 'blocked';
  else if (missingOptional.length) level = 'partial';

  return {
    level,
    services: [...new Set([...required, ...optional])].sort(),
    missingRequired,
    missingOptional,
    network,
    domains,
    netDeps,
    node22: raw.sqlite,
    modules: [...raw.modules].sort()
  };
}

/**
 * Scan a back-end. `files` is the installer's Map (rel → Buffer), or anything
 * with has/get; `hostFiles` the paths the entry reaches.
 */
function scan(files, hostFiles, opts) {
  const raw = { required: new Set(), optional: new Set(), used: new Set(), provided: new Set(), modules: new Set(), sqlite: false, domains: new Set(), netLibs: false };
  let total = 0;
  for (const rel of hostFiles || []) {
    if (total > MAX_TOTAL || !files.has(rel)) continue;
    const buf = files.get(rel);
    const src = Buffer.isBuffer(buf) ? buf.toString('utf-8', 0, Math.min(buf.length, MAX_FILE)) : String(buf).slice(0, MAX_FILE);
    total += src.length;
    scanSource(src, raw);
  }
  return evaluate(raw, opts);
}

/** User-facing lines for the install dialog and the settings page. */
function explain(report) {
  if (!report) return { level: null, lines: [] };
  const lines = [];
  if (report.missingRequired.length) lines.push(`后台代码需要 CoCode 还没提供的能力：${caps.describe(report.missingRequired).join('、')}。在 CoCode 支持之前，后台代码不会启动`);
  if (report.missingOptional.length) lines.push(`这些功能暂时用不了：${caps.describe(report.missingOptional).join('、')}`);
  if (report.network) {
    const where = report.domains.length ? `（${report.domains.slice(0, 4).join('、')}${report.domains.length > 4 ? ' 等' : ''}）` : '';
    lines.push(`后台代码要联网${where}；需要在「设置 → 插件」里允许它联网，否则这部分功能用不了`);
  }
  if (report.node22) lines.push('后台代码需要 Node 22（node:sqlite、zstd 等）；开启时 CoCode 会自动准备');
  return { level: report.level, lines };
}

const LEVEL_TEXT = { full: '后台代码可以完整运行', partial: '后台代码部分可用', blocked: '后台代码暂不能运行' };

module.exports = { scan, scanSource, evaluate, explain, parseInject, LEVEL_TEXT };

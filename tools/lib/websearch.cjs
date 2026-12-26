#!/usr/bin/env node
'use strict';

/*
 * `websearch "query"` — search the web from the agent's shell.
 *
 * Why a CLI instead of an MCP tool: codex wraps MCP tools in an OpenAI-only
 * `namespace` shape, and a third-party channel cannot call those (measured —
 * the router rejects every form). A shell command has no such problem: every
 * model, on every channel, already has `exec_command`.
 *
 * This needs `[sandbox_workspace_write] network_access = true`; without it the
 * sandbox blocks the outbound request and the command fails with a network
 * policy error rather than a confusing timeout.
 *
 * Output is deliberately terse — numbered titles, URLs, trimmed snippets — so a
 * search costs a few hundred tokens instead of a few thousand.
 *
 * Backend: Exa's MCP endpoint first (the same one the Claude channel's
 * built-in websearch uses), Bing RSS as fallback. Bing RSS alone matched
 * navigational pages: "Gemini CLI latest release version" returned homepages
 * and look-alike sites with no GitHub release page, and models then wrote their
 * own scrapers to make up for it. Exa returns the release pages and an excerpt
 * of each page's text.
 *
 * The keyless Exa endpoint shares a small free rate limit and is regularly
 * exhausted. A user's own key is read from EXA_API_KEY (set by the app from
 * Settings) or from <config dir>/exa.json ({ "apiKey": "…" }, mode 0600),
 * and sent as the x-api-key header. With a personal key (Exa or DeepSeek) the
 * account search service is skipped; without one the chain is:
 *   keyless Exa → CoCode /v1/search (DeepSeek, login only) → Bing RSS.
 * The CoCode route is reached through the app's loopback gateway, announced by
 * COCODE_SEARCH_URL + COCODE_SEARCH_TOKEN; no upstream key lives in the client
 * and the loopback endpoint accepts nothing without the local gateway key.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const TIMEOUT_MS = 15000;
const EXA_URL = 'https://mcp.exa.ai/mcp';
const EXA_TIMEOUT_MS = 20000;
const DEEPSEEK_URL = 'https://api.deepseek.com/v1/tools/search';
const DEEPSEEK_TIMEOUT_MS = 20000;
const COCODE_SEARCH_TIMEOUT_MS = 15000;
const SNIPPET_CHARS = 400;
const MAX = 10;

function usage() {
  process.stderr.write(
    '用法: websearch [-n 条数] [--site 域名] [--since 2024|30d] [--until 2024-12-31]\n' +
      '       [--lang zh] [--country CN] [--json] [-o 文件] "关键词"\n' +
      '       websearch --queries queries.txt [--json] [-o results.json]\n' +
      '示例: websearch "codex multi agent"\n' +
      '      websearch -n 3 --site docs.python.org "asyncio timeout"\n' +
      '      websearch --since 2024 --lang zh --json -o news.json "AI 芯片"\n'
  );
  process.exit(2);
}

function parseSince(value) {
  const s = String(value || '').trim();
  const relative = /^(\d+)d$/.exec(s);
  if (relative) {
    const days = Number(relative[1]);
    if (days > 0 && days <= 3650) return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
    return null;
  }
  if (/^\d{4}$/.test(s)) return `${s}-01-01`;
  if (/^\d{4}-\d{2}$/.test(s)) return `${s}-01`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
}

function readQueries(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

function parseArgs(argv) {
  const out = {
    count: 6, site: '', query: '', queries: [], since: '', until: '',
    lang: '', country: '', json: false, output: ''
  };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-n' || a === '--count') out.count = Math.min(MAX, Math.max(1, Number(argv[++i]) || 6));
    else if (a === '--site') out.site = String(argv[++i] || '');
    else if (a === '-q' || a === '--query') out.queries.push(String(argv[++i] || '').trim());
    else if (a === '--queries') out.queries.push(...readQueries(String(argv[++i] || '')));
    else if (a === '--since') {
      const date = parseSince(argv[++i]);
      if (!date) throw new Error('--since 需要 2024、2024-06、2024-06-01 或 30d');
      out.since = date;
    } else if (a === '--until') {
      const date = parseSince(argv[++i]);
      if (!date) throw new Error('--until 需要 2024、2024-06、2024-06-01 或 30d');
      out.until = date;
    } else if (a === '--lang') out.lang = String(argv[++i] || '').toLowerCase();
    else if (a === '--country') out.country = String(argv[++i] || '').toUpperCase();
    else if (a === '--json') out.json = true;
    else if (a === '-o' || a === '--output') out.output = String(argv[++i] || '');
    else if (a === '-h' || a === '--help') usage();
    else words.push(a);
  }
  out.query = words.join(' ').trim();
  if (out.query) out.queries.unshift(out.query);
  out.queries = [...new Set(out.queries.map((q) => q.trim()).filter(Boolean))];
  return out;
}

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'user-agent': UA, accept: 'application/rss+xml, application/xml, text/xml' }, timeout: TIMEOUT_MS },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(get(res.headers.location));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

const decode = (s) =>
  String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function parseRss(xml, limit) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && items.length < limit) {
    const block = m[1];
    const pick = (tag) => {
      const found = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
      return found ? decode(found[1]) : '';
    };
    const title = pick('title');
    const link = pick('link');
    if (!title || !link) continue;
    items.push({ title, url: link, snippet: pick('description'), date: pick('pubDate') });
  }
  return items;
}

function post(url, body, timeoutMs, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    // The CoCode account route is the app's loopback HTTP gateway; Exa/DeepSeek are HTTPS.
    const client = /^http:\/\//i.test(String(url)) ? http : https;
    const req = client.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(data),
          ...extraHeaders
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          resolve(text);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end(data);
  });
}

/** The MCP endpoint answers as SSE (`data: {...}`) or plain JSON-RPC; return the tool's text. */
function exaText(raw) {
  const payloads = /^\s*\{/.test(raw)
    ? [raw]
    : raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  for (const p of payloads) {
    let msg;
    try {
      msg = JSON.parse(p);
    } catch (_) {
      continue;
    }
    if (msg.error) throw new Error(msg.error.message || 'Exa error');
    const content = msg.result && msg.result.content;
    if (msg.result && msg.result.isError) throw new Error(String((content && content[0] && content[0].text) || 'Exa error'));
    if (Array.isArray(content)) return content.map((c) => c.text || '').join('\n');
  }
  throw new Error('Exa 返回格式无法解析');
}

/** Blocks look like `Title: …\nURL: …\nPublished: …\nAuthor: …\nHighlights:\n…`, separated by `---`. */
function parseExa(text, limit) {
  const items = [];
  for (const block of String(text || '').split(/\n-{3,}\n/)) {
    if (items.length >= limit) break;
    const field = (name) => {
      const m = new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(block);
      const v = m ? m[1].trim() : '';
      return v === 'N/A' ? '' : v;
    };
    const title = field('Title');
    const url = field('URL');
    if (!title || !url) continue;
    const body = /^(?:Highlights|Text|Summary):[ \t]*\n?([\s\S]*)$/m.exec(block);
    const snippet = body ? body[1].replace(/[#*`>|]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
    items.push({ title, url, snippet, date: field('Published') });
  }
  return items;
}

/** The user's own Exa key from EXA_API_KEY or <config dir>/exa.json; '' when none is configured. */
function exaApiKey(env = process.env) {
  if (env.EXA_API_KEY && String(env.EXA_API_KEY).trim()) return String(env.EXA_API_KEY).trim();
  if (env.COCODE_SEARCH_PROVIDER === 'exa' && env.COCODE_SEARCH_OWN_KEY && String(env.COCODE_SEARCH_OWN_KEY).trim()) {
    return String(env.COCODE_SEARCH_OWN_KEY).trim();
  }
  const home = env.CODEX_AGENT_HOME || path.join(env.HOME || os.homedir(), '.codex-agent');
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'exa.json'), 'utf8'));
    return saved && typeof saved.apiKey === 'string' ? saved.apiKey.trim() : '';
  } catch (_) {
    return '';
  }
}

/** The user's own DeepSeek API key from DEEPSEEK_API_KEY; '' when none is configured. */
function deepseekApiKey(env = process.env) {
  if (env.DEEPSEEK_API_KEY && String(env.DEEPSEEK_API_KEY).trim()) return String(env.DEEPSEEK_API_KEY).trim();
  if (env.COCODE_SEARCH_PROVIDER === 'deepseek' && env.COCODE_SEARCH_OWN_KEY && String(env.COCODE_SEARCH_OWN_KEY).trim()) {
    return String(env.COCODE_SEARCH_OWN_KEY).trim();
  }
  return '';
}

/** Direct DeepSeek Search API (personal key mode only). */
async function searchDeepSeekDirect({ query, count, site = '', since = '', until = '', lang = '', apiKey }) {
  let q = query;
  if (site) q += ` site:${site}`;
  if (lang) q += ` lang:${lang}`;
  if (since) q += ` after:${since}`;
  if (until) q += ` before:${until}`;
  const raw = await post(DEEPSEEK_URL, { query: q, count, need_content: false }, DEEPSEEK_TIMEOUT_MS, {
    authorization: `Bearer ${apiKey}`
  });
  const data = JSON.parse(raw);
  const rows = Array.isArray(data && data.results) ? data.results : [];
  return rows.slice(0, count).map((r) => ({
    title: String(r.title || ''),
    url: String(r.url || ''),
    snippet: String(r.summary || r.snippet || ''),
    date: String(r.date || '')
  })).filter((r) => r.title && r.url);
}

/** CoCode account search: logged in only; the app builds the loopback URL/token at launch. */
function coCodeSearchEndpoint(env = process.env) {
  const url = String(env.COCODE_SEARCH_URL || '').trim();
  const token = String(env.COCODE_SEARCH_TOKEN || '').trim();
  return url && token ? { url, token } : null;
}

async function searchCoCode({ query, count, site = '', since = '', until = '', lang = '' }) {
  const endpoint = coCodeSearchEndpoint();
  if (!endpoint) return null;
  const raw = await post(endpoint.url, { query, count, site, since, until, lang }, COCODE_SEARCH_TIMEOUT_MS, {
    authorization: `Bearer ${endpoint.token}`
  });
  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    return null;
  }
  const rows = Array.isArray(data && data.results) ? data.results : [];
  if (!rows.length) return null;
  return {
    source: typeof data.source === 'string' && data.source ? data.source : 'CoCode',
    results: rows.map((r) => ({
      title: String(r.title || ''),
      url: String(r.url || ''),
      snippet: String(r.snippet || ''),
      date: String(r.date || ''),
      query
    }))
  };
}

async function searchExa(q, count, apiKey = '') {
  const raw = await post(
    EXA_URL,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_search_exa',
        arguments: { query: q, numResults: count, type: 'auto', livecrawl: 'fallback', contextMaxCharacters: Math.min(8000, count * 900) }
      }
    },
    EXA_TIMEOUT_MS,
    apiKey ? { 'x-api-key': apiKey } : {}
  );
  return parseExa(exaText(raw), count);
}

// Bing RSS needs a market (`ll-CC`) for language/country. Countries are mapped
// to their usual language so `--country CN` alone still works.
const COUNTRY_LANG = {
  CN: 'zh', TW: 'zh', HK: 'zh', US: 'en', GB: 'en', AU: 'en', CA: 'en', IN: 'en',
  SG: 'en', JP: 'ja', KR: 'ko', DE: 'de', FR: 'fr', ES: 'es', IT: 'it', BR: 'pt',
  NL: 'nl', RU: 'ru'
};

async function searchBing(q, count, { lang = '', country = '' } = {}) {
  const build = (host) => {
    const u = new URL(`https://${host}/search`);
    u.searchParams.set('format', 'rss');
    u.searchParams.set('q', q);
    const market = country ? `${lang || COUNTRY_LANG[country] || 'en'}-${country}` : '';
    if (market) u.searchParams.set('mkt', market);
    if (lang) u.searchParams.set('setlang', lang);
    return u.toString();
  };
  let xml;
  try {
    xml = await get(build('cn.bing.com'));
  } catch (err) {
    xml = await get(build('www.bing.com'));
  }
  return parseRss(xml, count);
}

function parseDate(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Keep undated results: dropping them silently is worse than a loose filter. */
function filterByDate(items, since, until) {
  if (!since && !until) return items;
  const from = since ? Date.parse(since) : null;
  const to = until ? Date.parse(until) + 864e5 - 1 : null;
  return items.filter((item) => {
    const date = parseDate(item.date);
    if (!date) return true;
    const t = date.getTime();
    return (!from || t >= from) && (!to || t <= to);
  });
}

function dedupeResults(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = String(item.url || '').replace(/#.*$/, '').replace(/\/$/, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

async function search({ query, count, site, since, until, lang, country }) {
  const q = site ? `${query} site:${site}` : query;
  let exaError = null;
  const ownExa = exaApiKey();
  const ownDeepSeek = ownExa ? '' : deepseekApiKey();

  if (ownExa) {
    // Personal Exa key: try it first, then the keyless endpoint; the account service is not used.
    for (const key of [ownExa, '']) {
      try {
        const results = filterByDate(await searchExa(q, count, key), since, until);
        if (results.length) return { source: 'Exa', results: results.map((r) => ({ ...r, query })) };
      } catch (err) {
        exaError = err;
      }
    }
  } else if (ownDeepSeek) {
    // Personal DeepSeek key replaces the CoCode account service.
    try {
      const results = await searchDeepSeekDirect({ query, count, site, since, until, lang, apiKey: ownDeepSeek });
      if (results.length) return { source: 'DeepSeek', results: results.map((r) => ({ ...r, query })) };
    } catch (_) {
      // fall through to Bing
    }
  } else {
    // Default: anonymous Exa first; when it is unavailable a logged-in user falls back to
    // the CoCode account service (DeepSeek); not logged in / server down ends at Bing.
    try {
      const results = filterByDate(await searchExa(q, count, ''), since, until);
      if (results.length) return { source: 'Exa', results: results.map((r) => ({ ...r, query })) };
    } catch (err) {
      exaError = err;
    }
    try {
      const viaAccount = await searchCoCode({ query, count, site, since, until, lang });
      if (viaAccount) return viaAccount;
    } catch (_) {
      // account service unavailable: fall through to Bing
    }
  }

  try {
    const results = await searchBing(q, count, { lang, country });
    return { source: 'Bing', results: filterByDate(results, since, until).map((r) => ({ ...r, query })) };
  } catch (err) {
    // Report the network failure if either backend saw one; that is the one the user can fix.
    if (exaError && /network|denied|Operation not permitted|EACCES/i.test(exaError.message)) throw exaError;
    throw err;
  }
}

function trim(text, n) {
  const s = String(text || '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function formatSingle({ query, source, results }) {
  if (!results.length) return `没有找到「${query}」的结果。换个说法，或去掉 --site / --since 再试。\n`;
  const lines = [`${results.length} 条结果（${source}）`, ''];
  results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}`);
    lines.push(`   ${r.url}`);
    if (r.snippet) lines.push(`   ${trim(r.snippet, SNIPPET_CHARS)}`);
    if (r.date) lines.push(`   ${r.date}`);
    lines.push('');
  });
  lines.push('以上是搜索结果，不是结论。需要正文就运行 webfetch 那个 URL。');
  return `${lines.join('\n')}\n`;
}

function formatBatch(groups) {
  const lines = [];
  for (const group of groups) {
    lines.push(`## ${group.query}`);
    lines.push(`${group.results.length} 条结果（${group.source}）`, '');
    group.results.forEach((r, i) => {
      lines.push(`${i + 1}. ${r.title}`);
      lines.push(`   ${r.url}`);
      if (r.snippet) lines.push(`   ${trim(r.snippet, SNIPPET_CHARS)}`);
      if (r.date) lines.push(`   ${r.date}`);
      lines.push('');
    });
  }
  lines.push('以上是搜索结果，不是结论。需要正文就运行 webfetch 那个 URL。');
  return `${lines.join('\n')}\n`;
}

function writeOutput(text, file) {
  if (!file || file === '-') {
    process.stdout.write(text);
    return;
  }
  fs.writeFileSync(file, text, 'utf8');
  process.stdout.write(`已写入 ${file}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.queries.length) usage();

  const groups = [];
  const all = [];
  for (const query of args.queries) {
    try {
      const { source, results } = await search({ ...args, query });
      const unique = dedupeResults(results);
      groups.push({ query, source, results: unique });
      all.push(...unique);
    } catch (err) {
      if (/network|denied|Operation not permitted|EACCES/i.test(err.message)) {
        process.stderr.write(
          `websearch: 无法联网（${err.message}）。\n` +
            '需要设置 › 安全 › 允许智能体联网 打开，且当前权限不是「只读」。\n'
        );
        process.exit(3);
      }
      process.stderr.write(`websearch: 「${query}」${err.message}\n`);
    }
    if (args.queries.length > 1) await new Promise((resolve) => setTimeout(resolve, 350));
  }
  if (!groups.length) process.exit(1);

  const unique = dedupeResults(all);
  if (!unique.length) {
    process.stdout.write(`没有找到「${args.queries.join(' / ')}」的结果。换个说法，或去掉 --site / --since 再试。\n`);
    return;
  }
  if (args.json) {
    const body = args.queries.length === 1
      ? { query: args.queries[0], source: groups[0].source, results: unique }
      : { queries: args.queries, results: unique };
    writeOutput(`${JSON.stringify(body, null, 2)}\n`, args.output);
    return;
  }
  writeOutput(args.queries.length === 1 ? formatSingle(groups[0]) : formatBatch(groups), args.output);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`websearch: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs, parseSince, parseRss, parseExa, exaText, exaApiKey, deepseekApiKey, search,
  searchCoCode, searchDeepSeekDirect, coCodeSearchEndpoint,
  filterByDate, dedupeResults, formatSingle, formatBatch, writeOutput
};

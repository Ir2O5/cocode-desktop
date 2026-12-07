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
 * Backend: Exa's public MCP endpoint first (the same one the Claude channel's
 * built-in websearch uses), Bing RSS as fallback. Bing RSS alone matched
 * navigational pages: "Gemini CLI latest release version" returned homepages
 * and look-alike sites with no GitHub release page, and models then wrote their
 * own scrapers to make up for it. Exa returns the release pages and an excerpt
 * of each page's text.
 */

const https = require('https');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const TIMEOUT_MS = 15000;
const EXA_URL = 'https://mcp.exa.ai/mcp';
const EXA_TIMEOUT_MS = 20000;
const SNIPPET_CHARS = 400;
const MAX = 10;

function usage() {
  process.stderr.write(
    '用法: websearch [-n 条数] [--site 域名] "关键词"\n' +
      '示例: websearch "codex multi agent"\n' +
      '      websearch -n 3 --site docs.python.org "asyncio timeout"\n'
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = { count: 6, site: '', query: '' };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-n' || a === '--count') out.count = Math.min(MAX, Math.max(1, Number(argv[++i]) || 6));
    else if (a === '--site') out.site = String(argv[++i] || '');
    else if (a === '-h' || a === '--help') usage();
    else words.push(a);
  }
  out.query = words.join(' ').trim();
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

function post(url, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(data)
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

async function searchExa(q, count) {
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
    EXA_TIMEOUT_MS
  );
  return parseExa(exaText(raw), count);
}

async function searchBing(q, count) {
  const build = (host) => {
    const u = new URL(`https://${host}/search`);
    u.searchParams.set('format', 'rss');
    u.searchParams.set('q', q);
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

async function search({ query, count, site }) {
  const q = site ? `${query} site:${site}` : query;
  let exaError = null;
  try {
    const results = await searchExa(q, count);
    if (results.length) return { source: 'Exa', results };
  } catch (err) {
    exaError = err;
  }
  try {
    return { source: 'Bing', results: await searchBing(q, count) };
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.query) usage();

  let results;
  let source;
  try {
    ({ source, results } = await search(args));
  } catch (err) {
    // Distinguish "no network" from "no results": the first one is a config
    // problem the user can fix, the second is just a bad query.
    if (/network|denied|Operation not permitted|EACCES/i.test(err.message)) {
      process.stderr.write(
        `websearch: 无法联网（${err.message}）。\n` +
          '需要设置 › 安全 › 允许智能体联网 打开，且当前权限不是「只读」。\n'
      );
      process.exit(3);
    }
    process.stderr.write(`websearch: ${err.message}\n`);
    process.exit(1);
  }

  if (!results.length) {
    process.stdout.write(`没有找到「${args.query}」的结果。换个说法，或去掉 --site 再试。\n`);
    return;
  }
  const lines = [`${results.length} 条结果（${source}）`, ''];
  results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}`);
    lines.push(`   ${r.url}`);
    if (r.snippet) lines.push(`   ${trim(r.snippet, SNIPPET_CHARS)}`);
    if (r.date) lines.push(`   ${r.date}`);
    lines.push('');
  });
  lines.push('以上是搜索结果，不是结论。需要正文就运行 webfetch 那个 URL。');
  process.stdout.write(lines.join('\n'));
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`websearch: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { parseArgs, parseRss, parseExa, exaText, search };

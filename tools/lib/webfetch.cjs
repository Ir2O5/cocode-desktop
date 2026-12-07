#!/usr/bin/env node
'use strict';

/*
 * `webfetch URL` — read one web page as plain text from the agent's shell.
 *
 * Why it exists: under 默认权限 on Windows, commands run in codex's unelevated
 * sandbox, where Schannel cannot finish a TLS handshake. PowerShell's
 * Invoke-WebRequest and the Windows curl.exe both fail on every https:// URL
 * (measured 2026-11-07, Windows 11 ARM64: HTTPS fails in 0.2 s, plain HTTP
 * works). Node carries its own OpenSSL and works in the same sandbox, so this
 * command runs on the Electron binary bundled with the app, like `websearch`.
 * It also never stops for input: Invoke-WebRequest without -UseBasicParsing
 * waits for a security confirmation, and an agent's shell has nobody to
 * answer it.
 *
 * Output is the page's readable text (title, headings, paragraphs, list items),
 * cut at --max characters so one page cannot flood the context. `-o FILE` saves
 * the raw bytes instead, for PDFs and other downloads.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const TIMEOUT_MS = 20000;
const MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_MAX = 20000;

function usage() {
  process.stderr.write(
    '用法: webfetch [--max 字数] [--start 起始位置] [-o 保存为文件] URL\n' +
      '示例: webfetch https://example.com/article\n' +
      '      webfetch --start 20000 https://example.com/long-page   读下一段\n' +
      '      webfetch -o paper.pdf https://example.com/paper.pdf    原样下载\n'
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = { max: DEFAULT_MAX, start: 0, output: '', url: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--max') out.max = Math.max(500, Number(argv[++i]) || DEFAULT_MAX);
    else if (a === '--start') out.start = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '-o' || a === '--output') out.output = String(argv[++i] || '');
    else if (a === '-h' || a === '--help') usage();
    else if (!out.url) out.url = a;
  }
  if (out.url && !/^https?:\/\//i.test(out.url)) out.url = `https://${out.url}`;
  return out;
}

/** GET with redirects, decompression, a size cap and one overall deadline. */
function fetchRaw(url, deadline = Date.now() + TIMEOUT_MS, hops = 0) {
  return new Promise((resolve, reject) => {
    const left = deadline - Date.now();
    if (left <= 0) return reject(new Error('请求超时'));
    const lib = url.startsWith('http://') ? http : https;
    const req = lib.get(url, {
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', 'accept-encoding': 'gzip, deflate, br' },
      timeout: left
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops >= MAX_REDIRECTS) return reject(new Error('跳转次数过多'));
        return resolve(fetchRaw(new URL(res.headers.location, url).toString(), deadline, hops + 1));
      }
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      const stream = enc.includes('br') ? res.pipe(zlib.createBrotliDecompress())
        : enc.includes('gzip') ? res.pipe(zlib.createGunzip())
          : enc.includes('deflate') ? res.pipe(zlib.createInflate()) : res;
      const chunks = [];
      let size = 0;
      const timer = setTimeout(() => req.destroy(new Error('请求超时')), left);
      stream.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(new Error(`页面超过 ${MAX_BYTES / 1048576} MB，已停止`)); return; }
        chunks.push(c);
      });
      stream.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, url, headers: res.headers, body: Buffer.concat(chunks) }); });
      stream.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/** Charset from the header, then <meta>; Chinese sites still serve GBK. */
function charsetOf(contentType, body) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(String(contentType || ''));
  if (fromHeader) return fromHeader[1].toLowerCase();
  const head = body.subarray(0, 4096).toString('latin1');
  const meta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head);
  return meta ? meta[1].toLowerCase() : 'utf-8';
}

function decodeBody(body, charset) {
  const name = /^(gb2312|gbk|x-gbk)$/i.test(charset) ? 'gb18030' : charset;
  try { return new TextDecoder(name).decode(body); } catch (_) { return body.toString('utf8'); }
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–', hellip: '…', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', copy: '©', reg: '®', times: '×', yen: '¥' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] !== undefined ? ENTITIES[e.toLowerCase()] : m;
  });
}

/** Readable text of an HTML page: title plus the body's blocks, scripts and chrome removed. */
function htmlToText(html) {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '';
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    // textarea: pages park escaped CSS/HTML in hidden ones (Baidu's home page holds ~700 KB).
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|form|textarea|select)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<h([1-6])\b[^>]*>/gi, (m, n) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<\/?(p|div|section|article|main|header|aside|ul|ol|table|tr|blockquote|pre|figure|figcaption|dl|dt|dd|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s)
    .replace(/[ \t\u00a0\u3000]+/g, ' ')
    .split('\n').map((l) => l.trim())
    // Separators and empty menu items ("- |", "|", "·") carry no text.
    .map((l) => (/^[-|·•/#\s]*$/.test(l) ? '' : l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    // Keep list items together instead of one blank line between each.
    .replace(/\n\n(?=- )/g, '\n')
    .trim();
  return { title: decodeEntities(title).replace(/\s+/g, ' ').trim(), text: s };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.url) usage();
  let res;
  try {
    res = await fetchRaw(args.url);
  } catch (err) {
    // Only a refusal by the sandbox is a setting the user can change; a site
    // that is down or does not resolve is not, and must not send them there.
    if (/denied|Operation not permitted|EACCES|EPERM/i.test(`${err.code || ''} ${err.message}`)) {
      process.stderr.write(`webfetch: 无法联网（${err.message}）。需要设置 › 安全 › 允许智能体联网 打开，且当前权限不是「只读」。\n`);
      process.exit(3);
    }
    let host = args.url;
    try { host = new URL(args.url).host; } catch (_) {}
    process.stderr.write(`webfetch: 连不上 ${host}（${err.message}）。换一个来源，不要反复重试同一个地址。\n`);
    process.exit(1);
  }
  if (res.status >= 400) {
    process.stderr.write(`webfetch: HTTP ${res.status}（${res.url}）\n`);
    process.exit(1);
  }
  const type = String(res.headers['content-type'] || '').toLowerCase();
  if (args.output) {
    fs.writeFileSync(args.output, res.body);
    process.stdout.write(`已保存 ${args.output}（${(res.body.length / 1024).toFixed(1)} KB，${type || '未知类型'}）\n`);
    return;
  }
  const textual = !type || /text\/|json|xml|javascript|html/.test(type);
  if (!textual) {
    process.stdout.write(`这是 ${type}（${(res.body.length / 1024).toFixed(1)} KB），不是网页文字。用 webfetch -o 文件名 ${res.url} 保存后再处理（PDF 用 office pdf text）。\n`);
    return;
  }
  const raw = decodeBody(res.body, charsetOf(type, res.body));
  const isHtml = /html/.test(type) || /^\s*<(!doctype|html)/i.test(raw);
  const { title, text } = isHtml ? htmlToText(raw) : { title: '', text: raw.trim() };
  const part = text.slice(args.start, args.start + args.max);
  const end = args.start + part.length;
  const head = [title ? `# ${title}` : '', `来源：${res.url}`, `正文 ${text.length} 字${args.start || end < text.length ? `，本次显示 ${args.start}-${end}` : ''}`, ''].filter((l, i) => l || i === 3);
  const tail = end < text.length ? `\n\n…还有 ${text.length - end} 字。继续读：webfetch --start ${end} ${res.url}` : '';
  process.stdout.write(`${head.join('\n')}\n${part}${tail}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`webfetch: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { parseArgs, charsetOf, decodeBody, htmlToText, fetchRaw };

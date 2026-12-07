'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');
const MIME = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.ogv': 'video/ogg', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf', '.webmanifest': 'application/manifest+json', '.vtt': 'text/vtt' };
const MAX_GRANTS = 128;

function allowedPath(parts) {
  return parts.every((p) => p && !p.startsWith('.') && !/[/\\:\0]/.test(p) &&
    !/^(?:credentials\.json|id_(?:rsa|dsa|ecdsa|ed25519))$|\.(?:key|p12|pfx|pem)$/i.test(p));
}

function relativeFile(root, target) {
  const rel = path.relative(root, target);
  const parts = rel ? rel.split(path.sep) : [];
  return !path.isAbsolute(rel) && allowedPath(parts) ? parts : null;
}

// An unguessable localhost subdomain gives each preview an isolated origin,
// while preserving both relative and root-relative project paths.
function createLocalPreviewServer() {
  const grants = new Map();
  const byFile = new Map();
  let server;
  let listening;
  function markUsed(token, grant) {
    grants.delete(token);
    grants.set(token, grant);
  }
  function start() {
    if (listening) return listening;
    server = http.createServer(async (req, res) => {
      const deny = (status, extra) => { res.writeHead(status, { 'Cache-Control': 'no-store', ...extra }); res.end(); };
      if (!['GET', 'HEAD'].includes(req.method)) return deny(403);
      if (!['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'])) return deny(403);
      const host = String(req.headers.host || '').toLowerCase();
      const suffix = `.localhost:${server.address().port}`;
      if (!host.endsWith(suffix)) return deny(403);
      const token = host.slice(0, -suffix.length);
      const grant = grants.get(token);
      let parts;
      try { parts = new URL(req.url, 'http://127.0.0.1').pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch (_) { return deny(400); }
      if (!grant || !allowedPath(parts)) return deny(404);
      const { root } = grant;
      markUsed(token, grant);
      let target, stat;
      try {
        target = await fs.promises.realpath(path.join(root, ...parts));
        if (!relativeFile(root, target)) return deny(404);
        stat = await fs.promises.stat(target);
        if (stat.isDirectory()) {
          const pathname = new URL(req.url, 'http://127.0.0.1');
          if (!pathname.pathname.endsWith('/')) {
            pathname.pathname += '/';
            return deny(308, { Location: pathname.pathname + pathname.search });
          }
          target = await fs.promises.realpath(path.join(target, 'index.html'));
          if (!relativeFile(root, target)) return deny(404);
          stat = await fs.promises.stat(target);
        }
        if (!stat.isFile()) return deny(404);
      } catch (_) { return deny(404); }
      const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
      const headers = { 'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
      if (!req.headers.range && req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      let start = 0, end = stat.size - 1, status = 200;
      if (req.headers.range) {
        const rejectRange = () => deny(416, { 'Content-Range': `bytes */${stat.size}` });
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (!match || (!match[1] && !match[2]) || ![match[1], match[2]].every((n) => Number.isSafeInteger(Number(n)))) return rejectRange();
        if (!match[1]) start = Math.max(0, stat.size - Number(match[2]));
        else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
        if (start > end || start >= stat.size) return rejectRange();
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
      }
      headers['Content-Length'] = Math.max(0, end - start + 1);
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || !stat.size) return res.end();
      const stream = fs.createReadStream(target, { start, end });
      res.once('close', () => stream.destroy());
      stream.on('error', () => res.destroy()).pipe(res);
    });
    listening = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    return listening;
  }
  return {
    async open(file, root) {
      const [realRoot, realFile] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(file)]);
      const parts = relativeFile(realRoot, realFile);
      if (!parts?.length || !(await fs.promises.stat(realFile)).isFile()) throw new Error('Invalid preview file');
      const port = await start();
      const key = `${realRoot}\0${realFile}`;
      const token = byFile.get(key) || randomBytes(24).toString('hex');
      byFile.set(key, token);
      markUsed(token, { root: realRoot, key });
      if (grants.size > MAX_GRANTS) {
        const [oldToken, grant] = grants.entries().next().value;
        grants.delete(oldToken);
        byFile.delete(grant.key);
      }
      return `http://${token}.localhost:${port}/${parts.map(encodeURIComponent).join('/')}`;
    },
    close() { if (server) server.close(); grants.clear(); byFile.clear(); }
  };
}
module.exports = { createLocalPreviewServer };

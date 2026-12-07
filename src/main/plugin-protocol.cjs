'use strict';

/*
 * cocode-plugin:// — where DSH plugin UI code runs.
 *
 * The window embeds one sandboxed iframe (the "stage") loaded from this scheme.
 * It is a different origin from the app (an opaque one, the iframe has no
 * allow-same-origin), gets no preload, and its CSP allows scripts, styles and
 * images from this scheme only: no network, no file://. So plugin code can draw
 * pets and fish over the window but cannot reach window.agent, the user's files
 * or the internet.
 *
 *   cocode-plugin://stage/<file>          the stage page and its shim (src/plugin-stage/)
 *   cocode-plugin://pkg/<dir>/<path>      a file of an installed plugin
 *   cocode-plugin://stage/<other path>    a plugin's own asset route, e.g. /dafy-assets/x.png
 *                                         (DSH serves these from the plugin's host code,
 *                                          which CoCode does not run; found by file name)
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { PLUGINS_DIR } = require('./plugin-installer.cjs');

const SCHEME = 'cocode-plugin';
const STAGE_DIR = path.join(__dirname, '..', 'plugin-stage');
const STAGE_FILES = new Set(['stage.html', 'stage.js', 'conversation-events.js', 'vendor/react.production.min.js', 'vendor/react-dom.production.min.js']);

const CSP = [
  "default-src 'none'",
  `script-src ${SCHEME}: 'unsafe-inline'`,
  `style-src ${SCHEME}: 'unsafe-inline'`,
  `img-src ${SCHEME}: data: blob:`,
  `media-src ${SCHEME}: blob:`,
  `font-src ${SCHEME}: data:`,
  `connect-src ${SCHEME}:`,
  "base-uri 'none'",
  "form-action 'none'"
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

/** JSONC: line and block comments outside strings are dropped, then JSON.parse. */
function parseJsonc(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') { out += n || ''; i++; continue; }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

/**
 * A plugin's default configuration, for the pattern DSH plugins use when their
 * back-end is not running: the front-end fetches `/<plugin-route>/config` and
 * expects this host to answer. Without a back-end that request is a 404, and a
 * pet (or a settings card) renders nothing at all. A package that ships
 * `assets/config.jsonc` gets that file back as the merged shape the client asks
 * for. A running back-end wins: this is only the fallback.
 */
function fallbackConfig(dir) {
  try {
    const file = path.join(PLUGINS_DIR, dir, 'assets', 'config.jsonc');
    const raw = fs.readFileSync(file, 'utf-8');
    const cfg = parseJsonc(raw);
    return cfg && typeof cfg === 'object' ? { ok: true, main: cfg } : null;
  } catch (_) {
    return null;
  }
}

/** `rel` inside `base`, following symlinks, or null. */
function inside(base, rel) {
  try {
    const root = fs.realpathSync(base);
    const full = fs.realpathSync(path.join(base, rel));
    const back = path.relative(root, full);
    if (!back || back.startsWith('..') || path.isAbsolute(back)) return null;
    return fs.statSync(full).isFile() ? full : null;
  } catch (_) {
    return null;
  }
}

function cleanParts(p) {
  const parts = p.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch (_) { return ''; }
  });
  return parts.some((s) => !s || s === '..' || s === '.' || s.includes('\\') || s.includes('\0')) ? null : parts;
}

/**
 * Map a request URL to a file on disk, or null.
 * @param {string} url
 * @param {string[]} enabledDirs plugin folders whose UI code is switched on
 */
function resolve(url, enabledDirs) {
  let u;
  try { u = new URL(url); } catch (_) { return null; }
  if (u.protocol !== `${SCHEME}:`) return null;
  const parts = cleanParts(u.pathname);
  if (!parts) return null;

  if (u.host === 'pkg') {
    const [dir, ...rest] = parts;
    if (!dir || !rest.length || !enabledDirs.includes(dir)) return null;
    return inside(path.join(PLUGINS_DIR, dir), rest.join('/'));
  }
  if (u.host !== 'stage') return null;
  const rel = parts.join('/');
  if (STAGE_FILES.has(rel)) return inside(STAGE_DIR, rel);

  // A plugin's asset route. Try the path as-is, without its first segment (the
  // route prefix), and under assets/; `?f=` is how some plugins name the file.
  const tail = parts.slice(1).join('/');
  // A theme's lazy chunks load from `/<its own package>/assets/x.js`: the
  // stage path carries the plugin's folder a second time.
  const inner = parts.slice(2).join('/');
  const f = u.searchParams.get('f');
  const fParts = f ? cleanParts(f) : null;
  const candidates = [
    rel, tail, inner,
    tail && `assets/${tail}`, inner && `assets/${inner}`,
    // Themes ask for `/pkg/assets/x.js`; the package keeps them under lib/.
    tail && `lib/${tail}`, inner && `lib/${inner}`,
    tail && `lib/assets/${tail}`, inner && `lib/assets/${inner}`,
    fParts && fParts.join('/'), fParts && `assets/${fParts.join('/')}`
  ].filter(Boolean);
  for (const dir of enabledDirs) {
    for (const c of candidates) {
      const hit = inside(path.join(PLUGINS_DIR, dir), c);
      if (hit) return hit;
      // DSH serves these plugins' assets from brotli-compressed files; the
      // web server decodes them on the way out. CoCode has to do the same.
      if (/\.(js|mjs|css|json|svg|png|webp|woff2?)$/i.test(c)) {
        const br = inside(path.join(PLUGINS_DIR, dir), `${c}.br`);
        if (br) return br;
      }
    }
  }
  return null;
}

function headers(file) {
  const name = file.toLowerCase().endsWith('.br') ? file.slice(0, -3) : file;
  const h = {
    'content-type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
    // The stage is an opaque origin; fetch() from it needs this.
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-cache'
  };
  if (file.endsWith('.html')) h['content-security-policy'] = CSP;
  return h;
}

/** Call before app 'ready'. */
function registerScheme(protocol, additional = []) {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }, ...additional]);
}

/**
 * Call after app 'ready'. `enabledDirs()` is read on every request, so toggles
 * apply at once. `host` (plugin-host.cjs) answers routes a running plugin
 * back-end registered with webServer.register; they win over the file lookup.
 */
function handleScheme(protocol, enabledDirs, host) {
  protocol.handle(SCHEME, async (req) => {
    let u;
    try { u = new URL(req.url); } catch (_) { return new Response(null, { status: 400 }); }
    if (host && u.host === 'stage' && cleanParts(u.pathname)) {
      const owner = host.routeFor(u.pathname);
      if (owner) return host.handle(owner, req, u);
    }
    // `<route>/config` with no back-end: answer from the package's own default
    // configuration. This is what lets a pet's UI paint without its host code.
    if (u.host === 'stage') {
      const m = /^\/([^/]+)\/config$/.exec(u.pathname);
      if (m) {
        const dir = enabledDirs().find((d) => m[1] === d || m[1].startsWith(d + '-'));
        const body = dir ? fallbackConfig(dir) : null;
        if (body) {
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-cache' }
          });
        }
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response(null, { status: 405 });
    const file = resolve(req.url, enabledDirs());
    if (!file) return new Response('not found', { status: 404, headers: { 'access-control-allow-origin': '*' } });
    let body = req.method === 'HEAD' ? null : await fs.promises.readFile(file);
    if (body && file.toLowerCase().endsWith('.br')) {
      try { body = zlib.brotliDecompressSync(body); } catch (_) { /* serve the bytes as they are */ }
    }
    return new Response(body, { status: 200, headers: headers(file) });
  });
}

module.exports = { SCHEME, CSP, STAGE_DIR, resolve, headers, registerScheme, handleScheme };

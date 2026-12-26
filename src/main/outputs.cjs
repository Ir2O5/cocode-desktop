'use strict';
const { t } = require('./i18n.cjs');

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { CONFIG_DIR, ensureDir, writeFileAtomic } = require('./paths.cjs');
const { officeKind, previewOffice } = require('./office-preview.cjs');
const { PREVIEW_LIMIT } = require('./mobile-files.cjs');

/*
 * "Outputs" of a conversation: files the agent created or changed in the
 * workspace. Found by scanning for files modified during a turn (this also
 * catches documents written by the `office` tools, which codex does not report
 * as file changes), remembered per thread, and previewed in the side panel.
 */

const STORE_DIR = path.join(CONFIG_DIR, 'outputs');
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', 'target', '.codex']);
const MAX_ENTRIES = 20000;
const MAX_DEPTH = 6;
const MAX_RESULTS = 200;

function withMeta(list, complete) {
  Object.defineProperty(list, 'complete', { value: complete, enumerable: false });
  return list;
}

function relativeIfInside(root, target) {
  const rel = path.relative(root, target);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : null;
}

function allowedRelative(root, target) {
  const rel = relativeIfInside(root, target);
  if (!rel) return false;
  const parts = rel.split(path.sep);
  if (parts.some((part) => part.startsWith('.'))) return false;
  return !parts.slice(0, -1).some((part) => SKIP_DIRS.has(part));
}

const newestFirst = (a, b) => Number(b.mtimeMs) - Number(a.mtimeMs);

function keepBest(explicit, inferred, complete) {
  explicit.sort(newestFirst);
  inferred.sort(newestFirst);
  const results = explicit.concat(inferred);
  if (results.length > MAX_RESULTS) {
    results.length = MAX_RESULTS;
    complete = false;
  }
  return withMeta(results, complete);
}

/**
 * Files under `root` that belong to this turn (newest first). The returned
 * array keeps the old shape; `.complete` reports whether traversal hit a cap.
 * Explicitly reported paths are checked first (validated with realpath and
 * file type, but not limited by directory depth) and keep their result slots
 * ahead of files found by directory traversal.
 */
function scan(root, sinceMs, opts = {}) {
  const start = path.resolve(root);
  const includes = Array.isArray(opts.include) ? opts.include : [];
  const onlyAgent = opts.onlyAgent !== false;
  const foreign = opts.threadId ? claimedByOthers(opts.threadId, sinceMs) : new Set();
  const explicit = [], inferred = [], seenReal = new Set(), includedPaths = new Set();
  let complete = true;
  let rootReal;
  try { rootReal = fs.realpathSync(start); } catch (_) { return withMeta([], true); }

  for (const raw of includes) {
    if (typeof raw !== 'string') continue;
    const target = path.resolve(raw);
    if (includedPaths.has(target) || !allowedRelative(start, target)) continue;
    includedPaths.add(target);
    try {
      const real = fs.realpathSync(target);
      if (!allowedRelative(rootReal, real) || seenReal.has(real)) continue;
      const st = fs.statSync(real);
      if (!st.isFile() || st.mtimeMs < sinceMs) continue;
      seenReal.add(real);
      explicit.push({ path: target, rel: path.relative(start, target), size: st.size, mtimeMs: st.mtimeMs, created: st.birthtimeMs >= sinceMs });
    } catch (_) {}
  }

  let visited = 0;
  (function walk(dir, depth) {
    if (depth > MAX_DEPTH) { complete = false; return; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (visited >= MAX_ENTRIES) { complete = false; return; }
      visited++;
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth >= MAX_DEPTH) { complete = false; continue; }
        walk(p, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const resolved = path.resolve(p);
      if (includedPaths.has(resolved)) continue;
      try {
        const real = fs.realpathSync(p);
        if (!allowedRelative(rootReal, real) || seenReal.has(real)) continue;
        const st = fs.statSync(real);
        if (st.mtimeMs < sinceMs) continue;
        const born = st.birthtimeMs >= sinceMs;
        if (onlyAgent && !born) continue;
        if (foreign.has(resolved)) continue;
        seenReal.add(real);
        inferred.push({ path: p, rel: path.relative(start, p), size: st.size, mtimeMs: st.mtimeMs, created: born });
      } catch (_) {}
    }
  })(start, 0);

  return keepBest(explicit, inferred, complete);
}

async function scanAsync(root, sinceMs, opts = {}) {
  const start = path.resolve(root);
  const includes = Array.isArray(opts.include) ? opts.include : [];
  const onlyAgent = opts.onlyAgent !== false;
  const signal = opts.signal;
  const abort = () => {
    if (!signal || !signal.aborted) return;
    const err = new Error('扫描已取消');
    err.name = 'AbortError';
    throw err;
  };
  const rethrowAbort = (err) => { if (err && err.name === 'AbortError') throw err; };
  const checked = async (promise) => { const value = await promise; abort(); return value; };
  abort();
  let rootReal;
  try { rootReal = await checked(fs.promises.realpath(start)); } catch (err) { rethrowAbort(err); return withMeta([], true); }
  const foreign = opts.threadId ? await claimedByOthersAsync(opts.threadId, sinceMs, signal, abort) : new Set();
  abort();
  const explicit = [], inferred = [], seenReal = new Set(), includedPaths = new Set();
  let complete = true;

  for (const raw of includes) {
    abort();
    if (typeof raw !== 'string') continue;
    const target = path.resolve(raw);
    if (includedPaths.has(target) || !allowedRelative(start, target)) continue;
    includedPaths.add(target);
    try {
      const real = await checked(fs.promises.realpath(target));
      if (!allowedRelative(rootReal, real) || seenReal.has(real)) continue;
      const st = await checked(fs.promises.stat(real));
      if (!st.isFile() || st.mtimeMs < sinceMs) continue;
      seenReal.add(real);
      explicit.push({ path: target, rel: path.relative(start, target), size: st.size, mtimeMs: st.mtimeMs, created: st.birthtimeMs >= sinceMs });
    } catch (err) { rethrowAbort(err); }
  }

  const queue = [{ dir: start, depth: 0 }];
  let next = 0, visited = 0, lastYield = Date.now();
  const tick = async () => {
    abort();
    if (Date.now() - lastYield < 8) return;
    await new Promise((resolve) => setImmediate(resolve));
    lastYield = Date.now();
    abort();
  };
  while (next < queue.length) {
    await tick();
    const { dir, depth } = queue[next++];
    if (depth > MAX_DEPTH) { complete = false; continue; }
    let entries;
    try { entries = await checked(fs.promises.readdir(dir, { withFileTypes: true })); } catch (err) { rethrowAbort(err); continue; }
    for (const e of entries) {
      abort();
      if (visited >= MAX_ENTRIES) { complete = false; queue.length = next; break; }
      visited++;
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth >= MAX_DEPTH) { complete = false; continue; }
        queue.push({ dir: p, depth: depth + 1 });
        continue;
      }
      if (!e.isFile()) continue;
      if (includedPaths.has(p)) continue;
      try {
        const real = await checked(fs.promises.realpath(p));
        if (!allowedRelative(rootReal, real) || seenReal.has(real)) continue;
        const st = await checked(fs.promises.stat(real));
        if (st.mtimeMs < sinceMs) continue;
        const born = st.birthtimeMs >= sinceMs;
        if (onlyAgent && !born) continue;
        if (foreign.has(p)) continue;
        seenReal.add(real);
        inferred.push({ path: p, rel: path.relative(start, p), size: st.size, mtimeMs: st.mtimeMs, created: born });
      } catch (err) { rethrowAbort(err); }
      await tick();
    }
  }

  return keepBest(explicit, inferred, complete);
}

const storeFile = (threadId) => path.join(STORE_DIR, `${String(threadId).replace(/[^\w-]/g, '')}.json`);

/** Only files that still exist on disk belong in the outputs list. */
function isExistingFile(file) {
  if (typeof file !== 'string' || !file.trim()) return false;
  try { return fs.statSync(file).isFile(); } catch (_) { return false; }
}

function filterExisting(list) {
  return (Array.isArray(list) ? list : []).filter((o) => o && isExistingFile(o.path));
}

function existingPaths(paths) {
  if (!Array.isArray(paths)) return [];
  const seen = new Set();
  const out = [];
  for (const p of paths.slice(0, 5000)) {
    if (seen.has(p) || !isExistingFile(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

function load(threadId) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(storeFile(threadId), 'utf-8'));
  } catch (_) {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const alive = filterExisting(list);
  if (alive.length !== list.length) {
    try { save(threadId, alive); } catch (_) {}
  }
  return alive;
}

function save(threadId, list) {
  const alive = filterExisting(list).slice(0, MAX_RESULTS);
  ensureDir(STORE_DIR);
  writeFileAtomic(storeFile(threadId), JSON.stringify(alive));
  return alive;
}

function otherStores(names, threadId) {
  const own = path.basename(storeFile(threadId));
  return names.filter((name) => name.endsWith('.json') && name !== own);
}

function* recentClaims(raw, sinceMs) {
  let list;
  try { list = JSON.parse(raw); } catch (_) { return; }
  if (!Array.isArray(list)) return;
  for (const o of list) {
    if (!o || typeof o.path !== 'string' || !o.path.trim()) continue;
    let mtime;
    try { mtime = Number(o.mtimeMs); } catch (_) { continue; }
    if (mtime >= sinceMs) yield o.path;
  }
}

/**
 * Paths some other conversation already saved as its own output, modified at
 * or after `sinceMs`. Two conversations in one folder each saw the other's new
 * files as "born during my turn"; the saved lists are the only record that
 * survives the other conversation being closed, so they settle ownership.
 */
function claimedByOthers(threadId, sinceMs) {
  const out = new Set();
  let names = [];
  try { names = fs.readdirSync(STORE_DIR); } catch (_) { return out; }
  for (const name of otherStores(names, threadId)) {
    let raw;
    try { raw = fs.readFileSync(path.join(STORE_DIR, name), 'utf-8'); } catch (_) { continue; }
    for (const file of recentClaims(raw, sinceMs)) {
      if (isExistingFile(file)) out.add(path.resolve(file));
    }
  }
  return out;
}

async function claimedByOthersAsync(threadId, sinceMs, signal, abort) {
  const out = new Set();
  let names;
  try { names = await fs.promises.readdir(STORE_DIR); } catch (_) { abort(); return out; }
  const stores = otherStores(names, threadId);
  // Limit both open stores and outstanding stats to one per worker.
  const batchSize = 4;
  for (let i = 0; i < stores.length; i += batchSize) {
    abort();
    await Promise.all(stores.slice(i, i + batchSize).map(async (name) => {
      let raw;
      try { raw = await fs.promises.readFile(path.join(STORE_DIR, name), { encoding: 'utf8', signal }); }
      catch (_) { abort(); return; }
      abort();
      for (const file of recentClaims(raw, sinceMs)) {
        abort();
        try {
          if ((await fs.promises.stat(file)).isFile()) out.add(path.resolve(file));
        } catch (_) {}
      }
    }));
  }
  return out;
}

function isInside(p, roots) {
  const target = path.resolve(p);
  return roots.some((r) => {
    const rel = path.relative(path.resolve(r), target);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonc', '.log', '.yaml', '.yml', '.xml', '.html', '.htm', '.svg', '.css', '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.pyw', '.java', '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.go', '.rs', '.rb', '.php', '.sh', '.bash', '.sql', '.ini', '.toml', '.tex']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus']);
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.mkv']);
const TEXT_PREVIEW_BYTES = 256 * 1024;

/** UTF-16 without a BOM, told apart from binary data by where the NUL bytes sit. */
function utf16WithoutBom(buf) {
  const n = Math.min(buf.length, 4096);
  if (n < 8) return '';
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i++) if (buf[i] === 0) { if (i % 2) odd++; else even++; }
  const pairs = n / 2;
  if (odd > pairs * 0.6 && even < pairs * 0.1) return 'utf-16le';
  if (even > pairs * 0.6 && odd < pairs * 0.1) return 'utf-16be';
  return '';
}

/**
 * Decode a text file whose encoding we were not told. Files the agent writes are
 * UTF-8, but a .txt dragged in from Windows is often UTF-16 (Notepad "Unicode")
 * or GBK ("ANSI"). Reading those as UTF-8 made an empty preview (the NUL byte
 * looked binary) or a wall of replacement characters, which is why those files
 * appeared not to open. Returns null for real binary data.
 */
function decodeText(buf) {
  if (!buf.length) return '';
  let body = buf;
  let encoding = '';
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    body = buf.subarray(3);
    encoding = 'utf-8';
  } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    body = buf.subarray(2);
    encoding = 'utf-16le';
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    body = buf.subarray(2);
    encoding = 'utf-16be';
  } else {
    encoding = utf16WithoutBom(buf);
  }
  if (encoding) return new TextDecoder(encoding).decode(body);
  // Any other NUL means this is not a text file.
  if (buf.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (_) {}
  try { return new TextDecoder('gb18030', { fatal: true }).decode(buf); } catch (_) {}
  return buf.toString('utf-8');
}

/**
 * Preview data for a file inside one of `roots`.
 * kind: image | audio | video | pdf | markdown | text | html | table | slides | unsupported
 */
async function preview(file, roots, officeRuntimeDir) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !isInside(file, roots)) throw new Error(t('只能预览工作区、家目录或临时目录中的文件'));
  const st = await fs.promises.stat(file);
  if (!st.isFile()) throw new Error(t('不是文件'));
  const ext = path.extname(file).toLowerCase();
  const base = { path: file, name: path.basename(file), size: st.size };
  if (st.size > PREVIEW_LIMIT) return { ...base, kind: 'unsupported', tooLarge: true };

  if (IMAGE_EXT.has(ext)) return { ...base, kind: 'image', url: pathToFileURL(file).href };
  if (AUDIO_EXT.has(ext)) return { ...base, kind: 'audio', url: pathToFileURL(file).href };
  if (VIDEO_EXT.has(ext)) return { ...base, kind: 'video', url: pathToFileURL(file).href };
  if (ext === '.pdf') return { ...base, kind: 'pdf', url: pathToFileURL(file).href };
  if (officeKind(file)) {
    return { ...base, ...await previewOffice(file, await fs.promises.readFile(file), officeRuntimeDir) };
  }
  if (TEXT_EXT.has(ext) || st.size < 64 * 1024) {
    const handle = await fs.promises.open(file, 'r');
    let buf;
    try {
      const buffer = Buffer.allocUnsafe(Math.min(st.size, TEXT_PREVIEW_BYTES));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      buf = buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
    const text = decodeText(buf);
    if (text === null) return { ...base, kind: 'unsupported' };
    return { ...base, kind: ext === '.md' || ext === '.markdown' ? 'markdown' : 'text', text, truncated: st.size > buf.length };
  }
  return { ...base, kind: 'unsupported' };
}

module.exports = { scan, scanAsync, load, save, preview, isInside, claimedByOthers, decodeText, isExistingFile, filterExisting, existingPaths };

'use strict';

/*
 * `dsh plugin add|remove|update|list` for CoCode.
 *
 * DSH plugin READMEs tell people (and the agent reading them) to run
 * `dsh plugin --profile web add github:owner/repo`. CoCode ships a `dsh` command
 * (tools/bin/dsh) that accepts the same arguments, so an agent following any of
 * those READMEs ends up here instead of installing a second harness.
 *
 * The command runs inside the agent's sandbox, which cannot write CoCode's
 * config folder, so it drops a job into a sandbox-writable queue (same pattern
 * as render-queue.cjs). This module, outside the sandbox:
 *   1. resolves the source (GitHub URL / github:owner/repo#ref / npm name /
 *      local folder / .tgz) and downloads it itself;
 *   2. unpacks it in memory with hard limits (no symlinks, no paths outside);
 *   3. works out what CoCode can use: colour themes written as plain data,
 *      Petdex pet packages, and which parts are code that CoCode does not run;
 *   4. asks the user in a dialog — every install and removal, whoever asked;
 *   5. writes it to <CONFIG_DIR>/plugins/<name>/ with a record of its source.
 * Nothing from the package is executed: no lifecycle scripts, no plugin code.
 *
 * Job:    <id>.job.json   { args: [...], cwd: "/abs" }
 * Result: <id>.done.json  { code: 0|1, output: "text for the terminal" }
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { CONFIG_DIR } = require('./paths.cjs');
const Petdex = require('../shared/petdex.js');
const DshTheme = require('../shared/dsh-theme.js');
const compat = require('./plugin-compat.cjs');

const PLUGINS_DIR = path.join(CONFIG_DIR, 'plugins');
// Inside render-queue.cjs's QUEUE_DIR, which both engines already mount
// writable for the sandbox (not required from there: it loads electron).
const JOB_DIR = path.join(CONFIG_DIR, 'render-queue', 'plugins');
const META = '.cocode-plugin.json';

// `download` is the whole archive (a GitHub repo tarball carries every folder,
// and npm packages often ship a helper program for every platform); `unpacked`
// counts only the files kept, after other platforms' programs are dropped.
const LIMITS = { download: 300 * 1024 * 1024, unpacked: 160 * 1024 * 1024, files: 12000, file: 48 * 1024 * 1024 };
// node_modules is dropped from repositories (development installs) but kept in
// npm packages, where it holds the package's bundleDependencies.
const SKIP_DIRS = new Set(['.git', '.github', '.vscode', '.idea']);
const NATIVE = /\.(exe|dll|so|dylib|node|pyd|bin)$/i;

const PLATFORM_WORDS = {
  win32: /^(win32|win64|windows|win)([-_.]|$)/i,
  darwin: /^(darwin|macos|mac|osx)([-_.]|$)/i,
  linux: /^(linux)([-_.]|$)/i
};

/**
 * Whether `rel` sits in a folder named for another OS (runtime/bin/win32-x64/…,
 * prebuilds/linux-arm64/…). Those programs cannot run here, so they are not kept.
 */
function otherPlatform(rel, platform = process.platform) {
  const dirs = rel.split('/').slice(0, -1);
  return dirs.some((d) => Object.entries(PLATFORM_WORDS).some(([p, re]) => p !== platform && re.test(d)));
}

// ---------------------------------------------------------------------------
// Source specs
// ---------------------------------------------------------------------------

/**
 * Everything the DSH CLI accepts, plus what people paste from a browser.
 * Returns { kind: 'github'|'npm'|'local', … } or throws.
 */
function parseSpec(raw, cwd) {
  const spec = String(raw || '').trim();
  if (!spec) throw new Error('缺少插件来源，例如 github:owner/repo 或 GitHub 链接');

  let m = /^(?:git\+)?https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/#?]+)((?:\/[^#?]*)?))?\/?(?:[#?].*)?$/i.exec(spec);
  if (m) {
    if (m[3]) return { kind: 'github', owner: m[1], repo: m[2], ref: m[3], subdir: cleanSubdir(m[4] || '') };
    const hash = /#(.*)$/.exec(spec);
    const split = splitGitRef(hash ? hash[1] : '');
    return { kind: 'github', owner: m[1], repo: m[2], ref: split.ref, subdir: cleanSubdir(split.subdir) };
  }
  m = /^(?:github:)([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:#(.+))?$/i.exec(spec);
  if (m) {
    const split = splitGitRef(m[3] || '');
    return { kind: 'github', owner: m[1], repo: m[2], ref: split.ref, subdir: cleanSubdir(split.subdir) };
  }

  m = /^(?:link:|file:)(.+)$/.exec(spec);
  const local = m ? m[1] : (/^(\.{1,2}[/\\]|[/\\]|~[/\\]|[a-z]:[/\\])/i.test(spec) || spec === '.' ? spec : null);
  if (local) {
    const expanded = local.startsWith('~') ? path.join(os.homedir(), local.slice(1)) : local;
    return { kind: 'local', path: path.resolve(cwd || os.homedir(), expanded) };
  }

  // npm-style GitHub shorthand: owner/repo (an npm name with a slash always starts with @)
  m = /^([\w.-]+)\/([\w.-]+?)(?:#(.+))?$/.exec(spec);
  if (m) return { kind: 'github', owner: m[1], repo: m[2], ref: m[3] || '', subdir: '' };

  m = /^(@[\w.-]+\/[\w.-]+|[\w.-]+)(?:@([\w.^~<>=*-]+))?$/.exec(spec);
  if (m && !/^\.+$/.test(m[1])) return { kind: 'npm', name: m[1], version: m[2] || 'latest' };

  throw new Error(`看不懂这个插件来源：${spec}`);
}

/**
 * DSH 0.2.1+ writes a subfolder as `#ref&path:/sub`; READMEs use exactly this
 * form for monorepos. Keep the ref and take the path out of it.
 */
function splitGitRef(raw) {
  const text = String(raw || '');
  const m = /(?:^|[&?])path:?([^&]+)/i.exec(text);
  if (!m) return { ref: text, subdir: '' };
  return { ref: text.slice(0, m.index), subdir: m[1] };
}

function cleanSubdir(s) {
  const parts = String(s || '').split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.some((p) => p === '..' || p === '.')) throw new Error('子目录不合法');
  return parts.join('/');
}

function describeSource(src) {
  if (src.kind === 'github') return `github:${src.owner}/${src.repo}${src.ref ? `#${src.ref}` : ''}${src.subdir ? ` (${src.subdir})` : ''}`;
  if (src.kind === 'npm') return `npm:${src.name}@${src.version}`;
  return src.path;
}

/** A link a person can open to see where the plugin came from. */
function sourceUrl(src) {
  if (src.kind === 'github') {
    const base = `https://github.com/${src.owner}/${src.repo}`;
    return src.subdir ? `${base}/tree/${encodeURIComponent(src.ref || 'HEAD')}/${src.subdir}` : base;
  }
  if (src.kind === 'npm') return `https://www.npmjs.com/package/${src.name}`;
  return src.path;
}

/** package.json `author` ("Name <mail> (url)" or {name}); else the GitHub owner. */
function authorOf(pkg, src) {
  const a = pkg && pkg.author;
  const name = typeof a === 'string' ? a.replace(/\s*[<(].*$/, '').trim() : a && typeof a.name === 'string' ? a.name.trim() : '';
  if (name) return name.slice(0, 60);
  const repo = pkg && pkg.repository;
  const url = typeof repo === 'string' ? repo : repo && repo.url;
  const m = /github\.com[/:]([\w.-]+)\//.exec(String(url || ''));
  if (m) return m[1];
  return src && src.kind === 'github' ? src.owner : '';
}

// ---------------------------------------------------------------------------
// Fetching and unpacking (in memory, with limits)
// ---------------------------------------------------------------------------

async function download(url, fetchImpl) {
  const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(90000), headers: { 'user-agent': 'CoCode-plugin-installer' } });
  if (!res.ok) {
    if (res.status === 404) throw new Error(`找不到：${url}（仓库、分支或包名可能写错了，或者仓库是私有的）`);
    throw new Error(`下载失败（HTTP ${res.status}）：${url}`);
  }
  const len = Number(res.headers.get('content-length'));
  if (len > LIMITS.download) throw new Error('插件包太大（超过 300 MB）');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > LIMITS.download) throw new Error('插件包太大（超过 300 MB）');
  return buf;
}

/** Folders not taken from a source: build junk, and node_modules unless the source is an npm package. */
function skipDir(name, keepNodeModules) {
  return SKIP_DIRS.has(name) || (!keepNodeModules && name === 'node_modules');
}

/** Mark a file buffer as a program (its mode had an execute bit), so it is written executable. */
function asFile(buf, executable) {
  const out = Buffer.from(buf);
  if (executable) out.executable = true;
  return out;
}

function safeRel(p) {
  const parts = String(p).replace(/\\/g, '/').split('/').filter((x) => x && x !== '.');
  if (!parts.length || parts.some((x) => x === '..') || /^[a-z]:$/i.test(parts[0])) return null;
  return parts.join('/');
}

/**
 * tar(.gz) → { files: Map<path, Buffer>, comment, skipped, otherPlatforms } —
 * regular files only, minus programs for other operating systems.
 * `keep(path)` decides which files are held (and counted against the limits).
 */
function untar(buf, keep) {
  const data = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf, { maxOutputLength: 3 * LIMITS.download }) : buf;
  const files = new Map();
  const skipped = [];
  let otherPlatforms = 0;
  let total = 0;
  let comment = '';
  let longName = null;
  let pax = {};
  let off = 0;
  const str = (b, s, n) => b.toString('utf-8', s, s + n).replace(/\0.*$/s, '');
  while (off + 512 <= data.length) {
    const h = data.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(str(h, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const body = data.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'g' || type === 'x') {
      const fields = {};
      for (const line of body.toString('utf-8').split('\n')) {
        const mm = /^\d+ ([^=]+)=(.*)$/.exec(line);
        if (mm) fields[mm[1]] = mm[2];
      }
      if (type === 'g' && fields.comment) comment = fields.comment;
      else pax = fields;
      continue;
    }
    if (type === 'L') {
      longName = body.toString('utf-8').replace(/\0.*$/s, '');
      continue;
    }
    const prefix = str(h, 345, 155);
    const name = pax.path || longName || (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100));
    pax = {};
    longName = null;
    if (type !== '0' && type !== '\0' && type !== '7') continue; // dirs, links, devices: skipped
    const rel = safeRel(name);
    if (!rel || (keep && !keep(rel))) continue;
    if (otherPlatform(rel)) { otherPlatforms++; continue; }
    if (size > LIMITS.file) {
      // A bundled helper program too large to keep: leave it out and say so.
      if (NATIVE.test(rel)) { skipped.push(rel); continue; }
      throw new Error(`插件里有文件太大：${rel}`);
    }
    total += size;
    if (total > LIMITS.unpacked || files.size >= LIMITS.files) throw new Error('插件解压后太大');
    const mode = parseInt(str(h, 100, 8).trim() || '0', 8);
    files.set(rel, asFile(body, (mode & 0o111) !== 0));
  }
  return { files, comment, skipped, otherPlatforms };
}

/**
 * Drop the archive's top folder (`package/`, `repo-sha/`) and narrow to a subfolder.
 * @param {{ keepNodeModules?: boolean }} [opts] true for npm packages (bundled dependencies)
 */
function rootAt(files, subdir, opts) {
  const keepNodeModules = Boolean(opts && opts.keepNodeModules);
  const keys = [...files.keys()];
  const first = keys.length ? keys[0].split('/')[0] : '';
  const common = first && keys.every((k) => k.startsWith(`${first}/`)) ? `${first}/` : '';
  const base = common + (subdir ? `${subdir}/` : '');
  const out = new Map();
  for (const [k, v] of files) {
    if (!k.startsWith(base)) continue;
    const rel = k.slice(base.length);
    if (rel.split('/').some((p) => skipDir(p, keepNodeModules))) continue;
    out.set(rel, v);
  }
  if (!out.size) throw new Error(subdir ? `仓库里没有子目录 ${subdir}` : '插件包是空的');
  return out;
}

function readLocalDir(dir) {
  const st = fs.statSync(dir);
  if (st.isFile() && /\.(tgz|tar\.gz|tar)$/i.test(dir)) {
    const { files, skipped, otherPlatforms } = untar(fs.readFileSync(dir));
    return { files: rootAt(files, '', { keepNodeModules: true }), skipped, otherPlatforms, resolved: dir };
  }
  if (!st.isDirectory()) throw new Error(`不是文件夹：${dir}`);
  const files = new Map();
  const skipped = [];
  let otherPlatforms = 0;
  let total = 0;
  const walk = (abs, rel) => {
    for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
      if (skipDir(d.name, false)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(path.join(abs, d.name), r);
      else if (d.isFile()) {
        if (otherPlatform(r)) { otherPlatforms++; continue; }
        const st2 = fs.statSync(path.join(abs, d.name));
        if (st2.size > LIMITS.file) {
          if (NATIVE.test(r)) { skipped.push(r); continue; }
          throw new Error(`插件里有文件太大：${r}`);
        }
        total += st2.size;
        if (total > LIMITS.unpacked || files.size >= LIMITS.files) throw new Error('插件文件夹太大');
        files.set(r, asFile(fs.readFileSync(path.join(abs, d.name)), (st2.mode & 0o111) !== 0));
      }
    }
  };
  walk(dir, '');
  return { files, skipped, otherPlatforms, resolved: dir };
}

async function fetchSource(src, fetchImpl) {
  if (src.kind === 'local') {
    if (!fs.existsSync(src.path)) throw new Error(`找不到本地路径：${src.path}`);
    return readLocalDir(src.path);
  }
  if (src.kind === 'github') {
    const ref = src.ref || 'HEAD';
    const url = `https://codeload.github.com/${src.owner}/${src.repo}/tar.gz/${encodeURIComponent(ref)}`;
    const buf = await download(url, fetchImpl);
    // Only the plugin's own folder is unpacked: <top>/<subdir>/…, minus build junk.
    const inner = (rel) => rel.split('/').slice(1).join('/');
    const own = (rel) => {
      const parts = rel.split('/').slice(1);
      if (parts.some((p) => skipDir(p, false))) return false;
      return !src.subdir || parts.join('/').startsWith(`${src.subdir}/`);
    };
    // What `npm publish` would ship: a repository often carries screenshots,
    // docs and source next to the plugin (one had 88 MB of docs/), and the
    // package's `files` list says which of it the plugin actually needs.
    const prefix = src.subdir ? `${src.subdir}/` : '';
    const head = untar(buf, (rel) => inner(rel) === `${prefix}package.json`);
    const rootPkg = head.files.size ? readPackage(head.files, [...head.files.keys()][0]) : null;
    const published = publishedFilter(rootPkg);
    const keep = (rel) => own(rel) && (!published || published(inner(rel).slice(prefix.length)));
    const { files, comment, skipped, otherPlatforms } = untar(buf, keep);
    const commit = /^[0-9a-f]{40}$/.test(comment) ? comment : '';
    return {
      files: rootAt(files, src.subdir),
      skipped,
      otherPlatforms,
      resolved: `github:${src.owner}/${src.repo}#${commit || ref}${src.subdir ? `:${src.subdir}` : ''}`,
      commit,
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  }
  const pkg = await npmPackage(src.name, src.version, fetchImpl);
  return { ...pkg, resolved: `npm:${src.name}@${pkg.version}` };
}

// ---------------------------------------------------------------------------
// npm packages and the dependencies of back-end code
// ---------------------------------------------------------------------------

/** "1.2.3-rc.1" → [1, 2, 3, "rc.1"], or null. */
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ''] : null;
}

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  if (a[3] === b[3]) return 0;
  if (!a[3]) return 1;
  if (!b[3]) return -1;
  return a[3] < b[3] ? -1 : 1;
}

/** One comparator set ("^1.2", ">=1 <2", "1.x", "*") → test(version). */
function comparatorSet(text) {
  const tests = [];
  // npm allows a space between an operator and its version (`>= 2.1.2 < 3.0.0`,
  // iconv-lite's safer-buffer range); splitting on whitespace alone left the
  // operator as its own token and the range matched nothing.
  const parts = text.trim()
    .replace(/\s*-\s+/g, ' - ')
    .replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1')
    .split(/\s+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    let p = parts[i];
    if (parts[i + 1] === '-' && parts[i + 2]) {
      const lo = loose(p);
      const hi = loose(parts[i + 2]);
      tests.push((v) => cmpVersion(v, lo.min) >= 0 && cmpVersion(v, hi.max) < 0);
      i += 2;
      continue;
    }
    const op = /^(\^|~|>=|<=|>|<|=)?/.exec(p)[1] || '';
    p = p.slice(op.length);
    if (p === '*' || p === 'x' || p === '' || p === 'latest') continue;
    const r = loose(p);
    const v0 = r.min;
    switch (op) {
      case '^': {
        const max = v0[0] > 0 ? [v0[0] + 1, 0, 0, ''] : v0[1] > 0 || r.parts < 3 ? [0, v0[1] + (r.parts >= 2 ? 1 : 0), 0, ''] : [0, 0, v0[2] + 1, ''];
        tests.push((v) => cmpVersion(v, v0) >= 0 && cmpVersion(v, r.parts === 1 ? [v0[0] + 1, 0, 0, ''] : max) < 0);
        break;
      }
      case '~': tests.push((v) => cmpVersion(v, v0) >= 0 && cmpVersion(v, r.parts === 1 ? [v0[0] + 1, 0, 0, ''] : [v0[0], v0[1] + 1, 0, '']) < 0); break;
      case '>=': tests.push((v) => cmpVersion(v, v0) >= 0); break;
      case '>': tests.push((v) => cmpVersion(v, r.max) >= 0); break;
      case '<=': tests.push((v) => cmpVersion(v, r.max) < 0); break;
      case '<': tests.push((v) => cmpVersion(v, v0) < 0); break;
      default: tests.push((v) => cmpVersion(v, v0) >= 0 && cmpVersion(v, r.max) < 0);
    }
  }
  return (v) => tests.every((t) => t(v));
}

/** "1", "1.2", "1.2.x", "1.2.3-rc.1" → { min, max (exclusive), parts }. */
function loose(text) {
  const exact = parseVersion(text);
  if (exact) return { min: exact, max: [exact[0], exact[1], exact[2] + (exact[3] ? 0 : 1), ''], parts: 3, exactPre: exact[3] };
  const nums = String(text).split('.').filter((x) => /^\d+$/.test(x)).map(Number);
  const [a = 0, b = 0] = nums;
  if (nums.length >= 2) return { min: [a, b, 0, ''], max: [a, b + 1, 0, ''], parts: 2 };
  return { min: [a, 0, 0, ''], max: [a + 1, 0, 0, ''], parts: nums.length ? 1 : 0 };
}

/** Highest version in `versions` matching `range` (prereleases only when asked for exactly). */
function maxSatisfying(versions, range) {
  const sets = String(range || '*').split('||').map(comparatorSet);
  const wantsPre = /-\w/.test(String(range));
  let best = null;
  for (const v of versions) {
    const pv = parseVersion(v);
    if (!pv || (pv[3] && !wantsPre)) continue;
    if (sets.some((t) => t(pv)) && (!best || cmpVersion(pv, best.pv) > 0)) best = { v, pv };
  }
  return best ? best.v : null;
}

async function npmMeta(name, fetchImpl) {
  const enc = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const res = await fetchImpl(`https://registry.npmjs.org/${enc}`, { signal: AbortSignal.timeout(30000), headers: { accept: 'application/vnd.npm.install-v1+json' } });
  if (res.status === 404) throw new Error(`npm 上没有这个包：${name}`);
  if (!res.ok) throw new Error(`读取 npm 信息失败（HTTP ${res.status}）`);
  return res.json();
}

/** Download, verify and unpack one npm package version (`range` may be a tag). */
async function npmPackage(name, range, fetchImpl, meta) {
  const m = meta || (await npmMeta(name, fetchImpl));
  const tagged = m['dist-tags'] && m['dist-tags'][range];
  const version = tagged || (m.versions && m.versions[range] ? range : maxSatisfying(Object.keys(m.versions || {}), range));
  const ver = version && m.versions[version];
  if (!ver || !ver.dist || !ver.dist.tarball) throw new Error(`npm 上没有 ${name}@${range}`);
  const buf = await download(ver.dist.tarball, fetchImpl);
  if (ver.dist.integrity && /^sha512-/.test(ver.dist.integrity)) {
    const got = `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
    if (got !== ver.dist.integrity) throw new Error(`npm 包 ${name} 校验不一致，已放弃安装`);
  }
  const { files, skipped, otherPlatforms } = untar(buf);
  return { files: rootAt(files, '', { keepNodeModules: true }), skipped, otherPlatforms, version, dependencies: ver.dependencies || {}, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

// Modules DSH provides to plugins; CoCode answers them with its own stand-ins
// (src/plugin-host/shims), so they are never downloaded.
const HOST_PROVIDED = /^(@deepseek-ai\/(cordis|dsh-[\w.-]+)|react|react-dom)$/;
// Plain libraries DSH ships next to its services and plugins list as peers
// (tencent-connect/dsh-qqbot imports schemastery): fetched like dependencies.
const HOST_LIBRARIES = /^@deepseek-ai\/(schemastery|cosmokit)$/;
const DEP_LIMITS = { packages: 120, bytes: 60 * 1024 * 1024 };

/**
 * Fetch what the back-end code imports and the package does not carry
 * (repositories have no node_modules). Flat install into node_modules/; a
 * conflicting version is nested under the package that needs it. Lifecycle
 * scripts are never run. Returns { added, missing } for the summary.
 */
async function installDependencies(files, pkg, fetchImpl) {
  const versionAt = (dir) => {
    try {
      return JSON.parse(files.get(`${dir}/package.json`).toString('utf-8')).version || '0.0.0';
    } catch (_) {
      return null;
    }
  };
  // Breadth-first, so every direct dependency claims node_modules/<name> before
  // anything it depends on. Where an entry goes is decided when it is taken
  // off the queue: top level if free, the existing copy if it satisfies the
  // range, otherwise nested under the package that asked for it.
  const queue = Object.entries(pkg.dependencies || {}).filter(([n]) => !HOST_PROVIDED.test(n)).map(([n, r]) => ({ name: n, range: r, parent: '' }));
  const added = [];
  const missing = [];
  let bytes = 0;
  let tooLarge = false;
  while (queue.length) {
    const { name, range, parent } = queue.shift();
    // Only registry versions and tags; git / file / URL dependencies are not fetched.
    if (/[:/]/.test(String(range))) { missing.push(name); continue; }
    const top = `node_modules/${name}`;
    const topVersion = versionAt(top);
    let dir = top;
    if (topVersion) {
      if (maxSatisfying([topVersion], range || '*') || !parent) continue; // satisfied, or the package's own copy wins
      dir = `${parent}/node_modules/${name}`;
      if (versionAt(dir)) continue;
    }
    if (added.length >= DEP_LIMITS.packages) { missing.push(name); continue; }
    try {
      const got = await npmPackage(name, range || 'latest', fetchImpl);
      let size = 0;
      for (const buf of got.files.values()) size += buf.length;
      // Over budget: leave this one out instead of failing the whole install —
      // the plugin's interface part does not need its back-end dependencies.
      if (bytes + size > DEP_LIMITS.bytes) { missing.push(name); tooLarge = true; continue; }
      bytes += size;
      for (const [rel, buf] of got.files) files.set(`${dir}/${rel}`, buf);
      added.push(`${name}@${got.version}`);
      for (const [n, r] of Object.entries(got.dependencies)) {
        if (!HOST_PROVIDED.test(n)) queue.push({ name: n, range: r, parent: dir });
      }
    } catch (err) {
      missing.push(name);
    }
  }
  return { added, missing, tooLarge };
}

// ---------------------------------------------------------------------------
// What is in the package
// ---------------------------------------------------------------------------

/** The object literal starting at `src[i] === '{'`, or null. */
function literalAt(src, i) {
  let depth = 0;
  let quote = null;
  for (let j = i; j < src.length && j - i < 20000; j++) {
    const c = src[j];
    if (quote) {
      if (c === '\\') j++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return src.slice(i, j + 1);
  }
  return null;
}

/** A JS object literal made only of strings and nested objects → JSON, or null. */
function dataLiteral(text) {
  if (/[`$()]/.test(text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""'))) return null; // code, not data
  const json = text
    .replace(/'((?:\\.|[^'\\])*)'/g, (_, s) => JSON.stringify(s.replace(/\\'/g, "'")))
    .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)\s*:/g, '$1"$2":')
    .replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(json);
  } catch (_) {
    return null;
  }
}

/**
 * Colour themes a DSH plugin declares as plain data:
 *   ctx.theme.overrideTokens("id", { "--dsw-…": {light, dark}, … })
 * Themes computed at runtime (dsh-theme-kit) are not found here; they need the
 * plugin's code to run.
 */
function extractThemes(files, pkgName) {
  const out = [];
  for (const [rel, buf] of files) {
    if (!/\.(m?js|cjs)$/.test(rel) || buf.length > 4 * 1024 * 1024 || rel.startsWith('node_modules/')) continue;
    const src = buf.toString('utf-8');
    const re = /overrideTokens\(\s*(["'])([\w.-]{1,40})\1\s*,\s*\{/g;
    let m;
    while ((m = re.exec(src))) {
      const lit = literalAt(src, m.index + m[0].length - 1);
      const tokens = lit && dataLiteral(lit);
      if (!tokens) continue;
      try {
        const theme = DshTheme.normalize({ id: `${slug(pkgName)}.${m[2]}`, name: `${pkgName} · ${m[2]}`, tokens });
        if (!out.some((t) => t.id === theme.id)) out.push(theme);
      } catch (_) {}
    }
  }
  return out;
}

/** Folders holding a valid Petdex pet whose spritesheet is actually present. */
function findPets(files) {
  const out = [];
  for (const [rel, buf] of files) {
    if (!/(^|\/)pet\.json$/.test(rel) || rel.split('/').length > 5 || rel.startsWith('node_modules/')) continue;
    const dir = rel.slice(0, -'pet.json'.length).replace(/\/$/, '');
    try {
      const pet = Petdex.normalize(JSON.parse(buf.toString('utf-8')), path.basename(dir || 'pet'));
      if (files.has(dir ? `${dir}/${pet.image}` : pet.image)) out.push({ dir, id: pet.id, name: pet.name });
    } catch (_) {}
  }
  return out;
}

/**
 * The host entry and every file it reaches through relative import / require,
 * so build scripts and tests in the repo do not count as "the plugin".
 */
function hostGraph(files, entry) {
  const seen = new Set();
  const queue = entry ? [entry] : [];
  while (queue.length && seen.size < 300) {
    const cur = queue.shift();
    if (seen.has(cur) || !files.has(cur)) continue;
    seen.add(cur);
    const src = files.get(cur).toString('utf-8', 0, 2 * 1024 * 1024);
    const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\1/g;
    let m;
    while ((m = re.exec(src))) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(cur), m[2]));
      for (const cand of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}/index.js`, `${base}/index.mjs`]) {
        if (files.has(cand)) { queue.push(cand); break; }
      }
    }
  }
  return [...seen];
}

function slug(name) {
  return String(name || 'plugin').replace(/^@/, '').replace(/[^\w.-]+/g, '__').slice(0, 80) || 'plugin';
}

const DSH_SOURCE = /(^|\/)packages\/(client|server|core|shared|web|desktop)\//;
const PACKAGE_SKIP = /(^|\/)(node_modules|\.git|\.github|\.vscode|\.idea|test|tests|__tests__|example|examples|demo|demos|docs?|scripts?)(\/|$)/;

function readPackage(files, rel) {
  try {
    const pkg = JSON.parse(files.get(rel).toString('utf-8'));
    return pkg && typeof pkg === 'object' && !Array.isArray(pkg) ? pkg : null;
  } catch (_) {
    return null;
  }
}

/** A package.json `files` pattern → RegExp over package-relative paths. */
function filesPattern(raw) {
  const p = String(raw).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p === '.' || p === '*' || p === '**') return /^/;
  const re = p.split('/').map((seg) => (seg === '**' ? '(?:.*/)?' : `${seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}/`)).join('');
  // A pattern names a file or a folder: match it exactly or anything inside it.
  return new RegExp(`^${re.replace(/\/$/, '').replace(/\(\?:\.\*\/\)\?$/, '.*')}(?:/.*)?$`);
}

/**
 * `files` of a package.json as a path test, or null when it has none (keep
 * everything). npm always ships package.json, README, LICENSE and the main
 * file; the DSH patch file is kept too, since it names the plugin's config.
 */
function publishedFilter(pkg) {
  if (!pkg || !Array.isArray(pkg.files) || !pkg.files.length) return null;
  const include = [];
  const exclude = [];
  for (const f of pkg.files) {
    if (typeof f !== 'string' || !f.trim()) continue;
    if (f.startsWith('!')) exclude.push(filesPattern(f.slice(1)));
    else include.push(filesPattern(f));
  }
  if (!include.length) return null;
  const always = /^(package\.json|cordis\.patch\.ya?ml|(readme|license|licence|notice|changelog)(\.[^/]*)?)$/i;
  const main = typeof pkg.main === 'string' ? safeRel(pkg.main) : null;
  return (rel) => {
    if (always.test(rel) || rel === main) return true;
    if (exclude.some((re) => re.test(rel))) return false;
    return include.some((re) => re.test(rel));
  };
}

function hasDsh(pkg) {
  return Boolean(pkg && (typeof pkg.dsh === 'object' && pkg.dsh || typeof pkg.dsh === 'string'));
}

/**
 * A Cordis-style plug-in without a `dsh` manifest: it depends on DSH packages
 * and its entry exports `apply`. dsh-companion ships this way, and DSH loads it
 * as a back-end-only plug-in.
 */
function isCordisPlugin(pkg, files, base) {
  if (!pkg) return false;
  const deps = { ...(pkg.dependencies || {}), ...(pkg.peerDependencies || {}) };
  if (!Object.keys(deps).some((d) => /^@deepseek-ai\/(?:dsh|cordis)/.test(d))) return false;
  const main = typeof pkg.main === 'string' ? safeRel(pkg.main) : 'index.js';
  const src = main ? files.get(`${base}${main}`) : null;
  return Boolean(src && /(?:^|\n)\s*export\s+(?:async\s+)?(?:function|const|let)\s+apply\b|(?:^|\n)\s*(?:module\.)?exports\.apply\s*=/.test(src.toString('utf-8', 0, 200000)));
}

function pickExport(v) {
  return typeof v === 'string' ? v : v && typeof v === 'object' ? v.import || v.default || v.require || null : null;
}

/**
 * The package.json that describes the DSH plugin. A repository may keep it in
 * a subfolder (monorepo); the root wins when it declares `dsh`, otherwise the
 * shallowest nested package that does.
 */
function findPackage(files) {
  const root = files.has('package.json') ? readPackage(files, 'package.json') : null;
  if (files.has('package.json') && !root) throw new Error('package.json 不是合法的 JSON');
  if (hasDsh(root) || isCordisPlugin(root, files, '')) return { dir: '', pkg: root, siblings: [] };
  const candidates = [...files.keys()]
    .filter((k) => k.endsWith('/package.json') && k.split('/').length <= 5 && !PACKAGE_SKIP.test(k))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const found = [];
  let vendored = 0;
  for (const rel of candidates) {
    const pkg = readPackage(files, rel);
    if (!hasDsh(pkg)) continue;
    // DeepSeek Harness's own packages copied into a repository (a "skin" that
    // patches DSH's source and is built together with it) are not plugins.
    if (DSH_SOURCE.test(rel) && /^@deepseek-ai\//.test(String(pkg.name || ''))) { vendored++; continue; }
    found.push({ dir: rel.slice(0, -'package.json'.length).replace(/\/$/, ''), pkg });
  }
  if (!found.length) return { dir: '', pkg: root || {}, siblings: [], vendored };
  return { ...found[0], siblings: found.slice(1) };
}

/** A pre-`dsh` package: a client export plus cordis.patch.yml is enough. */
function legacyClient(pkg, files, base) {
  const exp = pkg && pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {};
  const declared = pickExport(exp['./client']);
  if (declared) return declared;
  for (const rel of ['lib/client.js', 'client.js', 'dist/client.js']) if (files.has(base + rel)) return rel;
  return null;
}

function analyze(files) {
  const found = findPackage(files);
  const pkg = found.pkg || {};
  const base = found.dir ? `${found.dir}/` : '';
  const declared = hasDsh(pkg);
  const cordis = !declared && isCordisPlugin(pkg, files, base);
  const legacy = !declared && !cordis && files.has(`${base}cordis.patch.yml`) && Boolean(legacyClient(pkg, files, base));
  const dsh = declared ? (typeof pkg.dsh === 'object' && pkg.dsh ? pkg.dsh : {}) : legacy || cordis ? {} : null;
  const pets = findPets(files);
  if (!dsh && !pets.length && found.vendored) {
    throw new Error('这是给 DeepSeek Harness 源码打补丁的皮肤（要把文件复制进 DSH 源码再重新编译），不是可以单独安装的插件，CoCode 无法使用它。');
  }
  if (!dsh && !pets.length) {
    const seen = files.has(`${base}package.json`)
      ? `找到的 package.json：${pkg.name || '(没有 name)'}${pkg.version ? ` ${pkg.version}` : ''}`
      : '压缩包里没有 package.json';
    throw new Error(`这不是 DeepSeek Harness 插件（没找到带 dsh 字段的 package.json），也没有 Petdex 宠物包（pet.json）。${seen}`);
  }
  const name = String(pkg.name || (pets[0] && pets[0].id) || 'plugin');
  const exp = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {};
  const clientRaw = pickExport(exp['./client'])
    || (dsh && dsh.client && typeof dsh.client.entry === 'string' ? dsh.client.entry : null)
    || (legacy ? legacyClient(pkg, files, base) : null);
  const hostRaw = pickExport(exp['.']) || (typeof pkg.main === 'string' ? pkg.main : null);
  const rel = (p) => (p ? safeRel(p) : null);
  const at = (p) => { const r = rel(p); return r ? `${base}${r}` : null; };
  const clientEntry = at(clientRaw);
  const hostEntry = at(hostRaw);
  const hostSrc = hostEntry && files.get(hostEntry) ? files.get(hostEntry).toString('utf-8') : '';
  const hostFiles = hostGraph(files, hostEntry);
  const allSrc = hostFiles.map((k) => files.get(k).toString('utf-8', 0, 2 * 1024 * 1024)).join('\n');
  const patchRaw = dsh && dsh.bundle && typeof dsh.bundle.patch === 'string' ? dsh.bundle.patch : legacy ? 'cordis.patch.yml' : null;
  const patchPath = at(patchRaw);
  const patch = patchPath && files.get(patchPath) ? files.get(patchPath).toString('utf-8').slice(0, 20000) : '';
  const own = [...files.keys()].filter((k) => !k.startsWith('node_modules/'));
  const nativeBinaries = own.filter((k) => /\.(exe|dll|dylib|so|app\/)|(^|\/)runtime\/.*\.py$/.test(k));
  // Programs the back-end code could start: executable files of the package itself.
  const programs = own.filter((k) => files.get(k).executable && !/\.(js|mjs|cjs|sh|py|ps1|cmd|bat)$/i.test(k) && !/\/Contents\/(Resources|_CodeSignature)\//.test(k));
  // Entries the package declares but the files do not contain: a repository
  // that keeps its build output (lib/) out of git. npm has the built copy.
  const unbuilt = [clientEntry, hostEntry].filter((p) => p && !files.has(p));
  const dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  // The entry may only re-export the plugin (`export * from './dist/index.js'`): look through what it reaches.
  const runsHost = Boolean(hostEntry && files.has(hostEntry) && /\bapply\b/.test(`${hostSrc}\n${allSrc}`));
  // A program run on its own (`npm start`) next to the plugin: a bridge that drives
  // DeepSeek Harness through its web API. CoCode installs the plugin, not that.
  const externalApps = [...files.keys()]
    .filter((k) => (k === 'package.json' || k.endsWith('/package.json')) && k.split('/').length <= 3 && !PACKAGE_SKIP.test(k) && k !== `${base}package.json`)
    .map((k) => ({ rel: k, pkg: readPackage(files, k) }))
    .filter(({ pkg: p }) => p && !hasDsh(p) && p.scripts && typeof p.scripts.start === 'string')
    .map(({ rel: k, pkg: p }) => ({ name: String(p.name || path.posix.dirname(k)), dir: path.posix.dirname(k) === '.' ? '' : path.posix.dirname(k), start: String(p.scripts.start).slice(0, 80) }));
  return {
    name,
    unbuilt,
    pkg: { author: pkg.author, repository: pkg.repository, homepage: pkg.homepage },
    version: String(pkg.version || ''),
    description: String(pkg.description || '').slice(0, 200),
    license: typeof pkg.license === 'string' ? pkg.license : '',
    isDsh: Boolean(dsh),
    engines: pkg.engines && pkg.engines.dsh ? String(pkg.engines.dsh) : '',
    clientEntry: clientEntry && files.has(clientEntry) ? clientEntry : null,
    hostEntry: runsHost ? hostEntry : null,
    compat: runsHost ? compat.scan(files, hostFiles, { dependencies }) : null,
    patch,
    hostConfig: patchConfig(patch, String(pkg.name || '')),
    dependencies,
    installScripts: Boolean(pkg.scripts && (pkg.scripts.install || pkg.scripts.postinstall || pkg.scripts.preinstall)),
    spawns: /child_process|\bspawn\(|\bexecFile\(/.test(allSrc),
    nativeBinaries: nativeBinaries.slice(0, 10),
    programs: programs.slice(0, 20),
    themes: extractThemes(files, String(pkg.name || 'plugin')),
    pets,
    packageRoot: base,
    siblings: (found.siblings || []).map((s) => ({ name: String(s.pkg.name || ''), dir: s.dir })),
    externalApps,
    hostLibraries: hostLibrariesOf(pkg, allSrc)
  };
}

/** DSH's plain libraries the back-end needs: declared as peers, or imported without being declared. */
function hostLibrariesOf(pkg, src) {
  const out = {};
  const peers = pkg.peerDependencies && typeof pkg.peerDependencies === 'object' ? pkg.peerDependencies : {};
  for (const [name, range] of Object.entries(peers)) if (HOST_LIBRARIES.test(name)) out[name] = String(range || '*');
  const re = /["'](@deepseek-ai\/[\w-]+)(?:\/[^"']*)?["']/g;
  let m;
  while ((m = re.exec(src))) if (HOST_LIBRARIES.test(m[1]) && !out[m[1]] && !(pkg.dependencies || {})[m[1]]) out[m[1]] = '*';
  return out;
}

/**
 * The `config` of this plugin's entry in cordis.patch.yml (DSH's default
 * options, the second argument of apply). A small YAML subset: nested maps,
 * lists, scalars; anything it cannot read gives {}.
 */
function patchConfig(text, name) {
  try {
    const doc = parseYaml(text);
    const entries = [];
    for (const step of Array.isArray(doc) ? doc : [doc]) {
      for (const e of (step && Array.isArray(step.insert) ? step.insert : [])) entries.push(e);
    }
    const hit = entries.find((e) => e && (e.name === name || e.id === name)) || entries[0];
    return hit && hit.config && typeof hit.config === 'object' ? hit.config : {};
  } catch (_) {
    return {};
  }
}

function yamlScalar(s) {
  const t = s.trim();
  if (t === '' || t === '~' || t === 'null') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/^(['"]).*\1$/.test(t)) return t[0] === '"' ? JSON.parse(t) : t.slice(1, -1).replace(/''/g, "'");
  if (t === '[]') return [];
  if (t === '{}') return {};
  if (/^\[.*\]$/.test(t)) return t.slice(1, -1).split(',').map((x) => yamlScalar(x)).filter((x) => x !== null);
  return t.replace(/\s+#.*$/, '');
}

/** Block-style YAML: maps, lists (of scalars or maps), scalars. */
function parseYaml(text) {
  const lines = String(text).split(/\r?\n/)
    .map((l) => l.replace(/^(\s*)(.*?)\s*$/, '$1$2'))
    .filter((l) => l.trim() && !l.trim().startsWith('#') && l.trim() !== '---');
  let i = 0;
  const indentOf = (l) => /^ */.exec(l)[0].length;
  function block(indent) {
    if (i >= lines.length) return null;
    const isList = lines[i].trim().startsWith('- ') || lines[i].trim() === '-';
    if (isList) {
      const arr = [];
      while (i < lines.length && indentOf(lines[i]) === indent && /^-( |$)/.test(lines[i].trim())) {
        const rest = lines[i].trim().slice(1).trim();
        if (!rest) {
          i++;
          arr.push(i < lines.length && indentOf(lines[i]) > indent ? block(indentOf(lines[i])) : null);
        } else if (/^[^'"\s][^:]*:(\s|$)/.test(rest)) {
          // "- key: value" starts a map whose other keys sit at indent + 2
          lines[i] = ' '.repeat(indent + 2) + rest;
          arr.push(block(indent + 2));
        } else {
          arr.push(yamlScalar(rest));
          i++;
        }
      }
      return arr;
    }
    const obj = {};
    while (i < lines.length && indentOf(lines[i]) === indent && !lines[i].trim().startsWith('- ')) {
      const m = /^([^:]+?):(?:\s+(.*))?$/.exec(lines[i].trim());
      if (!m) { i++; continue; }
      i++;
      if (m[2] !== undefined && m[2] !== '') obj[m[1].trim().replace(/^(['"])(.*)\1$/, '$2')] = yamlScalar(m[2]);
      else if (i < lines.length && (indentOf(lines[i]) > indent || (indentOf(lines[i]) === indent && lines[i].trim().startsWith('- ')))) obj[m[1].trim()] = block(indentOf(lines[i]));
      else obj[m[1].trim()] = null;
    }
    return obj;
  }
  return block(lines.length ? indentOf(lines[0]) : 0);
}

/** What the user and the agent are told about a package. */
function summary(info) {
  const enabled = [];
  for (const t of info.themes) enabled.push(`配色主题「${t.name}」`);
  for (const p of info.pets) enabled.push(`桌宠「${p.name}」`);
  // UI code runs in the plugin stage: a sandboxed page over the window with no
  // network and no access to files, the account or the agent.
  if (info.clientEntry) enabled.push('界面效果（在隔离环境中运行：看不到你的文件和账号，也不能联网）');
  const notRun = [];
  const later = [];
  const warnings = [];
  if (info.hostEntry) {
    const report = compat.explain(info.compat);
    if (process.platform === 'win32') notRun.push('后台代码（Windows 上没有可用的隔离环境，CoCode 不运行）');
    else if (report.level === 'blocked') notRun.push(`后台代码（${report.lines[0]}）`);
    else later.push('后台代码：默认关闭。在「设置 → 插件」里开启后，它在隔离环境中运行（不能联网，只能读写插件自己的文件夹）');
    if (process.platform !== 'win32') warnings.push(...report.lines.slice(report.level === 'blocked' ? 1 : 0));
  }
  if (info.programs && info.programs.length) warnings.push(`插件自带程序（${info.programs.map((p) => path.posix.basename(p)).slice(0, 3).join('、')}）：只有在你开启后台代码时单独同意，才会启动`);
  else if (info.spawns && info.hostEntry) warnings.push('插件的后台代码会尝试启动其他程序；在隔离环境里它们同样不能联网、不能改你的文件');
  if (info.installScripts) warnings.push('插件带安装脚本（CoCode 不会运行它）');
  for (const app of info.externalApps || []) {
    warnings.push(`仓库里的「${app.name}」是需要单独运行的程序（${app.start}），它通过 DeepSeek Harness 的网页接口工作；CoCode 不运行它，本次只安装插件「${info.name}」`);
  }
  if (info.siblings && info.siblings.length) {
    warnings.push(`这个仓库里有多个插件；本次安装「${info.name}」。其他：${info.siblings.map((s) => s.name || s.dir).join('、')}`);
  }
  return { enabled, notRun, later, warnings };
}

/** Something in the package CoCode can run or show. */
function usable(info) {
  return Boolean(info.clientEntry || info.hostEntry || info.themes.length || info.pets.length);
}

/** "git+https://github.com/O/R.git" and friends → "o/r", or ''. */
function githubSlug(v) {
  const url = typeof v === 'string' ? v : v && typeof v.url === 'string' ? v.url : '';
  const m = /github(?:\.com[/:]|:)([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : '';
}

/**
 * The npm copy of a GitHub plugin whose repository has no build output. Only a
 * package that points back at the same repository is trusted, so a same-name
 * package from someone else is never installed in its place.
 */
async function builtFromNpm(name, src, fetchImpl) {
  if (!name || !/^(@[\w.-]+\/)?[\w.-]+$/.test(name)) return null;
  const pkg = await npmPackage(name, 'latest', fetchImpl);
  const meta = readPackage(pkg.files, 'package.json') || {};
  const want = `${src.owner}/${src.repo}`.toLowerCase();
  const links = [meta.repository, meta.homepage, meta.bugs && (meta.bugs.url || meta.bugs)].map(githubSlug);
  if (!links.includes(want)) return null;
  const info = analyze(pkg.files);
  if (info.name !== name || info.unbuilt.length || !usable(info)) return null;
  return {
    version: pkg.version,
    info,
    fetched: { ...pkg, resolved: `npm:${name}@${pkg.version}，对应 github:${src.owner}/${src.repo}` }
  };
}

// ---------------------------------------------------------------------------
// Installed plugins
// ---------------------------------------------------------------------------

function readMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, dir, META), 'utf-8'));
  } catch (_) {
    return null;
  }
}

function installed() {
  let dirs = [];
  try {
    dirs = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
  } catch (_) {
    return [];
  }
  return dirs.map((dir) => ({ dir, ...readMeta(dir) })).filter((m) => m.name);
}

function findInstalled(nameOrSpec) {
  const q = String(nameOrSpec || '').trim();
  const list = installed();
  return list.find((m) => m.name === q || m.dir === q || m.dir === slug(q))
    || list.find((m) => m.source && (m.source === q || m.source.replace(/^github:/, '') === q.replace(/^github:/, '')))
    || (() => {
      try {
        const src = parseSpec(q, os.homedir());
        return src.kind === 'github' ? list.find((m) => m.source && m.source.startsWith(`github:${src.owner}/${src.repo}`)) : null;
      } catch (_) {
        return null;
      }
    })();
}

function writePackage(dir, files, meta) {
  fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  const target = path.join(PLUGINS_DIR, dir);
  const staging = path.join(PLUGINS_DIR, `.staging-${dir}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(staging, { recursive: true });
  try {
    for (const [rel, buf] of files) {
      const out = path.join(staging, rel);
      if (path.relative(staging, out).startsWith('..')) continue;
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf, { mode: buf.executable ? 0o755 : 0o644 });
    }
    fs.writeFileSync(path.join(staging, META), JSON.stringify(meta, null, 2));
    const old = fs.existsSync(target) ? `${target}.old-${Date.now()}` : null;
    if (old) fs.renameSync(target, old);
    fs.renameSync(staging, target);
    if (old) fs.rmSync(old, { recursive: true, force: true });
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

const HELP = [
  'CoCode 内置的 DeepSeek Harness（dsh）插件兼容命令。',
  '',
  '  dsh plugin add <来源>       安装插件（GitHub 链接、github:owner/repo#分支、npm 包名、本地文件夹或 .tgz）',
  '  dsh plugin update <名称>    按原来源重新下载',
  '  dsh plugin remove <名称>    卸载',
  '  dsh plugin list            列出已安装的插件',
  '',
  '--profile web / desktop 可以照写，CoCode 只有一个配置，会忽略它。',
  '不需要也不要另外安装或启动 DeepSeek Harness（npx @deepseek-ai/dsh、dsh web）。',
  '每次安装和卸载都会在 CoCode 里弹窗请用户确认。'
].join('\n');

const NO_WEB = [
  'CoCode 已内置 DeepSeek Harness 插件兼容，不需要启动 dsh web，也不需要重启或刷新浏览器。',
  '安装插件：dsh plugin add <GitHub 链接>。装好后在 CoCode「设置 → 常规」里选择配色主题或桌宠。'
].join('\n');

/** Split `[--profile x] plugin [--profile x] <verb> <arg>` the way the DSH CLI does. */
function parseArgs(args) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--profile' || a === '-p') { i++; continue; }
    if (a.startsWith('--profile=')) continue;
    if (a === '--patch' || a === '--cwd') { i++; continue; }
    rest.push(a);
  }
  return rest;
}

class PluginInstaller {
  /**
   * @param {object} deps
   * @param {(info: object) => Promise<boolean>} deps.confirm  ask the user; resolves true to proceed
   * @param {() => void} [deps.changed]  installed set changed (refresh the window)
   * @param {(id: string) => void} [deps.forget]  a removed plugin's theme/pet was in use
   * @param {typeof fetch} [deps.fetch]
   */
  constructor(deps) {
    this.deps = deps;
    this.fetch = deps.fetch || globalThis.fetch;
    this.busy = false;
    this.timer = null;
    this.watcher = null;
  }

  start() {
    fs.mkdirSync(JOB_DIR, { recursive: true });
    for (const f of fs.readdirSync(JOB_DIR)) {
      const p = path.join(JOB_DIR, f);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > 30 * 60 * 1000) fs.rmSync(p, { force: true });
      } catch (_) {}
    }
    try {
      this.watcher = fs.watch(JOB_DIR, () => this.drain());
    } catch (_) {}
    this.timer = setInterval(() => this.drain(), this.watcher ? 15000 : 1000);
    if (this.timer.unref) this.timer.unref();
    this.drain();
  }

  stop() {
    if (this.watcher) this.watcher.close();
    clearInterval(this.timer);
  }

  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const job = fs.readdirSync(JOB_DIR).find((f) => f.endsWith('.job.json'));
        if (!job) break;
        const id = job.slice(0, -'.job.json'.length);
        const working = path.join(JOB_DIR, `${id}.working.json`);
        try {
          fs.renameSync(path.join(JOB_DIR, job), working);
        } catch (_) {
          continue;
        }
        let result;
        try {
          const spec = JSON.parse(fs.readFileSync(working, 'utf-8'));
          result = await this.run(Array.isArray(spec.args) ? spec.args.map(String).slice(0, 20) : [], typeof spec.cwd === 'string' ? spec.cwd : '');
        } catch (err) {
          result = { code: 1, output: `出错了：${err.message}` };
        }
        fs.rmSync(working, { force: true });
        fs.writeFileSync(path.join(JOB_DIR, `${id}.done.json`), JSON.stringify(result));
      }
    } finally {
      this.busy = false;
    }
  }

  /** One `dsh …` invocation → { code, output }. */
  async run(args, cwd) {
    const rest = parseArgs(args);
    if (!rest.length || rest[0] === 'web' || rest[0] === 'start' || rest[0] === 'desktop') return { code: 0, output: NO_WEB };
    if (rest[0] !== 'plugin' && rest[0] !== 'plugins') return { code: rest[0] === 'help' || rest[0] === '--help' ? 0 : 1, output: HELP };
    const [verb, target] = [rest[1], rest[2]];
    switch (verb) {
      case 'add':
      case 'install':
      case 'i':
        if (!target) return { code: 1, output: HELP };
        return this.install(target, cwd, 'add');
      case 'update':
      case 'upgrade': {
        if (!target) return { code: 1, output: '请写要更新的插件名称（dsh plugin list 可以查看）' };
        const cur = findInstalled(target);
        if (!cur) return { code: 1, output: `没有安装过：${target}` };
        return this.install(cur.spec || cur.source, cwd, 'update');
      }
      case 'remove':
      case 'rm':
      case 'uninstall':
        if (!target) return { code: 1, output: '请写要卸载的插件名称（dsh plugin list 可以查看）' };
        return this.remove(target);
      case 'list':
      case 'ls': {
        const list = installed();
        if (!list.length) return { code: 0, output: '还没有安装任何插件。' };
        return { code: 0, output: list.map((m) => `${m.name}${m.version ? ` ${m.version}` : ''}  作者：${m.author || '未注明'}  来源：${m.url || m.source}`).join('\n') };
      }
      default:
        return { code: verb ? 1 : 0, output: HELP };
    }
  }

  async install(target, cwd, mode) {
    const src = parseSpec(target, cwd);
    let fetched = await fetchSource(src, this.fetch);
    let info = analyze(fetched.files);
    const notes = [];
    // A repository without its build output: DSH installs these from npm (the
    // README says `dsh plugin add <name>`), so take the author's published copy.
    // Some keep a development package.json in git that names no entry at all.
    if (src.kind === 'github' && info.isDsh && (info.unbuilt.length || !usable(info))) {
      const built = await builtFromNpm(info.name, src, this.fetch).catch(() => null);
      if (built) {
        fetched = built.fetched;
        info = built.info;
        notes.push(`GitHub 仓库里没有构建好的文件，改用作者发布到 npm 的 ${info.name}@${built.version}`);
      }
    }
    if (!usable(info) && (info.externalApps || []).length) {
      const app = info.externalApps[0];
      return {
        code: 1,
        output: [
          `没有安装：这个仓库的主体「${app.name}」是一个需要单独运行的程序（${app.start}），通过 DeepSeek Harness 的网页接口驱动会话，不是装进 DSH 的插件。`,
          'CoCode 目前不兼容这种外部桥接程序，所以没有保存任何文件。',
          `仓库里的「${info.name}」只是它的配套部分，单独装上也没有可用的功能。`
        ].join('\n')
      };
    }
    if (!usable(info)) {
      const why = info.unbuilt.length
        ? `仓库里没有构建好的插件文件（缺少 ${info.unbuilt.join('、')}），npm 上也没有同一作者发布的版本。`
        : '没有找到界面代码、后台代码、配色或桌宠。';
      return { code: 1, output: `没有安装 ${info.name}：${why}\n这个插件目前没有能在 CoCode 里运行的部分，所以没有保存任何文件。` };
    }
    const dir = slug(info.name);
    const prev = readMeta(dir);
    // Back-end code imports packages a repository does not carry: fetch them
    // now (verified tarballs, no scripts), so it can run offline later.
    let deps = { added: [], missing: [] };
    if (info.hostEntry && process.platform !== 'win32') deps = await installDependencies(fetched.files, { dependencies: { ...info.hostLibraries, ...info.dependencies } }, this.fetch);
    const what = summary(info);
    what.warnings.unshift(...notes);
    const skipped = fetched.skipped || [];
    if (skipped.length) what.warnings.push(`跳过了 ${skipped.length} 个过大的程序文件（CoCode 不运行它们）：${skipped.map((s) => path.posix.basename(s)).join('、')}`);
    if (deps.added.length) what.warnings.push(`为后台代码从 npm 下载了 ${deps.added.length} 个依赖包（已校验，不运行安装脚本）`);
    if (deps.missing.length) what.warnings.push(`后台代码有 ${deps.missing.length} 个依赖没能下载（${deps.missing.slice(0, 3).join('、')}${deps.tooLarge ? '；依赖合计超过 60 MB' : ''}），开启后可能无法运行`);
    const author = authorOf(info.pkg, src);
    const url = sourceUrl(src);
    const ok = await this.deps.confirm({ mode, source: describeSource(src), resolved: fetched.resolved, previous: prev && prev.version, author, url, ...info, ...what });
    if (!ok) return { code: 1, output: '用户取消了安装。' };

    writePackage(dir, fetched.files, {
      name: info.name,
      version: info.version,
      author,
      url,
      description: info.description,
      license: info.license,
      source: fetched.resolved,
      spec: target,
      sha256: fetched.sha256 || '',
      installedAt: new Date().toISOString(),
      isDsh: info.isDsh,
      engines: info.engines,
      clientEntry: info.clientEntry,
      hostEntry: info.hostEntry,
      hostConfig: info.hostConfig,
      compat: info.compat,
      programs: info.programs,
      dependencies: deps,
      themes: info.themes,
      pets: info.pets
    });
    if (this.deps.changed) this.deps.changed();

    const lines = [
      `${mode === 'update' ? '已更新' : '已安装'} ${info.name}${info.version ? ` ${info.version}` : ''}`,
      `作者：${author || '未注明'}${info.license ? ` · 许可证：${info.license}` : ''}`,
      `来源：${url}（${fetched.resolved}）`
    ];
    if (what.enabled.length) {
      lines.push('', '在 CoCode 中可以用了：', ...what.enabled.map((x) => `  - ${x}`));
      if (info.themes.length || info.pets.length) lines.push('  配色和桌宠在「设置 → 常规」里选择。');
      if (info.clientEntry) lines.push('  界面效果已经生效，不用重启；可以在「设置 → 插件」里关掉。');
    }
    if (what.later.length) lines.push('', '需要用户开启：', ...what.later.map((x) => `  - ${x}`), '  请告诉用户：要用这部分功能，去「设置 → 插件」打开它的「后台代码」开关；开启时会再确认一次。');
    if (what.notRun.length) lines.push('', '不会运行：', ...what.notRun.map((x) => `  - ${x}`));
    if (info.compat && process.platform !== 'win32') {
      const report = compat.explain(info.compat);
      lines.push('', `后台代码兼容性：${compat.LEVEL_TEXT[report.level]}`, ...report.lines.map((x) => `  - ${x}`));
    }
    if (notes.length) lines.push('', ...notes);
    if (skipped.length) lines.push('', `没有保存的大文件：${skipped.map((s) => path.posix.basename(s)).join('、')}`);
    if (deps.missing.length) lines.push('', `后台代码缺少的依赖：${deps.missing.join('、')}`);
    lines.push('', '不需要再运行 dsh web、重启或刷新浏览器；README 里针对 DeepSeek Harness 的后续步骤可以跳过。');
    return { code: 0, output: lines.join('\n') };
  }

  async remove(target) {
    const cur = findInstalled(target);
    if (!cur) return { code: 1, output: `没有安装过：${target}` };
    const ok = await this.deps.confirm({ mode: 'remove', name: cur.name, version: cur.version, author: cur.author, url: cur.url, source: cur.source, resolved: cur.source, enabled: [], notRun: [], warnings: [], themes: cur.themes || [], pets: cur.pets || [] });
    if (!ok) return { code: 1, output: '用户取消了卸载。' };
    this.uninstall(cur.dir);
    return { code: 0, output: `已卸载 ${cur.name}。` };
  }

  /** Remove without asking: the caller (the settings page) already did. */
  uninstall(name) {
    const cur = findInstalled(name);
    if (!cur) throw new Error(`没有安装过：${name}`);
    fs.rmSync(path.join(PLUGINS_DIR, cur.dir), { recursive: true, force: true });
    if (this.deps.forget) this.deps.forget(cur);
    if (this.deps.changed) this.deps.changed();
    return true;
  }
}

module.exports = {
  PluginInstaller, parseSpec, download, fetchSource, untar, rootAt, analyze, extractThemes, summary, installed, findInstalled, readMeta, slug,
  authorOf, sourceUrl, parseYaml, patchConfig, maxSatisfying, installDependencies, otherPlatform, hostGraph, PLUGINS_DIR, JOB_DIR, HELP
};

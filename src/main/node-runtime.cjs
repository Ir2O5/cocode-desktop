'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { CONFIG_DIR, ensureDir } = require('./paths.cjs');

/*
 * A private Node.js for connectors.
 *
 * Most MCP connectors are launched with `npx`, and an ordinary user's Mac has no
 * Node.js. Instead of asking them to install it (or to get the agent to), the
 * first connector that needs it makes CoCode download an official Node build into
 * ~/.codex-agent/tools/node/<version> — nothing is installed system-wide and
 * nothing else on the machine is touched. A Node that is already on the user's
 * PATH is always preferred and never replaced.
 */

const VERSION = process.env.COCODE_NODE_VERSION || '22.22.2';
const PLATFORM = { darwin: 'darwin', linux: 'linux', win32: 'win' }[process.platform];
const ARCH = { arm64: 'arm64', x64: 'x64' }[process.arch];
const ARCHIVE_EXT = process.platform === 'win32' ? 'zip' : 'tar.gz';
const NAME = `node-v${VERSION}-${PLATFORM}-${ARCH}`;
const FILE = `${NAME}.${ARCHIVE_EXT}`;

// Mirror first: it is much faster from mainland China. Integrity does not depend
// on it — the archive is checked against nodejs.org's own SHASUMS256.txt.
const MIRRORS = (process.env.COCODE_NODE_MIRRORS
  ? process.env.COCODE_NODE_MIRRORS.split(',')
  : ['https://npmmirror.com/mirrors/node', 'https://nodejs.org/dist']).map((u) => u.replace(/\/+$/, ''));
const SHASUMS_SOURCES = ['https://nodejs.org/dist', ...MIRRORS.filter((u) => u !== 'https://nodejs.org/dist')];
const NPM_MIRROR = 'https://registry.npmmirror.com';

const NODE_COMMANDS = new Set(['npx', 'npx.cmd', 'node', 'node.exe', 'npm', 'npm.cmd']);

const root = () => path.join(process.env.CODEX_AGENT_HOME || CONFIG_DIR, 'tools', 'node');
const installDir = () => path.join(root(), NAME);
const binDir = () => (process.platform === 'win32' ? installDir() : path.join(installDir(), 'bin'));
const exe = (name) => path.join(binDir(), process.platform === 'win32' ? (name === 'node' ? 'node.exe' : `${name}.cmd`) : name);

let loginPath = null;
let installing = null;

/** The PATH a login shell would give a terminal; set once the engine has resolved it. */
function setLoginPath(p) {
  loginPath = p || null;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

/** Path of `name` on `searchPath`, or null. */
function which(name, searchPath) {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of String(searchPath || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (isFile(p)) return p;
    }
  }
  return null;
}

/** True when the user already has a working `npx` on their PATH. */
function hasSystemNode() {
  const p = loginPath || process.env.PATH;
  return Boolean(which('npx', p) && which('node', p));
}

/** True when the private runtime has been downloaded and verified. */
function isInstalled() {
  return isFile(exe('node')) && isFile(exe('npx')) && isFile(path.join(installDir(), 'installed.json'));
}

/** Is a Node.js available for connectors right now (system or private)? */
function ready() {
  return isInstalled() || hasSystemNode();
}

/** Does this connector need Node.js to start? */
function needsNode(server) {
  if (!server || server.enabled === false || server.transport === 'http') return false;
  const cmd = path.basename(String(server.command || '')).toLowerCase();
  return NODE_COMMANDS.has(cmd);
}

const anyNeedsNode = (list) => (Array.isArray(list) ? list : []).some(needsNode);

/** The private runtime's node, when installed (built-in connectors that need Node 22). */
function privateNode() {
  return isInstalled() ? exe('node') : null;
}

/** Connectors that must run on the private runtime even when a system Node exists. */
const anyNeedsPrivate = (list) => (Array.isArray(list) ? list : []).some((s) => s && s.enabled !== false && ['sqlite', 'youtube'].includes(s.builtin));

/** Download the private runtime regardless of a system Node (see anyNeedsPrivate). */
async function ensurePrivate({ onProgress } = {}) {
  if (isInstalled()) return 'bundled';
  if (!installing) installing = install(onProgress).finally(() => { installing = null; });
  await installing;
  return 'bundled';
}

/**
 * How to launch `server` given what is installed. Pure and synchronous: it runs
 * every time config.toml is rendered. Without a private runtime the connector is
 * returned unchanged, so a user's own Node keeps working exactly as before.
 */
function adapt(server, { zh = false } = {}) {
  const spec = { command: server.command, args: Array.isArray(server.args) ? [...server.args] : [], env: { ...(server.env || {}) }, startupTimeoutSec: 30 };
  if (!needsNode(server)) return spec;
  // A first run downloads the package as well, which is slower than any start-up.
  spec.startupTimeoutSec = 120;
  if (hasSystemNode() || !isInstalled()) return spec;
  const name = path.basename(String(server.command)).toLowerCase().replace(/\.(cmd|exe)$/, '');
  spec.command = exe(name);
  const base = spec.env.PATH || loginPath || process.env.PATH || '';
  spec.env.PATH = [binDir(), base].filter(Boolean).join(path.delimiter);
  if (zh && !spec.env.npm_config_registry && !process.env.npm_config_registry) spec.env.npm_config_registry = NPM_MIRROR;
  spec.env.npm_config_update_notifier = 'false';
  return spec;
}

const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(stdout))));
});

async function fetchText(url, timeoutMs = 20000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** Expected sha256 of the archive, from the first source that answers. */
async function expectedSha() {
  let last = null;
  for (const base of SHASUMS_SOURCES) {
    try {
      const text = await fetchText(`${base}/v${VERSION}/SHASUMS256.txt`);
      const line = text.split('\n').find((l) => l.trim().endsWith(` ${FILE}`));
      if (line) return line.trim().split(/\s+/)[0].toLowerCase();
      last = new Error(`${FILE} not listed`);
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`无法获取校验信息：${last ? last.message : 'unknown'}`);
}

/** Download `url` to `dest`, hashing as it goes. Aborts when no bytes arrive for 30 s. */
async function download(url, dest, onProgress) {
  const ctl = new AbortController();
  let stall = setTimeout(() => ctl.abort(), 30000);
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(dest);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    let received = 0;
    for await (const chunk of res.body) {
      clearTimeout(stall);
      stall = setTimeout(() => ctl.abort(), 30000);
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      received += chunk.length;
      if (onProgress) onProgress({ stage: 'download', received, total });
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    return hash.digest('hex');
  } finally {
    clearTimeout(stall);
    out.destroy();
  }
}

async function install(onProgress) {
  const emit = (p) => { if (onProgress) { try { onProgress(p); } catch (_) {} } };
  if (!PLATFORM || !ARCH) throw new Error(`这个系统暂不支持自动准备运行环境（${process.platform}-${process.arch}）`);
  ensureDir(root());
  const work = fs.mkdtempSync(path.join(root(), '.part-'));
  try {
    emit({ stage: 'prepare' });
    const want = await expectedSha();
    const archive = path.join(work, FILE);
    let lastErr = null;
    let got = null;
    for (const base of MIRRORS) {
      try {
        got = await download(`${base}/v${VERSION}/${FILE}`, archive, emit);
        if (got !== want) throw new Error('校验失败');
        break;
      } catch (err) {
        lastErr = err;
        got = null;
        try { fs.rmSync(archive, { force: true }); } catch (_) {}
      }
    }
    if (!got) throw new Error(`下载失败：${lastErr ? lastErr.message : 'unknown'}`);

    emit({ stage: 'extract' });
    const out = path.join(work, 'out');
    ensureDir(out);
    await run('tar', ['-xf', archive, '-C', out], { timeout: 180000 });
    const unpacked = path.join(out, NAME);
    if (!fs.existsSync(unpacked)) throw new Error('解压后没有找到运行环境');

    // Prove it runs before it is put in place.
    const node = path.join(process.platform === 'win32' ? unpacked : path.join(unpacked, 'bin'), process.platform === 'win32' ? 'node.exe' : 'node');
    const version = (await run(node, ['-v'], { timeout: 20000 })).trim();
    if (version !== `v${VERSION}`) throw new Error(`运行环境版本不符：${version}`);
    fs.writeFileSync(path.join(unpacked, 'installed.json'), JSON.stringify({ version: VERSION, sha256: got, installedAt: new Date().toISOString() }));

    fs.rmSync(installDir(), { recursive: true, force: true });
    fs.renameSync(unpacked, installDir());
    emit({ stage: 'done' });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Make sure connectors have a Node.js. Resolves to 'system' or 'bundled'.
 * Concurrent callers share one download.
 */
async function ensure({ onProgress } = {}) {
  if (hasSystemNode()) return 'system';
  if (isInstalled()) return 'bundled';
  if (!installing) {
    installing = install(onProgress).finally(() => { installing = null; });
  }
  await installing;
  return 'bundled';
}

module.exports = { VERSION, NAME, FILE, setLoginPath, which, hasSystemNode, isInstalled, ready, needsNode, anyNeedsNode, anyNeedsPrivate, privateNode, ensurePrivate, adapt, ensure, binDir, installDir };

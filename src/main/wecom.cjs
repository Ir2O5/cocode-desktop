'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn, execFile } = require('child_process');
const { CONFIG_DIR, ensureDir } = require('./paths.cjs');

/*
 * 企业微信 in one click.
 *
 * WeCom's own open-source CLI (@wecom/cli, MIT, https://github.com/WecomTeam/wecom-cli)
 * can create a bot by QR code: the user scans with WeCom on their phone and the
 * bot is created and authorized for them — no admin console, no copying keys.
 * Behind it sits one gateway with service discovery (calendar, meeting, doc,
 * sheet, smartsheet, todo, disk, mail, message, contact …), which maps naturally
 * onto three MCP tools (see mcp/wecom-mcp.cjs).
 *
 * The CLI is a single signed binary per platform (@wecom/cli-<os>-<arch>, 7–10 MB),
 * fetched on first use and checked against the registry's sha512. Its credentials
 * live in a CoCode-private config dir, encrypted by the CLI itself.
 */

const VERSION = process.env.COCODE_WECOM_CLI_VERSION || '1.3.4';
const PLATFORM_PACKAGE = {
  'darwin-arm64': '@wecom/cli-darwin-arm64',
  'darwin-x64': '@wecom/cli-darwin-x64',
  'linux-arm64': '@wecom/cli-linux-arm64',
  'linux-x64': '@wecom/cli-linux-x64',
  'win32-x64': '@wecom/cli-win32-x64'
}[`${process.platform}-${process.arch}`] || null;
const REGISTRIES = ['https://registry.npmmirror.com', 'https://registry.npmjs.org'];
const EXE = process.platform === 'win32' ? 'wecom-cli.exe' : 'wecom-cli';
const QR_TIMEOUT_MS = 5 * 60 * 1000 + 15000;

const home = () => process.env.CODEX_AGENT_HOME || CONFIG_DIR;
const binDir = () => path.join(home(), 'tools', 'wecom-cli');
const binPath = () => path.join(binDir(), EXE);
const configDir = () => path.join(home(), 'wecom');

/** Environment every wecom-cli call runs with: CoCode's own credential store. */
function cliEnv(base = process.env) {
  return { ...base, WECOM_CLI_CONFIG_DIR: configDir() };
}

function installed() {
  try {
    return fs.statSync(binPath()).isFile() && fs.existsSync(path.join(binDir(), 'installed.json'));
  } catch (_) {
    return false;
  }
}

const run = (args, timeout = 20000) => new Promise((resolve) => {
  execFile(binPath(), args, { timeout, env: cliEnv(), maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
    resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') });
  });
});

/** { supported, installed, authorized } */
async function status() {
  if (!PLATFORM_PACKAGE) return { supported: false, installed: false, authorized: false };
  if (!installed()) return { supported: true, installed: false, authorized: false };
  const res = await run(['auth', 'show', '--status'], 15000);
  return { supported: true, installed: true, authorized: res.ok && res.out.trim() === 'authorized' };
}

/** Find one regular file in a gzipped tarball (npm packages are ustar). */
function extractFromTgz(buffer, wanted) {
  const tar = zlib.gunzipSync(buffer);
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, len) => header.subarray(start, start + len).toString('utf-8').replace(/\0.*$/s, '');
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1) || '0';
    const body = off + 512;
    if (type === '0' && name === wanted) return tar.subarray(body, body + size);
    off = body + Math.ceil(size / 512) * 512;
  }
  return null;
}

async function fetchWithTimeout(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

let installing = null;

async function install(onProgress) {
  const emit = (p) => { if (onProgress) { try { onProgress(p); } catch (_) {} } };
  if (!PLATFORM_PACKAGE) throw new Error(`企业微信连接暂不支持这个系统（${process.platform}-${process.arch}）`);
  let lastErr = null;
  for (const registry of REGISTRIES) {
    try {
      emit({ stage: 'download' });
      const meta = await (await fetchWithTimeout(`${registry}/${PLATFORM_PACKAGE}/${VERSION}`, 20000)).json();
      const integrity = String((meta.dist && meta.dist.integrity) || '');
      if (!integrity.startsWith('sha512-')) throw new Error('缺少校验信息');
      const tgz = Buffer.from(await (await fetchWithTimeout(meta.dist.tarball, 120000)).arrayBuffer());
      const got = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
      if (got !== integrity) throw new Error('校验失败');
      emit({ stage: 'extract' });
      const bin = extractFromTgz(tgz, `package/bin/${EXE}`);
      if (!bin) throw new Error('安装包里没有找到 wecom-cli');
      ensureDir(binDir());
      const tmp = `${binPath()}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, bin, { mode: 0o755 });
      fs.renameSync(tmp, binPath());
      const ver = await run(['--version'], 15000);
      if (!ver.ok || !ver.out.includes(VERSION)) throw new Error(`无法运行：${(ver.err || ver.out).trim().slice(0, 120)}`);
      fs.writeFileSync(path.join(binDir(), 'installed.json'), JSON.stringify({ version: VERSION, integrity, installedAt: new Date().toISOString() }));
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`没能下载企业微信组件：${lastErr ? lastErr.message : 'unknown'}`);
}

/** Download the CLI once; concurrent callers share the download. */
async function ensure({ onProgress } = {}) {
  if (installed()) return;
  if (!installing) installing = install(onProgress).finally(() => { installing = null; });
  await installing;
}

let pending = null;

/**
 * Scan-to-connect. Calls `onQr(dataUrl, pageUrl)` as soon as the code exists;
 * resolves when the scan completed, rejects on timeout, failure or cancel().
 */
async function login({ onQr, onProgress } = {}) {
  await ensure({ onProgress });
  if (pending) pending.cancel();
  ensureDir(configDir());
  try { fs.chmodSync(configDir(), 0o700); } catch (_) {}
  const qrFile = path.join(os.tmpdir(), `cocode-wecom-qr-${process.pid}-${Date.now()}.png`);
  const child = spawn(binPath(), ['auth', 'init', '--noninteractive', '--no-browser', '--output-qrcode', qrFile], {
    env: cliEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let output = '';
  let shown = false;
  let cancelled = false;
  const showQr = () => {
    if (shown || !fs.existsSync(qrFile)) return;
    try {
      const png = fs.readFileSync(qrFile);
      if (!png.length) return;
      shown = true;
      const page = (output.match(/https:\/\/work\.weixin\.qq\.com\/ai\/qc\/gen\?\S+/) || [''])[0];
      if (onQr) onQr(`data:image/png;base64,${png.toString('base64')}`, page);
    } catch (_) {}
  };
  const onData = (d) => { output = (output + d).slice(-8000); showQr(); };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const poll = setInterval(showQr, 300);
  const timer = setTimeout(() => child.kill(), QR_TIMEOUT_MS);
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => {
      if (cancelled) return reject(new Error('已取消'));
      if (code === 0) return resolve();
      const last = output.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
      reject(new Error(/超时|timeout/i.test(output) || code === null ? '二维码已过期，请重新扫码' : `扫码没有完成：${last.slice(0, 160)}`));
    });
  }).finally(() => {
    clearInterval(poll);
    clearTimeout(timer);
    try { fs.rmSync(qrFile, { force: true }); } catch (_) {}
    if (pending && pending.child === child) pending = null;
  });
  pending = { child, cancel: () => { cancelled = true; child.kill(); } };
  await done;
  const st = await status();
  if (!st.authorized) throw new Error('扫码完成，但没有拿到授权，请重试');
  return st;
}

function cancelLogin() {
  if (pending) pending.cancel();
}

/** Forget the bot: removes CoCode's copy of the credentials (the bot stays in WeCom). */
function logout() {
  fs.rmSync(configDir(), { recursive: true, force: true });
}

const SERVER_NAME = 'wecom';

/**
 * How to start the built-in WeCom MCP server. Resolved at launch time rather than
 * stored, so the paths follow the app across updates and install locations.
 */
function launch() {
  return {
    command: process.execPath,
    args: [path.join(__dirname, 'mcp', 'wecom-mcp.cjs')],
    env: { ELECTRON_RUN_AS_NODE: '1', COCODE_WECOM_CLI: binPath(), WECOM_CLI_CONFIG_DIR: configDir() }
  };
}

/** The connector entry stored in settings after a successful scan. */
function connectorEntry(title = '企业微信') {
  return {
    name: SERVER_NAME,
    title,
    builtin: 'wecom',
    enabled: true,
    transport: 'stdio',
    command: '',
    args: [],
    env: {},
    url: '',
    bearerToken: '',
    enabledTools: [],
    // Sending messages and editing documents act as the user: ask first.
    approvalMode: 'writes'
  };
}

module.exports = { VERSION, SERVER_NAME, status, ensure, login, cancelLogin, logout, launch, connectorEntry, extractFromTgz, binPath, configDir };

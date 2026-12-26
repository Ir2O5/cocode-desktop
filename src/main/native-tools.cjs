'use strict';
const { t } = require('./i18n.cjs');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { EventEmitter } = require('events');
const { execFile, execFileSync, spawn } = require('child_process');
const { shell, net } = require('electron');
const safeFetch = (url, init) => (net && typeof net.fetch === 'function' ? net.fetch(url, init) : fetch(url, init));
const { CONFIG_DIR, ensureDir, writeFileAtomic } = require('./paths.cjs');
const { loadSettings, getApiKey } = require('./settings.cjs');
const { familyOf } = require('./model-profiles.cjs');

/*
 * Optional native agent CLIs (Gemini CLI, Qwen Code, Kimi CLI…), mirrored on the
 * CoCode server (native-tools/ builds the manifest). Each one lives in its own
 * folder under ~/.codex-agent/tools/<id>/<version>, is never installed
 * automatically, and talks to the model through the same account gateway or API
 * key as the app: in account mode it gets the local gateway proxy and its
 * per-launch key, so the account's own credentials never leave the app.
 */

const TOOLS_DIR = path.join(CONFIG_DIR, 'tools');
// Engines CoCode ships and keeps up to date itself: never listed, never offered for uninstall.
const BUILT_IN = new Set(['gemini-cli']);
const MANIFEST_TTL_MS = 10 * 60 * 1000;
const PLATFORM = `${process.platform}-${process.arch}`;

const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
});

class NativeTools extends EventEmitter {
  /** @param {{ app, auth, gatewayProxy }} deps */
  constructor({ app, auth, gatewayProxy, bundledDir = null }) {
    super();
    this.app = app;
    // Engines shipped inside the installer (resources/engines): a copy of the
    // server manifest plus the archives it names. Installed from disk, so the
    // first Gemini conversation needs no download and works offline.
    this.bundledDir = bundledDir;
    this.ensuring = new Map(); // id -> Promise
    this.auth = auth;
    this.gatewayProxy = gatewayProxy;
    this.manifest = null;
    this.manifestAt = 0;
    this.installing = new Map(); // id -> { received, total }
  }

  manifestUrl() {
    if (process.env.CODEX_AGENT_TOOLS_URL) return process.env.CODEX_AGENT_TOOLS_URL;
    const server = this.auth.defaultServerUrl();
    return server ? `${server.replace(/\/+$/, '')}/tools/manifest.json` : '';
  }

  async _fetch(url) {
    if (url.startsWith('file://')) return { ok: true, status: 200, buffer: fs.readFileSync(new URL(url)) };
    const res = await safeFetch(url, { signal: AbortSignal.timeout(20000) });
    return { ok: res.ok, status: res.status, res };
  }

  async _manifest(force) {
    if (!force && this.manifest && Date.now() - this.manifestAt < MANIFEST_TTL_MS) return this.manifest;
    const url = this.manifestUrl();
    if (!url) throw new Error(t('还没有配置工具服务器'));
    let r;
    try {
      // The CDN keeps /tools/* for hours; a 10-minute bucket in the query string
      // still lets it cache, but a new manifest reaches clients within minutes.
      const fresh = url.startsWith('file://') ? url : `${url}${url.includes('?') ? '&' : '?'}v=${Math.floor(Date.now() / MANIFEST_TTL_MS)}`;
      r = await this._fetch(fresh);
    } catch (err) {
      throw new Error(t('无法连接工具服务器：{0}', [err.message]));
    }
    if (!r.ok) throw new Error(r.status === 404 ? t('服务器上还没有可用的原生工具') : t('工具服务器错误（{0}）', [r.status]));
    const raw = (r.buffer ? r.buffer.toString('utf-8') : await r.res.text()).trim();
    if (raw.startsWith('<')) {
      throw new Error(t('服务器上还没有可用的原生工具'));
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (_) {
      throw new Error(t('服务器上还没有可用的原生工具'));
    }
    this.manifest = { ...data, baseUrl: url.replace(/[^/]*$/, '') };
    this.manifestAt = Date.now();
    return this.manifest;
  }

  _installed(id) {
    try {
      return JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, id, 'installed.json'), 'utf-8'));
    } catch (_) {
      return null;
    }
  }

  /** Install state without fetching the manifest (used before the first Gemini send). */
  installed(id) {
    const info = this._installed(id);
    return info ? { installed: true, version: info.version || '' } : { installed: false, version: '' };
  }

  /** Absolute path of an installed tool's entry, or null. */
  entryPath(id) {
    const info = this._installed(id);
    if (!info) return null;
    const p = path.join(TOOLS_DIR, id, info.version, ...info.entry.split('/'));
    return fs.existsSync(p) ? p : null;
  }

  /** Return directory paths for all currently installed native tool executables. */
  binDirs() {
    const dirs = [];
    try {
      if (!fs.existsSync(TOOLS_DIR)) return dirs;
      for (const id of fs.readdirSync(TOOLS_DIR)) {
        const info = this._installed(id);
        if (info && info.entry) {
          const entryFile = path.join(TOOLS_DIR, id, info.version, ...info.entry.split('/'));
          if (fs.existsSync(entryFile)) {
            dirs.push(path.dirname(entryFile));
          }
        }
      }
    } catch (_) {}
    return dirs;
  }

  /** Tools for this computer, with install state and whether they suit the current model. */
  async list(force = false) {
    const manifest = await this._manifest(force);
    const family = familyOf(loadSettings().model).id;
    // Engines (opencode for Claude) and app components (the screen-control
    // driver) are installed by the feature that needs them, not listed here.
    return (manifest.tools || []).filter((t) => !t.engine && !t.component && !BUILT_IN.has(t.id)).map((t) => {
      const file = (t.files || {})[PLATFORM] || (t.files || {}).any || null;
      const installed = this._installed(t.id);
      const progress = this.installing.get(t.id) || null;
      return {
        id: t.id,
        name: t.name,
        vendor: t.vendor,
        description: t.description,
        license: t.license,
        homepage: t.homepage,
        families: t.families || [],
        version: t.version,
        size: file ? file.size : 0,
        supported: Boolean(file),
        recommended: (t.families || []).includes(family),
        installed: installed ? installed.version : null,
        revision: t.revision || null,
        installedRevision: installed ? installed.revision || null : null,
        updateAvailable: Boolean(installed && file && (installed.version !== t.version
          || (t.revision && installed.revision !== t.revision))),
        progress
      };
    });
  }

  async install(id) {
    if (this.installing.has(id)) throw new Error(t('正在安装中'));
    const manifest = await this._manifest(false);
    const tool = (manifest.tools || []).find((t) => t.id === id);
    if (!tool) throw new Error(t('找不到这个工具'));
    const file = (tool.files || {})[PLATFORM] || (tool.files || {}).any;
    if (!file) throw new Error(t('这个工具暂不支持你的系统'));
    return this._installFrom(tool, file, new URL(file.url, manifest.baseUrl).href);
  }

  /** The installer's own copy of a tool, or null when this build ships none. */
  bundled(id) {
    if (!this.bundledDir) return null;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(this.bundledDir, 'manifest.json'), 'utf-8'));
    } catch (_) {
      return null;
    }
    const tool = (manifest.tools || []).find((x) => x.id === id);
    const file = tool && ((tool.files || {})[PLATFORM] || (tool.files || {}).any);
    if (!file) return null;
    const archive = path.join(this.bundledDir, ...String(file.url).split('/'));
    return fs.existsSync(archive) ? { tool, file, archive } : null;
  }

  /**
   * Make a built-in engine ready: keep what is installed when it is at least the
   * bundled revision, otherwise unpack the bundled copy, otherwise download it.
   * Concurrent callers share one install.
   */
  ensureEngine(id) {
    if (this.ensuring.has(id)) return this.ensuring.get(id);
    const job = (async () => {
      const have = this._installed(id);
      const pack = this.bundled(id);
      const current = have && this.entryPath(id)
        && (!pack || (have.version === pack.tool.version && (have.revision || null) === (pack.tool.revision || null)));
      if (current) return this.entryPath(id);
      if (pack) {
        try {
          await this._installFrom(pack.tool, pack.file, pathToFileURL(pack.archive).href);
          return this.entryPath(id);
        } catch (err) {
          // A damaged bundle must not block the engine; an older install or the server still works.
          if (have && this.entryPath(id)) return this.entryPath(id);
          console.error(`[native-tools] bundled ${id}:`, err.message);
        }
      }
      if (have && this.entryPath(id)) return this.entryPath(id);
      await this.install(id);
      return this.entryPath(id);
    })().finally(() => this.ensuring.delete(id));
    this.ensuring.set(id, job);
    return job;
  }

  async _installFrom(tool, file, url) {
    const id = tool.id;
    if (this.installing.has(id)) throw new Error(t('正在安装中'));

    const dir = path.join(TOOLS_DIR, id);
    const archive = path.join(dir, `.download-${tool.version}.${file.format === 'zip' ? 'zip' : 'tar.gz'}`);
    const target = path.join(dir, tool.version);
    ensureDir(dir);
    const state = { received: 0, total: file.size };
    this.installing.set(id, state);
    this.emit('changed');
    try {
      await this._download(url, archive, state, id);
      const digest = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
      if (digest !== file.sha256) throw new Error(t('下载的文件校验失败，请重试'));
      fs.rmSync(target, { recursive: true, force: true });
      ensureDir(target);
      // bsdtar (macOS, Windows 10+) reads zip too; Linux tar handles .tar.gz.
      if (file.format === 'zip' && process.platform === 'linux') await run('unzip', ['-q', '-o', archive, '-d', target]);
      else await run('tar', ['-xf', archive, '-C', target]);
      const entry = path.join(target, ...file.entry.split('/'));
      if (!fs.existsSync(entry)) throw new Error(t('安装包内容不完整'));
      if (process.platform !== 'win32' && tool.runtime !== 'electron-node') fs.chmodSync(entry, 0o755);
      writeFileAtomic(path.join(dir, 'installed.json'), JSON.stringify({ version: tool.version, revision: tool.revision || null, entry: file.entry, runtime: tool.runtime, env: tool.env, families: tool.families || [], installedAt: Date.now() }, null, 2));
      // Keep only the version just installed.
      for (const name of fs.readdirSync(dir)) {
        if (name !== tool.version && name !== 'installed.json') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(archive, { force: true });
      this.installing.delete(id);
      this.emit('changed');
    }
  }

  async _download(url, dest, state, id) {
    if (url.startsWith('file://')) {
      fs.copyFileSync(new URL(url), dest);
      state.received = state.total;
      return;
    }
    const res = await safeFetch(url);
    if (!res.ok || !res.body) throw new Error(`下载失败（${res.status}）`);
    const out = fs.createWriteStream(dest);
    let last = 0;
    for await (const chunk of res.body) {
      out.write(chunk);
      state.received += chunk.length;
      if (Date.now() - last > 250) {
        last = Date.now();
        this.emit('progress', { id, received: state.received, total: state.total });
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    // The throttle may have swallowed the last chunk: let the bar reach the end.
    this.emit('progress', { id, received: state.received, total: state.total || state.received });
  }

  async uninstall(id) {
    const dir = path.join(TOOLS_DIR, id);
    if (!fs.existsSync(dir)) return;
    await shell.trashItem(dir).catch(() => fs.rmSync(dir, { recursive: true, force: true }));
    this.emit('changed');
  }

  /** Credentials for the tool: the local gateway in account mode, the user's own API otherwise. */
  async _endpoint() {
    const settings = loadSettings();
    if (settings.authMode === 'account') {
      await this.gatewayProxy.start();
      const baseUrl = this.gatewayProxy.baseUrl;
      return { baseUrl, origin: new URL(baseUrl).origin, apiKey: this.gatewayProxy.localKey };
    }
    if (settings.authMode === 'apiKey' && settings.api.baseUrl) {
      const baseUrl = settings.api.baseUrl.replace(/\/+$/, '');
      return { baseUrl, origin: new URL(baseUrl).origin, apiKey: getApiKey() || '' };
    }
    throw new Error('请先登录');
  }

  /**
   * A model the tool's family understands: the current one when it matches, else the
   * first matching model the account offers, else none (the tool's own default).
   */
  async _modelFor(families, current) {
    if (!families.length || families.includes(familyOf(current).id)) return current || '';
    const models = await this.auth._listModels().catch(() => []); // no catalog sync side effects
    const hit = models.find((m) => families.includes(familyOf(m.id).id));
    return hit ? hit.id : '';
  }

  /** Open the tool in a terminal window, working in `cwd`. */
  async launch(id, cwd, model) {
    const info = this._installed(id);
    if (!info) throw new Error('还没有安装');
    const dir = path.join(TOOLS_DIR, id, info.version);
    const entry = path.join(dir, ...info.entry.split('/'));
    const ep = await this._endpoint();
    const vars = { ...ep, model: await this._modelFor(info.families || [], model || loadSettings().model) };
    const env = {};
    for (const [k, v] of Object.entries(info.env || {})) env[k] = String(v).replace(/\{(\w+)\}/g, (_, key) => vars[key] || '');
    const command = info.runtime === 'electron-node' ? [process.execPath, entry] : [entry];
    if (info.runtime === 'electron-node') env.ELECTRON_RUN_AS_NODE = '1';
    openTerminal({ cwd: cwd && fs.existsSync(cwd) ? cwd : this.app.getPath('home'), env, command, title: id });
  }
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Start `command` in a new terminal window. The script removes itself first, so
 * credentials passed through `env` do not stay on disk.
 */
function openTerminal({ cwd, env, command, title }) {
  const dir = path.join(TOOLS_DIR, '.launch');
  ensureDir(dir);
  const id = crypto.randomBytes(6).toString('hex');
  if (process.platform === 'win32') {
    const file = path.join(dir, `${title}-${id}.cmd`);
    const lines = ['@echo off', `title ${title}`, `cd /d "${cwd}"`];
    for (const [k, v] of Object.entries(env)) lines.push(`set "${k}=${v}"`);
    lines.push('(goto) 2>nul & del "%~f0" & ' + command.map((c) => `"${c}"`).join(' '));
    fs.writeFileSync(file, lines.join('\r\n'), { mode: 0o600 });
    spawn('cmd.exe', ['/c', 'start', '""', 'cmd.exe', '/k', file], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    return;
  }
  const file = path.join(dir, `${title}-${id}${process.platform === 'darwin' ? '.command' : '.sh'}`);
  const lines = ['#!/bin/sh', 'rm -f -- "$0"', `cd ${shQuote(cwd)}`];
  for (const [k, v] of Object.entries(env)) lines.push(`export ${k}=${shQuote(v)}`);
  lines.push(`exec ${command.map(shQuote).join(' ')}`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o700 });
  if (process.platform === 'darwin') {
    spawn('open', ['-a', 'Terminal', file], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  for (const [bin, flag] of [['x-terminal-emulator', '-e'], ['gnome-terminal', '--'], ['konsole', '-e'], ['xterm', '-e']]) {
    try {
      execFileSync('which', [bin], { stdio: 'ignore' });
    } catch (_) {
      continue;
    }
    spawn(bin, [flag, file], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  throw new Error('没有找到可用的终端程序');
}

module.exports = { NativeTools, TOOLS_DIR, BUILT_IN };

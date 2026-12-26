'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { ensureDir, writeFileAtomic } = require('./paths.cjs');

/*
 * In-app updater.
 *
 * The check is a plain HTTPS GET of <server>/latest.json, which the site serves
 * as a static file next to the installers — no server code involved, so shipping
 * a build is "drop the dmg + edit one JSON". The result is cached in memory and
 * pushed to the renderer, which owns the red dot.
 *
 * Downloading and staging do not replace the running program or quit the app.
 * Manual updates wait for restart; automatic updates restart only when idle.
 * The macOS helper keeps the old bundle for rollback.
 */

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 6 * 60 * 60 * 1000;
const AUTO_POLL_MS = 30000;
const IS_EXE = /\.exe(\?|$)/i;
const STATE_FILE = path.join(require('./paths.cjs').CONFIG_DIR, 'update-state.json');
const HISTORY_REQUESTS = new Set(['thread/list', 'thread/read', 'thread/resume', 'thread/turns/list']);
const RELEASE_MIRROR = 'https://cocode.oss-cn-hangzhou.aliyuncs.com';
const VALID_SHA256 = /^[a-f0-9]{64}$/i;

/** electron-builder's `${os}-${arch}` for this build: mac-arm64, win-x64, linux-x64 … */
const PLATFORM_KEY = `${{ darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform] || process.platform}-${process.arch}`;

/**
 * The installer for this platform from latest.json.
 *
 * Shape: `{ version, notes, url, platforms: { "mac-arm64": "/downloads/…dmg",
 * "win-x64": "/downloads/…zip", … }, updaters: { "win-x64": "/downloads/…Setup….exe" }, page }`.
 * `platforms` is what a person downloads (Windows gets a zip with the installer
 * and a read-me); `updaters` is what the app itself runs, when that differs —
 * the bare Windows installer. `url` stays for clients that predate `platforms`
 * (all of them macOS arm64), so it must keep pointing at the Apple-silicon dmg.
 * A platform with no entry gets no in-app update.
 */
function installerFor(info, key = PLATFORM_KEY) {
  if (!info) return null;
  if (info.updaters && typeof info.updaters === 'object' && info.updaters[key]) return info.updaters[key];
  if (info.platforms && typeof info.platforms === 'object') return info.platforms[key] || null;
  return key === 'mac-arm64' ? info.url || null : null;
}

function trustedDownloadUrl(target, base) {
  const url = new URL(target, `${base.replace(/\/+$/, '')}/`);
  if (url.protocol !== 'https:' || url.username || url.password ||
      (url.origin !== new URL(base).origin && url.origin !== RELEASE_MIRROR)) {
    throw new Error('更新包地址无效：不是受信任的发布地址');
  }
  return url;
}

/** Automatic traffic must never inherit an OSS URL from the public manifest. */
function downloadUrl(info, base, { automatic = false, key = PLATFORM_KEY } = {}) {
  const target = (automatic && info?.background?.[key]) || installerFor(info, key);
  if (!target) return null;
  const url = trustedDownloadUrl(target, base);
  if (!automatic) return url.toString();
  const file = decodeURIComponent(url.pathname.split('/').pop());
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file) || file.includes('..')) throw new Error('更新包地址无效');
  // /dl/ can redirect to OSS. /downloads/ is the Cloudflare-proxied origin.
  const background = new URL(`/downloads/${encodeURIComponent(file)}`, base);
  // Avoid a CDN's negatively cached 404 from a pre-publication check.
  if (info.version) background.searchParams.set('v', info.version);
  return background.toString();
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const input = fs.createReadStream(file);
    input.on('error', reject);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * How this build replaces itself:
 *  - macOS: swap the .app bundle from the dmg (detached shell script);
 *  - Windows: run the NSIS installer silently (`/S --updated`); it closes the
 *    app, replaces the files and starts the new version (build/installer.nsh);
 *  - Linux AppImage: overwrite the AppImage file in place, then relaunch it.
 * A Windows build that is not an installed copy (an old zip, a dev run) or a
 * Linux run outside an AppImage falls back to opening the download.
 */
/**
 * A Windows copy the silent installer can replace without asking for rights: the
 * NSIS uninstaller sits next to the exe (so this is an installed copy, not a dev
 * run or an unpacked zip) and it is not under Program Files (a per-machine
 * install would raise a UAC prompt that nobody sees in a detached script).
 */
function windowsSelfInstallOk(execPath, env = process.env, exists = fs.existsSync) {
  const dir = path.win32.dirname(execPath);
  if (!exists(path.win32.join(dir, 'Uninstall CoCode.exe'))) return false;
  const lower = dir.toLowerCase();
  return ![env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]
    .filter(Boolean)
    .some((pf) => lower.startsWith(pf.toLowerCase()));
}

function selfInstallKind() {
  // Kill switch for every platform: COCODE_SELF_UPDATE=0 falls back to "open the download".
  if (process.env.COCODE_SELF_UPDATE === '0') return null;
  if (process.platform === 'darwin') return 'mac';
  // Windows: verified end to end in a Windows 11 VM on 2026-10-28 (1.7.4 -> 1.7.5,
  // download, silent install, relaunch), so it is on for installed copies.
  if (process.platform === 'win32') return windowsSelfInstallOk(process.execPath) ? 'win' : null;
  if (process.platform === 'linux' && process.env.APPIMAGE) {
    try {
      fs.accessSync(process.env.APPIMAGE, fs.constants.W_OK);
      fs.accessSync(path.dirname(process.env.APPIMAGE), fs.constants.W_OK);
      return 'appimage';
    } catch (_) { return null; }
  }
  return null;
}
const runFile = promisify(execFile);

function parseVersion(v) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function windowsInstallerFailure(pending) {
  if (pending.kind !== 'win' || !pending.tmp) return null;
  try {
    const log = fs.readFileSync(path.join(pending.tmp, 'install.log'), 'utf-8');
    const exit = /^\uFEFF?\S+ Installer exit code (-?\d+)\r?$/m.exec(log);
    return exit ? Number(exit[1]) : null;
  } catch (_) {
    return null;
  }
}

/** True once the helper has written its own terminal failure (e.g. UAC denied). */
function windowsHelperFailed(pending) {
  if (pending.kind !== 'win' || !pending.tmp) return false;
  try {
    const log = fs.readFileSync(path.join(pending.tmp, 'install.log'), 'utf-8');
    return /^\uFEFF?\S+ update failed\b/m.test(log);
  } catch (_) {
    return false;
  }
}

/** >0 when a is newer than b. */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function getJson(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('检查更新中断')));
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(new Error('返回的不是 JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('检查更新超时')));
    req.on('error', reject);
  });
}

class Updater {
  /**
   * @param {{app, getServer: Function, isAuto: Function, isIdle?: Function, requestQuit?: Function, send: Function}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.latest = null;
    this.error = null;
    this.lastCheck = 0;
    this.checking = null;
    this.timer = null;
    this.autoTimer = null;
    this.autoPromise = null;
    this.stopped = true;
    this.installing = false;
    this.attempt = null;
    this.phase = 'idle';
    this.progress = null;
    this.downloadedBytes = 0;
    this.totalBytes = 0;
    this.pending = null;
    this.targetVersion = null;
    this.installPromise = null;
    this.restartPromise = null;
    this.restartingHere = false;
    this.revision = 0;
    this.failedVersion = null;
    this.stateFile = deps.stateFile || STATE_FILE;
  }

  get current() {
    try { return this.deps.app.getVersion(); } catch (_) { return '0.0.0'; }
  }

  blocksRpc(method) {
    if (this.phase !== 'restarting') return false;
    // A Windows app relaunched during the grace period is observing the
    // installer, not about to quit itself. Let it read saved conversations.
    return this.restartingHere || this.pending?.kind !== 'win' || !HISTORY_REQUESTS.has(method);
  }

  /** The dot state the renderer draws. */
  state() {
    // A newer version without a build for this platform is not an update here.
    const available = Boolean(this.latest && installerFor(this.latest) && compareVersions(this.latest.version, this.current) > 0);
    return {
      current: this.current,
      latest: this.latest ? this.latest.version : null,
      notes: this.latest ? this.latest.notes || '' : '',
      available,
      // Unsupported/unwritable installations retain a manual download fallback.
      manual: !this._selfInstallable(),
      auto: this._selfInstallable() && Boolean(this.deps.isAuto()) && !this._triedRecently() && !this.pending,
      checking: Boolean(this.checking),
      installing: this.installing,
      phase: this.phase,
      progress: this.progress,
      downloadedBytes: this.downloadedBytes,
      totalBytes: this.totalBytes,
      ready: this.phase === 'ready',
      targetVersion: this.targetVersion,
      revision: this.revision,
      lastCheck: this.lastCheck,
      error: this.error
    };
  }

  /**
   * Whether the app can replace itself with what the server offers. On Windows
   * that needs a bare installer (.exe); a platform that is only published as a
   * zip (Windows ARM64 until it has been verified) gets the download page, and
   * is never auto-updated into a browser window.
   */
  _selfInstallable() {
    const kind = this._kind();
    if (!kind) return false;
    // This version already failed to replace itself here; offer the installer.
    if (this.failedVersion && this.latest && this.failedVersion === String(this.latest.version)) return false;
    if (kind === 'win') return IS_EXE.test(installerFor(this.latest) || '');
    if (kind === 'mac') {
      const appPath = this._appPath();
      if (!appPath) return false;
      try {
        // Replacing a bundle needs a rename in its parent directory. Checking
        // both paths avoids preparing an update that can only fail later.
        fs.accessSync(appPath, fs.constants.W_OK);
        fs.accessSync(path.dirname(appPath), fs.constants.W_OK);
        return true;
      } catch (_) {
        return false;
      }
    }
    return true;
  }

  _kind() {
    return this.deps.installKind ? this.deps.installKind() : selfInstallKind();
  }

  _publish(persist = false) {
    this.revision++;
    if (persist) this._persist();
    this.deps.send('updates:state', this.state());
  }

  _phase(phase, progress = null) {
    this.phase = phase;
    this.progress = progress;
    this.installing = phase === 'downloading' || phase === 'installing';
    this._publish(true);
  }

  _run(command, args) {
    return (this.deps.run || runFile)(command, args, { timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024, windowsHide: true });
  }

  /**
   * Automatic installs of one version are tried once per RETRY_AFTER_MS. A failed
   * install puts the old version back and starts it, which would otherwise
   * install the same broken package again on every launch, forever (seen in a
   * Windows VM: a restart every 30 seconds). The manual button is not limited.
   */
  _triedRecently() {
    const a = this.attempt;
    return Boolean(a && this.latest && a.version === this.latest.version && Date.now() - a.at < RETRY_AFTER_MS);
  }

  _persist() {
    try {
      ensureDir(path.dirname(this.stateFile));
      writeFileAtomic(this.stateFile, JSON.stringify({
        releaseTrustVersion: 1,
        lastCheck: this.lastCheck, latest: this.latest, attempt: this.attempt || null,
        phase: this.phase, pending: this.pending, targetVersion: this.targetVersion, error: this.error,
        failedVersion: this.failedVersion || null
      }, null, 2));
    } catch (_) {}
  }

  /**
   * Keep a recent old bundle for recovery, then reclaim old update artifacts.
   * Only sibling paths created by this updater are eligible; the live app and
   * arbitrary user files are never candidates.
   */
  _cleanupMacArtifacts(now = Date.now()) {
    if (process.platform !== 'darwin') return;
    const appPath = this._appPath();
    if (!appPath) return;
    const parent = path.dirname(appPath);
    const prefix = `${path.basename(appPath)}.cocode-`;
    let names = [];
    try { names = fs.readdirSync(parent); } catch (_) { return; }
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const candidate = path.join(parent, name);
      try {
        const st = fs.lstatSync(candidate);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const keepMs = name.includes('.cocode-old-')
          ? 7 * 24 * 60 * 60 * 1000
          : 24 * 60 * 60 * 1000;
        if (now - st.mtimeMs > keepMs) fs.rmSync(candidate, { recursive: true, force: true });
      } catch (_) {}
    }
  }

  _restore() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8'));
      // Old manifests and staged files may have come from a custom account service
      // or been staged without a publisher checksum. Re-check, never resume them.
      if (saved.releaseTrustVersion !== 1) return;
      this.lastCheck = Number(saved.lastCheck) || 0;
      this.latest = saved.latest || null;
      this.attempt = saved.attempt && saved.attempt.version ? { version: String(saved.attempt.version), at: Number(saved.attempt.at) || 0 } : null;
      this.failedVersion = saved.failedVersion ? String(saved.failedVersion) : null;
      const pending = saved.pending;
      if (pending && parseVersion(pending.version) && compareVersions(pending.version, this.current) > 0) {
        const prepared = pending.kind === 'mac' ? pending.staged : pending.file;
        if (pending.launchedAt) {
          // A restart was requested. On Windows the installer can still be
          // running while the old window comes back for a moment; declaring
          // failure immediately deleted the staging file the installer was
          // still using and raised "update failed" on every launch. Give the
          // installer three minutes unless the helper recorded a terminal exit.
          const since = Date.now() - Number(pending.launchedAt);
          const exitCode = windowsInstallerFailure(pending);
          if (pending.kind === 'win' && exitCode === null && !windowsHelperFailed(pending) && since < 3 * 60 * 1000) {
            this.pending = pending;
            this.targetVersion = pending.version;
            this.phase = 'restarting';
            this.progress = 100;
            const timer = setTimeout(() => {
              if (this.pending !== pending) return;
              if (compareVersions(this.current, pending.version) >= 0) return;
              this._failedSwap(pending, windowsInstallerFailure(pending));
              this._publish(true);
            }, 3 * 60 * 1000 - since + 1000);
            if (timer.unref) timer.unref();
          } else {
            // The helper already ran for this version, yet the old version is
            // the one starting: the replacement failed and the helper put it
            // back. Restoring "ready" here made every restart repeat it.
            this._failedSwap(pending, exitCode);
          }
        } else if (prepared && fs.existsSync(prepared)) {
          this.pending = pending;
          this.targetVersion = pending.version;
          this.phase = 'ready';
          this.progress = 100;
        } else {
          this.phase = 'error';
          this.error = '准备好的更新文件已不存在，请重新更新';
        }
      } else if (['downloading', 'installing'].includes(saved.phase)) {
        this.phase = 'error';
        this.error = '上次更新被中断，请重试';
      } else if (saved.phase === 'error') {
        this.phase = 'error';
        this.error = saved.error || '更新失败，请重试';
      }
      if (this.failedVersion && compareVersions(this.failedVersion, this.current) <= 0) this.failedVersion = null;
      if (this.latest && compareVersions(this.latest.version, this.current) <= 0) {
        this.pending = null;
        this.phase = 'idle';
        this.progress = null;
        this.targetVersion = null;
        this.error = null;
      }
    } catch (_) {}
  }

  /**
   * A restart for `pending` came back on the old version. Report why, stop
   * offering the same self-install (manual or automatic) for that version, and
   * send the user to the full installer instead.
   */
  _failedSwap(pending, windowsExitCode = null) {
    let log = '';
    try { log = fs.readFileSync(path.join(pending.tmp, 'install.log'), 'utf-8'); } catch (_) {}
    let reason = '';
    if (/UAC not granted/i.test(log)) {
      reason = '没有获得管理员授权，安装目录需要管理员写入权限';
    } else if (windowsExitCode === 2) {
      reason = /install directory is not writable/i.test(log)
        ? '安装目录需要管理员写入权限，或旧版进程未能退出（退出码 2）'
        : '安装器已中止（退出码 2，可能是旧版卸载失败）';
    } else if (windowsExitCode !== null) {
      reason = `安装器已中止（退出码 ${windowsExitCode}）`;
    } else {
      const mismatch = /Version mismatch: ([^\r\n]+)/i.exec(log);
      if (mismatch) reason = `安装后版本没有更新（${mismatch[1].trim().slice(0, 120)}）`;
      else reason = log.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-2).join('；').slice(0, 240);
    }
    this.pending = null;
    this.targetVersion = null;
    this.progress = null;
    this.phase = 'error';
    this.failedVersion = String(pending.version);
    this.attempt = { version: String(pending.version), at: Date.now() };
    this.error = `新版本 ${pending.version} 没有替换成功，仍在运行 ${this.current}${reason ? `（${reason}）` : ''}。请下载安装包手动安装`;
    if (pending.tmp && path.basename(pending.tmp).startsWith('cocode-update-')) {
      try { fs.rmSync(pending.tmp, { recursive: true, force: true }); } catch (_) {}
    }
    this._persist();
  }

  /** One check. Concurrent calls share the same request. */
  check({ manual = false } = {}) {
    if (this.checking) return this.checking;
    const base = String(this.deps.getServer() || '').replace(/\/+$/, '');
    if (!base) return Promise.resolve(this.state());
    this.checking = (this.deps.getJson || getJson)(`${base}/latest.json`)
      .then((info) => {
        if (!info || !parseVersion(info.version)) throw new Error('版本信息无效');
        this.latest = info;
        if (!this.installing && this.phase !== 'error') this.error = null;
      })
      .catch((err) => {
        // A failed background check is not worth a dialog; a manual one reports it.
        if (!this.installing && !this.pending) this.error = err.message;
        if (manual) throw err;
      })
      .finally(() => {
        this.checking = null;
        this.lastCheck = Date.now();
        this._publish(true);
      });
    return this.checking;
  }

  start() {
    this.stop();
    this.stopped = false;
    this._restore();
    this._cleanupMacArtifacts();
    // A stale cache still shows the dot immediately; the timer refreshes it.
    this._publish();
    if (Date.now() - this.lastCheck > CHECK_INTERVAL_MS) this.check().catch(() => {});
    this._scheduleDailyCheck();
    this.autoTimer = setInterval(() => this.autoTick().catch(() => {}), AUTO_POLL_MS);
    if (this.autoTimer.unref) this.autoTimer.unref();
    this.autoTick().catch(() => {});
  }

  _scheduleDailyCheck() {
    if (this.timer) clearTimeout(this.timer);
    const now = new Date();
    const next = new Date(now);
    next.setHours(5, 0, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    this.timer = setTimeout(() => {
      this.check().catch(() => {});
      this._scheduleDailyCheck();
    }, Math.max(1000, next - now));
    if (this.timer.unref) this.timer.unref();
  }

  /**
   * Server-initiated urgent update. Delivered through the existing 90s notice
   * poll; silent by design. It only stages the package — the normal idle policy
   * (10 minutes without an active request) decides when to restart.
   */
  async applyPush(signal) {
    if (!signal || !this._autoEnabled()) return;
    const version = String(signal.version || '');
    if (!parseVersion(version) || compareVersions(version, this.current) <= 0) return;
    if (signal.urgent !== true) return;
    if (this.pending || this.installPromise) return;
    try {
      await this.check();
      if (this.state().available && this._selfInstallable()) {
        await this.install({ automatic: true });
      }
    } catch (_) {}
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = null;
    this.stopped = true;
  }

  _autoEnabled() {
    return !this.stopped && this.deps.app.isPackaged && this.deps.isAuto();
  }

  _autoAllowed() {
    return this._autoEnabled() && typeof this.deps.isIdle === 'function' && this.deps.isIdle();
  }

  /** Main-process polling also works when the window is hidden or absent. */
  autoTick() {
    if (this.autoPromise) return this.autoPromise;
    this.autoPromise = this._autoTick().finally(() => { this.autoPromise = null; });
    return this.autoPromise;
  }

  async _autoTick() {
    if (!this._autoEnabled() || this.checking || this.installPromise || this.restartPromise) return;
    if (!this.pending) {
      if (!this.state().available || !this._selfInstallable() || this._triedRecently()) return;
      await this.install({ automatic: true });
    }
    if (this.pending?.automatic && this.phase === 'ready' && this._autoAllowed()) {
      if (this.pending.restartAt && Date.now() - this.pending.restartAt < RETRY_AFTER_MS) return;
      this.pending.restartAt = Date.now();
      this._persist();
      const result = await this.restart({ automatic: true });
      if (result.deferred) {
        delete this.pending.restartAt;
        this._persist();
      } else if (this.deps.requestQuit) this.deps.requestQuit();
    }
  }

  /** Repeated clicks join the same preparation, never start a second install. */
  install({ automatic = false } = {}) {
    if (this.installPromise) return this.installPromise;
    if (this.pending && ['ready', 'restarting'].includes(this.phase)) return Promise.resolve({ ok: true, ready: true });
    this.installPromise = this._prepareInstall({ automatic }).finally(() => { this.installPromise = null; });
    return this.installPromise;
  }

  /** Stage and validate the new version without touching the running app. */
  async _prepareInstall({ automatic = false } = {}) {
    const target = installerFor(this.latest);
    if (!this.latest || !target) throw new Error('没有可用的更新');
    const base = String(this.deps.getServer()).replace(/\/+$/, '');
    if (!this._selfInstallable()) {
      if (automatic) throw new Error('当前安装不支持自动更新');
      // Windows / Linux builds are a zip or AppImage the user replaces by hand:
      // send them to the installer itself (the download page as a fallback).
      const { shell } = require('electron');
      await shell.openExternal(downloadUrl(this.latest, base));
      return { ok: true, manual: true };
    }
    const version = this.latest.version;
    this.installAutomatic = automatic;
    this.expectedHash = this.latest.sha256?.[PLATFORM_KEY];
    this.attempt = { version: this.latest.version, at: Date.now() };
    this.targetVersion = version;
    this.error = null;
    this.downloadedBytes = 0;
    this.totalBytes = 0;
    this._phase('downloading', 0);
    try {
      if (typeof this.expectedHash !== 'string' || !VALID_SHA256.test(this.expectedHash)) {
        throw new Error('更新清单缺少有效的 SHA-256 校验值');
      }
      const url = downloadUrl(this.latest, base, { automatic });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-update-'));
      const kind = this._kind();
      const prepared = kind === 'win' ? await this._installWindows(url, tmp)
        : kind === 'appimage' ? await this._installAppImage(url, tmp)
          : await this._prepareMac(url, tmp, version);
      this.pending = { ...prepared, kind, tmp, version, automatic };
      this._phase('ready', 100);
      return { ok: true, ready: true };
    } catch (err) {
      this.error = err.message;
      this._phase('error');
      throw err;
    } finally {
      this.installAutomatic = false;
      this.expectedHash = null;
    }
  }

  async _prepareMac(url, tmp, version) {
    const appPath = this._appPath();
    if (!appPath) throw new Error('找不到当前应用的位置');
    const file = path.join(tmp, 'update.dmg');
    await this._download(url, file);
    await this._verifyDownload(file);
    this._phase('installing', 0);
    const mount = path.join(tmp, 'mnt');
    fs.mkdirSync(mount);
    let mounted = false;
    try {
      await this._run('hdiutil', ['attach', file, '-nobrowse', '-readonly', '-quiet', '-mountpoint', mount]);
      mounted = true;
      this._phase('installing', 25);
      const entry = fs.readdirSync(mount).find((name) => name.endsWith('.app'));
      if (!entry) throw new Error('更新包中没有找到应用');
      const staged = path.join(tmp, 'CoCode.new.app');
      await this._run('ditto', [path.join(mount, entry), staged]);
      this._phase('installing', 80);
      const result = await this._run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', path.join(staged, 'Contents/Info.plist')]);
      if (!parseVersion(result.stdout) || compareVersions(result.stdout, version) !== 0) throw new Error('更新包版本不匹配');
      await this._run('codesign', ['--verify', '--deep', '--strict', staged]);
      // Integrity is not identity: verify the new bundle carries the same
      // Developer ID as the running app. An ad-hoc build has no Team ID, so it
      // can only fall back to the sha256 checked above; a signed build must
      // never silently accept someone else's signature.
      const currentTeam = await this._teamIdentifier(appPath);
      const nextTeam = await this._teamIdentifier(staged);
      if (currentTeam && nextTeam !== currentTeam) throw new Error('更新包的签名身份与当前版本不一致，请到官网重新下载');
      return { appPath, staged };
    } finally {
      if (mounted) await this._run('hdiutil', ['detach', mount, '-quiet']).catch(() => {});
    }
  }

  /** The Developer ID team carried by an app bundle, or null for ad-hoc. */
  async _teamIdentifier(appPath) {
    try {
      const { stderr } = await this._run('codesign', ['-dv', '--verbose=4', appPath]);
      return teamIdentifierFromCodesign(stderr);
    } catch (_) {
      return null;
    }
  }

  /** The Authenticode publisher of a Windows file, or null when unsigned. */
  async _authenticodePublisher(file) {
    if (process.platform !== 'win32') return null;
    try {
      const literal = String(file).replace(/'/g, "''");
      const script = `(Get-AuthenticodeSignature -LiteralPath '${literal}').SignerCertificate.Subject`;
      const { stdout } = await this._run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      return String(stdout || '').trim() || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Preparation only downloads and validates the installer. A restart is
   * explicit for manual updates, or guarded by the idle policy for automatic ones.
   */
  async _installWindows(url, tmp) {
    if (!IS_EXE.test(url)) throw new Error('更新包不是 Windows 安装程序，请到官网下载');
    const file = path.join(tmp, 'CoCode-Setup.exe');
    await this._download(url, file);
    this._phase('installing', 0);
    if (fs.statSync(file).size < 10 * 1024 * 1024) throw new Error('下载的安装程序不完整，请稍后重试');
    const header = Buffer.alloc(2);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, header, 0, 2, 0); } finally { fs.closeSync(fd); }
    if (header.toString() !== 'MZ') throw new Error('更新包不是有效的 Windows 安装程序');
    const sha = await this._verifyDownload(file);
    // Same rule as macOS: once this copy is signed, only the same publisher
    // may replace it. Unsigned copies keep the hash-only check.
    const currentPublisher = await this._authenticodePublisher(process.execPath);
    const nextPublisher = await this._authenticodePublisher(file);
    if (currentPublisher && nextPublisher !== currentPublisher) throw new Error('更新包的签名发布者与当前版本不一致，请到官网重新下载');
    return { file, sha256: sha };
  }

  async _launchWindows(pending) {
    // Keep the command below cmd.exe's length limit; user paths only appear
    // inside the encoded bootstrap, not in cmd.exe's expansion context.
    const helper = path.join(pending.tmp, 'update-helper.ps1');
    fs.writeFileSync(helper, this._windowsScript(pending), 'utf8');
    const literal = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const bootstrap = `& ([ScriptBlock]::Create([IO.File]::ReadAllText(${literal(helper)})))`;
    const system32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const powershell = path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = `""${powershell}" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(bootstrap, 'utf16le').toString('base64')}"`;
    // PowerShell itself silently exits with DETACHED_PROCESS in Windows 11.
    // A detached cmd wrapper survives app exit and starts PowerShell normally.
    // Keep its working directory outside the installation being replaced.
    await this._launch(path.win32.join(system32, 'cmd.exe'), ['/d', '/s', '/c', command], {
      detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, cwd: path.dirname(pending.tmp)
    });
  }

  _windowsScript(pending, execPath = process.execPath, pid = process.pid) {
    // Literal strings + EncodedCommand avoid cmd.exe expansion of %, &, spaces.
    // The installer command line is assembled here instead of through
    // Start-Process -ArgumentList: PowerShell quotes every element containing a
    // space, and NSIS stops treating /D=... as the install directory the moment
    // it is quoted. On a profile such as "C:\Users\Example User\..." that made
    // the installer fall back to its default folder and left two copies.
    const literal = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const installDir = path.win32.dirname(execPath);
    const logFile = path.win32.join(pending.tmp || installDir, 'install.log');
    const workDir = pending.tmp || path.win32.dirname(pending.file);
    const expected = String(pending.version || '');
    // The installer runs / --no-start keeps the elevated installer from
    // launching the new app with an administrator token. This helper stays at
    // the user's normal integrity level and starts it after the version check.
    return `$ErrorActionPreference = 'Stop'
$log = ${literal(logFile)}
$installDir = ${literal(installDir)}
function Write-Log([string]$text) { Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $text" -Encoding UTF8 -ErrorAction SilentlyContinue }
Write-Log 'update helper started'
$parentProcess = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($parentProcess) { try { $parentProcess | Wait-Process -Timeout 30 -ErrorAction Stop } catch { Write-Log 'parent did not exit within 30s' } }
# Electron leaves renderer, GPU and background-shell processes behind. One of
# them still maps app.asar, so the installer cannot replace it and schedules
# the files for the next boot instead. Close every CoCode process first: the
# old window is quitting or already gone, and this helper or the installer
# starts the new one.
for ($i = 0; $i -lt 24; $i++) {
  $left = @(Get-Process CoCode -ErrorAction SilentlyContinue)
  if ($left.Count -eq 0) { break }
  Write-Log "closing leftover CoCode processes: $($left.Count)"
  $left | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 250
}
$left = @(Get-Process CoCode -ErrorAction SilentlyContinue)
# The install directory can be writable only by administrators when the app
# was installed from another profile or an elevated wizard. Probe it without
# touching any app file, then ask Windows for elevation only when needed.
$probe = Join-Path $installDir ('.cocode-update-write-test-' + [Guid]::NewGuid().ToString('N'))
$needsElevation = $false
$repairAcl = $false
try {
  [IO.File]::Open($probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None).Dispose()
  Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
} catch {
  $needsElevation = $true
  $repairAcl = $true
  Write-Log 'install directory is not writable by the current user'
}
if ($left.Count -gt 0) {
  $needsElevation = $true
  Write-Log "CoCode processes still running: $($left.Count)"
}
$userSid = ''
if ($repairAcl) {
  try { $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch {}
}
$permissionArg = ''
if ($repairAcl -and $userSid) {
  $permissionArg = ' /COCODEUSER=' + $userSid
  Write-Log 'repairing update permissions for the current user'
}
$installerArgs = '/S --updated --no-start' + $permissionArg + ' /D=' + $installDir
try {
  if ($needsElevation) {
    Write-Log 'administrator permission required for installer'
    try {
      $installer = Start-Process -FilePath ${literal(pending.file)} -ArgumentList $installerArgs -WorkingDirectory ${literal(workDir)} -Verb RunAs -Wait -PassThru
    } catch {
      Write-Log ('UAC not granted: ' + $_.Exception.Message)
      throw
    }
  } else {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = ${literal(pending.file)}
    $psi.WorkingDirectory = ${literal(workDir)}
    # NSIS requires /D last and unquoted, even when the path contains spaces.
    $psi.Arguments = $installerArgs
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $installer = [System.Diagnostics.Process]::Start($psi)
    $installer.WaitForExit()
  }
  $code = $null
  if ($installer) { try { $code = $installer.ExitCode } catch {} }
  if ($null -ne $code -and $code -ne 0) {
    Write-Log "Installer exit code $code"
    throw "Installer exit code $code"
  }
  $installed = Join-Path $installDir 'CoCode.exe'
  if (-not (Test-Path -LiteralPath $installed)) { throw "Installed exe is missing: $installed" }
  $found = (Get-Item -LiteralPath $installed).VersionInfo.ProductVersion
  Write-Log "installed version: $found"
  if ($found -and -not $found.StartsWith(${literal(expected)})) { throw "Version mismatch: expected ${expected}, found $found" }
  Write-Log 'update complete'
  Start-Process -FilePath $installed -WorkingDirectory $installDir
} catch {
  Write-Log ('update failed: ' + $_)
  Start-Process -FilePath ${literal(execPath)} -WorkingDirectory $installDir
}
`;
  }

  /**
   * Linux preparation keeps the AppImage in staging. The live file is only
   * replaced by the restart helper after the running process exits.
   */
  async _installAppImage(url, tmp) {
    const target = process.env.APPIMAGE;
    if (!target) throw new Error('找不到当前应用的位置');
    fs.accessSync(target, fs.constants.W_OK);
    fs.accessSync(path.dirname(target), fs.constants.W_OK);
    const next = path.join(tmp, 'CoCode.AppImage');
    await this._download(url, next);
    this._phase('installing', 0);
    if (fs.statSync(next).size < 10 * 1024 * 1024) {
      fs.rmSync(next, { force: true });
      throw new Error('下载的更新不完整，请稍后重试');
    }
    fs.chmodSync(next, 0o755);
    const header = Buffer.alloc(4);
    const fd = fs.openSync(next, 'r');
    try { fs.readSync(fd, header, 0, 4, 0); } finally { fs.closeSync(fd); }
    if (!header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw new Error('更新包不是有效的 AppImage');
    return { file: next, target, sha256: await this._verifyDownload(next) };
  }

  async _verifyDownload(file) {
    const digest = await sha256(file);
    const expected = this.expectedHash;
    if (typeof expected !== 'string' || !VALID_SHA256.test(expected) || digest !== expected.toLowerCase()) throw new Error('更新包校验失败');
    return digest;
  }

  _launch(command, args, options = { detached: true, stdio: 'ignore' }) {
    if (this.deps.launch) return this.deps.launch(command, args, options);
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, options);
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  }

  restart({ automatic = false } = {}) {
    if (this.restartPromise) return this.restartPromise;
    this.restartPromise = this._restart({ automatic }).finally(() => { this.restartPromise = null; });
    return this.restartPromise;
  }

  async _restart({ automatic = false } = {}) {
    if (this.phase === 'restarting') {
      if (this.restartingHere) return { ok: true };
      throw new Error('Windows 安装程序尚未完成，请稍候');
    }
    if (this.phase !== 'ready' || !this.pending) throw new Error('更新尚未准备完成');
    const pending = this.pending;
    try {
      const invalid = (message) => Object.assign(new Error(message), { code: 'update_staging_invalid' });
      if (pending.kind !== this._kind()) throw invalid('更新方式已改变，请重新更新');
      if (pending.kind === 'mac' && pending.appPath !== this._appPath()) throw invalid('当前应用位置已改变，请重新更新');
      const prepared = pending.kind === 'mac' ? pending.staged : pending.file;
      if (!fs.existsSync(prepared)) throw invalid('准备好的更新文件已不存在，请重新更新');
      if (pending.kind === 'mac') {
        try { await this._run('codesign', ['--verify', '--deep', '--strict', pending.staged]); }
        catch (_) { throw invalid('准备好的更新包验证失败，请重新更新'); }
      }
      if (pending.kind !== 'mac' && (!VALID_SHA256.test(pending.sha256 || '') || await sha256(prepared) !== pending.sha256)) throw invalid('准备好的更新包校验失败，请重新更新');
      if (automatic && !this._autoAllowed()) return { deferred: true };
      // Record the permissions this version held right before the bundle is
      // replaced; the new version compares against this snapshot on startup.
      if (typeof this.deps.beforeReplace === 'function') {
        try { await this.deps.beforeReplace(); } catch (_) {}
      }
      // Block new turns before starting an asynchronous replacement helper.
      // launchedAt lets the next start tell "replaced" from "rolled back".
      pending.launchedAt = Date.now();
      this.restartingHere = true;
      this._phase('restarting', 100);
      if (pending.kind === 'win') await this._launchWindows(pending);
      else {
        const script = path.join(pending.tmp, 'install.sh');
        const text = pending.kind === 'mac'
          ? this._script(pending.appPath, pending.staged, pending.tmp)
          : this._appImageScript(pending);
        fs.writeFileSync(script, text, { mode: 0o755 });
        await this._launch('/bin/sh', [script]);
      }
      return { ok: true };
    } catch (err) {
      delete pending.launchedAt;
      this.restartingHere = false;
      this.error = err.message;
      if (err.code === 'update_staging_invalid') {
        this.pending = null;
        this._phase('error');
      } else this._phase('ready', 100);
      throw err;
    }
  }

  _appImageScript(pending) {
    const quoted = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`;
    // Preserve an explicit launch choice, e.g. on hardened Linux hosts. Never
    // introduce this flag for a user who was running with Chromium's sandbox.
    const launchArgs = process.argv.includes('--no-sandbox') ? ' --no-sandbox' : '';
    return `#!/bin/sh
set -e
while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done
APP=${quoted(pending.target)}
NEXT=${quoted(pending.file)}
OLD="$APP.previous-${path.basename(pending.tmp)}"
UPDATE="$APP.update-${path.basename(pending.tmp)}"
# Copy and rename beside APP: /tmp may be on another filesystem.
if ! cp "$NEXT" "$UPDATE" || ! chmod +x "$UPDATE"; then
  rm -f "$UPDATE"; exec "$APP"${launchArgs} >/dev/null 2>&1
fi
if ! cp -p "$APP" "$OLD"; then rm -f "$UPDATE"; exec "$APP"${launchArgs} >/dev/null 2>&1; fi
if ! mv -f "$UPDATE" "$APP"; then exec "$APP"${launchArgs} >/dev/null 2>&1; fi
# AppImage runtime variables inherited from the old mount must not leak.
unset APPIMAGE APPDIR OWD ARGV0
"$APP"${launchArgs} >/dev/null 2>&1 &
NEW_PID=$!
sleep 5
if kill -0 "$NEW_PID" 2>/dev/null; then exit 0; fi
mv -f "$OLD" "$APP"
exec "$APP"${launchArgs} >/dev/null 2>&1
`;
  }

  _download(url, dest, redirects = 0) {
    return new Promise((resolve, reject) => {
      trustedDownloadUrl(url, this.deps.getServer());
      let out = null;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        if (out) out.destroy();
        reject(err);
      };
      const get = this.deps.httpGet || https.get;
      const req = get(url, { timeout: 60000 }, (res) => {
        // The site may redirect downloads (CDN, mirror); follow a few hops.
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          let next;
          try { next = new URL(res.headers.location, url).toString(); }
          catch (_) { fail(new Error('下载失败：重定向地址无效')); return; }
          if (redirects >= 5) { fail(new Error('下载失败：重定向过多')); return; }
          // A background fetch must not escape Cloudflare through an OSS redirect.
          if (this.installAutomatic && new URL(next).origin !== new URL(url).origin) {
            fail(new Error('自动更新下载不能跳转到外部存储')); return;
          }
          this._download(next, dest, redirects + 1).then(resolve, fail);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          fail(new Error(`下载失败：HTTP ${res.statusCode}`));
          return;
        }
        const length = Number(res.headers['content-length']);
        const total = Number.isFinite(length) && length > 0 ? length : 0;
        let received = 0;
        let lastPush = 0;
        this.totalBytes = total;
        out = fs.createWriteStream(dest);
        res.on('data', (chunk) => {
          received += chunk.length;
          this.downloadedBytes = received;
          this.progress = total ? Math.min(100, Math.floor(received / total * 100)) : null;
          if (Date.now() - lastPush >= 100) { lastPush = Date.now(); this._publish(); }
        });
        res.on('aborted', () => fail(new Error('下载中断，请重试')));
        res.on('error', fail);
        res.pipe(out);
        out.on('finish', () => out.close(() => {
          if (settled) return;
          if (total && total !== received) { fail(new Error('下载的更新不完整，请稍后重试')); return; }
          settled = true;
          this.progress = 100;
          this._publish();
          resolve(dest);
        }));
        out.on('error', fail);
      });
      req.on('timeout', () => req.destroy(new Error('下载超时')));
      req.on('error', fail);
    });
  }

  /** The .app bundle this process is running from, when packaged. */
  _appPath() {
    try {
      if (!this.deps.app.isPackaged) return null;
      const exe = this.deps.app.getPath('exe');
      const idx = exe.indexOf('.app/');
      return idx === -1 ? null : exe.slice(0, idx + 4);
    } catch (_) {
      return null;
    }
  }

  /**
   * Wait for the app to exit, swap the bundle, relaunch. Every failure path puts
   * the previous bundle back, so the user is never left without a working app.
   */
  _script(appPath, staged, tmp, { waitPid = process.pid, probeSeconds = 8, verifySignature = true } = {}) {
    const quoted = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`;
    const tag = path.basename(tmp).replace(/[^A-Za-z0-9._-]/g, '_');
    const signature = verifySignature
      ? `if ! /usr/bin/codesign --verify --deep --strict "$STAGE"; then
  rm -rf "$STAGE"
  restore_and_open
  exit 1
fi
`
      : '';
    return `#!/bin/sh
set -u
APP=${quoted(appPath)}
SRC=${quoted(staged)}
TMP=${quoted(tmp)}
STAGE="$APP.cocode-new-${tag}"
OLD="$APP.cocode-old-${tag}"
FAILED="$APP.cocode-failed-${tag}"
LOG="$TMP/install.log"
exec >>"$LOG" 2>&1
# Do not replace files until the explicitly requested quit has completed.
while kill -0 ${Number(waitPid)} 2>/dev/null; do sleep 0.3; done
restore_and_open() {
  if [ ! -e "$APP" ] && [ -d "$OLD" ]; then mv "$OLD" "$APP"; fi
  if [ -d "$APP" ]; then open "$APP"; fi
}
if [ ! -d "$SRC" ] || [ ! -d "$APP" ]; then restore_and_open; exit 1; fi
rm -rf "$STAGE" "$FAILED"
# Prepare and validate the complete replacement next to the live bundle. The
# old app remains untouched until this succeeds, so a failed copy cannot leave
# the user without an application.
if ! ditto "$SRC" "$STAGE"; then
  rm -rf "$STAGE"
  restore_and_open
  exit 1
fi
if [ ! -x "$STAGE/Contents/MacOS/CoCode" ]; then
  rm -rf "$STAGE"
  restore_and_open
  exit 1
fi
${signature}# Swap names only after the replacement is complete. The old bundle stays
# on the same filesystem for rollback instead of being moved into temporary
# storage that macOS may clean at any time.
if ! mv "$APP" "$OLD"; then
  rm -rf "$STAGE"
  restore_and_open
  exit 1
fi
if ! mv "$STAGE" "$APP"; then
  mv "$OLD" "$APP"
  restore_and_open
  exit 1
fi
unset ELECTRON_RUN_AS_NODE NODE_OPTIONS
"$APP/Contents/MacOS/CoCode" >/dev/null 2>&1 &
NEW_PID=$!
sleep ${Number(probeSeconds)}
if kill -0 "$NEW_PID" 2>/dev/null; then exit 0; fi
# The replacement did not stay up. Put the identical old bundle back and
# leave no half-installed app at the live path.
echo "new version exited during startup; restored the previous version"
if [ -d "$APP" ]; then mv "$APP" "$FAILED"; fi
if [ -d "$OLD" ]; then mv "$OLD" "$APP"; fi
rm -rf "$FAILED" "$STAGE"
open "$APP"
exit 1
`;
  }
}

/** Parse the TeamIdentifier line of `codesign -dv --verbose=4` output. */
function teamIdentifierFromCodesign(output) {
  const match = /TeamIdentifier=(\S+)/.exec(String(output || ''));
  return match && match[1] !== 'not' && match[1] !== 'set' ? match[1] : null;
}

module.exports = { Updater, compareVersions, installerFor, downloadUrl, windowsSelfInstallOk, selfInstallKind, PLATFORM_KEY, teamIdentifierFromCodesign };

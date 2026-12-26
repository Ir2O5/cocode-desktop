'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

// CODEX_AGENT_HOME lets tests and power users run an isolated profile.
const CONFIG_DIR = process.env.CODEX_AGENT_HOME || path.join(os.homedir(), '.codex-agent');
const CODEX_HOME = path.join(CONFIG_DIR, 'codex_home');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'config.json');
const PROJECTS_FILE = path.join(CONFIG_DIR, 'projects.json');
const ACCOUNT_FILE = path.join(CONFIG_DIR, 'account.json');

// electron-builder `${os}` naming: mac | win | linux.
const PLATFORM_DIR = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform] || process.platform;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function ensureAppDirs() {
  ensureDir(CONFIG_DIR);
  ensureDir(CODEX_HOME);
}

/**
 * codex 0.162-alpha panics in its own tokio worker when its executable path is
 * not valid UTF-8 (`std/env.rs` unwrap on a mangled path). Measured 2026-11-19
 * from a project folder whose name is Chinese: every `exec_command` came back
 * "aborted" and the model answered from memory, while the same binary copied to
 * an ASCII-only path ran the tool normally. Copy the binary (and the package
 * directories codex resolves relative to itself) once and run from there; a
 * package installed under an ASCII path is returned untouched.
 */
function isAsciiPath(p) {
  return /^[\x00-\x7f]*$/.test(p);
}

/** One copy per source location: a dev build and an installed app must not overwrite each other. */
function sourceTag(binary) {
  return crypto.createHash('sha1').update(binary).digest('hex').slice(0, 10);
}

/** A directory this user can write that contains no non-ASCII characters. */
function asciiFallbackRoot(binary) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const tag = sourceTag(binary);
  const candidates = [];
  if (isAsciiPath(CONFIG_DIR)) candidates.push(path.join(CONFIG_DIR, 'bin', `codex-ascii-${tag}`));
  if (process.platform === 'win32') {
    // Public is the one profile-adjacent folder whose path is always ASCII.
    if (process.env.PUBLIC) candidates.push(path.join(process.env.PUBLIC, 'CoCode', `codex-bin-${tag}`));
  } else if (process.platform === 'darwin') {
    // /Users/Shared is world-writable and ASCII; the uid keeps accounts apart.
    candidates.push(`/Users/Shared/CoCode/codex-bin-${tag}${uid == null ? '' : `-${uid}`}`);
  } else {
    candidates.push(`/var/tmp/cocode-codex-bin-${tag}${uid == null ? '' : `-${uid}`}`);
  }
  for (const dir of candidates) {
    if (!isAsciiPath(dir)) continue;
    try {
      ensureDir(dir);
      return dir;
    } catch (_) {}
  }
  return null;
}

/**
 * Hard-link when source and target share a volume, copy otherwise. The codex
 * runtime is 233 MB, and a link costs no disk space and no measurable time.
 */
function linkOrCopy(from, to) {
  try {
    fs.linkSync(from, to);
    return;
  } catch (_) {}
  fs.copyFileSync(from, to);
}

/** Mirror a package directory with links, so the runtime is not duplicated. */
function linkTree(fromDir, toDir, skipName) {
  ensureDir(toDir);
  let names;
  try {
    names = fs.readdirSync(fromDir);
  } catch (_) {
    return;
  }
  for (const name of names) {
    if (skipName && name === skipName) continue;
    const from = path.join(fromDir, name);
    const to = path.join(toDir, name);
    let st;
    try {
      st = fs.statSync(from);
    } catch (_) {
      continue;
    }
    if (st.isDirectory()) linkTree(from, to);
    else linkOrCopy(from, to);
  }
}

/**
 * Run codex from an ASCII path when its own location is not one.
 * Returns `binary` unchanged for ASCII paths, when no writable ASCII directory
 * exists, or when mirroring fails: a fallback must never stop the app starting.
 */
function ensureAsciiBinary(binary) {
  if (!binary || isAsciiPath(binary)) return binary;
  const dir = path.dirname(binary);
  const root = path.basename(dir) === 'bin' ? path.dirname(dir) : dir;
  const rel = path.relative(root, binary);
  const targetRoot = asciiFallbackRoot(binary);
  if (!targetRoot) return binary;
  const target = path.join(targetRoot, rel);
  let stat;
  try {
    stat = fs.statSync(binary);
  } catch (_) {
    return binary;
  }
  const stamp = path.join(targetRoot, '.source');
  const host = (() => {
    for (const candidate of [path.join(root, 'codex-code-mode-host'), path.join(root, 'bin', 'codex-code-mode-host'),
      path.join(root, 'codex-code-mode-host.exe'), path.join(root, 'bin', 'codex-code-mode-host.exe')]) {
      try { const h = fs.statSync(candidate); if (h.isFile()) return { path: candidate, stat: h }; } catch (_) {}
    }
    return null;
  })();
  const execInfo = (() => {
    try { const e = fs.statSync(path.join(root, 'codex-exec-server')); if (e.isFile()) return `${e.size}\u0000${Math.floor(e.mtimeMs)}`; } catch (_) {}
    return '';
  })();
  const fingerprint = `${binary}\u0000${stat.size}\u0000${Math.floor(stat.mtimeMs)}\u0000${host ? `${host.path}\u0000${host.stat.size}\u0000${Math.floor(host.stat.mtimeMs)}` : ''}\u0000${execInfo}`;
  try {
    if (fs.readFileSync(stamp, 'utf8') === fingerprint && fs.statSync(target).isFile()) return target;
  } catch (_) {}
  try {
    fs.rmSync(targetRoot, { recursive: true, force: true });
    ensureDir(path.dirname(target));
    linkOrCopy(binary, target);
    // codex resolves these next to itself (sandbox runner on Windows, bwrap on Linux).
    for (const sibling of ['codex-resources', 'codex-path']) {
      const from = path.join(root, sibling);
      if (fs.existsSync(from)) linkTree(from, path.join(targetRoot, sibling));
    }
    // macOS ships the code-mode host as a sibling of the lone codex binary.
    if (host && path.dirname(host.path) === root) linkOrCopy(host.path, path.join(targetRoot, path.basename(host.path)));
    const execServer = path.join(root, 'codex-exec-server');
    if (fs.existsSync(execServer)) linkOrCopy(execServer, path.join(targetRoot, 'codex-exec-server'));
    // `bin/` may hold the sandbox runner; the binary itself is already linked.
    const binDir = path.join(root, 'bin');
    if (fs.existsSync(binDir)) {
      const skip = path.dirname(rel) === 'bin' ? path.basename(binary) : null;
      linkTree(binDir, path.join(targetRoot, 'bin'), skip);
    }
    fs.writeFileSync(stamp, fingerprint, { mode: 0o600 });
    return target;
  } catch (err) {
    console.error('[codex] ascii fallback failed:', err.message);
    return binary;
  }
}

/**
 * Locate the bundled codex binary.
 * Packaged: <resources>/bin/codex[.exe] (copied from bin/<os>-<arch> at build time).
 * Development: bin/<os>-<arch>/codex[.exe], then a codex found on PATH.
 *
 * Windows and Linux ship codex's official package layout instead of a lone
 * binary (<dir>/bin/codex[.exe] + codex-resources/ + codex-path/): on Windows
 * the sandbox runs through codex-command-runner.exe and the sandbox-setup
 * helper, and on Linux through the bundled bwrap, which codex finds relative
 * to its own executable. So `<dir>/bin/<exe>` is checked before `<dir>/<exe>`.
 */
function findCodexBinary(app) {
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const projectRoot = path.join(__dirname, '..', '..');
  const candidates = [];
  const roots = [];
  if (app.isPackaged) roots.push(path.join(process.resourcesPath, 'bin'));
  roots.push(path.join(projectRoot, 'bin', `${PLATFORM_DIR}-${process.arch}`));
  for (const root of roots) {
    candidates.push(path.join(root, 'bin', exe));
    candidates.push(path.join(root, exe));
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, exe));
  }
  const found = candidates.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch (_) {
      return false;
    }
  }) || null;
  return found ? ensureAsciiBinary(found) : null;
}

/**
 * The codex package's own tool directory (codex-path). It carries the ripgrep
 * build the official prompt tells the model to use; without it on PATH every
 * search falls back to grep/find. Empty when the package does not ship it.
 */
function codexToolPath(binary) {
  if (!binary) return '';
  const dir = path.dirname(binary);
  const root = path.basename(dir) === 'bin' ? path.dirname(dir) : dir;
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  for (const candidate of [path.join(root, 'codex-path'), path.join(root, 'bin', 'codex-path')]) {
    try {
      if (fs.statSync(path.join(candidate, exe)).isFile()) return candidate;
    } catch (_) {}
  }
  return '';
}

/**
 * Directory of a resource shipped next to the app (office-runtime, skills):
 * <resources>/<name> when packaged, <project>/<name> in development.
 */
function resourceDir(app, name) {
  return app.isPackaged ? path.join(process.resourcesPath, name) : path.join(__dirname, '..', '..', name);
}

/** Write a file atomically so a crash never leaves a half-written JSON/TOML file. */
function writeFileAtomic(file, data, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { encoding: 'utf-8', mode });
  fs.renameSync(tmp, file);
}

module.exports = {
  CONFIG_DIR,
  CODEX_HOME,
  SETTINGS_FILE,
  PROJECTS_FILE,
  ACCOUNT_FILE,
  ensureDir,
  ensureAppDirs,
  findCodexBinary,
  ensureAsciiBinary,
  codexToolPath,
  resourceDir,
  writeFileAtomic
};

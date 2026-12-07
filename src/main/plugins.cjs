'use strict';

/*
 * Plugin assets that are pure data: desktop pets (Petdex / Codex pet packages)
 * and colour themes. Nothing here runs third-party code: a pet is a JSON
 * manifest plus one image, a theme is a JSON table of colours, and both are
 * validated by the same shared parsers the renderer uses.
 *
 * Where they are looked up:
 *   pets    <CONFIG_DIR>/pets/<name>/pet.json, then ~/.codex/pets and
 *           ~/.petdex/pets (packages installed by Codex or the Petdex CLI)
 *   themes  <CONFIG_DIR>/themes/<name>.json
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { CONFIG_DIR } = require('./paths.cjs');
const Petdex = require('../shared/petdex.js');
const DshTheme = require('../shared/dsh-theme.js');
const { installed, PLUGINS_DIR } = require('./plugin-installer.cjs');
const compat = require('./plugin-compat.cjs');

const PETS_DIR = path.join(CONFIG_DIR, 'pets');
const THEMES_DIR = path.join(CONFIG_DIR, 'themes');
const MAX_MANIFEST = 64 * 1024;
const MAX_THEME = 256 * 1024;
const MAX_IMAGE = 16 * 1024 * 1024;
const MIME = { '.png': 'image/png', '.webp': 'image/webp' };

function petSources() {
  const home = os.homedir();
  return [
    { source: 'cocode', dir: PETS_DIR },
    { source: 'codex', dir: path.join(home, '.codex', 'pets') },
    { source: 'petdex', dir: path.join(home, '.petdex', 'pets') }
  ];
}

function subdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
  } catch (_) {
    return [];
  }
}

function readSmall(file, max) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('不是文件');
  if (st.size > max) throw new Error(`文件太大（${Math.round(st.size / 1024)} KB）`);
  return fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
}

/** The real path of `rel` inside `dir`, refusing anything (symlinks included) that leaves it. */
function inside(dir, rel) {
  const base = fs.realpathSync(dir);
  const full = fs.realpathSync(path.join(dir, rel));
  const back = path.relative(base, full);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new Error('精灵图路径必须在宠物文件夹内');
  return full;
}

/** Pets bundled in installed DSH plugins: key plugin:<plugin dir>:<index>. */
function pluginPets() {
  const out = [];
  for (const m of installed()) {
    (m.pets || []).forEach((p, i) => {
      out.push({ key: `plugin:${m.dir}:${i}`, dir: path.join(PLUGINS_DIR, m.dir), name: p.dir || '.', plugin: m.name, author: m.author || '', url: m.url || '' });
    });
  }
  return out;
}

/** Read one pet folder: { pet, imageFile } or throw. */
function loadPet(dir, name) {
  const folder = path.join(dir, name);
  const manifest = JSON.parse(readSmall(path.join(folder, 'pet.json'), MAX_MANIFEST));
  const pet = Petdex.normalize(manifest, name);
  const imageFile = inside(folder, pet.image);
  const size = fs.statSync(imageFile).size;
  if (size > MAX_IMAGE) throw new Error(`精灵图太大（${Math.round(size / 1024 / 1024)} MB）`);
  return { pet, imageFile };
}

/**
 * Every pet package found, valid or not. Broken ones are listed with `error`
 * so the settings page can say why a pet the user dropped in does not show.
 */
function listPets() {
  const out = [];
  const seen = new Set();
  for (const { source, dir } of petSources()) {
    for (const name of subdirs(dir)) {
      if (!fs.existsSync(path.join(dir, name, 'pet.json'))) continue;
      const key = `${source}:${name}`;
      try {
        const { pet } = loadPet(dir, name);
        // The same pet installed in two places: the first (CoCode's own folder) wins.
        if (seen.has(pet.id)) continue;
        seen.add(pet.id);
        out.push({ key, source, folder: path.join(dir, name), ...pet });
      } catch (err) {
        out.push({ key, source, folder: path.join(dir, name), id: name, name, error: err.message });
      }
    }
  }
  for (const p of pluginPets()) {
    try {
      const { pet } = loadPet(p.dir, p.name);
      if (seen.has(pet.id)) continue;
      seen.add(pet.id);
      out.push({ key: p.key, source: 'plugin', plugin: p.plugin, author: p.author, url: p.url, folder: path.join(p.dir, p.name), ...pet });
    } catch (err) {
      out.push({ key: p.key, source: 'plugin', plugin: p.plugin, folder: path.join(p.dir, p.name), id: p.key, name: p.plugin, error: err.message });
    }
  }
  return out;
}

/** The spritesheet of a listed pet as a data URL (the window's CSP allows data: images). */
function petImage(key) {
  let found = null;
  const m = /^(cocode|codex|petdex):([^/\\]+)$/.exec(String(key || ''));
  if (m && m[2] !== '.' && m[2] !== '..') {
    const src = petSources().find((s) => s.source === m[1]);
    found = { dir: src.dir, name: m[2] };
  } else if (!m) {
    // Only keys this module produced; the folder comes from the install record.
    found = pluginPets().find((p) => p.key === key) || null;
  }
  if (!found) throw new Error('未知的宠物');
  const { imageFile } = loadPet(found.dir, found.name);
  const mime = MIME[path.extname(imageFile).toLowerCase()];
  if (!mime) throw new Error('精灵图只支持 PNG 或 WebP');
  return `data:${mime};base64,${fs.readFileSync(imageFile).toString('base64')}`;
}

function listThemes() {
  let files = [];
  try {
    files = fs.readdirSync(THEMES_DIR).filter((f) => f.toLowerCase().endsWith('.json') && !f.startsWith('.'));
  } catch (_) {
    // No themes folder yet; installed plugins may still carry themes.
  }
  const out = [];
  const seen = new Set();
  for (const f of files.sort()) {
    const fallback = f.replace(/\.json$/i, '');
    try {
      const theme = DshTheme.normalize(JSON.parse(readSmall(path.join(THEMES_DIR, f), MAX_THEME)), fallback);
      if (seen.has(theme.id)) continue;
      seen.add(theme.id);
      out.push({ file: f, ...theme, css: DshTheme.css(theme) });
    } catch (err) {
      out.push({ file: f, id: fallback, name: fallback, error: err.message });
    }
  }
  // Themes found in installed DSH plugins, re-validated here: the install
  // record is a file on disk like any other.
  for (const m of installed()) {
    for (const raw of m.themes || []) {
      try {
        const theme = DshTheme.revalidate(raw);
        if (seen.has(theme.id)) continue;
        seen.add(theme.id);
        out.push({ plugin: m.name, author: m.author || '', url: m.url || '', ...theme, css: DshTheme.css(theme) });
      } catch (_) {}
    }
  }
  return out;
}

/** Create (if needed) and return the folder for `kind` ('pets' | 'themes'). */
function folder(kind) {
  const dir = kind === 'themes' ? THEMES_DIR : PETS_DIR;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Installed DSH plugins whose UI code runs in the plugin stage: those with a
 * client entry the user has not switched off (settings.pluginCode[dir] === false).
 */
function stagePlugins(settings) {
  const off = (settings || require('./settings.cjs').loadSettings()).pluginCode || {};
  return installed()
    .filter((m) => m.clientEntry && off[m.dir] !== false)
    .map((m) => ({ dir: m.dir, name: m.name, version: m.version || '', client: m.clientEntry, author: m.author || '' }));
}

const compatCache = new Map(); // dir -> { installedAt, report }

/**
 * The back-end compatibility report of an installed plugin. Recorded at install
 * time; plugins installed before CoCode recorded it are scanned from disk once.
 */
function compatOf(meta) {
  if (!meta.hostEntry) return null;
  if (meta.compat) return meta.compat;
  const hit = compatCache.get(meta.dir);
  if (hit && hit.installedAt === meta.installedAt) return hit.report;
  let report = null;
  try {
    const root = path.join(PLUGINS_DIR, meta.dir);
    const files = {
      has: (rel) => {
        try { return fs.statSync(inside(root, rel)).isFile(); } catch (_) { return false; }
      },
      get: (rel) => fs.readFileSync(inside(root, rel))
    };
    const { hostGraph } = require('./plugin-installer.cjs');
    const deps = (() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')).dependencies || {}; } catch (_) { return {}; } })();
    report = compat.scan(files, hostGraph(files, meta.hostEntry), { dependencies: deps });
  } catch (_) {
    report = null;
  }
  compatCache.set(meta.dir, { installedAt: meta.installedAt, report });
  return report;
}

/** IPC: Settings › 常规 lists, loads and opens these folders, and removes plugins. */
function registerPluginIpc({ handle, shell, installer }) {
  handle('plugins:pets', () => listPets());
  handle('plugins:pet-image', (key) => petImage(key));
  handle('plugins:themes', () => listThemes());
  handle('plugins:installed', () => installed().map((m) => {
    const { dir, name, version, author, url, license, description, source, installedAt, themes, pets, clientEntry, hostEntry } = m;
    const report = compat.explain(compatOf(m));
    return {
      dir, name, version, author: author || '', url: url || '', license: license || '', description, source, installedAt,
      themes: (themes || []).map((t) => t.name), pets: (pets || []).map((p) => p.name),
      hasClient: Boolean(clientEntry),
      hasHost: Boolean(hostEntry),
      // { level: 'full' | 'partial' | 'blocked' | null, lines: [...] }
      compat: report
    };
  }));
  // The settings page asks the user itself before calling this.
  handle('plugins:remove', (name) => installer.uninstall(String(name || '')));
  handle('plugins:stage', () => stagePlugins());
  handle('plugins:catalog', (opts) => require('./plugin-catalog.cjs').catalog({ refresh: Boolean(opts && opts.refresh) }));
  // One-click install from the directory: same installer, same confirmation dialog.
  handle('plugins:install', async (spec) => {
    const s = String(spec || '');
    if (!/^(github:[\w.-]+\/[\w.-]+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\/tree\/[^\s]+)?)$/.test(s)) throw new Error('只能从 GitHub 安装目录里的插件');
    return installer.install(s, require('os').homedir(), 'add');
  });
  handle('plugins:open-folder', async (kind) => {
    const err = await shell.openPath(folder(kind));
    if (err) throw new Error(err);
    return true;
  });
}

module.exports = { listPets, petImage, listThemes, folder, stagePlugins, registerPluginIpc, compatOf, PETS_DIR, THEMES_DIR };

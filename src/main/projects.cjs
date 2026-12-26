'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PROJECTS_FILE, ensureAppDirs, writeFileAtomic } = require('./paths.cjs');

// Projects are local folders. Threads themselves live in codex (thread/list filtered by cwd).

function readProjects({ strict = false } = {}) {
  try {
    const list = JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf-8'));
    if (!Array.isArray(list)) throw new TypeError('invalid project index');
    // The prototype stored "/" (process.cwd() of a packaged app) as a project and
    // embedded thread stubs; drop both.
    return list
      .filter((p) => p && typeof p.path === 'string' && p.path !== path.parse(p.path).root)
      .map((p) => ({ id: String(p.id), name: String(p.name || path.basename(p.path)), path: p.path, folders: cleanFolders(p.folders, p.path) }));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    console.error('[projects] unreadable projects file:', err.code || err.name);
    if (strict) throw new Error('项目列表暂时无法读取，请稍后重试。');
    return [];
  }
}

/** Extra folders of a project (the main one is `path`): absolute, unique, never the main folder. */
function cleanFolders(list, main) {
  const out = [];
  for (const d of Array.isArray(list) ? list : []) {
    if (typeof d !== 'string' || !path.isAbsolute(d)) continue;
    const r = path.resolve(d);
    if (r !== path.resolve(main) && !out.includes(r)) out.push(r);
  }
  return out.slice(0, 16);
}

function writeProjects(list) {
  ensureAppDirs();
  writeFileAtomic(PROJECTS_FILE, JSON.stringify(list, null, 2));
}

function listProjects(options) {
  return readProjects(options).map((p) => ({ ...p, exists: fs.existsSync(p.path) }));
}

// Scope checks need the registered paths, without probing every mounted volume.
function projectRoots() {
  return readProjects().flatMap((p) => [p.path, ...p.folders]);
}

function addProject(dir, folders = []) {
  const list = readProjects({ strict: true });
  const resolved = path.resolve(dir);
  const existing = list.find((p) => p.path === resolved);
  if (existing) {
    // Picking the same main folder again with more folders adds them.
    const merged = cleanFolders([...existing.folders, ...folders], existing.path);
    if (merged.length !== existing.folders.length) {
      existing.folders = merged;
      writeProjects(list);
    }
    return existing;
  }
  const project = { id: `p_${crypto.randomBytes(6).toString('hex')}`, name: path.basename(resolved) || resolved, path: resolved, folders: cleanFolders(folders, resolved) };
  // Newest first: a project you just added belongs at the top of the sidebar.
  list.unshift(project);
  writeProjects(list);
  return project;
}

/** Replace a project's extra folders. Existing conversations keep what they were started with. */
function setFolders(id, folders) {
  const list = readProjects({ strict: true });
  const p = list.find((x) => x.id === id);
  if (!p) return null;
  p.folders = cleanFolders(folders, p.path);
  writeProjects(list);
  return p;
}

function removeProject(id) {
  writeProjects(readProjects({ strict: true }).filter((p) => p.id !== id));
}

function renameProject(id, name) {
  const list = readProjects({ strict: true });
  const p = list.find((x) => x.id === id);
  if (p && name && name.trim()) p.name = name.trim();
  writeProjects(list);
}

function getProject(id) {
  return readProjects().find((p) => p.id === id) || null;
}

/**
 * The first-run folder: `<base>/<name>`, or `<name> 2`, `<name> 3` … when a
 * folder of that name already holds something, so a new user's practice space
 * never mixes with files they already have. An existing empty folder is reused.
 */
function firstRunFolder(base, name, fsMod = fs) {
  for (let i = 1; i < 100; i++) {
    const dir = path.join(base, i === 1 ? name : `${name} ${i}`);
    let entries = null;
    try { entries = fsMod.readdirSync(dir).filter((f) => f !== '.DS_Store' && f !== 'desktop.ini'); } catch (_) {}
    if (entries === null) {
      fsMod.mkdirSync(dir, { recursive: true });
      return dir;
    }
    if (!entries.length) return dir;
  }
  throw new Error(`no free folder name for ${name}`);
}

module.exports = { listProjects, projectRoots, addProject, setFolders, removeProject, renameProject, getProject, firstRunFolder };

'use strict';
const { t, currentLang } = require('./i18n.cjs');

const fs = require('fs');
const path = require('path');
const { shell } = require('electron');
const { CODEX_HOME } = require('./paths.cjs');
const { loadSettings, updateSettings } = require('./settings.cjs');
const { frontMatter, fetchSkill, SKILL_MAX_BYTES } = require('./skill-catalog.cjs');

const USER_SKILLS_DIR = path.join(CODEX_HOME, 'skills');

// codex system skills that never make sense in this app: OpenAI-internal helpers and
// an internal reviewer that no screen exposes. Always off — they would only add
// context without giving the user anything.
// Skills that add context without giving the user anything, or that the app has no
// surface for. Always off — they would only cost tokens every turn.
// `imagegen` is deliberately NOT here: generating an image and then not being able
// to show it is worse than not generating at all, and the renderer now displays the
// result, so it is a normal opt-in skill.
const DISABLED_SYSTEM_SKILLS = ['openai-docs', 'skill-installer', 'review-agent'];
// Never shown in Settings, so switching them off cannot be undone by the user.
const HIDDEN_SKILLS = new Set(DISABLED_SYSTEM_SKILLS);

// Bundled skills cost context in every turn, so they ship switched off and are
// opt-in from Settings › Skills. Only list a skill here if the app cannot work
// without it (nothing so far: each one is a standalone capability pack).
const DEFAULT_ENABLED_BUILTIN = new Set([]);

// Chinese presentation for codex system skills we keep.
const SYSTEM_SKILL_TEXT = {
  'skill-creator': { displayName: '技能创建助手', shortDescription: '描述你想让智能体学会的事情，自动生成一个新技能', defaultPrompt: '帮我创建一个新技能：' },
  'memory-writer': {
    displayName: '长期记忆',
    // Two write paths reach the same file, and the page never said which is
    // which: the app's own "<memory-suggest>" card (model proposes, user
    // confirms, the app writes) versus this skill (the model appends to
    // MEMORY.md itself). The card is built in and needs no skill; the skill only
    // changes *how* the writing happens.
    shortDescription: '记忆本身内置：模型发现值得记的会弹「记住？」卡片，你确认后由应用写入。这个技能教模型自己动手写 MEMORY.md，适合「别问我，直接记」。',
    defaultPrompt: '记住：以后回答都用中文，代码注释用英文'
  }
};

/**
 * English presentation for the bundled skills. Their manifests only carry Chinese
 * interface text, and rewriting those files would change what the model reads, so
 * the English labels live here and are chosen by the interface language.
 */
const BUNDLED_SKILL_EN = {
  'office-pdf': {
    displayName: 'PDF',
    shortDescription: 'Extract text, summarize, merge, split, images to PDF',
    defaultPrompt: 'Read the PDFs in this folder and summarize the five key points, with page numbers'
  },
  'office-word': {
    displayName: 'Word documents',
    shortDescription: 'Write reports and papers with proper layout, export to PDF',
    defaultPrompt: 'Write a ~1500 word lab report and save it as a Word document'
  },
  'office-excel': {
    displayName: 'Spreadsheets',
    shortDescription: 'Inspect, total and tidy table data, produce formatted workbooks',
    defaultPrompt: 'Analyse this spreadsheet: averages, highest and lowest values, into a summary sheet'
  },
  'office-ppt': {
    displayName: 'Presentations',
    shortDescription: 'Build decks from a topic or material, with notes and charts',
    defaultPrompt: 'Using the material in this folder, build a ~10 slide deck and write speaker notes'
  },
  'office-govdoc': {
    displayName: 'Official documents (GB/T 9704)',
    shortDescription: 'Typeset red-header official documents, requests, notices and minutes',
    defaultPrompt: 'Typeset this notice draft as a formal official document following GB/T 9704-2012'
  },
  'file-organizer': {
    displayName: 'File organizer',
    shortDescription: 'Sort by type or date, batch rename, find duplicates, all reversible',
    defaultPrompt: 'Sort the files in this folder by type; show me the plan first'
  },
  'invoice-extractor': {
    displayName: 'Invoice reimbursement',
    shortDescription: 'Extract key fields from e-invoices, deduplicate and build a reimbursement sheet',
    defaultPrompt: 'Read the VAT invoice PDFs in this folder, extract the amounts and tax, and build a reimbursement sheet'
  },
  'mindmap-xmind': {
    displayName: 'XMind mind maps',
    shortDescription: 'Turn documents, notes or minutes into native .xmind maps',
    defaultPrompt: 'Turn this content into a clear XMind mind map and save it as an .xmind file'
  },
  'wps-jsa-macro': {
    displayName: 'WPS macro assistant (JSA)',
    shortDescription: 'Write WPS JavaScript macros for batch split, merge and automation',
    defaultPrompt: 'Write a WPS JSA macro that splits this workbook into one file per department'
  },
  'wps-paper-master': {
    displayName: 'Thesis and academic formatting',
    shortDescription: 'Three-line tables, GB/T 7714 references, headers, footers, thesis layout',
    defaultPrompt: 'Check and format this thesis draft: three-line tables and GB/T 7714 references'
  },
  'wps-teacher-suite': {
    displayName: 'Teacher exam toolkit',
    shortDescription: 'Standard exam layout, sealing lines, bulk certificates and score analysis',
    defaultPrompt: 'Lay out this exam paper with a sealing line and a score summary table'
  },
  'decompile-toolkit': {
    displayName: 'Code decompilation & reverse engineering',
    shortDescription: 'Decompile Python .pyc, unpack PyInstaller, inspect Mach-O symbols and disassemble bytecode',
    defaultPrompt: 'Decompile this .pyc file and analyze its logic'
  },
  'memory-writer': {
    shortDescription: 'Teaches the model what is worth keeping and how to write it into MEMORY.md. The memory itself is built in — the file is injected into every session — this skill supplies the judgement about when to write and how to avoid a bad entry.',
    defaultPrompt: 'Remember that I always want answers in Chinese with English code comments'
  }
};

/** Names of the skills shipped inside the app bundle, read from their SKILL.md. */
const bundledNamesCache = new Map();
function bundledSkillNames(bundledDir) {
  if (!bundledDir) return [];
  if (bundledNamesCache.has(bundledDir)) return bundledNamesCache.get(bundledDir);
  const names = [];
  try {
    for (const entry of fs.readdirSync(bundledDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
      const root = findSkillRoot(path.join(bundledDir, entry.name));
      if (!root) continue;
      let name = entry.name;
      try {
        const meta = readFrontMatter(path.join(root, 'SKILL.md'));
        if (meta && meta.name) name = meta.name;
      } catch (_) {}
      names.push(name);
    }
  } catch (_) {
    return names; // directory missing/unreadable: do not cache a half-empty answer
  }
  bundledNamesCache.set(bundledDir, names);
  return names;
}

/**
 * Make codex able to see the bundled skills.
 *
 * codex discovers skills by scanning `CODEX_HOME/skills`, and nothing else. The
 * app bundle is not on that path, so linking each bundled skill into the scanned
 * directory is the only way the twelve shipped skills ever reach the model.
 *
 * This used to be wrong in two ways at once: the directory itself was a symlink
 * to `~/.codex/skills`, which meant (a) every bundled skill was invisible no
 * matter what the settings said, and (b) the user's global skills were pulled
 * into every single prompt — 1.5k tokens of cloudflare/xcode/hallmark text that
 * has nothing to do with writing a Word document. Verified against a live
 * app-server: before, `skills/list` returned 14 entries and none of them were
 * ours; after, 26 including all twelve bundled ones.
 *
 * A symlink rather than a copy, because the bundle is replaced on every update
 * and a copy would go stale silently. Existing user skills are adopted first so
 * the migration does not drop them.
 *
 * @returns {{adopted: string[], linked: string[]}} what changed, for logging
 */
function ensureSkillRoot(bundledDir, root = USER_SKILLS_DIR) {
  const result = { adopted: [], linked: [] };
  let stat = null;
  try {
    stat = fs.lstatSync(root);
  } catch (_) {
    // Missing entirely: create it below.
  }

  if (stat && stat.isSymbolicLink()) {
    // Legacy layout: the whole directory pointed somewhere else (in practice at
    // ~/.codex/skills). Copy the target's entries in as individual links before
    // replacing the link, otherwise the user loses skills they can see today.
    let target = '';
    try {
      target = path.resolve(path.dirname(root), fs.readlinkSync(root));
    } catch (_) {}
    if (target && fs.existsSync(target)) {
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        result.adopted.push(entry.name);
      }
    }
    fs.unlinkSync(root);
    fs.mkdirSync(root, { recursive: true });
    for (const name of result.adopted) {
      const link = path.join(root, name);
      try {
        if (!fs.existsSync(link)) fs.symlinkSync(path.join(target, name), link);
      } catch (_) {}
    }
  } else if (!stat) {
    fs.mkdirSync(root, { recursive: true });
  }

  if (!bundledDir) return result;
  let entries = [];
  try {
    entries = fs.readdirSync(bundledDir, { withFileTypes: true });
  } catch (_) {
    return result; // not packaged (dev run without extraResources)
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
    const source = path.join(bundledDir, entry.name);
    if (!findSkillRoot(source)) continue;
    const link = path.join(root, entry.name);
    try {
      // A user-installed skill with the same name wins: it was a deliberate
      // install, and silently replacing it with the bundled version would look
      // like the user's edits were reverted.
      if (fs.existsSync(link) || isLink(link)) continue;
      fs.symlinkSync(source, link);
      result.linked.push(entry.name);
    } catch (_) {}
  }
  return result;
}

/** A skill's folder name: its declared name, made safe for every file system. */
function skillDirName(name) {
  return String(name).trim().replace(/[^\w一-龥.-]+/g, '-').replace(/^[.-]+/, '').slice(0, 64) || 'skill';
}

/** fs.existsSync follows links, so a broken one looks absent; this does not. */
function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch (_) {
    return false;
  }
}

/**
 * Names of every skill that must be written as disabled in config.toml.
 *
 * Default policy (see DEFAULT_ENABLED_BUILTIN): bundled skills are off unless the
 * user turned them on; user-installed and project skills stay on because installing
 * or shipping them was a deliberate choice. `skillOverrides` always wins.
 */
function disabledSkillNames(bundledDir) {
  const settings = loadSettings();
  const overrides = settings.skillOverrides || {};
  const names = new Set(DISABLED_SYSTEM_SKILLS);
  for (const name of bundledSkillNames(bundledDir)) {
    if (overrides[name] !== true && !DEFAULT_ENABLED_BUILTIN.has(name)) names.add(name);
  }
  for (const [name, enabled] of Object.entries(overrides)) {
    if (DISABLED_SYSTEM_SKILLS.includes(name)) continue; // never re-enable these
    if (enabled) names.delete(name);
    else names.add(name);
  }
  return [...names];
}

const CATEGORY_ORDER = ['builtin', 'user', 'project', 'system'];
const BUILTIN_ORDER = [
  'office-pdf',
  'office-word',
  'office-excel',
  'office-ppt',
  'wps-paper-master',
  'wps-teacher-suite',
  'wps-jsa-macro',
  'office-govdoc',
  'invoice-extractor',
  'mindmap-xmind',
  'file-organizer'
];
function rank(skill) {
  const b = BUILTIN_ORDER.indexOf(skill.name);
  return CATEGORY_ORDER.indexOf(skill.category) * 100 + (b === -1 ? 50 : b);
}

function interfaceScore(skill) {
  const ui = skill.interface || {};
  return ['displayName', 'shortDescription', 'defaultPrompt'].filter((key) => typeof ui[key] === 'string' && ui[key].trim()).length;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Parse the YAML front matter of a SKILL.md (the flat keys we need). Shared
 * with the GitHub catalog, so a description written as a folded block
 * (`description: >`) or a file saved with a BOM reads the same everywhere.
 */
function readFrontMatter(skillMd) {
  return frontMatter(fs.readFileSync(skillMd, 'utf-8'));
}

/** True when `dir` is a skills root: at least one child (or wrapper) has SKILL.md. */
function hasSkills(dir) {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
      const full = path.join(dir, entry.name);
      let stat = null;
      try {
        stat = fs.statSync(full);
      } catch (_) {
        continue;
      }
      if (stat.isDirectory() && findSkillRoot(full)) return true;
    }
  } catch (_) {}
  return false;
}

/**
 * Every skill folder in a pack: `dir` itself, or its children / grandchildren
 * (a repository's skills/<name>/SKILL.md). Used when one folder or zip holds
 * several skills, which used to fail with "no SKILL.md".
 */
function findSkillRoots(dir, depth = 2) {
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) return [dir];
  if (depth <= 0) return [];
  let subs = [];
  try {
    subs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== '__MACOSX' && e.name !== 'node_modules');
  } catch (_) {
    return [];
  }
  return subs.flatMap((e) => findSkillRoots(path.join(dir, e.name), depth - 1)).slice(0, 100);
}

/** Locate SKILL.md in a folder: at the root or inside a single top-level folder. */
function findSkillRoot(dir) {
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir;
  const subs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== '__MACOSX');
  if (subs.length === 1 && fs.existsSync(path.join(dir, subs[0].name, 'SKILL.md'))) return path.join(dir, subs[0].name);
  return null;
}

class SkillsService {
  constructor({ engine, bundledDir, officeRuntimeDir }) {
    this.engine = engine;
    this.bundledDir = bundledDir;
    this.officeRuntimeDir = officeRuntimeDir;
    // Run once at startup: codex only reads this directory, so it has to be
    // correct before the engine starts scanning.
    try {
      this.skillRoot = ensureSkillRoot(bundledDir);
    } catch (err) {
      console.error('[skills] could not prepare the skill directory:', err.message);
      this.skillRoot = { adopted: [], linked: [] };
    }
  }

  category(skill) {
    // The name is the authoritative signal. The link in CODEX_HOME/skills can
    // point at the app bundle, at the project folder it was created from, or at
    // ~/.codex/skills, depending on which build made it — so classifying by path
    // filed bundled skills under "我安装的技能" and offered a delete button for
    // them. Bundled means "this name ships with the app", wherever it resolves.
    if (bundledSkillNames(this.bundledDir).includes(skill.name)) return 'builtin';
    let p = skill.path;
    try {
      p = fs.realpathSync(p);
    } catch (_) {}
    if (this.bundledDir && isInside(p, this.bundledDir)) return 'builtin';
    // codex's own .system skills that we deliberately keep (skill-creator) are
    // just as built-in as the ones under skills/, so they belong in the same
    // group instead of a separate "其他" bucket nobody understands.
    if (SYSTEM_SKILL_TEXT[skill.name]) return 'builtin';
    if (p.includes(`${path.sep}.system${path.sep}`) || skill.scope === 'system') return 'system';
    const external = this.externalDir();
    if (external) {
      let ext = external;
      try {
        ext = fs.realpathSync(external);
      } catch (_) {}
      if (isInside(p, ext)) return 'external';
    }
    if (isInside(p, USER_SKILLS_DIR)) return 'user';
    if (skill.scope === 'repo') return 'project';
    return 'user';
  }

  async list(cwds) {
    const res = await this.engine.request('skills/list', { cwds, forceReload: true }, 20000);
    const seen = new Map();
    for (const entry of res.data || []) {
      for (const sk of entry.skills || []) {
        const prev = seen.get(sk.path);
        if (!prev || interfaceScore(sk) > interfaceScore(prev)) seen.set(sk.path, sk);
      }
    }
    // The same skill is often reachable twice — once through the link in
    // CODEX_HOME/skills and once through the project's own skills/ folder — and
    // the page showed two identical rows for it. One row per name; a copy the
    // user installed themselves wins over the bundled or project one.
    const PRIORITY = { user: 0, builtin: 1, project: 2, external: 2, system: 3 };
    const byName = new Map();
    for (const sk of seen.values()) {
      const cat = this.category(sk);
      const prev = byName.get(sk.name);
      if (!prev || PRIORITY[cat] < PRIORITY[prev.cat]
        || (cat === prev.cat && interfaceScore(sk) > interfaceScore(prev.sk))) {
        byName.set(sk.name, { sk, cat });
      }
    }
    const disabled = new Set(disabledSkillNames(this.bundledDir));
    return [...byName.values()]
      .filter(({ sk }) => !HIDDEN_SKILLS.has(sk.name))
      .map(({ sk, cat: category }) => {
        const ui = sk.interface || {};
        const zh = SYSTEM_SKILL_TEXT[sk.name] || {};
        const en = currentLang() === 'en' && category === 'builtin' ? BUNDLED_SKILL_EN[sk.name] || {} : {};
        return {
          name: sk.name,
          path: sk.path,
          category,
          displayName: en.displayName || zh.displayName || ui.displayName || sk.name,
          shortDescription: en.shortDescription || zh.shortDescription || ui.shortDescription || sk.shortDescription || sk.description,
          description: sk.description,
          defaultPrompt: en.defaultPrompt || zh.defaultPrompt || ui.defaultPrompt || '',
          enabled: sk.enabled && !disabled.has(sk.name),
          removable: category === 'user'
        };
      })
      .sort((a, b) => rank(a) - rank(b));
  }

  /** The other-agent skills folder, when it is set and still exists. */
  externalDir() {
    const dir = String(loadSettings().skillsDir || '').trim();
    if (!dir) return '';
    try {
      if (!fs.statSync(dir).isDirectory()) return '';
    } catch (_) {
      return '';
    }
    return dir;
  }

  /**
   * Point CoCode at another agent's skills folder (read in place), or clear it
   * to go back to CoCode's own skills. The folder is never copied or modified.
   */
  async setExternalDir(dir) {
    const raw = String(dir || '').trim();
    const next = raw ? path.resolve(raw) : '';
    if (next) {
      let stat = null;
      try {
        stat = fs.statSync(next);
      } catch (_) {}
      if (!stat || !stat.isDirectory()) throw new Error(t('这个文件夹不存在'));
      if (!hasSkills(next)) throw new Error(t('这个文件夹里没有找到 SKILL.md'));
    }
    updateSettings({ skillsDir: next });
    this.engine.writeConfig();
    await this.engine.setSkillRoots().catch(() => {});
    await this.engine.request('skills/list', { forceReload: true }, 20000).catch(() => {});
    return loadSettings();
  }

  openExternalFolder() {
    const dir = this.externalDir();
    if (!dir) throw new Error(t('还没有设置外部技能目录'));
    return shell.openPath(dir);
  }

  async setEnabled(name, enabled) {
    const overrides = { ...(loadSettings().skillOverrides || {}), [name]: Boolean(enabled) };
    updateSettings({ skillOverrides: overrides });
    // Apply to the running engine now; config.toml is regenerated from settings too.
    await this.engine.request('skills/config/write', { name, enabled }, 10000).catch(() => {});
    this.engine.writeConfig();
  }

  /**
   * Install a skill from a folder or a .zip into CODEX_HOME/skills/<name>.
   * Returns { name, replaced } or, when a skill with that name is installed and
   * `overwrite` is false, { name, exists: true }. Throws for invalid packages.
   */
  async install(source, { overwrite = false } = {}) {
    let workDir = null;
    try {
      let base = source;
      if (/\.zip$/i.test(source)) {
        workDir = fs.mkdtempSync(path.join(CODEX_HOME, '.skill-import-'));
        await this._unzip(source, workDir);
        base = workDir;
      }
      const single = findSkillRoot(base);
      const roots = single ? [single] : findSkillRoots(base);
      if (!roots.length) throw new Error(t('这不是有效的技能：没有找到 SKILL.md 文件'));
      const packs = roots.map((root) => {
        const meta = readFrontMatter(path.join(root, 'SKILL.md'));
        return meta && meta.name && meta.description ? { root, name: skillDirName(meta.name) } : null;
      });
      if (roots.length === 1 && !packs[0]) throw new Error(t('SKILL.md 缺少 name 或 description 信息'));
      const valid = packs.filter(Boolean);
      // Reported as a result, not an error: error details other than the message
      // do not survive the context bridge.
      const existing = valid.filter((p) => fs.existsSync(path.join(USER_SKILLS_DIR, p.name)));
      if (existing.length && !overwrite) return { name: existing.map((p) => p.name).join('、'), exists: true, count: valid.length };
      fs.mkdirSync(USER_SKILLS_DIR, { recursive: true });
      const overrides = { ...(loadSettings().skillOverrides || {}) };
      for (const p of valid) {
        const dest = path.join(USER_SKILLS_DIR, p.name);
        if (fs.existsSync(dest) || isLink(dest)) await shell.trashItem(dest).catch(() => fs.rmSync(dest, { recursive: true, force: true }));
        fs.cpSync(p.root, dest, { recursive: true, filter: (f) => !/(^|[\\/])(__MACOSX|\.DS_Store|\.git|node_modules)$/.test(f) });
        // Installing a skill is an explicit request to use it, so switch it on.
        overrides[p.name] = true;
      }
      updateSettings({ skillOverrides: overrides });
      this.engine.writeConfig();
      await this.engine.request('skills/list', { forceReload: true }, 20000).catch(() => {});
      return { name: valid.map((p) => p.name).join('、'), replaced: existing.length > 0, count: valid.length, invalid: packs.length - valid.length };
    } finally {
      if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  /**
   * Install one skill folder from GitHub (a link to the folder, or owner/repo
   * for a repository holding one skill). Downloaded to a temporary folder and
   * then installed exactly like a local folder; nothing in it is run.
   */
  async installRemote(spec, opts = {}) {
    let got;
    try {
      got = await fetchSkill(String(spec || ''), opts);
    } catch (err) {
      // Size is a choice, not a hard failure: the renderer asks the user and
      // retries with allowOversize. Error details do not cross the IPC bridge,
      // so report it as a result instead.
      if (err && err.code === 'SKILL_TOO_LARGE') {
        return { tooLarge: true, sizeBytes: err.sizeBytes, limitBytes: SKILL_MAX_BYTES };
      }
      throw err;
    }
    try {
      const res = await this.install(got.dir, opts);
      return { ...res, url: got.url, license: got.license, scripts: got.scripts };
    } finally {
      got.cleanup();
    }
  }

  async _unzip(zipFile, dest) {
    const JSZip = require(require.resolve('jszip', { paths: [this.officeRuntimeDir] }));
    const zip = await JSZip.loadAsync(fs.readFileSync(zipFile));
    const entries = Object.values(zip.files);
    if (entries.length > 2000) throw new Error(t('压缩包内文件过多'));
    for (const entry of entries) {
      const target = path.resolve(dest, entry.name);
      if (!isInside(target, dest) && target !== dest) throw new Error(t('压缩包包含不安全的路径'));
      if (entry.dir) {
        fs.mkdirSync(target, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, await entry.async('nodebuffer'));
      }
    }
  }

  /** Move a user-installed skill to the system trash (recoverable). */
  async remove(skillPath) {
    const dir = path.dirname(skillPath);
    if (!isInside(dir, USER_SKILLS_DIR) || dir.includes(`${path.sep}.system`)) throw new Error(t('只能删除自己安装的技能'));
    // Forget the on/off choice so a later reinstall of the same name starts clean.
    const overrides = { ...(loadSettings().skillOverrides || {}) };
    delete overrides[path.basename(dir)];
    updateSettings({ skillOverrides: overrides });
    await shell.trashItem(dir);
    await this.engine.request('skills/list', { forceReload: true }, 20000).catch(() => {});
  }

  openUserFolder() {
    fs.mkdirSync(USER_SKILLS_DIR, { recursive: true });
    return shell.openPath(USER_SKILLS_DIR);
  }
}

module.exports = { SkillsService, disabledSkillNames, ensureSkillRoot, findSkillRoots, readFrontMatter, USER_SKILLS_DIR };

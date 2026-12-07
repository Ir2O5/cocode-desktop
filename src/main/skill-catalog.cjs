'use strict';

/*
 * Settings › 技能 › 发现技能: skills people can install with one click.
 * Nothing is bundled with CoCode; everything is read from GitHub when asked.
 *
 *   Official   anthropics/skills (skills/*), openai/skills (skills/.curated/*)
 *   Community  the most-starred repositories tagged agent-skills / claude-skills
 *              that actually contain SKILL.md files (checked through the repo tree)
 *
 * A source is a collection of skills; its skills' names and descriptions are
 * read from their SKILL.md front matter (raw.githubusercontent.com, which does
 * not count against the API limit) when the user opens it. Cached in
 * <CONFIG_DIR>/skill-catalog.json for 6 hours. One refresh costs 2 search calls
 * and about 20 API calls; GitHub allows 60 an hour without signing in.
 *
 * Installing downloads the repository archive, keeps only that skill's folder
 * and hands it to SkillsService.install (the same path as a local folder), with
 * a record of where it came from.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { CONFIG_DIR, CODEX_HOME } = require('./paths.cjs');
const { download, untar } = require('./plugin-installer.cjs');

const CACHE = path.join(CONFIG_DIR, 'skill-catalog.json');
const TTL = 6 * 3600 * 1000;
const SKILL_MAX_BYTES = 30 * 1024 * 1024;
const SOURCE_FILE = '.cocode-source.json';

const OFFICIAL = [
  { repo: 'anthropics/skills', dir: 'skills', label: 'Anthropic' },
  { repo: 'openai/skills', dir: 'skills/.curated', label: 'OpenAI' }
];
const COMMUNITY_TOPICS = ['agent-skills', 'claude-skills'];
const COMMUNITY_MAX = 20;
const MAX_SKILLS = 300;
const SKIP_PARTS = new Set(['node_modules', '.git', 'test', 'tests', '__tests__', 'fixtures', '.github', 'vendor', 'dist', 'build']);

// Not skills CoCode should offer, whatever their stars.
const EXCLUDE = [
  /jailbreak|破甲|越狱|uncensor|bypass (safety|guardrails)/i,
  /free[- ]?(model|api|tokens?)|免费.{0,6}(模型|api)|key ?(sharing|pool)|号池|中转/i,
  /^awesome-|curated (list|collection)|精选/i
];

const H = { accept: 'application/vnd.github+json', 'user-agent': 'CoCode-skill-catalog' };

// GitHub is hard to reach from mainland China, and a wallpaper of timeouts is
// not an error a reader can act on. The same API and raw files are served by
// public mirrors; the list is tried in order, the first usable answer wins.
// `direct` stays first because it is fastest where it works; a 4s timeout keeps
// a blocked connection from holding the whole catalog for 20s.
const MIRRORS = [
  { name: 'github', api: 'https://api.github.com', raw: 'https://raw.githubusercontent.com', timeout: 4500, rawTimeout: 6000 },
  { name: 'ghproxy', api: 'https://gh-proxy.com/https://api.github.com', raw: 'https://gh-proxy.com/https://raw.githubusercontent.com', timeout: 9000, rawTimeout: 9000 },
  { name: 'kkgithub', api: 'https://api.kkgithub.com', raw: 'https://raw.gitmirror.com', timeout: 9000, rawTimeout: 9000 }
];

const apiPath = (url) => {
  const m = /^https:\/\/api\.github\.com(\/.*)$/.exec(String(url));
  return m ? m[1] : String(url);
};
const rawPath = (url) => String(url).replace(/^https:\/\/raw\.githubusercontent\.com/, '');

/** GET one GitHub API path through the mirrors. Returns parsed JSON or null. */
async function getJson(fetchImpl, path) {
  const p = apiPath(path);
  let last = null;
  for (const m of MIRRORS) {
    const url = /^https?:/.test(p) ? p : m.api + p;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(m.timeout), headers: H });
      if (res.status === 403 || res.status === 429) {
        last = Object.assign(new Error('GitHub 暂时限制了访问次数，请过一会儿再刷新'), { code: 'RATE' });
        continue;
      }
      if (res.status === 422) {
        const body = await res.json().catch(() => ({}));
        throw new Error(`GitHub 拒绝了请求（${body.message || 422}）`);
      }
      if (!res.ok) { last = new Error(`GitHub 返回 ${res.status}`); continue; }
      return await res.json();
    } catch (err) {
      last = err;
    }
  }
  if (last && last.code === 'RATE') throw last;
  return null;
}

/** GET one raw file through the mirrors (raw.githubusercontent.com replaced). */
async function getText(fetchImpl, url, max = 64 * 1024) {
  const p = rawPath(url);
  for (const m of MIRRORS) {
    try {
      const res = await fetchImpl(m.raw + p, { signal: AbortSignal.timeout(m.rawTimeout), headers: { 'user-agent': H['user-agent'] } });
      if (!res.ok) continue;
      const text = await res.text();
      return text.slice(0, max);
    } catch (_) {}
  }
  return null;
}

function excluded(repo) {
  const text = [repo.name, repo.description || '', ...(repo.topics || [])].join(' ');
  return EXCLUDE.some((re) => re.test(text)) || repo.fork || repo.archived;
}

const licenseOf = (repo) => (repo && repo.license && repo.license.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? repo.license.spdx_id : '');

/** Skill folders in a recursive tree listing: wherever a SKILL.md sits. */
function skillDirsInTree(tree) {
  const out = [];
  for (const e of tree || []) {
    if (e.type !== 'blob' || !/(^|\/)SKILL\.md$/.test(e.path)) continue;
    const parts = e.path.split('/');
    if (parts.length > 6 || parts.some((p) => SKIP_PARTS.has(p))) continue;
    out.push(parts.slice(0, -1).join('/'));
  }
  return [...new Set(out)].sort().slice(0, MAX_SKILLS);
}

function skillEntry(dir) {
  return { dir, name: dir ? dir.split('/').pop() : '' };
}

async function officialSources(fetchImpl) {
  const out = [];
  for (const o of OFFICIAL) {
    const repo = await getJson(fetchImpl, `https://api.github.com/repos/${o.repo}`);
    const list = await getJson(fetchImpl, `https://api.github.com/repos/${o.repo}/contents/${o.dir}`);
    if (!repo || !Array.isArray(list)) continue;
    const dirs = list.filter((e) => e.type === 'dir' && !e.name.startsWith('.')).map((e) => `${o.dir}/${e.name}`);
    out.push(source(repo, dirs, { official: o.label }));
  }
  return out;
}

async function communitySources(fetchImpl, skip) {
  const byName = new Map();
  for (const topic of COMMUNITY_TOPICS) {
    const page = await getJson(fetchImpl, `https://api.github.com/search/repositories?q=${encodeURIComponent(`topic:${topic}`)}&sort=stars&order=desc&per_page=50`);
    for (const r of (page && page.items) || []) byName.set(r.full_name, r);
  }
  const repos = [...byName.values()].filter((r) => !skip.has(r.full_name) && !excluded(r)).sort((a, b) => b.stargazers_count - a.stargazers_count);
  const out = [];
  for (const r of repos) {
    if (out.length >= COMMUNITY_MAX) break;
    // An app or a list that only carries the topic has no SKILL.md: left out.
    const tree = await getJson(fetchImpl, `https://api.github.com/repos/${r.full_name}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`);
    const dirs = skillDirsInTree(tree && tree.tree);
    if (dirs.length) out.push(source(r, dirs, {}));
  }
  return out;
}

function source(repo, dirs, extra) {
  return {
    id: repo.full_name,
    repo: repo.full_name,
    branch: repo.default_branch || 'main',
    url: repo.html_url,
    author: repo.owner && repo.owner.login,
    stars: repo.stargazers_count,
    license: licenseOf(repo),
    description: String(repo.description || '').slice(0, 220),
    official: extra.official || '',
    skills: dirs.map(skillEntry)
  };
}

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE, 'utf-8'));
  } catch (_) {
    return null;
  }
}

function writeCache(data) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify(data));
}

/**
 * @param {{ refresh?: boolean, fetch?: typeof fetch }} [opts]
 * @returns {Promise<{ sources: object[], fetchedAt: number, stale?: boolean, error?: string }>}
 */
async function catalog(opts = {}) {
  const cached = readCache();
  if (opts.cacheOnly) return cached || { sources: [], fetchedAt: 0 };
  if (cached && !opts.refresh && Date.now() - cached.fetchedAt < TTL) return cached;
  const fetchImpl = opts.fetch || globalThis.fetch;
  try {
    const official = await officialSources(fetchImpl);
    const community = await communitySources(fetchImpl, new Set(official.map((s) => s.repo)));
    const out = { sources: [...official, ...community], fetchedAt: Date.now(), details: (cached && cached.details) || {} };
    writeCache(out);
    return out;
  } catch (err) {
    if (cached) return { ...cached, stale: true, error: err.message };
    throw err;
  }
}

/** Front matter of a SKILL.md: name, description (flat keys only). */
function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || '').replace(/^\uFEFF/, ''));
  if (!m) return null;
  const out = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      out[key] = kv[2].replace(/^["']|["']$/g, '').trim();
    } else if (key && /^\s+\S/.test(line) && (out[key] === '' || out[key] === '>' || out[key] === '|' || out[key] === '>-' || out[key].length)) {
      // folded / indented continuation of the previous value
      out[key] = `${/^[>|]-?$/.test(out[key]) ? '' : `${out[key]} `}${line.trim()}`.trim();
    }
  }
  return out;
}

/** The first meaningful line of a LICENSE, shortened to what a person can read. */
function licenseLine(text) {
  const t = String(text || '');
  if (/All rights reserved/i.test(t) && !/Apache|MIT|BSD/i.test(t.slice(0, 400))) return '版权所有（非开源，仅供个人使用）';
  if (/Apache License/i.test(t)) return 'Apache-2.0';
  if (/MIT License|Permission is hereby granted, free of charge/i.test(t)) return 'MIT';
  if (/Creative Commons/i.test(t)) return 'CC';
  return '';
}

/**
 * Names, descriptions and (for official skills) licences of one source's
 * skills, read from raw files. Cached with the catalog.
 */
async function details(repoName, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const data = readCache();
  const src = data && data.sources.find((s) => s.repo === repoName);
  if (!src) throw new Error('目录里没有这个来源，请先刷新');
  const known = (data.details && data.details[repoName]) || null;
  if (known && !opts.refresh) return known;
  const raw = (p) => `https://raw.githubusercontent.com/${src.repo}/${encodeURIComponent(src.branch)}/${p.split('/').map(encodeURIComponent).join('/')}`;
  const out = {};
  const queue = src.skills.slice(0, 120);
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const md = await getText(fetchImpl, raw(`${s.dir ? `${s.dir}/` : ''}SKILL.md`)).catch(() => null);
      const fm = frontMatter(md) || {};
      let license = '';
      if (src.official) license = licenseLine(await getText(fetchImpl, raw(`${s.dir}/LICENSE.txt`), 2000).catch(() => '')) || '';
      out[s.dir] = { name: String(fm.name || s.name).slice(0, 64), description: String(fm.description || '').slice(0, 400), license };
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  data.details = { ...(data.details || {}), [repoName]: out };
  writeCache(data);
  return out;
}

/**
 * Free-text search across the two skill topics, for the search box in the
 * discover panel. Unlike catalog(), this is not cached on disk: the reader
 * asked for these words now. Tree lookups are capped so one search stays
 * within a handful of API calls.
 */
async function search(query, opts = {}) {
  const q = String(query || '').trim().slice(0, 80);
  if (!q) return { sources: [], fetchedAt: Date.now(), query: '' };
  const fetchImpl = opts.fetch || globalThis.fetch;
  const byName = new Map();
  for (const topic of COMMUNITY_TOPICS) {
    const url = `/search/repositories?q=${encodeURIComponent(`${q} topic:${topic}`)}&sort=stars&order=desc&per_page=20`;
    const page = await getJson(fetchImpl, url);
    for (const r of (page && page.items) || []) byName.set(r.full_name, r);
  }
  const repos = [...byName.values()]
    .filter((r) => !excluded(r))
    .sort((a, b) => b.stargazers_count - a.stargazers_count)
    .slice(0, 10);
  const out = [];
  for (const r of repos) {
    const tree = await getJson(fetchImpl, `/repos/${r.full_name}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`);
    const dirs = skillDirsInTree(tree && tree.tree);
    if (dirs.length) out.push(source(r, dirs, {}));
  }
  return { sources: out, fetchedAt: Date.now(), query: q };
}

/** "https://github.com/o/r/tree/<ref>/<dir>" or "o/r" or "github:o/r#ref:dir" → { repo, ref, dir }. */
function parseSkillSpec(spec) {
  const s = String(spec || '').trim();
  let m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*?))?)?\/?$/.exec(s);
  if (m) {
    const dir = (m[3] || '').replace(/\/SKILL\.md$/, '');
    return { repo: m[1], ref: m[2] || '', dir: dir.split('/').filter(Boolean).map(decodeURIComponent).join('/') };
  }
  m = /^(?:github:)?([\w.-]+\/[\w.-]+?)(?:#([^:]+))?(?::(.+))?$/.exec(s);
  if (m) return { repo: m[1], ref: m[2] || '', dir: (m[3] || '').replace(/^\/|\/$/g, '') };
  throw new Error('请填 GitHub 上技能文件夹的链接，例如 https://github.com/anthropics/skills/tree/main/skills/frontend-design');
}

/**
 * Download one skill folder from GitHub into a temporary folder under
 * CODEX_HOME. Returns { dir, meta, files, scripts, commit, url, cleanup }.
 * Nothing in it is run.
 */
async function fetchSkill(spec, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const { repo, ref, dir } = typeof spec === 'string' ? parseSkillSpec(spec) : spec;
  if (dir.split('/').some((p) => p === '..' || p === '.')) throw new Error('技能路径不合法');
  // codeload is as hard to reach as the API from mainland China; the same
  // archive is served by the public mirrors the catalog already uses.
  const codeload = `https://codeload.github.com/${repo}/tar.gz/${encodeURIComponent(ref || 'HEAD')}`;
  const archives = [codeload, `https://gh-proxy.com/${codeload}`, `https://codeload.gitmirror.com/${repo}/tar.gz/${encodeURIComponent(ref || 'HEAD')}`];
  let buf = null;
  let lastError = null;
  for (const url of archives) {
    try { buf = await download(url, fetchImpl); break; } catch (err) { lastError = err; }
  }
  if (!buf) throw lastError || new Error('下载失败，请检查网络后重试');
  const prefix = dir ? `${dir}/` : '';
  // Archive paths are "<repo>-<sha>/<dir>/…": keep only the skill's own folder.
  const { files, comment } = untar(buf, (rel) => rel.split('/').slice(1).join('/').startsWith(prefix) || (!dir && rel.split('/').length > 1));
  const picked = new Map();
  for (const [rel, data] of files) {
    const inner = rel.split('/').slice(1).join('/');
    if (!inner.startsWith(prefix)) continue;
    const own = inner.slice(prefix.length);
    if (!own || own.split('/').some((p) => p === '.git' || p === 'node_modules')) continue;
    picked.set(own, data);
  }
  if (!picked.has('SKILL.md')) {
    const found = [...picked.keys()].filter((k) => /(^|\/)SKILL\.md$/.test(k));
    if (found.length > 1) throw new Error(`这个链接里有 ${found.length} 个技能，请打开其中一个技能的文件夹再复制链接`);
    throw new Error('这个链接里没有找到 SKILL.md');
  }
  const meta = frontMatter(picked.get('SKILL.md').toString('utf-8'));
  if (!meta || !meta.name || !meta.description) throw new Error('SKILL.md 缺少 name 或 description 信息');
  let total = 0;
  for (const b of picked.values()) total += b.length;
  if (total > SKILL_MAX_BYTES && !opts.allowOversize) {
    const err = new Error('技能文件太大（超过 30 MB）');
    err.code = 'SKILL_TOO_LARGE';
    err.sizeBytes = total;
    throw err;
  }

  fs.mkdirSync(CODEX_HOME, { recursive: true });
  const work = fs.mkdtempSync(path.join(CODEX_HOME, '.skill-import-'));
  const root = path.join(work, meta.name.replace(/[^\w一-龥.-]+/g, '-').slice(0, 64) || 'skill');
  for (const [rel, data] of picked) {
    const out = path.join(root, rel);
    if (path.relative(root, out).startsWith('..')) continue;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data, { mode: data.executable ? 0o755 : 0o644 });
  }
  const commit = /^[0-9a-f]{40}$/.test(comment) ? comment : '';
  const url = `https://github.com/${repo}${dir ? `/tree/${ref || 'HEAD'}/${dir}` : ''}`;
  const license = licenseLine(picked.has('LICENSE.txt') ? picked.get('LICENSE.txt').toString('utf-8') : picked.has('LICENSE') ? picked.get('LICENSE').toString('utf-8') : '');
  const record = { repo, dir, ref: ref || '', commit, url, license, installedAt: new Date().toISOString(), sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  fs.writeFileSync(path.join(root, SOURCE_FILE), JSON.stringify(record, null, 2));
  return {
    dir: root,
    meta,
    files: picked.size,
    scripts: [...picked.keys()].filter((k) => /\.(sh|py|js|mjs|cjs|ts|ps1|rb|pl)$/i.test(k) || picked.get(k).executable).slice(0, 12),
    repo,
    url,
    license,
    commit,
    cleanup: () => fs.rmSync(work, { recursive: true, force: true })
  };
}

/** Where an installed skill came from, if CoCode installed it from GitHub. */
function sourceOf(skillPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(skillPath), SOURCE_FILE), 'utf-8'));
  } catch (_) {
    return null;
  }
}

module.exports = { catalog, details, search, fetchSkill, sourceOf, parseSkillSpec, frontMatter, licenseLine, skillDirsInTree, excluded, CACHE, SKILL_MAX_BYTES };

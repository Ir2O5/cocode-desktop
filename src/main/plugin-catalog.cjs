'use strict';

/*
 * Settings › 插件 › 发现: DeepSeek Harness plugins people can install with one
 * click (which then goes through the same installer and confirmation dialog as
 * `dsh plugin add`). Nothing is bundled with CoCode.
 *
 * Source: GitHub repository search on topic:dsh-plugin, including capability
 * plugins. A package manifest identifies a DSH plugin, not runtime compatibility.
 * Full capability scanning happens during installation. Cached for 6 hours in
 * <CONFIG_DIR>/plugin-catalog.json; GitHub allows ~10 unauthenticated searches a
 * minute, so a refresh makes a handful at most.
 *
 * Left out: model relays ("free models", key sharing), jailbreak prompts,
 * desktop clients and stores that only carry the topic.
 */

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('./paths.cjs');

const CACHE = path.join(CONFIG_DIR, 'plugin-catalog.json');
const TTL = 6 * 3600 * 1000;
const VERSION = 2;
const SEARCH_GROUPS = [
  ['pet', 'theme', 'skin', 'wallpaper'],
  ['mascot', '桌宠', '主题', '皮肤'],
  ['memory', 'persona', '记忆', '人设'],
  ['qq', 'im', 'telegram', 'feishu', '机器人'],
  ['tools', 'workflow', 'fish', 'agent', '工具', '养鱼'],
  [] // Tagged plugins without a recognised keyword still get a manifest check.
];

const CATEGORY = [
  ['memory', /\b(memory|memories|persona|soul)\b|记忆|人设|人格/i],
  ['social', /\b(im|qq|qqbot|telegram|discord|wechat|feishu|slack|whatsapp)\b|飞书|微信|钉钉|社交接入|聊天机器人/i],
  ['assistant', /\b(fish|companion|autonomous|automation|scheduler)\b|养鱼|自主助手|自动化|定时任务/i],
  ['pet', /\b(pet|pets|mascot|companion|desktop-pet)\b|桌宠|宠物|看板娘|吉祥物/i],
  ['wallpaper', /\bwallpaper\b|壁纸/i],
  ['theme', /\b(theme|themes|skin|skins|ui-skin|appearance)\b|主题|皮肤|配色|换肤/i],
  ['tools', /\b(tools?|workflow|productivity|git|search|browser)\b|工具|效率|工作流|检索/i]
];

// Not plugins CoCode should offer, whatever their stars.
const EXCLUDE = [
  /jailbreak|破甲|越狱/i,
  /free[- ]?model|免费.{0,6}模型|无需.{0,4}(登录|api ?key)|no api ?key|(?:model|api|llm)[- ]?relay|(?:模型|api|llm).{0,8}中转|中转.{0,8}(?:模型|api|llm)/i,
  /\b(market|marketplace)\b|plugin[- ]store|商城|市场|创意工坊|插件聚合/i,
  /^awesome-|精选目录|curated list/i
];
const EXCLUDE_TOPICS = new Set(['desktop-app', 'desktop-apps', 'electron-app', 'windows-desktop', 'gui', 'dsh-plugin-market']);

function categoryOf(repo) {
  const text = [repo.name, repo.description || '', ...(repo.topics || [])].join(' ');
  for (const [k, re] of CATEGORY) if (re.test(text)) return k;
  return null;
}

function excluded(repo) {
  const text = [repo.name, repo.description || '', ...(repo.topics || [])].join(' ');
  if (EXCLUDE.some((re) => re.test(text))) return true;
  if ((repo.topics || []).some((t) => EXCLUDE_TOPICS.has(t))) return true;
  if (/(^|-)desktop$|-client$|harness-desktop/i.test(repo.name)) return true;
  return repo.fork || repo.archived;
}

/** Entry points only; a manifest cannot prove that a plugin will run. */
function compatibility(pkg) {
  if (!pkg) return { kind: 'unknown', parts: [] };
  const parts = [];
  const exp = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {};
  if (exp['./client'] || (pkg.dsh && pkg.dsh.client)) parts.push('ui');
  if (pkg.main || exp['.']) parts.push('backend');
  if (!pkg.dsh) return { kind: 'not-dsh', parts };
  return { kind: 'dsh', parts };
}

async function getJson(fetchImpl, url, accept) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(20000), headers: { accept: accept || 'application/vnd.github+json', 'user-agent': 'CoCode-plugin-catalog' } });
  if (res.status === 403 || res.status === 429) throw Object.assign(new Error('GitHub 暂时限制了访问次数，请过几分钟再刷新'), { code: 'RATE' });
  // A rejected search is a bug here, not "no results": say so.
  if (res.status === 422) throw new Error(`GitHub 拒绝了搜索请求（${(await res.json().catch(() => ({}))).message || 422}）`);
  if (!res.ok) return null;
  return res.json();
}

/**
 * The plugin's package.json: at the repo root, or — when the root is a
 * workspace without a `dsh` field — in a folder named like the repo or listed
 * in the root's workspaces (monorepo layout).
 */
async function packageOf(fetchImpl, repo) {
  const base = `https://raw.githubusercontent.com/${repo.full_name}/${encodeURIComponent(repo.default_branch || 'main')}`;
  const read = async (sub) => {
    try {
      return await getJson(fetchImpl, `${base}/${sub ? `${sub}/` : ''}package.json`, 'application/json');
    } catch (err) {
      if (err.code === 'RATE') throw err;
      return null;
    }
  };
  const root = await read('');
  if (root && root.dsh) return { pkg: root, subdir: '' };
  const workspaces = Array.isArray(root && root.workspaces) ? root.workspaces : [];
  const subs = [repo.name, ...workspaces.filter((w) => /^[\w.-]+$/.test(w))].slice(0, 4);
  for (const sub of subs) {
    const pkg = await read(sub);
    if (pkg && pkg.dsh) return { pkg, subdir: sub };
  }
  return { pkg: root, subdir: '' };
}

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE, 'utf-8'));
  } catch (_) {
    return null;
  }
}

/**
 * @param {{ refresh?: boolean, fetch?: typeof fetch }} [opts]
 * @returns {Promise<{ items: object[], fetchedAt: number, stale?: boolean, error?: string }>}
 */
async function catalog(opts = {}) {
  const cached = readCache();
  if (cached && cached.version === VERSION && !opts.refresh && Date.now() - cached.fetchedAt < TTL) return cached;
  const fetchImpl = opts.fetch || globalThis.fetch;
  try {
    // Bounded searches, with at most five OR operators in each query.
    const byName = new Map();
    for (const group of SEARCH_GROUPS) {
      const q = encodeURIComponent(`topic:dsh-plugin${group.length ? ` (${group.join(' OR ')})` : ''}`);
      const page = await getJson(fetchImpl, `https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=100`);
      if (!page || !Array.isArray(page.items)) throw new Error('GitHub 搜索暂时不可用，请稍后刷新');
      for (const r of page.items) byName.set(r.full_name, r);
    }
    // A popular visual category must not crowd every capability plugin out.
    const counts = new Map();
    const namedPlugin = (r) => /(?:^|[-_])dsh(?:[-_]|$)|deepseek-harness/i.test(r.name) ? 1 : 0;
    const repos = [...byName.values()].filter((r) => !excluded(r)).sort((a, b) => namedPlugin(b) - namedPlugin(a) || b.stargazers_count - a.stargazers_count).filter((r) => {
      const category = categoryOf(r) || 'other';
      const count = counts.get(category) || 0;
      counts.set(category, count + 1);
      return count < 12;
    });
    const items = [];
    const inspect = async (r) => {
      const { pkg, subdir } = await packageOf(fetchImpl, r);
      const compat = compatibility(pkg);
      // A gallery site, an app, a list: has a package.json, but not a DSH plugin.
      if (compat.kind !== 'dsh') return null;
      return {
        id: r.full_name,
        name: (pkg && pkg.name) || r.name,
        repo: r.full_name,
        url: subdir ? `${r.html_url}/tree/${r.default_branch}/${subdir}` : r.html_url,
        spec: subdir ? `${r.html_url}/tree/${r.default_branch}/${subdir}` : `github:${r.full_name}`,
        author: r.owner && r.owner.login,
        stars: r.stargazers_count,
        license: r.license && r.license.spdx_id && r.license.spdx_id !== 'NOASSERTION' ? r.license.spdx_id : '',
        description: String((pkg && pkg.description) || r.description || '').slice(0, 220),
        updatedAt: r.pushed_at,
        category: categoryOf({ ...r, name: `${r.name} ${pkg.name || ''}`, description: `${r.description || ''} ${pkg.description || ''}` }) || 'other',
        compat
      };
    };
    // Four manifest lookups at a time; discovery must not serialise dozens of
    // network round trips, or spend a category's slots on non-plugin projects.
    for (let i = 0; i < repos.length; i += 4) {
      const batch = await Promise.all(repos.slice(i, i + 4).map(inspect));
      items.push(...batch.filter(Boolean));
    }
    counts.clear();
    const selected = items.sort((a, b) => b.stars - a.stars).filter((p) => {
      const count = counts.get(p.category) || 0;
      counts.set(p.category, count + 1);
      return count < 8;
    });
    const out = { version: VERSION, items: selected, fetchedAt: Date.now() };
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CACHE, JSON.stringify(out));
    return out;
  } catch (err) {
    if (cached) return { ...cached, stale: true, error: err.message };
    throw err;
  }
}

module.exports = { catalog, categoryOf, excluded, compatibility, CACHE };

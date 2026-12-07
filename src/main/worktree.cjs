'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { CONFIG_DIR, ensureDir } = require('./paths.cjs');

/*
 * Independent copies (git worktrees) for a conversation.
 *
 * A conversation can run in its own checkout of the project: a separate folder
 * on a new branch `cocode/…`, sharing the repository. The agent edits there, the
 * user's own working copy is untouched, several conversations can work on one
 * project at once, and the result is merged back or thrown away as a whole.
 *
 * Only for folders inside a git repository; everything else never sees it.
 * Copies live in ~/.codex-agent/worktrees/, their bookkeeping in worktrees.json.
 */

const home = () => process.env.CODEX_AGENT_HOME || CONFIG_DIR;
const rootDir = () => path.join(home(), 'worktrees');
const storeFile = () => path.join(home(), 'worktrees.json');
// Local files a fresh checkout lacks and a project usually cannot run without.
const LOCAL_FILES = ['.env', '.env.local', '.env.development.local'];

function git(args, cwd, timeout = 60000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || (err && err.message) || '').trim() });
    });
  });
}

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(storeFile(), 'utf-8'));
    return data && typeof data === 'object' ? data : {};
  } catch (_) {
    return {};
  }
}

function save(data) {
  ensureDir(home());
  const tmp = `${storeFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, storeFile());
}

// git reports real paths (/private/var/…); the app may hold a symlinked one.
const norm = (p) => {
  const abs = path.resolve(String(p || ''));
  try {
    return fs.realpathSync.native(abs);
  } catch (_) {
    return abs;
  }
};

/** The copy a folder belongs to (the folder itself or one inside it), or null. */
function owning(dir) {
  const d = norm(dir);
  for (const [wt, e] of Object.entries(load())) {
    if (d === wt || d.startsWith(wt + path.sep)) return { path: wt, ...e };
  }
  return null;
}

/**
 * What the toolbar needs about a folder.
 * @returns {{ git: boolean, worktree: object|null }}
 */
async function info(dir) {
  if (!dir || !fs.existsSync(dir)) return { git: false, worktree: null };
  const wt = owning(dir);
  if (wt) return { git: true, worktree: wt };
  const top = await git(['rev-parse', '--show-toplevel'], dir, 10000);
  return { git: top.ok && Boolean(top.out), worktree: null };
}

/**
 * Make a copy for a new conversation started in `dir`.
 * @returns {Promise<{ path: string, cwd: string, branch: string }>}  `cwd` is
 *          `dir`'s place inside the copy (a project can be a subfolder of its repo).
 */
async function create(dir) {
  const top = await git(['rev-parse', '--show-toplevel'], dir, 10000);
  if (!top.ok || !top.out) throw new Error('这个文件夹不是 git 仓库，无法创建独立副本');
  const repo = norm(top.out);
  const head = await git(['rev-parse', 'HEAD'], repo, 10000);
  if (!head.ok) throw new Error('仓库还没有任何提交，先提交一次再创建独立副本');
  const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const branch = `cocode/${id}`;
  ensureDir(rootDir());
  const target = path.join(norm(rootDir()), `${path.basename(repo).replace(/[^\w.-]+/g, '_').slice(0, 40)}-${id}`);
  const add = await git(['worktree', 'add', '-b', branch, target, 'HEAD'], repo, 120000);
  if (!add.ok) throw new Error(`没能创建独立副本：${add.err.split('\n').pop()}`);
  const wt = norm(target);
  for (const name of LOCAL_FILES) {
    const from = path.join(repo, name);
    try {
      if (fs.statSync(from).isFile() && !fs.existsSync(path.join(wt, name))) fs.copyFileSync(from, path.join(wt, name));
    } catch (_) {}
  }
  const data = load();
  data[wt] = { repo, branch, base: head.out, createdAt: Date.now(), threadId: null };
  save(data);
  const rel = path.relative(repo, norm(dir));
  const cwd = rel && !rel.startsWith('..') ? path.join(wt, rel) : wt;
  // git does not track empty folders: the project folder may not exist in the copy yet.
  ensureDir(cwd);
  return { path: wt, cwd, branch };
}

function attach(wtPath, threadId) {
  const data = load();
  const e = data[norm(wtPath)];
  if (!e) return false;
  e.threadId = String(threadId || '');
  save(data);
  return true;
}

/** Copies made from a repository, for listing their conversations with the project. */
function listFor(dir) {
  const d = norm(dir);
  return Object.entries(load())
    .filter(([, e]) => d === e.repo || d.startsWith(e.repo + path.sep))
    .map(([wt, e]) => {
      const rel = path.relative(e.repo, d);
      return { path: wt, cwd: rel ? path.join(wt, rel) : wt, threadId: e.threadId, branch: e.branch };
    });
}

/** Changes in the copy relative to where it started: files, lines, commits. */
async function status(wtPath) {
  const e = load()[norm(wtPath)];
  if (!e) throw new Error('找不到这个独立副本');
  if (!fs.existsSync(wtPath)) return { ...e, path: wtPath, missing: true, files: 0, add: 0, del: 0, commits: 0 };
  const [porcelain, stat, ahead] = await Promise.all([
    git(['status', '--porcelain'], wtPath),
    git(['diff', '--shortstat', e.base], wtPath),
    git(['rev-list', '--count', `${e.base}..HEAD`], wtPath)
  ]);
  const untracked = porcelain.out ? porcelain.out.split('\n').filter((l) => l.startsWith('??')).length : 0;
  const n = (re) => Number((stat.out.match(re) || [0, 0])[1]);
  return {
    ...e,
    path: wtPath,
    files: n(/(\d+) files? changed/) + untracked,
    add: n(/(\d+) insertions?/),
    del: n(/(\d+) deletions?/),
    commits: Number(ahead.out) || 0,
    dirty: Boolean(porcelain.out)
  };
}

/**
 * Bring the copy's work into the project: commit what is uncommitted in the
 * copy, then merge its branch into whatever the project has checked out. A
 * conflict leaves the project exactly as it was.
 */
async function merge(wtPath) {
  const wt = norm(wtPath);
  const e = load()[wt];
  if (!e) throw new Error('找不到这个独立副本');
  const dirty = await git(['status', '--porcelain'], wt);
  if (dirty.out) {
    await git(['add', '-A'], wt);
    const c = await git(['-c', 'user.name=CoCode', '-c', 'user.email=cocode@localhost', 'commit', '--no-verify', '-m', 'CoCode：独立副本中的改动'], wt);
    if (!c.ok) throw new Error(`没能保存副本里的改动：${c.err.split('\n').pop()}`);
  }
  const ahead = await git(['rev-list', '--count', `${e.base}..HEAD`], wt);
  if (!Number(ahead.out)) return { merged: false, nothing: true };
  const into = await git(['rev-parse', '--abbrev-ref', 'HEAD'], e.repo);
  const m = await git(['-c', 'user.name=CoCode', '-c', 'user.email=cocode@localhost', 'merge', '--no-ff', '--no-edit', e.branch], e.repo, 120000);
  if (!m.ok) {
    const conflict = /CONFLICT|Automatic merge failed/i.test(`${m.out}\n${m.err}`);
    if (conflict) await git(['merge', '--abort'], e.repo);
    if (conflict) throw new Error('副本里的改动和项目里的改动冲突，已撤销本次合并，项目保持原样。可以让智能体在副本里先同步项目的最新代码再合并。');
    if (/local changes|untracked working tree files/i.test(m.err)) throw new Error('项目里有未提交的改动会被覆盖，请先提交或暂存这些改动，再合并。');
    throw new Error(`合并失败：${m.err.split('\n').pop()}`);
  }
  // Later merges count from here.
  const data = load();
  const head = await git(['rev-parse', 'HEAD'], wt);
  if (data[wt] && head.ok) {
    data[wt].base = head.out;
    save(data);
  }
  return { merged: true, into: into.out };
}

/** Throw the copy away: its folder and its branch. The project is not touched. */
async function discard(wtPath) {
  const wt = norm(wtPath);
  const data = load();
  const e = data[wt];
  if (!e) throw new Error('找不到这个独立副本');
  const rm = await git(['worktree', 'remove', '--force', wt], e.repo, 120000);
  if (!rm.ok && fs.existsSync(wt)) {
    fs.rmSync(wt, { recursive: true, force: true });
    await git(['worktree', 'prune'], e.repo);
  }
  await git(['branch', '-D', e.branch], e.repo);
  delete data[wt];
  save(data);
  return true;
}

module.exports = { info, create, attach, listFor, status, merge, discard, owning };

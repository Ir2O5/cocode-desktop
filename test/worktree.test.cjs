'use strict';

/*
 * Independent copies (git worktrees) behind the topbar branch icon.
 * Runs real git in a throwaway repository; skipped where git is missing.
 *
 * Run: node test/worktree.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');
let hasGit = true;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch (_) {
  hasGit = false;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-wt-'));
process.env.CODEX_AGENT_HOME = path.join(TMP, 'home');
const W = require('../src/main/worktree.cjs');
const REPO = path.join(TMP, 'repo');
const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: REPO, stdio: 'pipe' }).toString().trim();

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

(async () => {
  process.stdout.write('\nworktree: git\n');
  if (!hasGit) {
    process.stdout.write('  skip (no git)\n');
  } else {
    fs.mkdirSync(path.join(REPO, 'app'), { recursive: true });
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(REPO, 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(REPO, '.env'), 'KEY=1\n');
    fs.writeFileSync(path.join(REPO, '.gitignore'), '.env\n');
    g('add', 'a.txt', '.gitignore');
    g('commit', '-qm', 'init');
    let copy;

    await test('only git folders get the icon', async () => {
      assert.strictEqual((await W.info(path.join(REPO, 'app'))).git, true);
      assert.strictEqual((await W.info(TMP)).git, false);
    });

    await test('a copy keeps the project subfolder and its local .env', async () => {
      copy = await W.create(path.join(REPO, 'app'));
      assert.ok(/^cocode\//.test(copy.branch));
      assert.ok(copy.cwd.endsWith(`${path.sep}app`) && fs.existsSync(copy.cwd));
      assert.ok(fs.existsSync(path.join(copy.path, '.env')));
      W.attach(copy.path, 'thread-1');
      assert.deepStrictEqual(W.listFor(path.join(REPO, 'app')).map((x) => [x.threadId, x.cwd === copy.cwd]), [['thread-1', true]]);
      assert.ok((await W.info(copy.cwd)).worktree, 'the copy knows it is one');
    });

    await test('changes in the copy do not touch the project until merged', async () => {
      fs.writeFileSync(path.join(copy.path, 'a.txt'), 'a\nb\n');
      fs.writeFileSync(path.join(copy.path, 'new.txt'), 'n\n');
      assert.strictEqual(fs.readFileSync(path.join(REPO, 'a.txt'), 'utf-8'), 'a\n');
      const st = await W.status(copy.path);
      assert.strictEqual(st.files, 2);
      const res = await W.merge(copy.path);
      assert.deepStrictEqual(res, { merged: true, into: 'main' });
      assert.strictEqual(fs.readFileSync(path.join(REPO, 'a.txt'), 'utf-8'), 'a\nb\n');
      assert.ok(fs.existsSync(path.join(REPO, 'new.txt')));
      assert.strictEqual((await W.status(copy.path)).files, 0, 'counted from the merge on');
    });

    await test('a conflict leaves the project exactly as it was', async () => {
      fs.writeFileSync(path.join(copy.path, 'a.txt'), 'X\n');
      fs.writeFileSync(path.join(REPO, 'a.txt'), 'Y\n');
      g('commit', '-qam', 'y');
      await assert.rejects(W.merge(copy.path), /冲突/);
      assert.strictEqual(fs.readFileSync(path.join(REPO, 'a.txt'), 'utf-8'), 'Y\n');
      assert.strictEqual(g('status', '--porcelain'), '');
    });

    await test('discarding removes the folder and branch, not the project', async () => {
      await W.discard(copy.path);
      assert.ok(!fs.existsSync(copy.path));
      assert.strictEqual(g('branch', '--list', copy.branch), '');
      assert.ok(fs.existsSync(path.join(REPO, 'a.txt')));
      assert.deepStrictEqual(W.listFor(REPO), []);
    });
  }

  process.stdout.write('\nworktree: topbar\n');
  const APP = require('./renderer-source.cjs').appSource();
  const FEAT = read('src/renderer/features/worktree.js');

  await test('the branch action lives in the 更多 menu, not the topbar', () => {
    assert.ok(!/id="btn-worktree"/.test(read('src/renderer/index.html')), 'the topbar icon is retired');
    assert.ok(/id="btn-thread-menu"/.test(read('src/renderer/index.html')), 'the menu button is still there');
    assert.ok(/openWorktreeMenu/.test(APP), 'the conversation menu opens it');
    assert.ok(/openWorktreeMenu: openMenu/.test(FEAT), 'the feature exposes its menu');
    assert.ok(/renderWorktree\(\);\n  \}/.test(APP), 'redrawn with the header');
  });

  await test('a new conversation with the icon on starts in a copy and stays under its project', () => {
    assert.ok(/await cwdForNewThread\(cwd\)/.test(APP));
    assert.ok(/attachWorktree\(placed\.copy, threadId\)/.test(APP));
    assert.ok(/S\.worktreeOwner\.get\(cwd\)/.test(APP));
    assert.ok(/for \(const dir of await worktreeFoldersFor\(p\.path\)\)/.test(APP));
  });

  await test('merge waits for a running turn; discard asks first', () => {
    assert.ok(/if \(S\.runningThreads\.has\(S\.activeThreadId\)\)/.test(FEAT));
    assert.ok(/title: tr\('丢弃这个独立副本？'\)[\s\S]{0,400}danger: true/.test(FEAT));
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

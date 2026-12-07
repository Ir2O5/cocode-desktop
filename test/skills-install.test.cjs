'use strict';

/*
 * Skill installation and discovery: front matter as people actually write it,
 * a folder or zip holding several skills, the GitHub install path, and the
 * Gemini engine seeing the same enabled skills as the other engines.
 *
 * Run: node test/skills-install.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-skills-'));
process.env.CODEX_AGENT_HOME = HOME;

// skills.cjs uses electron's shell only to move replaced folders to the trash.
const load = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { shell: { trashItem: async (p) => fs.rmSync(p, { recursive: true, force: true }), openPath: async () => '' }, app: { getPath: () => HOME } };
  return load.call(this, req, ...rest);
};
const { SkillsService, findSkillRoots, readFrontMatter, USER_SKILLS_DIR } = require('../src/main/skills.cjs');
const gemini = require('../src/main/gemini-engine/runtime.cjs');
Module._load = load;

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function tree(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  }
  return root;
}

const skillMd = (name, desc) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`;
const engine = { writeConfig() {}, request: async () => ({}) };

test('front matter: a BOM and a folded description still read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fm-'));
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '\uFEFF---\nname: "pdf-tools"\ndescription: >\n  Read, merge and split\n  PDF files.\n---\nbody\n');
  const fm = readFrontMatter(path.join(dir, 'SKILL.md'));
  assert.strictEqual(fm.name, 'pdf-tools');
  assert.strictEqual(fm.description, 'Read, merge and split PDF files.');
});

test('a folder holding several skills installs all of them, switched on', async () => {
  const pack = tree(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-pack-')), {
    'skills/alpha/SKILL.md': skillMd('alpha', 'first'),
    'skills/beta/SKILL.md': skillMd('beta', 'second'),
    'skills/beta/scripts/run.sh': 'echo hi',
    'README.md': '# pack'
  });
  assert.strictEqual(findSkillRoots(pack).length, 2);
  const svc = new SkillsService({ engine, bundledDir: '', officeRuntimeDir: '' });
  const res = await svc.install(pack);
  assert.strictEqual(res.count, 2);
  assert.ok(fs.existsSync(path.join(USER_SKILLS_DIR, 'alpha', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(USER_SKILLS_DIR, 'beta', 'scripts', 'run.sh')));
  const settings = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf-8'));
  assert.strictEqual(settings.skillOverrides.alpha, true);
  assert.strictEqual(settings.skillOverrides.beta, true);

  // Installing again reports the clash instead of silently replacing.
  const again = await svc.install(pack);
  assert.strictEqual(again.exists, true);
  const replaced = await svc.install(pack, { overwrite: true });
  assert.strictEqual(replaced.replaced, true);
});

test('a single skill folder still installs by its declared name', async () => {
  const one = tree(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-one-')), { 'SKILL.md': skillMd('My Notes', 'notes') });
  const svc = new SkillsService({ engine, bundledDir: '', officeRuntimeDir: '' });
  const res = await svc.install(one);
  assert.strictEqual(res.name, 'My-Notes');
  assert.ok(fs.existsSync(path.join(USER_SKILLS_DIR, 'My-Notes', 'SKILL.md')));
});

test('a folder with no SKILL.md anywhere is refused', async () => {
  const empty = tree(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-empty-')), { 'a/readme.txt': '' });
  const svc = new SkillsService({ engine, bundledDir: '', officeRuntimeDir: '' });
  await assert.rejects(svc.install(empty), /SKILL\.md/);
});

test('Gemini gets enabled skills linked into its private home, denied ones removed', () => {
  const root = tree(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-roots-')), {
    'one/SKILL.md': skillMd('one', 'x'),
    'two/SKILL.md': skillMd('two', 'y')
  });
  let linked = gemini.syncSkills({ sources: [root], deny: [] });
  assert.deepStrictEqual(linked, ['one', 'two']);
  assert.ok(fs.lstatSync(path.join(gemini.SKILLS_DIR, 'one')).isSymbolicLink());
  // A folder the user put there by hand is never touched.
  fs.mkdirSync(path.join(gemini.SKILLS_DIR, 'mine'), { recursive: true });
  linked = gemini.syncSkills({ sources: [root], deny: ['two'] });
  assert.deepStrictEqual(linked, ['one']);
  assert.ok(!fs.existsSync(path.join(gemini.SKILLS_DIR, 'two')));
  assert.ok(fs.existsSync(path.join(gemini.SKILLS_DIR, 'mine')));
  gemini.syncSkills({ sources: [], deny: [] });
  assert.ok(!fs.existsSync(path.join(gemini.SKILLS_DIR, 'one')));
});

test('an oversized skill asks first and installs when allowed', async () => {
  const { fetchSkill, SKILL_MAX_BYTES } = require('../src/main/skill-catalog.cjs');
  const { execFileSync } = require('child_process');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-big-'));
  const skill = path.join(src, 'repo-sha', 'skills', 'big');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), skillMd('big', 'large payload'));
  fs.writeFileSync(path.join(skill, 'payload.bin'), Buffer.alloc(SKILL_MAX_BYTES + 1024));
  const tgz = path.join(src, 'repo.tgz');
  execFileSync('tar', ['-czf', tgz, '-C', src, 'repo-sha']);
  const buf = fs.readFileSync(tgz);
  const spec = { repo: 'o/r', ref: 'main', dir: 'skills/big' };
  const fakeFetch = async () => new Response(buf, { status: 200 });

  await assert.rejects(fetchSkill(spec, { fetch: fakeFetch }),
    (err) => err.code === 'SKILL_TOO_LARGE' && err.sizeBytes > SKILL_MAX_BYTES);
  const got = await fetchSkill(spec, { fetch: fakeFetch, allowOversize: true });
  assert.ok(fs.existsSync(path.join(got.dir, 'SKILL.md')));
  assert.strictEqual(fs.statSync(path.join(got.dir, 'payload.bin')).size, SKILL_MAX_BYTES + 1024);
  got.cleanup();
  fs.rmSync(src, { recursive: true, force: true });
});

test('the GitHub skill catalog is wired to settings', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');
  assert.ok(/skills:install-remote/.test(read('src/main.cjs')) && /installRemote/.test(read('src/preload.cjs')));
  assert.ok(/从 GitHub 链接安装/.test(read('src/renderer/settings.js')));
  assert.ok(/function skillDiscover/.test(read('src/renderer/settings.js')));
  assert.ok(/gemini\.invalidate\(\)/.test(read('src/main.cjs')), 'a skill change reaches the Gemini engine');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${String(err.stack).split('\n').slice(0, 4).join('\n       ')}`);
    }
  }
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

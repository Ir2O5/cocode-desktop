'use strict';

/*
 * Skill discovery.
 *
 * codex scans `CODEX_HOME/skills` and nothing else, so whatever lives there is
 * exactly what the model can see. Two bugs came from getting this wrong:
 *
 *   1. The directory was a symlink to `~/.codex/skills`, so the twelve bundled
 *      skills were invisible no matter what Settings said — the toggle wrote
 *      `enabled = true` for a skill codex had never heard of.
 *   2. The same symlink pulled every personal global skill into each prompt,
 *      which is ~1.5k tokens of unrelated text per turn.
 *
 * Run: node test/skills.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { ensureSkillRoot } = require(path.join(ROOT, 'src/main/skills.cjs'));

const BUNDLED = path.join(ROOT, 'skills');
let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

function tmpdir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cocode-${label}-`));
}

function fakeSkill(dir, name) {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'SKILL.md'), `---\nname: ${name}\n---\n\nbody\n`);
  return root;
}

process.stdout.write('\nskills: bundled discovery\n');

test('a missing directory is created and every bundled skill is linked', () => {
  const root = path.join(tmpdir('fresh'), 'skills');
  const res = ensureSkillRoot(BUNDLED, root);

  assert.ok(fs.existsSync(root), 'directory must exist');
  assert.ok(!fs.lstatSync(root).isSymbolicLink(), 'must be a real directory, not a link');
  assert.ok(res.linked.length >= 10, `expected the bundled set, linked ${res.linked.length}`);

  for (const name of fs.readdirSync(root)) {
    const link = path.join(root, name);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), `${name} should be a link`);
    assert.ok(fs.existsSync(path.join(link, 'SKILL.md')), `${name} link must resolve`);
  }
});

test('running twice changes nothing', () => {
  const root = path.join(tmpdir('idempotent'), 'skills');
  ensureSkillRoot(BUNDLED, root);
  const before = fs.readdirSync(root).sort();
  const res = ensureSkillRoot(BUNDLED, root);
  assert.deepStrictEqual(fs.readdirSync(root).sort(), before);
  assert.strictEqual(res.linked.length, 0, 'second run must not re-link');
});

test('a user-installed skill with a bundled name wins', () => {
  const root = path.join(tmpdir('shadow'), 'skills');
  fs.mkdirSync(root, { recursive: true });
  const mine = fakeSkill(path.join(root, '..'), 'mine');
  fs.symlinkSync(mine, path.join(root, 'office-pdf'));

  ensureSkillRoot(BUNDLED, root);

  const resolved = fs.realpathSync(path.join(root, 'office-pdf'));
  assert.strictEqual(resolved, fs.realpathSync(mine), 'the user copy must survive');
});

process.stdout.write('\nskills: migration from the old layout\n');

test('a symlinked root is replaced by a real directory', () => {
  const base = tmpdir('migrate');
  const legacy = path.join(base, 'legacy');
  fs.mkdirSync(legacy, { recursive: true });
  fakeSkill(legacy, 'user-skill-a');
  fakeSkill(legacy, 'user-skill-b');

  const root = path.join(base, 'skills');
  fs.symlinkSync(legacy, root);

  const res = ensureSkillRoot(BUNDLED, root);

  assert.ok(!fs.lstatSync(root).isSymbolicLink(), 'root must stop being a link');
  assert.deepStrictEqual(res.adopted.sort(), ['user-skill-a', 'user-skill-b']);
  for (const name of ['user-skill-a', 'user-skill-b']) {
    assert.ok(fs.existsSync(path.join(root, name, 'SKILL.md')), `${name} must survive the migration`);
  }
});

test('migration keeps user skills alongside the bundled set', () => {
  const base = tmpdir('migrate2');
  const legacy = path.join(base, 'legacy');
  fs.mkdirSync(legacy, { recursive: true });
  fakeSkill(legacy, 'keep-me');

  const root = path.join(base, 'skills');
  fs.symlinkSync(legacy, root);
  ensureSkillRoot(BUNDLED, root);

  const names = fs.readdirSync(root);
  assert.ok(names.includes('keep-me'), 'user skill kept');
  assert.ok(names.includes('office-pdf'), 'bundled skill added');
  assert.ok(names.length >= 13, `expected both sets, got ${names.length}`);
});

test('no bundled directory is not fatal', () => {
  const root = path.join(tmpdir('nobundle'), 'skills');
  const res = ensureSkillRoot(null, root);
  assert.ok(fs.existsSync(root));
  assert.deepStrictEqual(res.linked, []);
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

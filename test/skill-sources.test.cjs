'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { skillBallRoot, skillWritableRoots, extraSkillRoots, skillInventorySignature } = require('../src/main/skill-sources.cjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-skill-sources-'));
const userRoot = path.join(home, 'user');
const activeRoot = path.join(home, 'active');
const bundle = path.join(home, 'bundled');
const options = { userRoot, activeRoot };
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok ${name}`); }
  catch (error) { failed++; console.error(`  FAIL ${name}\n${error.stack}`); }
}
function skill(root, name, body = 'body') {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\n${body}\n`);
  return dir;
}

try {
  skill(bundle, 'bundled-a');
  skill(activeRoot, 'active-a');
  test('unrelated global skills are not imported by default', () => {
    assert.strictEqual(skillBallRoot({}, options), '');
    assert.deepStrictEqual(extraSkillRoots(bundle, {}, options), [bundle]);
  });
  test('installing the coordinator bridges the actual activation directory', () => {
    skill(userRoot, 'auto-skill-activator');
    assert.strictEqual(skillBallRoot({}, options), activeRoot);
    assert.deepStrictEqual(extraSkillRoots(bundle, {}, options), [bundle, activeRoot]);
  });
  test('disabling the coordinator removes the implicit bridge', () => {
    const settings = { skillOverrides: { 'auto-skill-activator': false } };
    assert.strictEqual(skillBallRoot(settings, options), '');
    assert.deepStrictEqual(extraSkillRoots(bundle, settings, options), [bundle]);
  });
  test('the activation root is writable only while the coordinator is on', () => {
    assert.deepStrictEqual(skillWritableRoots({}, options), [activeRoot, fs.realpathSync(activeRoot)].filter((v, i, a) => a.indexOf(v) === i));
    assert.deepStrictEqual(skillWritableRoots({ skillOverrides: { 'auto-skill-activator': false } }, options), []);
    assert.deepStrictEqual(skillWritableRoots({}, { userRoot: path.join(home, 'nowhere'), activeRoot }), []);
  });
  test('a coordinator found through a changed skills folder still opens the activation root', () => {
    const other = path.join(home, 'other-agent');
    skill(other, 'auto-skill-activator');
    const opts = { userRoot: path.join(home, 'nowhere'), activeRoot };
    assert.deepStrictEqual(skillWritableRoots({ skillsDir: other }, opts).slice(0, 1), [activeRoot]);
    assert.deepStrictEqual(skillWritableRoots({ skillsDir: path.join(home, 'absent') }, opts), []);
  });
  test('explicit external roots stay available and equivalent roots are deduplicated', () => {
    const alias = path.join(home, 'alias');
    fs.symlinkSync(activeRoot, alias, 'dir');
    assert.deepStrictEqual(extraSkillRoots(bundle, { skillsDir: alias }, options), [bundle, alias]);
    assert.deepStrictEqual(extraSkillRoots(bundle, { skillsDir: activeRoot, skillOverrides: { 'auto-skill-activator': false } }, options), [bundle, activeRoot]);
  });
  test('adding, changing and removing an active skill invalidates discovery', () => {
    const before = skillInventorySignature([activeRoot]);
    const dir = skill(activeRoot, 'new-a');
    const added = skillInventorySignature([activeRoot]);
    assert.notStrictEqual(added, before);
    skill(activeRoot, 'new-a', 'changed body');
    assert.notStrictEqual(skillInventorySignature([activeRoot]), added);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.strictEqual(skillInventorySignature([activeRoot]), before);
  });
  test('symlinks and single-wrapper skill packages participate in invalidation', () => {
    const external = skill(path.join(home, 'external'), 'linked');
    fs.symlinkSync(external, path.join(activeRoot, 'linked'), 'dir');
    skill(path.join(activeRoot, 'wrapper'), 'inside');
    const before = skillInventorySignature([activeRoot]);
    skill(path.join(home, 'external'), 'linked', 'updated linked content');
    const linked = skillInventorySignature([activeRoot]);
    assert.notStrictEqual(linked, before);
    skill(path.join(activeRoot, 'wrapper'), 'inside', 'updated wrapped content');
    assert.notStrictEqual(skillInventorySignature([activeRoot]), linked);
    fs.symlinkSync(path.join(home, 'missing'), path.join(activeRoot, 'broken'), 'dir');
    assert.doesNotThrow(() => skillInventorySignature([activeRoot]));
  });
  test('missing and malformed external directories do not break discovery', () => {
    assert.doesNotThrow(() => extraSkillRoots(bundle, { skillsDir: {} }, options));
    assert.deepStrictEqual(extraSkillRoots(bundle, { skillsDir: path.join(home, 'absent') }, options), [bundle, activeRoot]);
  });
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;

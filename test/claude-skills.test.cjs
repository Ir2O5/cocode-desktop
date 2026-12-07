'use strict';

/*
 * Claude-native skill discovery.
 *
 * The opencode channel used to be pointed only at the app bundle, so user
 * skills in CODEX_HOME/skills and the .system skills (skill-creator) were
 * invisible, and the bundled skills default-off policy made the source list
 * empty. These tests pin the codex-equivalent roots and policy.
 *
 * Run: ELECTRON_RUN_AS_NODE=1 <electron> test/claude-skills.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-claude-skills-'));
process.env.CODEX_AGENT_HOME = profile;
const runtime = require(path.join(ROOT, 'src/main/claude-engine/runtime.cjs'));

const SKILLS = path.join(profile, 'codex_home', 'skills');
const SYSTEM = path.join(SKILLS, '.system');
const CONFIG = path.join(profile, 'config.json');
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

function writeSkill(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} test skill\n---\n\nbody\n`);
}

function settings(overrides, extra) {
  fs.writeFileSync(CONFIG, JSON.stringify({ skillOverrides: overrides || {}, ...(extra || {}) }));
}

const app = { isPackaged: false };

process.stdout.write('\nclaude skills: roots and policy\n');

test('user and .system skills are both passed to opencode', () => {
  writeSkill(path.join(SKILLS, 'user-a'), 'user-a');
  writeSkill(path.join(SYSTEM, 'skill-creator'), 'skill-creator');
  settings({ 'skill-creator': true });
  const config = runtime.skillConfig(app);
  assert.deepStrictEqual(config.sources, [SKILLS, SYSTEM]);
  assert.ok(!config.deny.includes('user-a'), 'user skills are on by default');
  assert.ok(!config.deny.includes('skill-creator'), 'an explicitly enabled .system skill stays on');
});

test('symlinked user skills are discovered', () => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-linked-skill-'));
  writeSkill(path.join(external, 'linked-skill'), 'linked-skill');
  fs.symlinkSync(path.join(external, 'linked-skill'), path.join(SKILLS, 'linked-skill'));
  const config = runtime.skillConfig(app);
  assert.ok(config.sources.includes(SKILLS));
  assert.ok(!config.deny.includes('linked-skill'), 'a symlinked skill must not be denied');
});

test('bundled skills default off and honour skillOverrides', () => {
  writeSkill(path.join(SKILLS, 'office-pdf'), 'office-pdf');
  settings({});
  assert.ok(runtime.skillConfig(app).deny.includes('office-pdf'), 'bundled default is off');
  settings({ 'office-pdf': true });
  assert.ok(!runtime.skillConfig(app).deny.includes('office-pdf'), 'an explicit enable wins');
  settings({ 'user-a': false });
  assert.ok(runtime.skillConfig(app).deny.includes('user-a'), 'an explicit disable wins');
});

test('an external agent folder is added to the sources', () => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-external-skills-'));
  writeSkill(path.join(external, 'external-a'), 'external-a');
  settings({}, { skillsDir: external });
  const config = runtime.skillConfig(app);
  assert.ok(config.sources.includes(external), 'the chosen folder must be a source');
  assert.ok(!config.deny.includes('external-a'), 'external skills are on by default');
  // A name shared with a bundled skill still follows the bundled default.
  writeSkill(path.join(external, 'office-pdf'), 'office-pdf');
  assert.ok(runtime.skillConfig(app).deny.includes('office-pdf'));
});

test('the installed coordinator bridges SkillBall and honours disable switches', () => {
  const activeRoot = path.join(profile, 'skillball');
  writeSkill(path.join(SKILLS, 'auto-skill-activator'), 'auto-skill-activator');
  writeSkill(path.join(activeRoot, 'dynamic-a'), 'dynamic-a');
  writeSkill(path.join(activeRoot, 'office-pdf'), 'office-pdf');
  settings({});
  const first = runtime.skillConfig(app, { activeRoot });
  assert.ok(first.sources.includes(activeRoot));
  assert.ok(first.deny.includes('office-pdf'), 'bridging must not enable bundled skills');
  writeSkill(path.join(activeRoot, 'dynamic-b'), 'dynamic-b');
  assert.notStrictEqual(runtime.skillConfig(app, { activeRoot }).signature, first.signature);
  settings({ 'dynamic-a': false });
  assert.ok(runtime.skillConfig(app, { activeRoot }).deny.includes('dynamic-a'));
  settings({ 'auto-skill-activator': false });
  assert.ok(!runtime.skillConfig(app, { activeRoot }).sources.includes(activeRoot));
});

test('no user skills falls back to the app bundle, still default-off', () => {
  fs.rmSync(SKILLS, { recursive: true, force: true });
  settings({});
  const config = runtime.skillConfig(app);
  assert.deepStrictEqual(config.sources, [], 'all bundled skills off means no skill source at all');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
fs.rmSync(profile, { recursive: true, force: true });
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

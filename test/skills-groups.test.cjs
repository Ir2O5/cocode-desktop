'use strict';

/*
 * Skill grouping on the settings page.
 *
 * Two things went wrong when the bundled skills were linked into CODEX_HOME from
 * a development build instead of from the app bundle:
 *
 *   1. The link resolved to the project folder, so `category()` — which compared
 *      paths — called every built-in skill "user installed" and offered a delete
 *      button for skills the user cannot actually remove.
 *   2. codex reported the same skill twice (once through the link, once through
 *      the project's own skills/ folder) and the page drew two identical rows.
 *
 * These tests pin the name-based classification and the one-row-per-name rule.
 *
 * Run: node test/skills-groups.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// Settings live under CODEX_AGENT_HOME. Isolate the test from this machine's
// saved interface language, otherwise the expected display names depend on who
// runs the suite.
process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-skills-'));
const { SkillsService } = require(path.join(ROOT, 'src/main/skills.cjs'));
const BUNDLED = path.join(ROOT, 'skills');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n         ${err.message}`);
  }
}

/** A service with the constructor's filesystem side effects skipped. */
function service(skills) {
  const svc = Object.create(SkillsService.prototype);
  svc.bundledDir = BUNDLED;
  svc.engine = { request: async () => ({ data: [{ skills }] }) };
  return svc;
}

(async () => {
  await test('a bundled name outside the bundle is still builtin', () => {
    const svc = service([]);
    // office-pdf is not in SYSTEM_SKILL_TEXT, so only the bundled-name check
    // can classify it; a path-only rule used to answer "project".
    const cat = svc.category({ name: 'office-pdf', path: '/tmp/dev/skills/office-pdf', scope: 'repo' });
    assert.strictEqual(cat, 'builtin');
  });

  await test('a skill the user installed stays user', () => {
    const svc = service([]);
    const cat = svc.category({ name: 'my-own-skill', path: '/tmp/anything/my-own-skill', scope: 'user' });
    assert.strictEqual(cat, 'user');
  });

  await test('one row per name even when codex reports two paths', async () => {
    const svc = service([
      { name: 'memory-writer', path: '/Users/someone/proj/skills/memory-writer', scope: 'repo', enabled: true },
      { name: 'memory-writer', path: '/Users/someone/.codex-agent/codex_home/skills/memory-writer', scope: 'user', enabled: true }
    ]);
    const rows = await svc.list([]);
    assert.strictEqual(rows.filter((r) => r.name === 'memory-writer').length, 1);
  });

  await test('the user copy wins when both exist', async () => {
    const svc = service([
      { name: 'my-own-skill', path: '/Users/someone/proj/skills/my-own-skill', scope: 'repo', enabled: true },
      { name: 'my-own-skill', path: '/Users/someone/.codex/skills/my-own-skill', scope: 'user', enabled: true }
    ]);
    const rows = await svc.list([]);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].category, 'user');
    assert.strictEqual(rows[0].removable, true);
  });

  await test('a built-in row is not removable', async () => {
    const svc = service([
      { name: 'office-pdf', path: '/Users/someone/proj/skills/office-pdf', scope: 'repo', enabled: true }
    ]);
    const rows = await svc.list([]);
    assert.strictEqual(rows[0].category, 'builtin');
    assert.strictEqual(rows[0].removable, false);
  });

  await test('duplicate builtins prefer interface metadata regardless of discovery order', async () => {
    const bare = { name: 'decompile-toolkit', path: '/tmp/legacy/decompile-toolkit/SKILL.md', enabled: false };
    const localized = { ...bare, path: '/tmp/bundle/decompile-toolkit/SKILL.md', interface: {
      displayName: '反编译与逆向分析', shortDescription: '检查程序结构', defaultPrompt: '分析文件'
    } };
    for (const records of [[bare, localized], [localized, bare], [bare, { ...localized, path: bare.path }]]) {
      const rows = await service(records).list([]);
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].displayName, localized.interface.displayName);
      assert.strictEqual(rows[0].shortDescription, localized.interface.shortDescription);
      assert.strictEqual(rows[0].defaultPrompt, localized.interface.defaultPrompt);
      assert.strictEqual(rows[0].enabled, false);
      assert.strictEqual(rows[0].category, 'builtin');
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();

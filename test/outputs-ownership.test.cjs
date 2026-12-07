'use strict';

/*
 * A conversation's outputs must be its own.
 *
 * The failure this guards (2026-10-27): two conversations working in the same
 * folder each listed the other's new files ("CoCode宣传片.mp4", "render.py",
 * ...) as their own outputs, because ownership was decided by "the file was
 * born while my turn was running" alone.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-outputs-'));
process.env.CODEX_AGENT_HOME = path.join(tmp, 'config');

const paths = require('../src/main/paths.cjs');
const outputs = require('../src/main/outputs.cjs');
const STORE = path.join(paths.CONFIG_DIR, 'outputs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const write = (rel) => { const p = path.join(ws, rel); fs.writeFileSync(p, rel); return p; };

test('a new file another conversation already owns is not ours', () => {
  const since = Date.now() - 5000;
  const video = write('promo.mp4');
  const mine = write('notes.md');
  outputs.save('threadB', [{ path: video, mtimeMs: fs.statSync(video).mtimeMs, turnId: 'tb1', created: true }]);
  const found = outputs.scan(ws, since, { threadId: 'threadA' }).map((f) => path.basename(f.path)).sort();
  assert.deepStrictEqual(found, ['notes.md']);
  assert.ok(fs.existsSync(mine));
});

test('a file this turn reported touching stays ours even if another chat owns it too', () => {
  const since = Date.now() - 5000;
  const shared = write('shared.py');
  outputs.save('threadB', [{ path: shared, mtimeMs: fs.statSync(shared).mtimeMs, turnId: 'tb1', created: true }]);
  const found = outputs.scan(ws, since, { threadId: 'threadA', include: [shared] }).map((f) => path.basename(f.path));
  assert.ok(found.includes('shared.py'));
});

test('without a thread id the scan behaves as before', () => {
  const since = Date.now() - 5000;
  write('promo.mp4');
  const found = outputs.scan(ws, since, {}).map((f) => path.basename(f.path));
  assert.ok(found.includes('promo.mp4'));
});

test('an old claim does not hide a file rewritten later', () => {
  const p = write('report.html');
  outputs.save('threadB', [{ path: p, mtimeMs: 1000, turnId: 'old', created: true }]);
  const found = outputs.scan(ws, Date.now() - 5000, { threadId: 'threadA' }).map((f) => path.basename(f.path));
  assert.ok(found.includes('report.html'), 'a claim older than this turn is about an earlier version');
});

(async () => {
  let failed = 0;
  assert.ok(STORE.startsWith(tmp), `outputs store must live in the temp dir, got ${STORE}`);
  for (const t of tests) {
    try {
      fs.rmSync(STORE, { recursive: true, force: true });
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.message}`);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

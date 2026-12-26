'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-skill-refresh-'));
process.env.CODEX_AGENT_HOME = home;
const { Engine } = require('../src/main/engine.cjs');
const { QUEUE_DIR } = require('../src/main/render-queue.cjs');
const { BACKGROUND_DIR } = require('../src/main/claude-engine/runtime.cjs');

(async () => {
  let passed = 0;
  const calls = [];
  const engine = Object.create(Engine.prototype);
  engine._skillBallActive = true;
  engine.heal = async () => { calls.push('heal'); };
  engine.syncCatalog = async () => { calls.push('prompts'); };
  engine.client = {
    alive: true,
    request: async (method, params) => { calls.push({ method, params }); return { ok: true }; }
  };
  engine.app = { isPackaged: false };
  const settings = { skillOverrides: { 'auto-skill-activator': false } };
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(settings));
  await engine.request('turn/start', { threadId: 'test' }, 1000);
  assert.deepStrictEqual(calls.map((c) => typeof c === 'string' ? c : c.method),
    ['heal', 'prompts', 'skills/extraRoots/set', 'skills/list', 'turn/start']);
  assert.strictEqual(engine._skillBallActive, false, 'disabled bridge must unregister on the next turn');
  assert.strictEqual(calls[3].params.forceReload, true);
  passed++;
  console.log('  ok discovery refresh precedes the next turn and removes disabled roots');
  calls.length = 0;
  await engine.request('turn/start', { threadId: 'test' }, 1000);
  assert.deepStrictEqual(calls.map((c) => typeof c === 'string' ? c : c.method), ['heal', 'prompts', 'turn/start']);
  passed++;
  console.log('  ok ordinary turns without the coordinator add no discovery round trips');
  calls.length = 0;
  const added = path.join(home, 'codex_home', 'skills', 'hand-made');
  fs.mkdirSync(added, { recursive: true });
  fs.writeFileSync(path.join(added, 'SKILL.md'), '---\nname: hand-made\ndescription: test\n---\nbody\n');
  await engine.request('turn/start', { threadId: 'test' }, 1000);
  assert.deepStrictEqual(calls.map((c) => typeof c === 'string' ? c : c.method),
    ['heal', 'prompts', 'skills/extraRoots/set', 'skills/list', 'turn/start']);
  passed++;
  console.log('  ok a skill folder changed by hand is rediscovered before the next turn');
  calls.length = 0;
  fs.writeFileSync(path.join(added, 'SKILL.md'), '---\nname: hand-made\ndescription: edited\n---\nbody\n');
  await engine.request('turn/start', { threadId: 'test' }, 1000);
  assert.ok(calls.some((c) => c.method === 'skills/list'), 'an edited SKILL.md must be reloaded');
  passed++;
  console.log('  ok an edited SKILL.md is reloaded before the next turn');
  calls.length = 0;
  const policy = { type: 'workspaceWrite', writableRoots: ['/q'] };
  await engine.request('turn/start', { threadId: 'test', sandboxPolicy: policy }, 1000);
  assert.deepStrictEqual(calls.at(-1).params.sandboxPolicy.writableRoots, ['/q', QUEUE_DIR, BACKGROUND_DIR],
    'every default turn can write the render queue and bgjob store, but no skill folder without the coordinator');
  passed++;
  console.log('  ok without the coordinator a turn gains only the app scratch folders');
  const granted = engine._withWritableRoots({ sandboxPolicy: { type: 'workspaceWrite', writableRoots: [BACKGROUND_DIR, '/q'] } });
  assert.deepStrictEqual(granted.sandboxPolicy.writableRoots, [BACKGROUND_DIR, '/q', QUEUE_DIR], 'a root already granted is not repeated');
  assert.strictEqual(engine._withWritableRoots({ sandboxPolicy: { type: 'readOnly' } }).sandboxPolicy.writableRoots, undefined, 'other permission levels are untouched');
  passed++;
  console.log('  ok scratch roots are deduplicated and other permission levels are left alone');
  calls.length = 0;
  await engine.request('turn/interrupt', { threadId: 'test' }, 1000);
  assert.deepStrictEqual(calls.map((c) => c.method), ['turn/interrupt']);
  passed++;
  console.log('  ok interrupts never wait on discovery');
  console.log(`\n${passed} passed, 0 failed`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(home, { recursive: true, force: true }));

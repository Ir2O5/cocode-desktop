'use strict';

// Gemini CLI reads skills and shell policy on startup. Refreshing either
// must not kill a busy process, but only skill refresh may reuse it.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-skills-'));
process.env.CODEX_AGENT_HOME = home;
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');

let passed = 0;
function fakeEntry(key, policy) {
  const entry = { mode: 'default', busy: 0, skillKey: key, shellPolicyKey: policy.key, killed: false, sessions: new Set() };
  entry.conn = { alive: true, kill: () => { entry.killed = true; entry.conn.alive = false; } };
  return entry;
}

(async () => {
  const engine = Object.create(GeminiEngine.prototype);
  engine.conns = new Map();
  engine.starting = new Map();
  engine.sessionConn = new Map();
  engine.state = new Map();
  engine.requests = new Map();
  let allowNetwork = true;
  engine.deps = { settings: () => ({ allowNetwork }) };
  let key = 'a';
  let started = 0;
  let lastPolicy;
  engine._skillKey = () => key;
  engine._startConnection = async (mode, policy) => {
    started++;
    lastPolicy = policy;
    const e = fakeEntry(key, policy);
    engine.conns.set(mode, e);
    return e;
  };

  const first = await engine._connection('default');
  assert.strictEqual(await engine._connection('default'), first);
  assert.strictEqual(started, 1);
  passed++;
  console.log('  ok an unchanged skill inventory keeps the process');

  key = 'b';
  engine.sessionConn.set('t1', first);
  first.busy = 1;
  assert.strictEqual(await engine._connection('default'), first, 'a busy process must not be replaced');
  assert.strictEqual(first.killed, false);
  passed++;
  console.log('  ok a running turn is never cut off by a skill change');

  first.busy = 0;
  const second = await engine._connection('default');
  assert.notStrictEqual(second, first);
  assert.strictEqual(first.killed, true);
  assert.strictEqual(engine.sessionConn.has('t1'), false, 'sessions reload on the new process');
  assert.strictEqual(started, 2);
  passed++;
  console.log('  ok an idle process restarts so a newly mounted skill is discovered');

  second.busy = 1;
  allowNetwork = false;
  engine.invalidate();
  await assert.rejects(engine._connection('default'), /沙箱设置已更改/);
  assert.strictEqual(second.killed, false, 'the in-flight turn must not be interrupted');
  assert.strictEqual(started, 2, 'no new turn is admitted to the old connection');
  second.busy = 0;
  const offline = await engine._connection('default');
  assert.notStrictEqual(offline, second);
  assert.strictEqual(second.killed, true);
  assert.strictEqual(lastPolicy.settings.allowNetwork, false, 'the new shell uses the captured offline policy');
  passed++;
  console.log('  ok a busy process cannot accept new turns after the shell policy changes');

  engine.invalidate();
  const startConnection = engine._startConnection;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  engine._startConnection = async (...args) => { await gate; return startConnection(...args); };
  const starting = engine._connection('default');
  allowNetwork = true;
  const concurrent = engine._connection('default');
  const rejectBoth = Promise.all([
    assert.rejects(starting, /沙箱设置已更改/),
    assert.rejects(concurrent, /沙箱设置已更改/)
  ]);
  release();
  await rejectBoth;
  engine._startConnection = startConnection;
  await engine._connection('default');
  assert.strictEqual(lastPolicy.settings.allowNetwork, true);
  passed++;
  console.log('  ok settings changed during startup cannot be admitted from a stale pending connection');

  console.log(`\n${passed} passed, 0 failed`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(home, { recursive: true, force: true }));

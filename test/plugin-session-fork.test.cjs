'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RUNNER = path.resolve(__dirname, '../src/plugin-host/runner.mjs');
const SHIM = path.resolve(__dirname, '../src/plugin-host/shims/dsh-session-fork.mjs');

const EVENTS = [
  { type: 'turn/start', seq: 0, time: 100, data: { turn: 't1' } },
  { type: 'step/start', seq: 1, time: 100, data: { turn: 't1', step: 's1' } },
  { type: 'assistant/message', seq: 2, time: 100, data: { turn: 't1', step: 's1', message: { content: [{ type: 'tool-call', id: 'c1' }] } } },
  { type: 'tool/call', seq: 3, time: 100, data: { callId: 'c1' } }
];

test('fork seed: inherited cut, then closers for the open tail', async () => {
  const { buildForkSeed } = await import(SHIM);
  const seed = buildForkSeed(EVENTS, 3);
  assert.deepEqual(seed.map((e) => [e.type, e.seq]), [
    ['turn/start', 0], ['step/start', 1], ['assistant/message', 2], ['tool/call', 3],
    ['session/end-seed', 4], ['tool/result', 5], ['step/end', 6], ['turn/end', 7]
  ]);
  assert.equal(seed[4].data.inherited, true);
  assert.equal(seed[5].data.message.isError, true);
  assert.equal(seed[5].data.error.code, 'TOOL_OUTCOME_UNKNOWN');
  assert.deepEqual(seed[5].sourceEventSeqs, [3]);
  assert.equal(seed[7].data.reason.kind, 'forked');
  assert.equal(seed[0], EVENTS[0], 'source events are reused, not copied');
  assert.equal(buildForkSeed(EVENTS, 0).length, 3, 'an open turn at the cut is closed');
});

test('fork seed: the runner resolves @deepseek-ai/dsh-session/fork for a plugin', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fork-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fork-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
    export const inject = ['logger']
    export function apply(ctx) {
      const events = [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 't' } },
        { type: 'assistant/message', seq: 1, time: 1, data: { turn: 't', step: 's', message: { content: [{ type: 'tool-call', id: 'c' }] } } }
      ]
      const seed = buildForkSeed(events, 1)
      ctx.logger.info('FORK ' + JSON.stringify(seed.map((e) => [e.type, e.seq])))
    }
  `);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const msgs = [];
  child.stderr.resume();
  await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout; got ${JSON.stringify(msgs)}`)); }, 10000);
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        msgs.push(m);
        if (m.t === 'log' && String(m.msg).startsWith('FORK ')) {
          clearTimeout(timer);
          child.stdin.write(JSON.stringify({ t: 'stop' }) + '\n');
          resolve();
        }
      }
    });
    child.on('exit', () => { clearTimeout(timer); reject(new Error(`exited; got ${JSON.stringify(msgs)}`)); });
    child.stdin.write(JSON.stringify({ t: 'init', name: 'fork-fixture', config: {}, services: ['logger'], known: ['logger'] }) + '\n');
  });
  const line = msgs.find((m) => m.t === 'log' && String(m.msg).startsWith('FORK '));
  assert.deepEqual(JSON.parse(line.msg.slice(5)), [
    ['turn/start', 0], ['assistant/message', 1],
    ['session/end-seed', 2], ['tool/result', 3], ['turn/end', 4]
  ]);
});

test('compat: the fork subpath is a known stand-in, not a missing module', () => {
  const scanner = require('../src/main/plugin-compat.cjs');
  const report = scanner.evaluate(scanner.scanSource(`
    import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
    export function apply() { void buildForkSeed }
  `));
  assert.deepEqual(report.missingRequired, []);
  assert.deepEqual(report.missingOptional, []);
  assert.equal(report.level, 'full');
});

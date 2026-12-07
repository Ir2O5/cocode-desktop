'use strict';

/*
 * The context ring must follow a Claude turn while it runs, and re-measure
 * when the popover opens.
 *
 * The failure this guards (2026-10-27): during a long agentic turn the ring sat
 * on "170 / 950K" — a transcript estimate — while opencode's own records showed
 * ~165k tokens of context. opencode's ACP `usage_update` and our sqlite read in
 * `_finishTurn` both fire only when the whole prompt resolves, so nothing told
 * the renderer about the dozens of model calls in between.
 */

process.env.COCODE_CLAUDE_USAGE_MS = '50';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ClaudeEngine, usageQuery } = require('../src/main/claude-engine/index.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function row(input, read, write, output) {
  return JSON.stringify({ role: 'assistant', tokens: { input, output, cache: { read, write } } });
}

function build() {
  const engine = new ClaudeEngine({
    app: {},
    resolveBinary: () => '/bin/true',
    endpoint: async () => ({ baseURL: 'http://127.0.0.1:1', apiKey: 'test' }),
    baseEnv: async () => ({}),
    settings: () => ({ model: 'claude-x', contextWindow: 950000, developerInstructions: '' }),
    extraWritable: () => []
  });
  engine.threads = [{ id: 't1', cwd: process.cwd(), model: 'claude-x', updatedAt: 0, contextWindow: 950000 }];
  const reads = [];
  let current = null;
  engine._usageForAsync = async (id) => { reads.push(id); return current; };
  const events = [];
  engine.on('notification', (method, params) => events.push({ method, params }));
  return { engine, reads, events, set: (u) => { current = u; } };
}

const usageEvents = (events) => events.filter((e) => e.method === 'thread/tokenUsage/updated');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('context = input + cache read + cache write of the newest real call', () => {
  const raw = [
    JSON.stringify({ role: 'user' }),
    row(2, 149890, 291, 389),
    row(2, 163324, 5731, 461),
    row(0, 0, 0, 0) // an in-flight / aborted row must not reset the figure
  ].join('\n');
  const u = ClaudeEngine.parseUsageRows(raw);
  assert.strictEqual(u.lastContext, 2 + 163324 + 5731);
  assert.strictEqual(u.output, 389 + 461);
});

test('mid-turn activity pushes fresh usage, throttled', async () => {
  const { engine, reads, events, set } = build();
  set(ClaudeEngine.parseUsageRows(row(3, 120000, 500, 10)));
  engine.state.set('t1', { turnId: 'turn1', items: [], open: new Map() });
  const chunk = { sessionId: 't1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'x' } } };
  engine._onNotification(null, 'session/update', chunk);
  engine._onNotification(null, 'session/update', chunk);
  engine._onNotification(null, 'session/update', chunk);
  await sleep(10);
  assert.strictEqual(reads.length, 1, 'a burst of chunks must cause one read, not one per chunk');
  const ev = usageEvents(events);
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].params.tokenUsage.last.inputTokens, 120503);
  assert.strictEqual(ev[0].params.tokenUsage.modelContextWindow, 950000);

  await sleep(70);
  set(ClaudeEngine.parseUsageRows([row(3, 120000, 500, 10), row(2, 140000, 900, 20)].join('\n')));
  engine._onNotification(null, 'session/update', chunk);
  await sleep(10);
  assert.strictEqual(reads.length, 2, 'after the throttle window a new read happens');
  assert.strictEqual(usageEvents(events).at(-1).params.tokenUsage.last.inputTokens, 140902);
});

test('popover refresh re-reads immediately and reports the context', async () => {
  const { engine, reads, events, set } = build();
  set(ClaudeEngine.parseUsageRows(row(2, 163324, 5731, 461)));
  const res = await engine.request('thread/tokenUsage/refresh', { threadId: 't1' });
  assert.deepStrictEqual(res, { refreshed: true, context: 169057 });
  assert.strictEqual(reads.length, 1);
  assert.strictEqual(usageEvents(events).length, 1);
});

test('refresh without records is harmless', async () => {
  const { engine, events } = build();
  const res = await engine.request('thread/tokenUsage/refresh', { threadId: 't1' });
  assert.deepStrictEqual(res, { refreshed: false, context: null });
  assert.strictEqual(usageEvents(events).length, 0, 'no usage must not overwrite a real number with nothing');
});

test('usage sums child sub-agent sessions, not just the parent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-usage-'));
  const db = path.join(dir, 'opencode-test.db');
  try {
    const msg = (input, read, write, output) => JSON.stringify({
      role: 'assistant', tokens: { input, output, cache: { read, write } }
    }).replace(/'/g, "''");
    execFileSync('sqlite3', [db, `
      create table session (id text primary key, parent_id text);
      create table message (id text primary key, session_id text not null, data text not null);
      insert into session values ('parent', null), ('child1', 'parent'), ('child2', 'child1'), ('other', null);
      insert into message values
        ('m1', 'parent', '${msg(1, 10, 100, 1000)}'),
        ('m2', 'child1', '${msg(2, 20, 200, 2000)}'),
        ('m3', 'child2', '${msg(3, 30, 300, 3000)}'),
        ('m4', 'other', '${msg(4, 40, 400, 4000)}');
    `]);
    const raw = execFileSync('sqlite3', usageQuery('parent', db), { encoding: 'utf-8' });
    const u = ClaudeEngine.parseUsageRows(raw);
    assert.strictEqual(u.input, 6, 'parent + two descendant sessions, not the unrelated one');
    assert.strictEqual(u.output, 6000);
    assert.strictEqual(u.cacheRead, 60);
    assert.strictEqual(u.cacheWrite, 600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.message}`);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

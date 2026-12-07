'use strict';

/*
 * The diagnostic trail keeps at most 30 days, never leaks credentials, and the
 * Claude engine writes to it when an approval is requested and answered.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEventLog, RETENTION_DAYS } = require('../src/main/event-log.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-evlog-'));
const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('retention is one month', () => {
  assert.strictEqual(RETENTION_DAYS, 30);
});

test('day files older than 30 days are deleted, newer ones and foreign files stay', () => {
  const dir = tmp();
  const clock = new Date(2026, 10, 9, 12, 0, 0);
  const day = (offset) => {
    const d = new Date(clock);
    d.setDate(d.getDate() - offset);
    return `events-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`;
  };
  for (const n of [45, 31, 30, 1]) fs.writeFileSync(path.join(dir, day(n)), '{}\n');
  fs.writeFileSync(path.join(dir, 'gateway.log'), 'keep');
  fs.writeFileSync(path.join(dir, 'events-notes.txt'), 'keep');

  const log = createEventLog({ dir, now: () => clock });
  log.record('t', 'first');
  const left = fs.readdirSync(dir).sort();
  assert.ok(!left.includes(day(45)) && !left.includes(day(31)), 'older than the window must go');
  assert.ok(left.includes(day(30)), 'exactly 30 days old is still kept');
  assert.ok(left.includes(day(1)) && left.includes('gateway.log') && left.includes('events-notes.txt'));
});

test('entries are one JSON object per line with time, scope and event', () => {
  const dir = tmp();
  const clock = new Date(2026, 10, 9, 8, 0, 0);
  const log = createEventLog({ dir, now: () => clock });
  log.record('approval', 'requested', { id: 'acp:default:7', knownThread: false });
  log.record('turn', 'start', { prepMs: 61000 });
  const rows = lines(path.join(dir, 'events-2026-11-09.jsonl'));
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual([rows[0].scope, rows[0].event, rows[0].id, rows[0].knownThread], ['approval', 'requested', 'acp:default:7', false]);
  assert.strictEqual(rows[1].prepMs, 61000);
  assert.ok(!Number.isNaN(Date.parse(rows[0].t)));
});

test('credentials are masked and long strings are cut', () => {
  const dir = tmp();
  const log = createEventLog({ dir, now: () => new Date(2026, 10, 9) });
  log.record('approval', 'requested', {
    command: `curl -H "Authorization: Bearer abcdefghijklmnop1234" https://x --data token=hunter2secret ${'a'.repeat(500)}`,
    key: 'sk-live-ABCDEFGH12345678'
  });
  const [row] = lines(path.join(dir, 'events-2026-11-09.jsonl'));
  assert.ok(!/abcdefghijklmnop|hunter2|ABCDEFGH/.test(JSON.stringify(row)), JSON.stringify(row));
  assert.ok(row.command.length <= 201);
});

test('a day file stops growing at the size cap', () => {
  const dir = tmp();
  const log = createEventLog({ dir, now: () => new Date(2026, 10, 9), maxFileBytes: 400 });
  for (let i = 0; i < 50; i++) log.record('x', 'y', { i, pad: 'z'.repeat(50) });
  const file = path.join(dir, 'events-2026-11-09.jsonl');
  assert.ok(fs.statSync(file).size < 1200, `file kept growing: ${fs.statSync(file).size}`);
  const rows = lines(file);
  assert.strictEqual(rows[rows.length - 1].event, 'day-file-full');
});

test('a day rollover starts a new file and prunes again', () => {
  const dir = tmp();
  let clock = new Date(2026, 10, 9, 23, 59, 0);
  const log = createEventLog({ dir, now: () => clock });
  log.record('a', 'b');
  clock = new Date(2026, 10, 10, 0, 1, 0);
  log.record('a', 'c');
  assert.ok(fs.existsSync(path.join(dir, 'events-2026-11-09.jsonl')));
  assert.ok(fs.existsSync(path.join(dir, 'events-2026-11-10.jsonl')));
});

test('logging never throws, even when the folder cannot be created', () => {
  const file = path.join(tmp(), 'plain-file');
  fs.writeFileSync(file, 'x');
  const log = createEventLog({ dir: path.join(file, 'sub') });
  assert.doesNotThrow(() => log.record('a', 'b'));
});

test('the engine logs an approval request, its answer and a turn end', () => {
  const home = tmp();
  process.env.CODEX_AGENT_HOME = home;
  for (const k of Object.keys(require.cache)) if (k.includes('/src/main/')) delete require.cache[k];
  const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
  const written = [];
  const engine = Object.create(ClaudeEngine.prototype);
  engine.requests = new Map();
  engine.state = new Map();
  engine.conns = new Map();
  engine.thread = () => null; // not a conversation CoCode knows: a sub-agent session
  engine.emit = () => true;
  const conn = { _write() {}, respond(id, r) { written.push([id, r]); }, notify() {} };
  const entry = { mode: 'default', conn };
  engine._onRequest(entry, 5, 'session/request_permission', {
    sessionId: 'ses_child', options: [{ optionId: 'once', kind: 'allow_once' }],
    toolCall: { toolCallId: 'c1', kind: 'execute', title: 'bash', rawInput: { command: 'rm -rf /tmp/x' } }
  });
  engine._onRequest({ ...entry, conn }, 5, 'session/request_permission', { sessionId: 'ses_other', toolCall: { toolCallId: 'c2', rawInput: {} } });
  engine.respond('acp:default:5', { decision: 'accept' });
  engine.respond('acp:default:404', { decision: 'accept' });

  const file = fs.readdirSync(path.join(home, 'logs')).find((n) => /^events-/.test(n));
  const rows = lines(path.join(home, 'logs', file));
  const events = rows.map((r) => `${r.scope}:${r.event}`);
  assert.deepStrictEqual(events, ['approval:requested', 'approval:requested', 'approval:responded', 'approval:respond-unknown']);
  assert.strictEqual(rows[0].knownThread, false, 'a session CoCode does not own must be visible in the log');
  assert.strictEqual(rows[0].command, 'rm -rf /tmp/x');
  assert.strictEqual(rows[0].overwrote, false);
  assert.strictEqual(rows[1].overwrote, true, 'two requests with one public id must be flagged');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  ok   ${t.name}`); } catch (err) { failed++; console.log(`  FAIL ${t.name}\n       ${err.stack || err.message}`); }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

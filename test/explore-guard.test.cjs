'use strict';

/*
 * The exploration budget on the codex and Gemini channels, codex's compaction
 * prompt, and Gemini's compaction digest.
 *
 * Run: node test/explore-guard.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

// codex-config reads config.user.toml from CODEX_HOME; keep it away from the real one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-loop-'));
process.env.CODEX_AGENT_HOME = HOME;

const ROOT = path.join(__dirname, '..');
const { fromItem, unwrapShell, classify, PROFILES, ToolBudget } = require(path.join(ROOT, 'src/main/tool-budget.cjs'));
const { ExploreGuard } = require(path.join(ROOT, 'src/main/explore-guard.cjs'));
const { renderCodexConfig, COMPACT_PROMPT } = require(path.join(ROOT, 'src/main/codex-config.cjs'));
const { GeminiEngine } = require(path.join(ROOT, 'src/main/gemini-engine/index.cjs'));

let passed = 0;
const failures = [];
const queue = [];
// Tests run one after another (some are async), in registration order.
function test(name, fn) {
  queue.push({ name, fn });
}
function section(title) {
  queue.push({ title });
}
async function runAll() {
  for (const { name, fn, title } of queue) {
    if (title) { process.stdout.write(`\n${title}\n`); continue; }
    try {
      await fn();
      passed++;
      process.stdout.write(`  ok   ${name}\n`);
    } catch (err) {
      failures.push({ name, err });
      process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
    }
  }
}
const flush = () => new Promise((r) => setImmediate(r));

const readItem = (i) => ({
  type: 'commandExecution', id: `c${i}`, command: `/bin/zsh -lc 'sed -n 1,80p src/f${i}.js'`,
  commandActions: [{ type: 'read', command: `sed -n 1,80p src/f${i}.js`, name: `f${i}.js`, path: `src/f${i}.js` }]
});

section('codex items');

test('a login-shell wrapper is unwrapped', () => {
  assert.strictEqual(unwrapShell("/bin/zsh -lc 'rg -n foo src'"), 'rg -n foo src');
  assert.strictEqual(unwrapShell('bash -c "npm test"'), 'npm test');
  assert.strictEqual(unwrapShell('npm test'), 'npm test');
});

test('codex items are classified like the other engines', () => {
  assert.strictEqual(classify(fromItem(readItem(1))), 'explore');
  assert.strictEqual(classify(fromItem({ type: 'commandExecution', command: "/bin/zsh -lc 'rg foo'", commandActions: [{ type: 'search', query: 'foo' }] })), 'explore');
  assert.strictEqual(classify(fromItem({ type: 'commandExecution', command: "/bin/zsh -lc 'npm test'", commandActions: [{ type: 'unknown', command: 'npm test' }] })), 'produce');
  assert.strictEqual(classify(fromItem({ type: 'commandExecution', command: "/bin/zsh -lc 'ls -la'", commandActions: [] })), 'explore', 'unparsed inspection commands still read');
  assert.strictEqual(classify(fromItem({ type: 'fileChange', changes: [{ path: 'a.js' }] })), 'produce');
  assert.strictEqual(classify(fromItem({ type: 'webSearch', query: 'x' })), 'explore');
  assert.strictEqual(classify(fromItem({ type: 'mcpToolCall', server: 'cua', tool: 'click' })), 'other');
  assert.strictEqual(fromItem({ type: 'agentMessage', text: 'hi' }), null);
  assert.strictEqual(fromItem({ type: 'reasoning' }), null);
});

function fakeEngine() {
  const engine = new EventEmitter();
  engine.requests = [];
  engine.activeTurns = new Map();
  engine.request = (method, params) => { engine.requests.push({ method, params }); return Promise.resolve({}); };
  return engine;
}

function startTurn(engine, threadId, turnId) {
  engine.activeTurns.set(threadId, turnId);
  engine.emit('notification', 'turn/started', { threadId, turn: { id: turnId } });
}

section('codex explore guard');

test('a codex turn is nudged once at the codex limit, then stopped with the last calls', async () => {
  const engine = fakeEngine();
  const guard = new ExploreGuard({ engine });
  const notices = [];
  const stops = [];
  guard.on('notice', (n) => notices.push(n));
  guard.on('stopped', (s) => stops.push(s));
  startTurn(engine, 't1', 'turn-1');
  const limit = PROFILES.codex.exploreLimit;
  for (let i = 0; i < limit - 1; i++) engine.emit('notification', 'item/started', { threadId: 't1', item: readItem(i) });
  await flush();
  assert.strictEqual(notices.length, 0, 'no nudge below the codex limit (healthy GPT reviews read a lot)');
  engine.emit('notification', 'item/started', { threadId: 't1', item: readItem(limit) });
  await flush();
  assert.strictEqual(notices.length, 1);
  assert.deepStrictEqual([notices[0].kind, notices[0].threadId, notices[0].turnId], ['exploration', 't1', 'turn-1']);
  const steer = engine.requests.find((r) => r.method === 'turn/steer');
  assert.ok(steer, 'the nudge goes through turn/steer');
  assert.strictEqual(steer.params.expectedTurnId, 'turn-1');
  assert.strictEqual(steer.params.input[0].type, 'text');
  assert.ok(Array.isArray(steer.params.input[0].text_elements));
  for (let i = 0; i < PROFILES.codex.exploreAfterNudge; i++) engine.emit('notification', 'item/started', { threadId: 't1', item: readItem(100 + i) });
  await flush();
  assert.strictEqual(stops.length, 1);
  assert.strictEqual(stops[0].code, 'tool_loop');
  assert.strictEqual(stops[0].turnId, 'turn-1');
  assert.ok(/最近的调用/.test(stops[0].additionalDetails));
  assert.ok(engine.requests.some((r) => r.method === 'turn/interrupt' && r.params.turnId === 'turn-1'));
  // Further items after the stop are ignored.
  engine.emit('notification', 'item/started', { threadId: 't1', item: readItem(999) });
  await flush();
  assert.strictEqual(stops.length, 1);
});

test('edits and real commands keep a long codex turn alive', async () => {
  const engine = fakeEngine();
  const guard = new ExploreGuard({ engine });
  const events = [];
  guard.on('notice', (n) => events.push(n));
  guard.on('stopped', (s) => events.push(s));
  startTurn(engine, 't2', 'turn-2');
  for (let round = 0; round < 8; round++) {
    for (let i = 0; i < 30; i++) engine.emit('notification', 'item/started', { threadId: 't2', item: readItem(round * 100 + i) });
    engine.emit('notification', 'item/started', { threadId: 't2', item: { type: 'fileChange', changes: [{ path: `src/f${round}.js` }] } });
  }
  await flush();
  assert.strictEqual(events.length, 0, '248 calls with regular output must not trip the budget');
});

test('a new turn starts with a fresh budget; completed turns are forgotten', async () => {
  const engine = fakeEngine();
  const guard = new ExploreGuard({ engine });
  const notices = [];
  guard.on('notice', (n) => notices.push(n));
  startTurn(engine, 't3', 'turn-a');
  for (let i = 0; i < PROFILES.codex.exploreLimit - 5; i++) engine.emit('notification', 'item/started', { threadId: 't3', item: readItem(i) });
  engine.emit('notification', 'turn/completed', { threadId: 't3', turn: { id: 'turn-a' } });
  startTurn(engine, 't3', 'turn-b');
  for (let i = 0; i < 10; i++) engine.emit('notification', 'item/started', { threadId: 't3', item: readItem(500 + i) });
  await flush();
  assert.strictEqual(notices.length, 0);
  assert.strictEqual(guard.turns.get('t3').turnId, 'turn-b');
});

test('the same codex command three times nudges early; twice does not', () => {
  const b = new ToolBudget(PROFILES.codex);
  const status = fromItem({ type: 'commandExecution', command: "/bin/zsh -lc 'git status'", commandActions: [] });
  assert.strictEqual(b.note(status).action, 'ok');
  assert.strictEqual(b.note(status).action, 'ok', 'a model re-checking git status is normal');
  const v = b.note(status);
  assert.strictEqual(v.action, 'steer');
  assert.strictEqual(v.reason, 'repeat');
});

test('distinct reads with a long common command prefix do not trigger a repeat', () => {
  const budget = new ToolBudget(PROFILES.codex);
  const prefix = `grep '${'a'.repeat(400)}'`;
  for (let line = 1; line <= 6; line++) {
    assert.strictEqual(budget.note({ kind: 'read', input: { command: `${prefix} file-${line}` } }).action, 'ok');
  }
});

section('gemini loop budget');

function fakeGemini() {
  const e = Object.create(GeminiEngine.prototype);
  e.emitted = [];
  e.injected = [];
  e.finished = [];
  e.killed = [];
  e.emit = (event, payload) => e.emitted.push({ event, payload });
  e.thread = (id) => ({ id, acpId: `acp-${id}` });
  e._denyPending = () => {};
  e._finishTurn = (threadId, status, error) => e.finished.push({ threadId, status, error });
  e._killThreadConn = (threadId) => e.killed.push(threadId);
  const conn = {
    alive: true,
    request: (method, params) => { e.injected.push({ method, params }); return Promise.resolve({}); },
    notify: (method, params) => { e.injected.push({ method, params, notify: true }); }
  };
  const st = { entry: { conn }, cancelled: false };
  return { e, st };
}

test('Gemini exploration is nudged through session/inject, then stopped and released', async () => {
  const { e, st } = fakeGemini();
  const read = (i) => ({ kind: 'read', title: `ReadFile src/g${i}.ts`, locations: [{ path: `/w/src/g${i}.ts` }] });
  for (let i = 0; i < PROFILES.gemini.exploreLimit; i++) e._noteToolCall('g1', st, read(i));
  await flush();
  const inject = e.injected.find((r) => r.method === 'session/inject');
  assert.ok(inject, 'the nudge is injected into the running turn');
  assert.strictEqual(inject.params.sessionId, 'acp-g1');
  assert.ok(e.emitted.some((x) => x.event === 'notice'));
  for (let i = 0; i < PROFILES.gemini.exploreAfterNudge; i++) e._noteToolCall('g1', st, read(200 + i));
  assert.strictEqual(e.finished.length, 1);
  assert.strictEqual(e.finished[0].status, 'failed');
  assert.strictEqual(e.finished[0].error.code, 'tool_loop');
  assert.ok(e.finished[0].error.additionalDetails.includes('g2'), e.finished[0].error.additionalDetails);
  assert.ok(e.injected.some((r) => r.method === 'session/cancel' && r.notify));
  assert.deepStrictEqual(e.killed, ['g1']);
  assert.strictEqual(st.cancelled, true);
});

test('Gemini edits and shell commands reset the streak', () => {
  const { e, st } = fakeGemini();
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < 25; i++) e._noteToolCall('g2', st, { kind: 'search', title: `pattern${round}-${i}` });
    e._noteToolCall('g2', st, { kind: 'execute', title: 'npm run build' });
  }
  assert.strictEqual(e.finished.length, 0);
  assert.ok(!e.emitted.some((x) => x.event === 'notice'));
});

section('gemini compaction digest');

const userMsg = (text) => ({ type: 'userMessage', content: [{ type: 'text', text }] });
const agentMsg = (text) => ({ type: 'agentMessage', text });

test('every user request survives, even from turns that no longer fit', () => {
  const e = Object.create(GeminiEngine.prototype);
  const turns = [
    { items: [userMsg('注释一律用英文，不要改 vendor 目录'), agentMsg('x'.repeat(3900))] },
    ...Array.from({ length: 10 }, (_, i) => ({ items: [userMsg(`step ${i}`), agentMsg('y'.repeat(3900))] }))
  ];
  const d = e._digestTurns(turns);
  assert.ok(/更早的 \d+ 轮对话已省略/.test(d));
  assert.ok(d.includes('注释一律用英文，不要改 vendor 目录'), 'the old instruction is kept in the user\'s words');
  assert.ok(d.length < 26000, `bounded: ${d.length}`);
});

test('commands, failures and turn errors are carried; auto-continue is not a user request', () => {
  const e = Object.create(GeminiEngine.prototype);
  const turns = [
    { items: [userMsg('<auto_continue>继续</auto_continue>'), { type: 'commandExecution', command: 'npm test', commandActions: [], status: 'failed', aggregatedOutput: 'line1\nAssertionError: expected 2' }] },
    { items: [userMsg('fix it'), { type: 'fileChange', changes: [{ path: '/w/a.js' }] }, { type: 'commandExecution', command: '', commandActions: [{ type: 'read' }], status: 'completed' }], error: { message: 'Gemini 本轮响应被循环保护中止' } }
  ];
  const d = e._digestTurns(turns);
  assert.ok(d.includes('`npm test` → 失败'));
  assert.ok(d.includes('AssertionError: expected 2'));
  assert.ok(d.includes('本轮出错：Gemini 本轮响应被循环保护中止'));
  assert.ok(d.includes('- /w/a.js'));
  assert.ok(!/最近执行的命令：[\s\S]*read/.test(d), 'reads are not listed as commands');
});

section('codex compaction prompt');

const SETTINGS = { model: 'deepseek-v4.1-flash', authMode: 'apiKey', api: { baseUrl: 'http://127.0.0.1:1/v1' }, retry: {} };

test('codex gets a structured compaction prompt as one valid TOML string', () => {
  const toml = renderCodexConfig(SETTINGS, {});
  const line = toml.split('\n').find((l) => l.startsWith('compact_prompt = '));
  assert.ok(line, 'compact_prompt is written');
  assert.strictEqual(JSON.parse(line.slice('compact_prompt = '.length)), COMPACT_PROMPT, 'a single-line basic string that round-trips');
  for (const h of ['## Objective', '## User Instructions', '### Errors and Fixes', '## Files', '## Verification', '## Next Steps']) assert.ok(COMPACT_PROMPT.includes(h), h);
  assert.ok(toml.indexOf('compact_prompt') < toml.indexOf('[model_providers.'), 'a top-level key must come before the first table');
});

test('a user compaction prompt in config.user.toml wins', () => {
  const codexHome = path.join(HOME, 'codex_home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.user.toml'), 'compact_prompt = "mine"\n');
  try {
    const toml = renderCodexConfig(SETTINGS, {});
    assert.strictEqual(toml.match(/^compact_prompt\s*=/gm).length, 1, 'never a duplicate key');
    assert.ok(toml.includes('compact_prompt = "mine"'));
  } finally {
    fs.rmSync(path.join(codexHome, 'config.user.toml'), { force: true });
  }
});

(async () => {
  await runAll();
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  fs.rmSync(HOME, { recursive: true, force: true });
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

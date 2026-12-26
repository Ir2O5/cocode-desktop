'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-fork-'));
process.env.CODEX_AGENT_HOME = path.join(root, 'profile');
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));
let seq = 0;
const id = () => `native-${++seq}`;
const text = (value) => ({ type: 'text', text: value });
const tick = () => new Promise((resolve) => setImmediate(resolve));

// A deterministic in-memory ACP peer, with separate native logs. App-side
// threads and turns go through production persistence and can be reopened.
async function fixture() {
  let engine;
  const sessions = new Map();
  const entries = new Map();
  const calls = [];
  const pending = new Map();
  const controls = {};
  function reopen() {
    engine = new GeminiEngine({ settings: () => ({ model: 'gemini-test', reasoningEffort: 'medium' }) });
    entries.clear();
    engine._connection = async (mode) => {
      if (controls.connecting) await controls.connecting;
      if (entries.has(mode)) return entries.get(mode);
      const entry = {
        forkAfter: true, mode, busy: 0, shellPolicyKey: engine._shellPolicy(mode).key,
        sessions: new Set(), appliedMode: new Map(), appliedModel: new Map(),
        conn: {
          alive: true,
          notify(method, p) { calls.push({ method, p }); },
          async request(method, p) {
            calls.push({ method, p, mode });
            if (method === 'session/new') {
              const sessionId = id();
              sessions.set(sessionId, []);
              return { sessionId };
            }
            if (method === 'session/fork') {
              if (controls.fork) return controls.fork(p);
              const log = sessions.get(p.sessionId);
              if (!log) throw new Error('source record unavailable');
              let cut = log.length;
              if (p._meta) {
                const after = p._meta.cocodeForkAfter;
                const index = log.findIndex((m) => m.id === after);
                if (after !== null && index < 0) throw new Error('no such message');
                cut = after === null ? 0 : index + 1;
              }
              const sessionId = id();
              sessions.set(sessionId, structuredClone(log.slice(0, cut)));
              return { sessionId };
            }
            if (method === 'session/prompt') {
              const log = sessions.get(p.sessionId);
              for (const block of p.prompt) log.push({ id: id(), text: block.text });
              return new Promise((resolve) => pending.set(p.sessionId, resolve));
            }
            if (method === 'session/set_model' && controls.modelError) throw new Error('model selection failed');
            assert.ok(['session/set_model', 'session/set_mode', 'session/load'].includes(method), method);
            return {};
          }
        }
      };
      entries.set(mode, entry);
      return entry;
    };
  }
  reopen();
  const { thread } = await engine.request('thread/start', { cwd: root, sandbox: 'read-only' });
  const source = thread.id;
  async function begin(threadId, input, model) {
    const { turn } = await engine.request('turn/start', { threadId, input: [text(input)], sandbox: 'read-only', model });
    return turn.id;
  }
  async function end(threadId, answer, result) {
    const acpId = engine.thread(threadId).acpId;
    const message = { id: id(), text: answer };
    sessions.get(acpId).push(message);
    engine.state.get(threadId)?.items.push({ type: 'agentMessage', text: answer });
    pending.get(acpId)(result || { stopReason: 'end_turn', _meta: { cocodeForkAfter: message.id }, usage: { inputTokens: 4, outputTokens: 1 } });
    pending.delete(acpId);
    await tick();
  }
  const turn = async (threadId, input) => {
    const turnId = await begin(threadId, input);
    await end(threadId, `answer:${input}`);
    return turnId;
  };
  const fork = async (threadId, lastTurnId, opts = {}) => {
    const { thread: branch } = await engine.request('thread/fork', { threadId, lastTurnId, ...opts });
    return branch.id;
  };
  const history = (threadId) => sessions.get(engine.thread(threadId).acpId).map((m) => m.text);
  return { get engine() { return engine; }, root: source, reopen, calls, entries, sessions, controls, begin, end, turn, fork, history };
}

test('Gemini ACP applies notes on a model switch or edit, not on every message', async () => {
  const f = await fixture();
  const store = require('../src/main/prompt-store.cjs');
  const { FAMILIES } = require('../src/main/model-profiles.cjs');
  const dir = store.materialize('gemini', FAMILIES);
  const builtin = (name) => fs.readFileSync(path.join(__dirname, '../src/main/prompts/models/gemini', name + '.md'), 'utf8').trim();
  const carbon = builtin('carbon');
  const neon = builtin('neon');
  assert.ok(carbon && neon && carbon !== neon);
  const send = async (model, input) => {
    await f.begin(f.root, input, model);
    const blocks = f.calls.findLast((c) => c.method === 'session/prompt').p.prompt;
    await f.end(f.root, 'done');
    assert.equal(blocks.at(-1).text, input);
    return blocks.slice(0, -1).map((b) => b.text).join('\n');
  };
  const context = (notes) => `<cocode_context>\nCurrent model notes (replace any previous model notes):\n${notes}\n</cocode_context>`;
  assert.equal(await send('Gemini-4-carbon', 'one'), context(carbon));
  assert.equal(await send('Gemini-4-carbon', 'two'), '');
  assert.equal(await send('Gemini-4-neon', 'three'), context(neon));
  fs.writeFileSync(path.join(dir, 'Gemini-4-neon.md'), 'EDITED NEON');
  assert.match(await send('Gemini-4-neon', 'four'), /EDITED NEON/);
  assert.equal(await send('Gemini-4-carbon', 'five'), context(carbon));
  await f.begin(f.root, 'six', 'Gemini-4-neon');
  await f.end(f.root, '', { stopReason: 'cancelled' });
  assert.match(await send('Gemini-4-neon', 'retry'), /EDITED NEON/);
  assert.match(await send('gemini-unmapped', 'fallback'), /Previous model notes no longer apply/);
  const history = JSON.stringify(f.engine._turns(f.root));
  for (const note of [carbon, neon, 'EDITED NEON']) {
    assert.ok(!history.includes(JSON.stringify(note).slice(1, -1)), 'model notes leaked into history');
  }
});

test('selected prefix survives reopening, new prompts and fork-of-fork; parent is unchanged', async () => {
  const f = await fixture();
  const a = await f.turn(f.root, 'one');
  const b = await f.turn(f.root, 'two');
  await f.turn(f.root, 'private suffix');
  const original = f.history(f.root);
  await f.engine.request('thread/name/set', { threadId: f.root, name: 'parent only' });
  await f.engine.request('thread/archive', { threadId: f.root });
  const parent = structuredClone(f.engine.thread(f.root));
  f.reopen();
  const branch = await f.fork(f.root, b, { sandbox: 'danger-full-access' });
  assert.deepEqual(f.history(branch), original.slice(0, 4));
  assert.deepEqual(f.engine.thread(f.root), parent);
  const child = f.engine.thread(branch);
  assert.equal(child.mode, 'fullAccess');
  assert.equal(child.archived, false);
  assert.equal(child.name, null);
  assert.equal(child.usageTotal.totalTokens, 10);
  assert.equal(f.engine.sessionConn.has(f.root), false, 'branch permissions did not reattach the parent');
  assert.equal(f.engine.sessionConn.get(branch).mode, 'fullAccess');
  const page = await f.engine.request('thread/turns/list', { threadId: branch });
  assert.deepEqual(page.data.map((x) => x.id), [b, a]);
  assert.ok(page.data.every((x) => !Object.hasOwn(x, 'geminiFork')));
  await f.turn(branch, 'child-only');
  f.reopen();
  const grandchild = await f.fork(branch, a);
  const req = f.calls.findLast((c) => c.method === 'session/fork').p;
  assert.equal(req.sessionId, child.acpId, 'uses the independent native copy');
  assert.deepEqual(f.history(grandchild), original.slice(0, 2));
  assert.deepEqual(f.history(f.root), original);
  assert.deepEqual(f.history(branch), [...original.slice(0, 4), 'child-only', 'answer:child-only']);
});

test('before a compression boundary uses original messages; at the divider only reconstructs its prefix', async () => {
  const f = await fixture();
  const a = await f.turn(f.root, 'one');
  await f.turn(f.root, 'two');
  const originalId = f.engine.thread(f.root).acpId;
  await f.engine.request('thread/compact/start', { threadId: f.root });
  const divider = f.engine._turns(f.root).at(-1).id;
  const digest = f.engine.thread(f.root).pendingContext;
  assert.match(digest, /one[\s\S]*two/);
  const early = await f.fork(f.root, a);
  assert.equal(f.calls.findLast((c) => c.method === 'session/fork').p.sessionId, originalId);
  assert.deepEqual(f.history(early), ['one', 'answer:one']);
  assert.equal(f.engine.thread(early).pendingContext, null);
  const empty = await f.fork(f.root, divider);
  assert.deepEqual(f.history(empty), []);
  assert.equal(f.engine.thread(empty).pendingContext, digest);
  await f.turn(f.root, 'after compact');
  const fromDivider = await f.fork(f.root, divider);
  await f.turn(fromDivider, 'followup');
  assert.match(f.history(fromDivider)[0], /one[\s\S]*two/);
  assert.doesNotMatch(JSON.stringify(f.history(fromDivider)), /after compact/);
  assert.equal(f.engine.thread(fromDivider).pendingContext, null);
});

test('edit/reset boundaries cannot recover deleted turns or their pending context', async () => {
  const f = await fixture();
  const a = await f.turn(f.root, 'keep');
  const b = await f.turn(f.root, 'delete me');
  await f.engine.request('thread/revert', { threadId: f.root, beforeTurnId: b });
  f.sessions.delete(f.engine.thread(f.root).acpId); // The CLI may prune a never-prompted reset journal.
  f.reopen();
  const forks = f.calls.filter((c) => c.method === 'session/fork').length;
  const fork = await f.fork(f.root, a);
  assert.equal(f.calls.filter((c) => c.method === 'session/fork').length, forks);
  assert.deepEqual(f.history(fork), []);
  await f.turn(fork, 'continue');
  assert.match(f.history(fork)[0], /keep/);
  assert.doesNotMatch(JSON.stringify(f.history(fork)), /delete me/);
  assert.ok(!f.sessions.has(f.engine.thread(f.root).acpId));
  await assert.rejects(f.fork(f.root, b), /找不到/);
  await f.engine.request('thread/revert', { threadId: f.root, beforeTurnId: a });
  const clean = await f.fork(f.root);
  assert.deepEqual(f.history(clean), []);
  assert.equal(f.engine.thread(clean).pendingContext, null);
});

test('old engines fail closed; legacy turns only fork the unambiguous current tail', async () => {
  const f = await fixture();
  const entry = f.entries.get('readOnly');
  entry.forkAfter = false;
  const a = await f.turn(f.root, 'legacy1');
  const b = await f.turn(f.root, 'legacy2');
  await assert.rejects(f.fork(f.root, b), /更新/);
  entry.forkAfter = true;
  await assert.rejects(f.fork(f.root, a), /没有可核对/);
  assert.ok(!f.calls.some((c) => c.method === 'session/fork'));
  const child = await f.fork(f.root, b);
  assert.deepEqual(f.history(child), f.history(f.root));
  assert.ok(!Object.hasOwn(f.calls.findLast((c) => c.method === 'session/fork').p, '_meta'));
  f.engine.thread(f.root).unconfirmedNativeTail = true;
  await assert.rejects(f.fork(f.root, b), /无法按此位置分支/);
});

test('malformed checkpoints never mean whole history; explicit null means empty', async () => {
  const f = await fixture();
  for (const bad of [undefined, {}, ' ']) {
    const a = await f.begin(f.root, 'unknown checkpoint');
    await f.end(f.root, 'answer', { _meta: { cocodeForkAfter: bad } });
    await assert.rejects(f.fork(f.root, a), /有效.*边界/);
  }
  const empty = await f.begin(f.root, 'checks an explicit empty prefix');
  await f.end(f.root, 'answer', { _meta: { cocodeForkAfter: null } });
  assert.deepEqual(f.history(await f.fork(f.root, empty)), []);
  assert.deepEqual(f.calls.findLast((c) => c.method === 'session/fork').p._meta, { cocodeForkAfter: null });
});

test('turn setup, a live prompt, post-interrupt draining, and a fork in progress cannot race', async () => {
  const f = await fixture();
  let release;
  f.controls.connecting = new Promise((resolve) => { release = resolve; });
  const start = f.begin(f.root, 'running');
  await assert.rejects(f.fork(f.root), /其他操作/);
  release();
  await start;
  await assert.rejects(f.fork(f.root), /当前任务结束/);
  f.engine._finishTurn(f.root, 'interrupted');
  await assert.rejects(f.fork(f.root), /当前任务结束/);
  await f.end(f.root, 'late ACP response');
  await assert.rejects(f.fork(f.root), /边界/);
  await f.turn(f.root, 'fresh');
  f.controls.fork = () => new Promise((resolve) => { release = () => resolve({ sessionId: id() }); });
  const fork = f.fork(f.root);
  await tick();
  for (const method of ['turn/start', 'thread/fork', 'thread/revert', 'thread/compact/start', 'thread/delete']) {
    await assert.rejects(f.engine.request(method, { threadId: f.root }), /其他操作/);
  }
  release();
  await fork;
});

test('bad native IDs, missing records and failed child setup do not publish a branch or affect parent', async () => {
  const f = await fixture();
  const a = await f.turn(f.root, 'keep');
  const before = structuredClone(f.engine.thread(f.root));
  const size = f.engine.threadCount();
  let published = 0;
  f.engine.on('notification', (m) => { if (m === 'thread/started') published++; });
  for (const res of [null, {}, { sessionId: 12 }, { sessionId: ' ' }, { sessionId: before.acpId }, { sessionId: f.root }]) {
    f.controls.fork = () => res;
    await assert.rejects(f.fork(f.root, a), /独立的新会话/);
  }
  assert.ok(!f.calls.some((c) => c.method === 'session/cancel'));
  f.controls.fork = () => { throw new Error('source record unavailable'); };
  await assert.rejects(f.fork(f.root, a), /source record unavailable/);
  delete f.controls.fork;
  f.controls.modelError = true;
  await assert.rejects(f.fork(f.root, a), /model selection failed/);
  const cancelled = f.calls.findLast((c) => c.method === 'session/cancel').p.sessionId;
  assert.notEqual(cancelled, before.acpId);
  const entry = f.entries.get('readOnly');
  assert.ok(!entry.sessions.has(cancelled) && !entry.appliedMode.has(cancelled) && !f.engine.acpThread.has(cancelled));
  assert.equal(f.engine.threadCount(), size);
  assert.equal(published, 0);
  f.reopen();
  assert.equal(f.engine.threadCount(), size);
  assert.deepEqual(f.engine.thread(f.root), before);
});

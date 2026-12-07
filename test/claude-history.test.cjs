'use strict';

/*
 * Claude conversations must support the same history actions as the others.
 *
 * Failures this guards (2026-10-27):
 *   - deleting a Claude conversation failed with "Claude 对话不支持 thread/delete";
 *   - the edit and branch buttons under user messages were hidden for every
 *     Claude conversation, because ACP has no revert and forks only at the end.
 * opencode's own HTTP API (served by the same `opencode acp` process) has both,
 * so the engine maps our turns onto opencode message ids and calls it.
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** A fake opencode HTTP API: one session with three user turns. */
function fakeOpencode() {
  const sec = (s) => s * 1000;
  const sessions = {
    s1: [
      { info: { id: 'm1', role: 'user', time: { created: sec(100) } } },
      { info: { id: 'm2', role: 'assistant', time: { created: sec(101) } } },
      { info: { id: 'm3', role: 'user', time: { created: sec(200) } } },
      { info: { id: 'm4', role: 'assistant', time: { created: sec(201) } } },
      { info: { id: 'm5', role: 'user', time: { created: sec(300) } } },
      { info: { id: 'm6', role: 'assistant', time: { created: sec(301) } } }
    ]
  };
  const log = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      log.push({ method: req.method, path: url.pathname, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      if (req.headers.authorization !== `Basic ${Buffer.from('opencode:pw').toString('base64')}`) {
        res.writeHead(401); return res.end();
      }
      let m;
      if ((m = /^\/session\/(\w+)\/message$/.exec(url.pathname)) && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(sessions[m[1]] || []));
      }
      if ((m = /^\/session\/(\w+)\/message\/(\w+)$/.exec(url.pathname)) && req.method === 'DELETE') {
        sessions[m[1]] = sessions[m[1]].filter((x) => x.info.id !== m[2]);
        res.writeHead(200); return res.end('true');
      }
      if ((m = /^\/session\/(\w+)\/fork$/.exec(url.pathname)) && req.method === 'POST') {
        const cutId = body ? JSON.parse(body).messageID : null;
        const src = sessions[m[1]];
        const idx = cutId ? src.findIndex((x) => x.info.id === cutId) : src.length;
        sessions.f1 = src.slice(0, idx);
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'f1' }));
      }
      res.writeHead(404); res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, sessions, log })));
}

function build(port) {
  const engine = new ClaudeEngine({
    app: {},
    resolveBinary: () => '/bin/true',
    endpoint: async () => ({ baseURL: 'http://127.0.0.1:1', apiKey: 'test' }),
    baseEnv: async () => ({}),
    settings: () => ({ model: 'claude-x', contextWindow: 1000, developerInstructions: '' }),
    extraWritable: () => []
  });
  const turns = {
    s1: [
      { id: 'tA', startedAt: 100, items: [] },
      { id: 'tB', startedAt: 200, items: [] },
      { id: 'tC', startedAt: 300, items: [] }
    ]
  };
  engine.threads = [{ id: 's1', cwd: os.tmpdir(), model: 'claude-x', updatedAt: 0 }];
  const acp = [];
  const conn = { alive: true, request: async (m, p) => { acp.push({ m, p }); return m === 'session/fork' ? { sessionId: 'acpfork' } : {}; }, notify: () => {}, kill: () => {} };
  const entry = { conn, key: 'k', mode: 'default', sessions: new Set(['s1']), busy: 0, http: { port, password: 'pw' } };
  engine._attach = async (id) => { engine.sessionConn.set(id, entry); return entry; };
  engine._saveStore = () => {};
  engine._turns = (id) => turns[id] || [];
  engine._saveTurns = (id, list) => { turns[id] = list; };
  engine._usageForAsync = async () => null;
  const events = [];
  engine.on('notification', (method, params) => events.push({ method, params }));
  return { engine, turns, acp, events };
}

test('revert drops the chosen turn and everything after it, in opencode too', async () => {
  const oc = await fakeOpencode();
  try {
    const { engine, turns } = build(oc.port);
    await engine.request('thread/revert', { threadId: 's1', beforeTurnId: 'tB' });
    assert.deepStrictEqual(oc.sessions.s1.map((x) => x.info.id), ['m1', 'm2']);
    assert.deepStrictEqual(turns.s1.map((x) => x.id), ['tA']);
    const deletes = oc.log.filter((l) => l.method === 'DELETE').map((l) => l.path.split('/').pop());
    assert.deepStrictEqual(deletes, ['m6', 'm5', 'm4', 'm3'], 'newest first, so a partial failure never leaves a gap');
  } finally { oc.server.close(); }
});

test('revert is refused while a turn is running', async () => {
  const oc = await fakeOpencode();
  try {
    const { engine } = build(oc.port);
    engine.state.set('s1', { turnId: 'x' });
    await assert.rejects(engine.request('thread/revert', { threadId: 's1', beforeTurnId: 'tB' }), /停止当前任务/);
    assert.strictEqual(oc.sessions.s1.length, 6);
  } finally { oc.server.close(); }
});

test('fork from an earlier turn copies only the history before the cut', async () => {
  const oc = await fakeOpencode();
  try {
    const { engine, turns, acp } = build(oc.port);
    const res = await engine.request('thread/fork', { threadId: 's1', lastTurnId: 'tA' });
    assert.strictEqual(res.thread.id, 'f1');
    assert.deepStrictEqual(oc.sessions.f1.map((x) => x.info.id), ['m1', 'm2']);
    assert.deepStrictEqual(turns.f1.map((x) => x.id), ['tA']);
    assert.ok(acp.some((c) => c.m === 'session/load' && c.p.sessionId === 'f1'), 'the new session must be opened in ACP');
    assert.strictEqual(oc.sessions.s1.length, 6, 'the original is untouched');
  } finally { oc.server.close(); }
});

test('fork at the newest turn still uses ACP', async () => {
  const oc = await fakeOpencode();
  try {
    const { engine, acp } = build(oc.port);
    const res = await engine.request('thread/fork', { threadId: 's1', lastTurnId: 'tC' });
    assert.strictEqual(res.thread.id, 'acpfork');
    assert.ok(acp.some((c) => c.m === 'session/fork'));
    assert.ok(!oc.log.some((l) => l.path.endsWith('/fork')));
  } finally { oc.server.close(); }
});

test('delete removes the thread and its transcript', async () => {
  const { engine, events } = build(1);
  const turnsDir = path.join(require('../src/main/claude-engine/runtime.cjs').ENGINE_DIR, 'turns');
  const probe = path.join(turnsDir, 's1.json');
  const existed = fs.existsSync(probe);
  const res = await engine.request('thread/delete', { threadId: 's1' });
  assert.deepStrictEqual(res, {});
  assert.ok(!engine.owns('s1'));
  assert.ok(events.some((e) => e.method === 'thread/deleted' && e.params.threadId === 's1'));
  if (!existed) assert.ok(!fs.existsSync(probe));
});

test('threads advertise that they can be edited', () => {
  const { engine } = build(1);
  assert.strictEqual(engine._public(engine.thread('s1')).canRevert, true);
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

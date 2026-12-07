'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-grants-'));
process.env.CODEX_AGENT_HOME = directory;
const { CoBotGrants, scope, acpScope } = require('../src/main/cobot-grants.cjs');
const { CoBotEngine } = require('../src/main/cobot-engine.cjs');
const cwd = fs.realpathSync(directory);
const turn = (fields = {}) => ({ botId: 'example', cwd, decisions: new Map(), used: new Set(), waiting() {}, ...fields });

test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

test('one capability prompt fans out, authorizes subsequent operations and hides raw command text', () => {
  const engine = new CoBotEngine({ grants: new CoBotGrants(path.join(directory, 'once.json')) });
  const results = [];
  const authority = turn();
  const send = (id, workdir = cwd) => engine._permission(
    { respond: (_, value) => results.push(value.outcome.optionId) }, authority, id, 'session/request_permission',
    { toolCall: { kind: 'execute', rawInput: { workdir, command: 'never display this command' } },
      options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] }, true, true
  );
  send(1);
  send(2);
  const [grant] = engine.pending();
  assert.equal(engine.pending().length, 1);
  assert.equal(grant.capability, 'shell');
  assert.equal(grant.target, cwd);
  assert.doesNotMatch(JSON.stringify(grant), /never display/);
  assert.throws(() => engine.resolve('other', grant.id, true));
  engine.resolve(authority.botId, grant.id, true);
  send(3, path.join(cwd, 'child'));
  assert.deepEqual(results, ['yes', 'yes', 'yes']);
  assert.deepEqual(engine.pending(), []);
});

test('rejection and unidentified requests never cause a stream of micro-prompts', () => {
  const engine = new CoBotEngine({ grants: new CoBotGrants(path.join(directory, 'deny.json')) });
  const result = [];
  const authority = turn();
  const value = scope('workspaceWrite', cwd);
  engine._authorize(authority, value, true, (allowed) => result.push(allowed));
  engine.resolve(authority.botId, engine.pending()[0].id, false);
  engine._authorize(authority, value, true, (allowed) => result.push(allowed));
  engine._authorize(authority, acpScope({ title: 'unclassified', kind: 'other' }, authority), true, (allowed) => result.push(allowed));
  assert.deepEqual(result, [false, false, false]);
  assert.deepEqual(engine.pending(), []);
});

test('long-term authorization survives restart, is isolated to the Bot, and cancels a run on revocation', () => {
  const file = path.join(directory, 'saved.json');
  const engine = new CoBotEngine({ grants: new CoBotGrants(file) });
  const value = scope('desktopObserve', 'com.example.viewer');
  const decisions = [];
  const authority = turn({ cancel: () => decisions.push('cancelled') });
  engine.authorities.add(authority);
  engine._authorize(authority, value, true, (allowed) => decisions.push(allowed));
  engine.resolve(authority.botId, engine.pending()[0].id, 'always');
  const [stored] = new CoBotGrants(file).list(authority.botId);
  assert.equal(stored.target, value.target);
  assert.deepEqual(new CoBotGrants(file).list('other'), []);
  engine._authorize(turn({ botId: 'other' }), value, false, (allowed) => decisions.push(allowed));
  engine._authorize(turn(), value, false, (allowed) => decisions.push(allowed));
  engine.revokeGrant(authority.botId, stored.id);
  assert.deepEqual(new CoBotGrants(file).list(authority.botId), []);
  assert.deepEqual(decisions, [true, false, true, 'cancelled']);
});

test('an ACP request without a stable target can only be approved for the active run', () => {
  const engine = new CoBotEngine({ grants: new CoBotGrants(path.join(directory, 'ambiguous.json')) });
  const authority = turn();
  const value = acpScope({ kind: 'read' }, authority);
  engine._authorize(authority, value, true, () => {});
  const [grant] = engine.pending();
  assert.equal(grant.persistable, false);
  assert.throws(() => engine.resolve(authority.botId, grant.id, 'always'), /只支持本次/);
  engine._closeAuthority(authority);
});

test('desktop tools reach direct chats, assigned group members and tasks, never drafts, and grant only the requested app', async () => {
  class Connection extends EventEmitter {
    alive = true;
    request(method) {
      if (method === 'session/new') return Promise.resolve({ sessionId: 'desktop-fixture' });
      if (method === 'session/prompt') return new Promise((resolve) => { this.finish = resolve; });
      return Promise.resolve({});
    }
    kill() { this.alive = false; this.emit('exit'); }
  }
  let conn, bridge;
  const lookedAt = [];
  const engine = new CoBotEngine({
    grants: new CoBotGrants(path.join(directory, 'desktop.json')), binary: () => 'fixture',
    endpoint: () => ({ baseURL: 'http://localhost', apiKey: 'fixture' }), baseEnv: () => ({}), shell: () => undefined,
    desktopEnabled: () => true, observeDesktop: ({ bundleId }, { authorized }) => {
      assert.equal(authorized, true);
      lookedAt.push(bundleId);
      return { ok: true, bundleId, windows: [] };
    },
    connect: ({ env }) => {
      bridge = JSON.parse(env.OPENCODE_CONFIG_CONTENT).mcp?.cobot;
      conn = new Connection();
      return conn;
    }
  });
  const finish = async (run) => {
    conn.emit('notification', 'session/update', { sessionId: run.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'complete' } } });
    conn.finish({ stopReason: 'end_turn' });
    await run.done;
  };
  const settings = { botId: 'example', cwd, model: 'fixture', text: 'window state', policy: { mode: 'review' } };
  try {
    for (const context of [{ draft: true }, { groupId: 'room', desktop: false }, { interactive: false }]) {
      const run = await engine.start({ ...settings, interactive: true, ...context });
      assert.equal(bridge, undefined, JSON.stringify(context));
      await finish(run);
    }
    for (const context of [{ taskId: 'task' }, { groupId: 'room' }]) {
      const run = await engine.start({ ...settings, interactive: true, ...context });
      const listed = await fetch(bridge.url, { method: 'POST', headers: bridge.headers,
        body: JSON.stringify({ id: 1, method: 'tools/list' }) }).then((reply) => reply.json());
      assert.ok(listed.result.tools.some(({ name }) => name === 'desktop_observe'), JSON.stringify(context));
      bridge = undefined;
      await finish(run);
    }
    const run = await engine.start({ ...settings, interactive: true });
    const call = (bundleId) => fetch(bridge.url, { method: 'POST', headers: bridge.headers,
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'desktop_observe', arguments: { bundleId } } })
    }).then((reply) => reply.json());
    const reached = once(engine, 'approval');
    const response = call('com.example.reader');
    await reached;
    const [grant] = engine.pending();
    assert.equal(grant.capability, 'desktopObserve');
    assert.equal(grant.target, 'com.example.reader');
    assert.deepEqual(lookedAt, []);
    engine.resolve('example', grant.id, true);
    assert.equal(JSON.parse((await response).result.content[0].text).ok, true);
    assert.equal(JSON.parse((await call('com.example.reader')).result.content[0].text).ok, true);
    const newRequest = once(engine, 'approval');
    const rejected = call('com.example.other');
    const [asked] = await newRequest;
    engine.resolve('example', asked.id, false);
    assert.ok((await rejected).result.isError);
    assert.deepEqual(lookedAt, ['com.example.reader', 'com.example.reader']);
    await finish(run);
  } finally { engine.stop(); }
});

'use strict';

/*
 * The Typert gateway (capability C5): the RPC surface IM plugins call to drive
 * conversations. dsh-im asks for session/*, workspace/*, permissionPresets and
 * commands/execute, then polls session/page for the answer — so the events
 * there must look like DSH's and carry the prompt's rpcId on user/message.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gateway-'));
process.env.CODEX_AGENT_HOME = HOME;

const caps = require('../src/main/plugin-capabilities.cjs');
const { PluginSessions } = require('../src/main/plugin-sessions.cjs');
const { PluginGateway } = require('../src/main/plugin-gateway.cjs');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

function setup({ settings = {}, models } = {}) {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(HOME, 'data-')));
  const projects = [];
  const calls = [];
  const turns = new Map(); // threadId -> [turn]
  let n = 0;
  const sessions = new PluginSessions({
    settings: () => ({ model: 'deepseek-v4', pluginHost: {}, ...settings }),
    dataDir: (dir) => { const d = path.join(data, dir); fs.mkdirSync(d, { recursive: true }); return d; },
    nameOf: (dir) => `插件 ${dir}`,
    projects: {
      list: () => projects,
      add: (p) => { const hit = projects.find((x) => x.path === p); if (hit) return hit; const x = { id: `p${projects.length + 1}`, path: p, name: path.basename(p) }; projects.push(x); return x; },
      rename: (id, name) => { projects.find((x) => x.id === id).name = name; },
      get: (id) => projects.find((x) => x.id === id) || null
    },
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') return { thread: { id: `th${++n}` } };
      if (method === 'turn/start') {
        const id = `turn${n}`;
        const list = turns.get(params.threadId) || [];
        const text = (params.input || []).map((i) => i.text).join('');
        list.push({
          id,
          status: 'completed',
          startedAt: Date.now(),
          completedAt: Date.now() + 5,
          items: [
            { type: 'userMessage', content: [{ type: 'text', text }] },
            { type: 'agentMessage', text: `回复：${text}` }
          ]
        });
        turns.set(params.threadId, list);
        return { turn: { id } };
      }
      if (method === 'thread/turns/list') {
        const list = turns.get(params.threadId) || [];
        if (params.itemsView === 'summary') return { data: list.map((t) => ({ id: t.id })) };
        return { data: list.slice().reverse() };
      }
      return {};
    },
    stateFile: path.join(data, 'state.json')
  });
  const gateway = new PluginGateway({
    sessions,
    rpc: async (method, params) => sessions.deps.rpc(method, params),
    settings: () => ({ model: 'deepseek-v4', pluginHost: {}, ...settings }),
    projects: sessions.deps.projects,
    models: async () => models || [{ id: 'deepseek-v4', name: 'DeepSeek V4' }, { id: 'gpt-5.5', name: 'GPT-5.5' }],
    bridge: { runCommand: async (threadId, line) => (line === '/ping' ? { kind: 'success', text: `pong ${threadId}` } : null) },
    dataDir: sessions.deps.dataDir,
    projectsChanged: () => {}
  });
  const gw = (dir, namespace, method, args = {}) => caps.call({ dir }, { id: 1, cap: 'gateway', method: 'invoke', args: [{ namespace, method, args }] });
  const stream = (dir, namespace, method, args = {}) => caps.call({ dir }, { id: 1, cap: 'gateway', method: 'stream', args: [{ namespace, method, args }] });
  return { sessions, gateway, calls, data, gw, stream };
}

test('model catalog: CoCode models in DSH shape, per-session selection is remembered', async () => {
  const { sessions, gw } = setup();
  try {
    const cat = await gw('im', 'session', 'modelCatalog');
    assert.strictEqual(cat.ok, true, JSON.stringify(cat));
    assert.strictEqual(cat.value.groups[0].id, 'cocode');
    assert.deepStrictEqual(cat.value.groups[0].models[1], { id: 'gpt-5.5', name: 'GPT-5.5' });
    assert.deepStrictEqual(cat.value.default, { provider: 'cocode', model: 'deepseek-v4' });
    assert.deepStrictEqual(cat.value.routableProviders, ['cocode']);
    assert.deepStrictEqual(cat.value.failures, []);

    const made = await gw('im', 'session', 'create', { request: { cwd: 'im' } });
    const id = made.value.sessionId;
    assert.strictEqual((await gw('im', 'session', 'selectModel', { request: { sessionId: id, selection: { provider: 'cocode', model: 'nope' } } })).error.code, 'gateway/arguments-invalid');
    assert.strictEqual((await gw('im', 'session', 'selectModel', { request: { sessionId: id, selection: { provider: 'cocode', model: 'gpt-5.5' } } })).ok, true);
    const list = await gw('im', 'session', 'list');
    assert.deepStrictEqual(list.value.items[0].projections.values.modelSelection.lastUsed, { provider: 'cocode', model: 'gpt-5.5' });
  } finally {
    sessions.close();
  }
});

test('history: a prompt binds its rpcId to the turn, and page returns DSH events', async () => {
  const { sessions, gw, calls } = setup();
  try {
    const id = (await gw('im', 'session', 'create', { request: { cwd: 'im' } })).value.sessionId;
    const p = await gw('im', 'session', 'prompt', { request: { sessionId: id, requestId: 'rpc-1', content: [{ type: 'text', text: '你好' }] } });
    assert.strictEqual(p.ok, true, JSON.stringify(p));
    assert.ok(calls.find((c) => c.method === 'turn/start').params.model);

    const page = await gw('im', 'session', 'page', { request: { address: { kind: 'session', sessionId: id }, maxMessages: 50 } });
    assert.strictEqual(page.ok, true, JSON.stringify(page));
    const events = page.value.records.map((r) => r.event);
    assert.deepStrictEqual(events.map((e) => e.type), ['turn/start', 'user/message', 'assistant/message', 'turn/end']);
    assert.deepStrictEqual(events.map((e) => e.seq), [1000, 1001, 1010, 1999]);
    assert.strictEqual(events[1].data.source.rpcId, 'rpc-1');
    assert.strictEqual(events[1].data.message.content[0].text, '你好');
    assert.strictEqual(events[2].data.message.content[0].text, '回复：你好');
    assert.deepStrictEqual(events[3].data.reason, { kind: 'completed' });

    const snap = await gw('im', 'session', 'page', { request: { address: { kind: 'session', sessionId: id } } });
    assert.deepStrictEqual(snap.value.records.length, 4, 'stable across polls');
  } finally {
    sessions.close();
  }
});

test('follow streams: workspace baseline and a session snapshot; another plugin is refused', async () => {
  const { sessions, gw, stream } = setup();
  try {
    const ws = (await gw('im', 'workspace', 'create', { request: { path: 'home', title: 'IM' } })).value;
    const id = (await gw('im', 'session', 'create', { request: { workspaceId: ws.id } })).value.sessionId;
    const base = await stream('im', 'workspace', 'follow');
    assert.strictEqual(base.value.frames[0].type, 'baseline');
    assert.strictEqual(base.value.frames[0].value.items[0].workspaceId, ws.id);
    assert.deepStrictEqual(base.value.frames[0].value.items[0].sessionIds, [id]);

    const snap = await stream('im', 'session', 'follow', { request: { address: { kind: 'session', sessionId: id }, maxMessages: 1 } });
    assert.strictEqual(snap.value.frames[0].type, 'snapshot');
    assert.strictEqual(snap.value.frames[0].header.id, id);
    assert.ok(Number.isSafeInteger(snap.value.frames[0].cursor));

    const other = await stream('other', 'session', 'follow', { request: { address: { kind: 'session', sessionId: id } } });
    assert.strictEqual(other.ok, false);
    assert.strictEqual(other.error.code, 'session-not-found');
  } finally {
    sessions.close();
  }
});

test('projections and permission presets agree; commands run in the plugin', async () => {
  const { sessions, gw } = setup();
  try {
    const id = (await gw('im', 'session', 'create', { request: { cwd: 'im' } })).value.sessionId;
    const proj = await gw('im', 'session', 'projections', { request: { sessionId: id } });
    const catalog = await gw('im', 'permissionPresets', 'catalog');
    assert.ok(catalog.value.options.some((o) => o.value === proj.value.values.permissions.currentValue));
    assert.strictEqual(proj.value.values.title.value, '插件 im');

    const out = await gw('im', 'commands', 'execute', { request: { agentId: id, line: '/ping' } });
    assert.deepStrictEqual(out.value, { result: { kind: 'success', text: `pong ${id}` } });
    assert.strictEqual((await gw('im', 'commands', 'execute', { request: { agentId: id, line: '/nope' } })).error.code, 'commands-unavailable');
  } finally {
    sessions.close();
  }
});

test('unknown endpoints and foreign sessions answer with Typert-shaped errors', async () => {
  const { sessions, gw, calls } = setup();
  try {
    const bad = await gw('im', 'session', 'nope');
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.error.code, 'gateway/endpoint-not-found');
    const id = (await gw('im', 'session', 'create', { request: { cwd: 'im' } })).value.sessionId;
    assert.strictEqual((await gw('other', 'session', 'prompt', { request: { sessionId: id, content: [{ type: 'text', text: 'x' }] } })).error.code, 'EACCES');
    const cancel = await gw('im', 'session', 'cancel', { request: { sessionId: id } });
    assert.strictEqual(cancel.ok, true);
    assert.ok(calls.some((c) => c.method === 'turn/interrupt'));
  } finally {
    sessions.close();
  }
});

test('IM chats get a higher hourly cap than a self-waking plugin', async () => {
  const { sessions, gw, calls } = setup();
  try {
    const id = (await gw('im', 'session', 'create', { request: { cwd: 'im' } })).value.sessionId;
    for (let i = 0; i < 8; i++) {
      const r = await gw('im', 'session', 'prompt', { request: { sessionId: id, requestId: `r${i}`, content: [{ type: 'text', text: `第${i}条` }] } });
      assert.strictEqual(r.ok, true, `prompt ${i}: ${JSON.stringify(r)}`);
      // The engine reports the end of the turn; without it the next prompt queues.
      sessions.notification('turn/completed', { threadId: id });
    }
    assert.strictEqual(calls.filter((c) => c.method === 'turn/start').length, 8);
  } finally {
    sessions.close();
  }
});

(async () => {
  for (const [name, fn] of pending) {
    try {
      await fn();
      passed++;
      console.log('  ok   ' + name);
    } catch (err) {
      failed++;
      console.log('  FAIL ' + name);
      console.log('       ' + (err && err.message ? String(err.message).replace(/\n/g, '\n       ') : err));
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

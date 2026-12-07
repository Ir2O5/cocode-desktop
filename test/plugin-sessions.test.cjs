'use strict';

/*
 * Capability C3: conversations a DSH plugin starts and drives (sessionController,
 * workspaceRegistry), inside its own folder, limited per hour, queued behind a
 * running turn; and the runner side (services, synchronous workspace list,
 * resolveAgent, connection trust check, network host audit).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-sessions-'));
process.env.CODEX_AGENT_HOME = HOME;

const caps = require('../src/main/plugin-capabilities.cjs');
const { PluginSessions, promptText } = require('../src/main/plugin-sessions.cjs');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

function setup({ settings = {}, rpcImpl } = {}) {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(HOME, 'data-')));
  const projects = [];
  const calls = [];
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
      if (rpcImpl) { const r = await rpcImpl(method, params, calls); if (r !== undefined) return r; }
      if (method === 'thread/start') return { thread: { id: `th${++n}` } };
      if (method === 'turn/start') return { turn: { id: `turn${n}` } };
      return {};
    },
    stateFile: path.join(data, 'state.json')
  });
  const call = (dir, method, ...args) => caps.call({ dir }, { id: 1, cap: 'session', method, args });
  return { sessions, calls, projects, data, call };
}

test('workspaces live in the plugin\'s own folder; elsewhere is refused', async () => {
  const { sessions, call, data } = setup();
  try {
    const ws = await call('fish', 'createWorkspace', 'home/fish', '鱼的家');
    assert.strictEqual(ws.ok, true, JSON.stringify(ws));
    assert.deepStrictEqual(ws.value, { id: 'p1', path: path.join(data, 'fish', 'home', 'fish'), title: '鱼的家', sessionIds: [] });
    assert.ok(fs.existsSync(ws.value.path));
    const out = await call('fish', 'createWorkspace', '/Users/someone/Desktop', 'x');
    assert.strictEqual(out.error.code, 'EACCES');
    const sneaky = await call('fish', 'createWorkspace', '../other/home', 'x');
    assert.strictEqual(sneaky.error.code, 'EACCES');
    assert.deepStrictEqual((await call('other', 'workspaces')).value, [], 'another plugin does not see it');
  } finally {
    sessions.close();
  }
});

test('create: a conversation in the workspace, asking for approval, named after the plugin; idempotent by id', async () => {
  const { sessions, calls, call } = setup();
  try {
    const ws = (await call('fish', 'createWorkspace', 'home', '家')).value;
    const r = await call('fish', 'create', { workspaceId: ws.id });
    assert.deepStrictEqual(r.value, { sessionId: 'th1' });
    const start = calls.find((c) => c.method === 'thread/start').params;
    assert.strictEqual(start.cwd, ws.path);
    assert.strictEqual(start.approvalPolicy, 'on-request');
    assert.strictEqual(start.sandbox, 'workspace-write');
    assert.match(start.developerInstructions, /插件自动发起/);
    assert.deepStrictEqual(calls.find((c) => c.method === 'thread/name/set').params, { threadId: 'th1', name: '插件 fish' });
    assert.deepStrictEqual((await call('fish', 'workspaces')).value[0].sessionIds, ['th1']);
    assert.deepStrictEqual((await call('fish', 'create', { sessionId: 'th1', cwd: ws.path })).value, { sessionId: 'th1' });
    assert.strictEqual(calls.filter((c) => c.method === 'thread/start').length, 1);
    assert.deepStrictEqual((await call('fish', 'list')).value.items.map((i) => i.sessionId), ['th1']);
    assert.strictEqual((await call('fish', 'create', { cwd: '/tmp' })).error.code, 'EACCES');
    assert.strictEqual((await call('fish', 'create', { workspaceId: 'nope' })).ok, false);
  } finally {
    sessions.close();
  }
});

test('prompt and rename: only its own conversations; content blocks become text', async () => {
  const { sessions, calls, call } = setup();
  try {
    const sid = (await call('fish', 'create', {})).value.sessionId;
    const r = await call('fish', 'prompt', { requestId: 'say-1', sessionId: sid, mode: 'queue', content: [{ type: 'text', text: '今天刷到一个好视频' }] });
    assert.deepStrictEqual(r.value, { ok: true, turnId: 'turn1' });
    const turn = calls.find((c) => c.method === 'turn/start').params;
    assert.deepStrictEqual(turn.input, [{ type: 'text', text: '今天刷到一个好视频', text_elements: [] }]);
    assert.strictEqual(turn.approvalPolicy, 'on-request');
    assert.strictEqual(turn.sandboxPolicy.networkAccess, false, 'follows the user\'s network setting');
    assert.strictEqual((await call('other', 'prompt', { sessionId: sid, text: 'hi' })).error.code, 'EACCES');
    assert.strictEqual((await call('other', 'rename', { sessionId: sid, title: 'x' })).error.code, 'EACCES');
    assert.deepStrictEqual((await call('fish', 'rename', { sessionId: sid, title: '鱼塘' })).value, { ok: true });
    assert.strictEqual(promptText({ message: { content: ['a', { text: 'b' }] } }), 'a\nb');
  } finally {
    sessions.close();
  }
});

test('hourly limit: refused past it, counted per plugin', async () => {
  const { sessions, call } = setup({ settings: { pluginHost: { fish: { on: true, hourlyTurns: 2 } } } });
  try {
    const sid = (await call('fish', 'create', {})).value.sessionId;
    for (let i = 0; i < 2; i++) {
      assert.strictEqual((await call('fish', 'prompt', { sessionId: sid, text: `x${i}` })).ok, true);
      sessions.notification('turn/completed', { threadId: sid });
    }
    const third = await call('fish', 'prompt', { sessionId: sid, text: 'x3' });
    assert.strictEqual(third.error.code, 'ERATE');
    assert.match(third.error.message, /一小时内已经发起了 2 轮对话（上限 2）/);
    assert.deepStrictEqual(sessions.turnsOf('fish'), { lastHour: 2, limit: 2 });
    assert.deepStrictEqual(sessions.turnsOf('other'), { lastHour: 0, limit: caps.LIMITS.hourlyTurns });
  } finally {
    sessions.close();
  }
});

test('a prompt to a busy conversation waits for its turn to end; a conversation not loaded is resumed', async () => {
  let notLoaded = true;
  const { sessions, calls, call } = setup({
    rpcImpl: (method) => {
      if (method === 'turn/start' && notLoaded) { notLoaded = false; throw new Error('thread not found: th1'); }
      return undefined;
    }
  });
  try {
    const sid = (await call('fish', 'create', {})).value.sessionId;
    sessions.notification('turn/started', { threadId: sid });
    let done = false;
    const p = call('fish', 'prompt', { sessionId: sid, text: '在吗' }).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(done, false, 'queued behind the running turn');
    assert.ok(!calls.some((c) => c.method === 'turn/start'));
    sessions.notification('turn/completed', { threadId: sid });
    const r = await p;
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.deepStrictEqual(calls.filter((c) => /turn\/start|thread\/resume/.test(c.method)).map((c) => c.method), ['turn/start', 'thread/resume', 'turn/start']);
    sessions.notification('thread/deleted', { threadId: sid });
    assert.strictEqual(sessions.owns('fish', sid), false);
  } finally {
    sessions.close();
  }
});

// ---- runner -------------------------------------------------------------------------------

const RUNNER = path.join(__dirname, '..', 'src', 'plugin-host', 'runner.mjs');

test('runner: dsh-fish-shaped plugin finds its home, opens a conversation, prompts it; hosts it reaches are noted', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-sessions-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-sessions-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    export const inject = ['sessionController', 'tools', 'webServer', 'connection']
    export async function apply(ctx) {
      const reg = ctx.get('workspaceRegistry')
      const before = reg.list().map((w) => w.title).join(',')
      const ws = reg.list().find((w) => w.path === '/data/home') || await reg.create('/data/home', '鱼的家')
      const sc = ctx.sessionController
      const { sessionId } = await sc.create({ workspaceId: ws.id })
      await sc.rename({ sessionId, title: '鱼塘' })
      await sc.prompt({ requestId: 'wake-1', sessionId, mode: 'queue', content: [{ type: 'text', text: '醒醒' }] }, new AbortController().signal)
      const { agent } = await sc.resolveAgent(sessionId)
      const trust = ctx.connection.requestRejection({ headers: {} })
      await fetch('http://127.0.0.1:${port}/')
      ctx.logger.info('done ' + JSON.stringify({ before, ws: ws.id, sessionId, agent: agent.id, trust, after: reg.list().length }))
    }`);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const write = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const msgs = [];
  let wsList = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      msgs.push(m);
      if (m.t !== 'call') continue;
      const answer = (value) => write({ t: 'result', id: m.id, ok: true, value });
      if (m.method === 'createWorkspace') { wsList = [{ id: 'p9', path: m.args[0], title: m.args[1], sessionIds: [] }]; answer(wsList[0]); }
      else if (m.method === 'workspaces') answer(wsList);
      else if (m.method === 'create') answer({ sessionId: 'th-home' });
      else answer({ ok: true });
    }
  });
  try {
    write({ t: 'init', name: 'fish', config: {}, services: caps.readyServices(), known: caps.knownServices(), network: true, workspaces: [{ id: 'p0', path: '/data/elsewhere', title: '旧屋', sessionIds: [] }] });
    const t0 = Date.now();
    while (!msgs.some((m) => m.t === 'log' && /^done /.test(m.msg)) && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 30));
    const done = msgs.find((m) => m.t === 'log' && /^done /.test(m.msg));
    assert.ok(done, JSON.stringify(msgs).slice(0, 1500));
    assert.deepStrictEqual(JSON.parse(done.msg.slice(5)), { before: '旧屋', ws: 'p9', sessionId: 'th-home', agent: 'th-home', trust: null, after: 1 });
    assert.deepStrictEqual(msgs.filter((m) => m.t === 'call').map((m) => m.method), ['createWorkspace', 'workspaces', 'create', 'workspaces', 'rename', 'prompt']);
    const prompt = msgs.find((m) => m.t === 'call' && m.method === 'prompt').args[0];
    assert.deepStrictEqual(prompt, { requestId: 'wake-1', sessionId: 'th-home', mode: 'queue', content: [{ type: 'text', text: '醒醒' }] });
    assert.ok(msgs.some((m) => m.t === 'net' && m.host === '127.0.0.1'), 'host noted');
    assert.ok(!msgs.some((m) => m.t === 'want' || m.t === 'missing'));
  } finally {
    write({ t: 'stop' });
    setTimeout(() => child.kill(), 1000).unref();
    server.close();
  }
});

(async () => {
  for (const [name, fn] of pending) {
    try {
      await fn();
      passed++;
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 4).join('\n       ')}`);
    }
  }
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

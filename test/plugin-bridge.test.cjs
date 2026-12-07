'use strict';

/*
 * DSH plugin tools and system-prompt sections (capability C1):
 *   - tool parameter shapes → MCP inputSchema
 *   - the runner side: tools.register / systemPrompt.section announce
 *     themselves, `invoke` executes a tool and renders sections
 *   - the bridge: exposed names, budgets and order of the prompt block,
 *     developerInstructions on thread/start, the MCP entry only while a
 *     back-end is on
 *   - the whole tool path: MCP stdio server → local socket → bridge → plugin,
 *     with the calling conversation matched from the engine notification
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-bridge-'));
process.env.CODEX_AGENT_HOME = HOME;

const caps = require('../src/main/plugin-capabilities.cjs');
const { PluginBridge, SERVER_NAME } = require('../src/main/plugin-bridge.cjs');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

/** A stand-in for PluginHost: plugins `a` and `b` run, invoke answers from `impl`. */
function fakeHost(impl) {
  const host = new EventEmitter();
  host.running = new Set(['a', 'b']);
  host.isRunning = (dir) => host.running.has(dir);
  host.settling = () => false;
  host.calls = [];
  host.invoke = async (dir, cap, method, args) => {
    host.calls.push({ dir, cap, method, args });
    return impl(dir, `${cap}.${method}`, args);
  };
  return host;
}

const reg = (dir, cap, method, args) => caps.call({ dir }, { id: 1, cap, method, args });

// ---- schema -------------------------------------------------------------------------

test('tool parameters: property map, JSON Schema and opaque schemas', async () => {
  const { toJsonSchema, resultText } = await import('../src/plugin-host/tool-schema.mjs');
  assert.deepStrictEqual(toJsonSchema({
    text: { type: 'string', required: true, description: 'what' },
    tags: { type: 'array', items: { type: 'string' } },
    note: 'not a property'
  }), {
    type: 'object',
    properties: { text: { type: 'string', description: 'what' }, tags: { type: 'array', items: { type: 'string' } } },
    required: ['text']
  });
  const js = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false };
  assert.deepStrictEqual(toJsonSchema(js), js);
  assert.deepStrictEqual(toJsonSchema(undefined), { type: 'object', properties: {} });
  class Zodish { constructor() { this._def = {}; } }
  assert.deepStrictEqual(toJsonSchema(new Zodish()), { type: 'object', properties: {}, additionalProperties: true });
  assert.strictEqual(resultText({ ok: true }), '{\n  "ok": true\n}');
  assert.strictEqual(resultText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
});

// ---- runner side ----------------------------------------------------------------------

const RUNNER = path.join(__dirname, '..', 'src', 'plugin-host', 'runner.mjs');

test('runner: register announces tool and section; invoke executes and renders with the conversation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-bridge-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-bridge-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    import { defineTool } from '@deepseek-ai/dsh-tools'
    export const inject = ['tools', 'systemPrompt']
    export function apply(ctx) {
      ctx.tools.register(defineTool({
        name: 'remember',
        description: 'keep a note',
        parameters: { text: { type: 'string', required: true } },
        async execute(args, exec) { return { ok: true, saved: args.text, session: exec.agent.session.id, cwd: exec.session.header.cwd } }
      }))
      ctx.systemPrompt.section({ name: 'persona', order: 10, interpolate: false, text: (c) => 'I am fish; model=' + c.agent.options.model })
      ctx.systemPrompt.context({ name: 'memory', order: 900, text: 'remembered: tea' })
    }`);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const write = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const msgs = [];
  const waiters = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      msgs.push(m);
      if (m.t === 'call') write({ t: 'result', id: m.id, ok: true, value: true });
      for (const w of [...waiters]) if (w.test(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    }
  });
  const next = (test) => new Promise((resolve, reject) => {
    const hit = msgs.find(test);
    if (hit) return resolve(hit);
    waiters.push({ test, resolve });
    setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(msgs)}`)), 8000);
  });
  try {
    write({ t: 'init', name: 'fish', config: {}, services: caps.readyServices(), known: caps.knownServices() });
    await next((m) => m.t === 'ready');
    const calls = msgs.filter((m) => m.t === 'call').map((m) => [m.cap, m.method, m.args[0]]);
    assert.deepStrictEqual(calls, [
      ['tools', 'register', { name: 'remember', description: 'keep a note', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
      ['prompt', 'register', { name: 'persona', kind: 'section', order: 10 }],
      ['prompt', 'register', { name: 'memory', kind: 'context', order: 900 }]
    ]);
    write({ t: 'invoke', id: 50, cap: 'tools', method: 'execute', args: ['remember', { text: 'likes tea' }, { sessionId: 'th1', cwd: '/w', model: 'm' }] });
    const exec = await next((m) => m.t === 'invoked' && m.id === 50);
    assert.strictEqual(exec.ok, true);
    assert.deepStrictEqual(JSON.parse(exec.value), { ok: true, saved: 'likes tea', session: 'th1', cwd: '/w' });
    write({ t: 'invoke', id: 51, cap: 'tools', method: 'execute', args: ['nope', {}, {}] });
    assert.strictEqual((await next((m) => m.t === 'invoked' && m.id === 51)).ok, false);
    // A conversation starts: plugin-wide sections only.
    write({ t: 'invoke', id: 52, cap: 'prompt', method: 'render', args: [{ model: 'deepseek-v4' }] });
    const r = await next((m) => m.t === 'invoked' && m.id === 52);
    assert.deepStrictEqual(r.value, [{ name: 'persona', kind: 'section', order: 10, scope: 'plugin', text: 'I am fish; model=deepseek-v4' }]);
    // A turn starts: plugin-wide contexts.
    write({ t: 'invoke', id: 53, cap: 'prompt', method: 'renderTurn', args: [{ sessionId: 'th1', model: 'deepseek-v4' }] });
    const t = await next((m) => m.t === 'invoked' && m.id === 53);
    assert.deepStrictEqual(t.value, [{ name: 'memory', kind: 'context', order: 900, scope: 'plugin', text: 'remembered: tea' }]);
  } finally {
    write({ t: 'stop' });
    setTimeout(() => child.kill(), 1000).unref();
  }
});

// ---- bridge ---------------------------------------------------------------------------

test('bridge: names collide only across plugins; stopped plugins drop out', async () => {
  const host = fakeHost(() => null);
  const bridge = new PluginBridge({ host });
  try {
    await reg('a', 'tools', 'register', [{ name: 'remember', description: 'A', inputSchema: { type: 'object', properties: {} } }]);
    await reg('a', 'tools', 'register', [{ name: 'diary', description: 'D' }]);
    await reg('b', 'tools', 'register', [{ name: 'remember', description: 'B' }]);
    assert.deepStrictEqual(bridge.toolList().map((t) => t.exposed).sort(), ['a__remember', 'b__remember', 'diary']);
    host.running.delete('b');
    assert.deepStrictEqual(bridge.toolList().map((t) => t.exposed).sort(), ['diary', 'remember']);
    host.emit('exited', 'a');
    assert.deepStrictEqual(bridge.toolList(), []);
    assert.deepStrictEqual(bridge.summary('a'), { tools: [], sections: 0, perTurn: false });
  } finally {
    bridge.close();
  }
});

test('bridge: prompt block orders sections before context, caps each plugin and the total, appends to developerInstructions', async () => {
  const host = fakeHost((dir) => (dir === 'a'
    ? [{ name: 'mem', kind: 'context', order: 1, text: 'CTX-A' }, { name: 'persona', kind: 'section', order: 50, text: 'PERSONA-A' }, { name: 'empty', kind: 'section', order: 1, text: '  ' }]
    : [{ name: 'big', kind: 'section', order: 1, text: 'x'.repeat(9000) }]));
  const bridge = new PluginBridge({ host, installed: () => [{ dir: 'a', name: 'dsh-fish-memory' }] });
  try {
    await reg('a', 'prompt', 'register', [{ name: 'persona', kind: 'section', order: 50 }]);
    await reg('b', 'prompt', 'register', [{ name: 'big', kind: 'section', order: 1 }]);
    const block = await bridge.promptBlock({ cwd: '/w', model: 'm' });
    assert.match(block, /^# Plugin instructions \(DeepSeek Harness\)/);
    assert.match(block, /the user's instructions win/);
    assert.ok(block.indexOf('## dsh-fish-memory') < block.indexOf('PERSONA-A'));
    assert.ok(block.indexOf('PERSONA-A') < block.indexOf('CTX-A'), 'sections before context');
    assert.match(block, /## b\n\nx{4000}\n…（超出长度，已截断）/);
    assert.deepStrictEqual(host.calls.map((c) => [c.dir, c.cap, c.method, c.args[0].cwd]), [['a', 'prompt', 'render', '/w'], ['b', 'prompt', 'render', '/w']]);
    const p = await bridge.withPrompt({ cwd: '/w', model: 'm', developerInstructions: 'OWN' });
    assert.ok(p.developerInstructions.startsWith('OWN\n\n# Plugin instructions'));
    host.running.clear();
    const same = { cwd: '/w' };
    assert.strictEqual(await bridge.withPrompt(same), same, 'no running plugin: params untouched');
  } finally {
    bridge.close();
  }
});

test('bridge: a plugin that fails to render is left out, the conversation still starts', async () => {
  const host = fakeHost((dir) => { if (dir === 'a') throw new Error('boom'); return [{ name: 's', kind: 'section', text: 'OK-B' }]; });
  const bridge = new PluginBridge({ host });
  try {
    await reg('a', 'prompt', 'register', [{ name: 's', kind: 'section' }]);
    await reg('b', 'prompt', 'register', [{ name: 's', kind: 'section' }]);
    const p = await bridge.withPrompt({});
    assert.match(p.developerInstructions, /OK-B/);
    assert.doesNotMatch(p.developerInstructions, /## a/);
  } finally {
    bridge.close();
  }
});

test('bridge: the MCP entry exists only while some back-end is on', () => {
  const bridge = new PluginBridge({ host: fakeHost(() => null) });
  try {
    assert.strictEqual(bridge.mcpServer({ pluginHost: {} }), null);
    assert.strictEqual(bridge.mcpServer({ pluginHost: { a: { on: false } } }), null);
    assert.strictEqual(bridge.mcpServer({ pluginHost: { a: { on: true } } }, { supported: false }), null);
    const e = bridge.mcpServer({ pluginHost: { a: { on: true } } });
    assert.strictEqual(e.name, SERVER_NAME);
    assert.strictEqual(e.env.ELECTRON_RUN_AS_NODE, '1');
    assert.ok(e.env.COCODE_PLUGIN_TOOLS_TOKEN.length >= 32);
    assert.ok(fs.existsSync(e.args[0]));
  } finally {
    bridge.close();
  }
});

// ---- the whole tool path ----------------------------------------------------------------

test('MCP server → socket → bridge → plugin: list, call with the conversation, list_changed, bad token refused', async () => {
  const host = fakeHost((dir, what, args) => {
    if (what === 'tools.execute') return `ran ${args[0]} for ${args[2].sessionId || '?'} in ${args[2].cwd || '?'} with ${JSON.stringify(args[1])}`;
    return null;
  });
  const bridge = new PluginBridge({ host });
  await bridge.listen();
  await reg('a', 'tools', 'register', [{ name: 'remember', description: 'keep a note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }]);
  const entry = bridge.mcpServer({ pluginHost: { a: { on: true } } });

  const start = (env) => {
    const child = spawn(process.execPath, entry.args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const got = [];
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
    });
    const rpc = (id, method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return new Promise((resolve, reject) => {
        const t0 = Date.now();
        const poll = () => {
          const hit = got.find((m) => m.id === id);
          if (hit) return resolve(hit);
          if (Date.now() - t0 > 8000) return reject(new Error(`no answer to ${method}: ${JSON.stringify(got)}`));
          setTimeout(poll, 20);
        };
        poll();
      });
    };
    return { child, got, rpc };
  };

  const ok = start(entry.env);
  const bad = start({ ...entry.env, COCODE_PLUGIN_TOOLS_TOKEN: 'x'.repeat(48) });
  try {
    const init = await ok.rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
    assert.deepStrictEqual(init.result.capabilities, { tools: { listChanged: true } });
    const list = await ok.rpc(2, 'tools/list', {});
    assert.deepStrictEqual(list.result.tools, [{ name: 'remember', description: 'keep a note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }]);

    bridge.notification('thread/started', { thread: { id: 'th-9', cwd: '/proj', model: 'm' } });
    bridge.notification('item/started', { threadId: 'th-9', item: { type: 'mcpToolCall', server: SERVER_NAME, tool: 'remember' } });
    const call = await ok.rpc(3, 'tools/call', { name: 'remember', arguments: { text: 'tea' } });
    assert.deepStrictEqual(call.result, { content: [{ type: 'text', text: 'ran remember for th-9 in /proj with {"text":"tea"}' }], isError: false });

    const missing = await ok.rpc(4, 'tools/call', { name: 'gone', arguments: {} });
    assert.strictEqual(missing.result.isError, true);

    await reg('a', 'tools', 'register', [{ name: 'diary', description: 'd' }]);
    const t0 = Date.now();
    while (!ok.got.some((m) => m.method === 'notifications/tools/list_changed') && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 30));
    assert.ok(ok.got.some((m) => m.method === 'notifications/tools/list_changed'), 'list_changed pushed');

    const refused = await bad.rpc(1, 'tools/list', {});
    assert.deepStrictEqual(refused.result.tools, [], 'a wrong token gets nothing');
  } finally {
    ok.child.stdin.end();
    bad.child.stdin.end();
    bridge.close();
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

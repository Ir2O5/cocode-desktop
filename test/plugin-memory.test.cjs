'use strict';

/*
 * Capability C2 for DSH plugin back-ends (memory plugins):
 *   - llm: Chat Completions on the agent's endpoint, per-plugin daily budget,
 *     what is billed, model choice
 *   - message text reaches only plugins allowed to read the conversation
 *   - per-turn context: agents per conversation, agent/inbox/inserted, per-agent
 *     prompt entries, <plugin_context> before what the user typed
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-memory-'));
process.env.CODEX_AGENT_HOME = HOME;

const caps = require('../src/main/plugin-capabilities.cjs');
const { PluginLlm, toMessages } = require('../src/main/plugin-llm.cjs');
const { PluginBridge } = require('../src/main/plugin-bridge.cjs');
const { redact } = require('../src/main/plugin-host.cjs');
const { createTranslator } = require('../src/shared/dsh-events.js');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

// ---- llm ---------------------------------------------------------------------------------

function sse(chunks) {
  const body = chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeLlm({ settings = {}, fetchImpl, models = [{ id: 'deepseek-v4' }, { id: 'deepseek-v4-flash' }] } = {}) {
  const file = path.join(HOME, `usage-${Math.random().toString(36).slice(2)}.json`);
  const seen = [];
  const llm = new PluginLlm({
    settings: () => ({ model: 'deepseek-v4', pluginHost: {}, ...settings }),
    listModels: async () => models,
    endpoint: async () => ({ baseUrl: 'http://127.0.0.1:9/v1/', apiKey: 'local-key' }),
    fetch: async (url, init) => { seen.push({ url, init, body: JSON.parse(init.body) }); return fetchImpl(url, init); },
    usageFile: file
  });
  return { llm, seen, file };
}

test('toMessages: DSH system and block content → Chat Completions messages', () => {
  assert.deepStrictEqual(toMessages({
    system: [{ type: 'text', text: 'be brief' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image' }] }, { role: 'assistant', content: 'yo' }, { role: 'tool', content: 'x' }, null]
  }), [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }, { role: 'user', content: 'x' }]);
});

test('complete: streams from the endpoint, bills reported usage, keeps the key out of the plugin', async () => {
  const { llm, seen, file } = makeLlm({
    fetchImpl: async () => sse([
      { choices: [{ delta: { content: '记住' } }] },
      { choices: [{ delta: { content: '了' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 } },
      '[DONE]'
    ])
  });
  try {
    const r = await caps.call({ dir: 'mem' }, { id: 1, cap: 'llm', method: 'complete', args: [{ model: 'deepseek-v4-flash', system: 'sys', messages: [{ role: 'user', content: 'hello' }], maxTokens: 99999, temperature: 0.1 }] });
    assert.deepStrictEqual(r, { t: 'result', id: 1, ok: true, value: { text: '记住了', model: 'deepseek-v4-flash', usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 }, finish: 'stop' } });
    assert.strictEqual(seen[0].url, 'http://127.0.0.1:9/v1/chat/completions');
    assert.strictEqual(seen[0].init.headers.Authorization, 'Bearer local-key');
    assert.strictEqual(seen[0].body.max_tokens, 4096, 'output capped');
    assert.strictEqual(seen[0].body.temperature, 0.1);
    assert.deepStrictEqual(llm.usageOf('mem'), { tokens: 35, calls: 1, limit: caps.LIMITS.dailyTokens });
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf-8')).mem.tokens, 35);
  } finally {
    llm.close();
  }
});

test('complete: a model the account does not offer falls back to the user\'s model; JSON answers work too', async () => {
  const { llm, seen } = makeLlm({
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } })
  });
  try {
    const r = await caps.call({ dir: 'mem' }, { id: 2, cap: 'llm', method: 'complete', args: [{ provider: 'deepseek', model: 'some-dsh-only-model', messages: [{ role: 'user', content: '一二三四五六' }] }] });
    assert.strictEqual(r.value.text, 'ok');
    assert.strictEqual(seen[0].body.model, 'deepseek-v4');
    // No usage reported: estimated from characters.
    assert.strictEqual(llm.usageOf('mem').tokens, Math.ceil((6 + 2) / 2));
  } finally {
    llm.close();
  }
});

test('budget: refused at the limit, 0 means never, failed requests are not billed', async () => {
  let n = 0;
  const { llm, seen } = makeLlm({
    settings: { pluginHost: { mem: { on: true, dailyTokens: 40 }, off: { on: true, dailyTokens: 0 } } },
    fetchImpl: async () => (++n === 1
      ? new Response('upstream down', { status: 502 })
      : sse([{ choices: [{ delta: { content: 'x' } }] }, { choices: [], usage: { total_tokens: 50 } }]))
  });
  try {
    const call = (dir) => caps.call({ dir }, { id: 3, cap: 'llm', method: 'complete', args: [{ messages: [{ role: 'user', content: 'hi' }] }] });
    const failedCall = await call('mem');
    assert.strictEqual(failedCall.ok, false);
    assert.match(failedCall.error.message, /HTTP 502）：upstream down/);
    assert.strictEqual(llm.usageOf('mem').tokens, 0, 'a 502 costs nothing');
    assert.strictEqual((await call('mem')).ok, true);
    assert.strictEqual(llm.usageOf('mem').tokens, 50);
    const over = await call('mem');
    assert.strictEqual(over.error.code, 'EBUDGET');
    assert.match(over.error.message, /今天的模型额度（40 token）已用完/);
    const never = await call('off');
    assert.strictEqual(never.error.code, 'EBUDGET');
    assert.strictEqual(seen.length, 2, 'refused calls never reach the endpoint');
  } finally {
    llm.close();
  }
});

// ---- message text -------------------------------------------------------------------------

test('message text reaches only plugins allowed to read the conversation; never tool arguments', () => {
  const tr = createTranslator();
  const recs = tr.notification('item/completed', { threadId: 't1', turnId: 'u1', item: { type: 'userMessage', id: 'i1', content: [{ type: 'text', text: '<plugin_context>\nmem\n</plugin_context>\n我喜欢喝茶' }] } });
  const user = recs.find((r) => r.event && r.event.type === 'user/message');
  assert.strictEqual(user.event.data.text, '我喜欢喝茶', 'injected context is not the user\'s words');
  assert.deepStrictEqual(redact(user).event.data, { turn: user.event.data.turn });
  const full = redact(user, { content: true }).event.data;
  assert.strictEqual(full.text, '我喜欢喝茶');
  assert.deepStrictEqual(full.message, { role: 'user', content: [{ type: 'text', text: '我喜欢喝茶' }] });
  const tool = { sessionId: 't1', header: {}, event: { type: 'tool/call', seq: 1, time: 0, data: { turn: 'u1', callId: 'c', name: 'bash', args: { command: 'cat ~/.ssh/id_rsa' } } } };
  assert.deepStrictEqual(redact(tool, { content: true }).event.data, { turn: 'u1', callId: 'c', name: 'bash' });
});

// ---- per-turn context (bridge) -----------------------------------------------------------------

test('withTurnContext: <plugin_context> before the typed text; the typed text only for allowed plugins', async () => {
  const host = new EventEmitter();
  host.isRunning = () => true;
  host.settling = () => false;
  host.readsContent = (dir) => dir === 'mem';
  const asked = [];
  host.invoke = async (dir, cap, method, args) => {
    asked.push({ dir, method, input: args[0].input, sessionId: args[0].sessionId });
    return [{ name: 'r', kind: 'context', order: 1, text: dir === 'mem' ? `recall: ${args[0].input}` : 'ambient' }];
  };
  const bridge = new PluginBridge({ host, installed: () => [{ dir: 'mem', name: 'dsh-fish-memory' }] });
  try {
    await caps.call({ dir: 'mem' }, { id: 1, cap: 'prompt', method: 'watch', args: [] });
    await caps.call({ dir: 'mood' }, { id: 2, cap: 'prompt', method: 'register', args: [{ name: 'r', kind: 'context', order: 1 }] });
    await caps.call({ dir: 'idle' }, { id: 3, cap: 'prompt', method: 'register', args: [{ name: 's', kind: 'section', order: 1 }] });
    const input = [{ type: 'text', text: '我喜欢喝茶', text_elements: [] }];
    const out = await bridge.withTurnContext({ threadId: 'th1', model: 'm', input });
    assert.deepStrictEqual(asked.map((a) => [a.dir, a.method, a.sessionId, a.input]).sort(), [['mem', 'renderTurn', 'th1', '我喜欢喝茶'], ['mood', 'renderTurn', 'th1', '']]);
    assert.strictEqual(out.input.length, 2);
    assert.deepStrictEqual(out.input[1], input[0]);
    const block = out.input[0].text;
    assert.match(block, /^<plugin_context>\n/);
    assert.match(block, /<\/plugin_context>\n$/);
    assert.match(block, /## dsh-fish-memory\nrecall: 我喜欢喝茶/);
    assert.match(block, /## mood\nambient/);
    // What the window shows (thread.js userText) and what plugins read (dsh-events) both drop it.
    assert.strictEqual(out.input.map((i) => i.text).join('\n').replace(/<plugin_context>[\s\S]*?<\/plugin_context>\s*/g, ''), '我喜欢喝茶');
    const noThread = { input };
    assert.strictEqual(await bridge.withTurnContext(noThread), noThread, 'no thread: untouched');
  } finally {
    bridge.close();
  }
});

// ---- runner: agents, inbox, per-agent entries, llm --------------------------------------------

const RUNNER = path.join(__dirname, '..', 'src', 'plugin-host', 'runner.mjs');

test('runner: a memory plugin mounts per conversation, hears the new message, adds recall for that turn, calls the model', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-memory-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-memory-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    export const inject = ['agents', 'systemPrompt', 'llm', 'tools', 'sessionTitle', 'timer']
    export function apply(ctx) {
      const mounted = new Map()
      ctx.timer.setInterval(() => {
        for (const agent of ctx.agents.list()) {
          if (mounted.has(agent.id)) continue
          const state = { query: '' }
          agent.ctx.on('agent/inbox/inserted', (p) => { state.query = p.message.content[0].text })
          agent.ctx.systemPrompt.section({ name: 'memory-hint', order: 89990, text: () => 'use remember' })
          agent.ctx.systemPrompt.context({ name: 'memory', order: 900, text: () => state.query ? 'recall for ' + state.query + ' (seen ' + agent.session.snapshotEvents().length + ')' : '' })
          mounted.set(agent.id, state)
        }
      }, 100)
      ctx.tools.register({ name: 'summarize', parameters: {}, async execute() {
        let out = ''
        for await (const c of ctx.llm.stream({ messages: [{ role: 'user', content: 'sum' }] })) {
          if (c.type === 'text-delta') out += c.text
          if (c.type === 'finish' && c.reason.kind === 'error') out += '[' + c.reason.code + ']'
        }
        const providers = ctx.llm.listProviders().map((p) => p.id).join(',')
        const def = ctx.get('agentDefaultModel').currentSelection()
        return out + '|' + providers + '|' + def.model
      } })
    }`);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const write = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const msgs = [];
  let llmCalls = 0;
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      msgs.push(m);
      if (m.t !== 'call') continue;
      if (m.cap === 'llm' && m.method === 'complete') {
        llmCalls++;
        write(llmCalls === 1 ? { t: 'result', id: m.id, ok: true, value: { text: 'tea lover', model: 'deepseek-v4' } } : { t: 'result', id: m.id, ok: false, error: { code: 'EBUDGET', message: 'used up' } });
      } else {
        write({ t: 'result', id: m.id, ok: true, value: true });
      }
    }
  });
  const next = (pred, ms = 8000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const poll = () => {
      const hit = msgs.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) return reject(new Error(`timeout; got ${JSON.stringify(msgs).slice(0, 1500)}`));
      setTimeout(poll, 20);
    };
    poll();
  });
  try {
    write({ t: 'init', name: 'mem', config: {}, services: caps.readyServices(), known: caps.knownServices(), models: { provider: 'cocode', model: 'deepseek-v4', providers: [{ id: 'cocode', name: 'CoCode' }] } });
    await next((m) => m.t === 'ready');
    // A conversation the stream already showed, with the text the grant allows.
    write({ t: 'event', session: { id: 'old', header: { id: 'old', cwd: 'proj' } }, event: { type: 'user/message', seq: 1, time: 0, data: { turn: 'u0', text: 'hi', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } } } });
    await next((m) => m.t === 'call' && m.cap === 'prompt' && m.method === 'watch');
    // A brand-new conversation's first turn: the runner waits for the plugin to notice it.
    write({ t: 'invoke', id: 70, cap: 'prompt', method: 'renderTurn', args: [{ sessionId: 'fresh', model: 'deepseek-v4', input: '我喜欢喝茶' }] });
    const first = await next((m) => m.t === 'invoked' && m.id === 70);
    assert.deepStrictEqual(first.value, [
      { name: 'memory-hint', kind: 'section', order: 89990, scope: 'agent', text: 'use remember' },
      { name: 'memory', kind: 'context', order: 900, scope: 'agent', text: 'recall for 我喜欢喝茶 (seen 0)' }
    ]);
    // The older conversation has its own entries and its event history.
    write({ t: 'invoke', id: 71, cap: 'prompt', method: 'renderTurn', args: [{ sessionId: 'old', input: '再来一杯' }] });
    const old = await next((m) => m.t === 'invoked' && m.id === 71);
    assert.strictEqual(old.value[1].text, 'recall for 再来一杯 (seen 1)');
    // Plugin-wide start-of-conversation render does not include per-conversation entries.
    write({ t: 'invoke', id: 72, cap: 'prompt', method: 'render', args: [{}] });
    assert.deepStrictEqual((await next((m) => m.t === 'invoked' && m.id === 72)).value, []);
    // llm through the app; a refused call ends the stream with an error finish.
    write({ t: 'invoke', id: 73, cap: 'tools', method: 'execute', args: ['summarize', {}, { sessionId: 'old' }] });
    assert.strictEqual((await next((m) => m.t === 'invoked' && m.id === 73)).value, 'tea lover|cocode|deepseek-v4');
    write({ t: 'invoke', id: 74, cap: 'tools', method: 'execute', args: ['summarize', {}, { sessionId: 'old' }] });
    assert.strictEqual((await next((m) => m.t === 'invoked' && m.id === 74)).value, '[EBUDGET]|cocode|deepseek-v4');
    // Disposing a conversation drops its entries.
    write({ t: 'disposed', id: 'fresh' });
    await next((m) => m.t === 'call' && m.cap === 'prompt' && m.method === 'unregister' && m.args[1] === 'fresh');
    assert.ok(!msgs.some((m) => m.t === 'want'), JSON.stringify(msgs.filter((m) => m.t === 'want')));
  } finally {
    write({ t: 'stop' });
    setTimeout(() => child.kill(), 1000).unref();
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

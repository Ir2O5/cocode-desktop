'use strict';

/*
 * A model whose real window is smaller than the configured one must not leave the
 * user stuck: the gateway turns every provider's "too long" into the form codex
 * recovers from, remembers the real window, and ContextGuard compacts and re-sends
 * the turn once. Claude threads get a working "立即压缩" too.
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-ctx-'));

const cw = require('../src/main/context-windows.cjs');
const overflow = require('../src/main/account/overflow.cjs');
const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
const { ContextGuard } = require('../src/main/context-guard.cjs');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8');

// ---- recognising an overflow ------------------------------------------------------

test('provider overflow messages are recognised and the real window is read', () => {
  const cases = [
    ["This model's maximum context length is 131072 tokens. However, you requested 140000 tokens.", 131072],
    ['prompt is too long: 210000 tokens > 200000 maximum', 200000],
    ['Your input exceeds the context window of this model.', null],
    ['Input is too long for requested model.', null],
    ['The input token count (1048577) exceeds the maximum number of tokens allowed (1,048,576).', 1048576],
    ['context_length_exceeded', null],
    ['输入内容超出模型上下文上限', null]
  ];
  for (const [msg, limit] of cases) {
    assert.ok(cw.isOverflow(msg), `not recognised: ${msg}`);
    if (limit) assert.strictEqual(cw.parseLimit(msg), limit, msg);
  }
});

test('rate limits and other errors are not overflows', () => {
  for (const msg of ['Rate limit reached: 200000 tokens per minute', 'insufficient quota', 'Invalid API key', 'model not found', '余额不足']) {
    assert.ok(!cw.isOverflow(msg), `false positive: ${msg}`);
  }
});

test('the learned window keeps the smallest value and shapes the thread config', () => {
  assert.ok(cw.learn('deepseek-x', 131072));
  assert.ok(!cw.learn('deepseek-x', 200000), 'a larger value never widens it');
  assert.deepStrictEqual(cw.all(), { 'deepseek-x': 131072 });
  const s = { contextWindow: 1000000, autoCompactPercent: 80 };
  assert.deepStrictEqual(cw.threadConfig(s, 'deepseek-x'), { model_context_window: 131072, model_auto_compact_token_limit: Math.round(131072 * 0.95 * 0.8) });
  assert.deepStrictEqual(cw.threadConfig(s, 'other'), { model_context_window: 1000000, model_auto_compact_token_limit: 760000 });
  // Every model compacts exactly where the setting says: no hidden per-model cap.
  for (const m of ['gemini-3.7-flash', 'Deepseek-v4.1-flash', 'Claude-Opus-5.5']) {
    assert.strictEqual(cw.threadConfig(s, m).model_auto_compact_token_limit, 760000, m);
  }
});

test('automations use the same thread config', () => {
  const src = read('src/main/automations.cjs');
  assert.ok(/const model = run\.model \|\| settings\.model/.test(src), 'a task may name its own model');
  assert.ok(/contextWindows\.threadConfig\(settings, model\)/.test(src));
});

// ---- the recognised shape ---------------------------------------------------------

test('an HTTP overflow becomes an SSE response.failed with the recognised code', () => {
  const hit = overflow.classifyError(400, JSON.stringify({ error: { message: "This model's maximum context length is 131072 tokens.", code: 'invalid_request_error' } }));
  assert.deepStrictEqual(hit, { message: "This model's maximum context length is 131072 tokens.", limit: 131072 });
  assert.strictEqual(overflow.classifyError(400, '{"error":{"message":"Invalid model"}}'), null);
  assert.strictEqual(overflow.classifyError(500, '{"error":{"message":"context length exceeded"}}'), null, 'server errors are not ours to rewrite');
  const events = overflow.sseFailure(hit.message).trim().split('\n\n').map((b) => JSON.parse(b.split('\n').find((l) => l.startsWith('data:')).slice(5)));
  assert.deepStrictEqual(events.map((e) => e.type), ['response.created', 'response.failed']);
  assert.strictEqual(events[1].response.error.code, 'context_length_exceeded');
});

test('a streamed failure under another code gets the recognised code', async () => {
  const seen = [];
  const tr = overflow.fixStream((info) => seen.push(info));
  const failed = { type: 'response.failed', response: { status: 'failed', error: { code: 'invalid_prompt', message: 'prompt is too long: 210000 tokens > 200000 maximum' } } };
  let out = '';
  tr.on('data', (c) => { out += c; });
  tr.end(`event: response.created\ndata: {"type":"response.created"}\n\nevent: response.failed\ndata: ${JSON.stringify(failed)}\n\n`);
  await new Promise((r) => tr.on('end', r));
  assert.ok(out.includes('"code":"context_length_exceeded"'), out);
  assert.deepStrictEqual(seen, [{ message: failed.response.error.message, limit: 200000 }]);
});

// ---- through the proxy ------------------------------------------------------------

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

test('proxy: overflow is rewritten and reported; other errors pass through', async () => {
  let answer = 'overflow';
  const upstream = http.createServer((req, res) => {
    if (req.method !== 'POST') return res.end();
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: answer === 'overflow' ? "This model's maximum context length is 65536 tokens." : 'Invalid model name' } }));
    });
  });
  const up = await listen(upstream);
  const reports = [];
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}/v1`, getAccessToken: async () => 'k', deltaUpload: false, onContextOverflow: (i) => reports.push(i) });
  await proxy.start();
  const post = () => fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { Authorization: `Bearer ${proxy.localKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'my-128k', stream: true, input: [] }) });
  let res = await post();
  const text = await res.text();
  assert.strictEqual(res.status, 200);
  assert.ok(/text\/event-stream/.test(res.headers.get('content-type')));
  assert.ok(text.includes('response.failed') && text.includes('context_length_exceeded'), text);
  assert.deepStrictEqual(reports.map((r) => [r.model, r.limit]), [['my-128k', 65536]]);
  answer = 'other';
  res = await post();
  assert.strictEqual(res.status, 400, 'an unrelated 400 stays a 400');
  assert.ok((await res.text()).includes('Invalid model name'));
  proxy.stop();
  upstream.close();
});

// ---- compact and re-send ----------------------------------------------------------

function fakeEngine() {
  const e = new EventEmitter();
  e.calls = [];
  e.request = async (method, params) => {
    e.calls.push([method, params]);
    if (method === 'thread/compact/start') setImmediate(() => e.emit('notification', 'turn/completed', { threadId: params.threadId, turn: { id: 'c1', status: 'completed' } }));
    return {};
  };
  return e;
}
const exceeded = { status: 'failed', error: { message: "Codex ran out of room in the model's context window.", codexErrorInfo: 'contextWindowExceeded' } };
const tick = () => new Promise((r) => setTimeout(r, 20));

test('a turn that ran out of context is compacted and re-sent once', async () => {
  const engine = fakeEngine();
  const guard = new ContextGuard({ engine });
  const phases = [];
  for (const p of ['recovering', 'recovered', 'failed']) guard.on(p, () => phases.push(p));
  const params = { threadId: 'th', input: [{ type: 'text', text: 'hi' }], clientUserMessageId: 'u1', model: 'm' };
  guard.remember(params);
  engine.emit('notification', 'turn/completed', { threadId: 'th', turn: exceeded });
  await tick();
  assert.deepStrictEqual(engine.calls.map((c) => c[0]), ['thread/compact/start', 'turn/start']);
  const resent = engine.calls[1][1];
  assert.deepStrictEqual(resent.input, params.input);
  assert.ok(!('clientUserMessageId' in resent), 'the retry is a new user item');
  assert.deepStrictEqual(phases, ['recovering', 'recovered']);
  // The re-sent turn fails the same way: no second attempt.
  engine.emit('notification', 'turn/completed', { threadId: 'th', turn: exceeded });
  await tick();
  assert.strictEqual(engine.calls.length, 2);
  assert.deepStrictEqual(phases, ['recovering', 'recovered', 'failed']);
  // A new message from the user gets its own attempt.
  guard.remember({ threadId: 'th', input: [] });
  engine.emit('notification', 'turn/completed', { threadId: 'th', turn: exceeded });
  await tick();
  assert.strictEqual(engine.calls.length, 4);
});

test('other failures are left alone', async () => {
  const engine = fakeEngine();
  const guard = new ContextGuard({ engine });
  guard.remember({ threadId: 'th', input: [] });
  engine.emit('notification', 'turn/completed', { threadId: 'th', turn: { status: 'failed', error: { message: 'boom', codexErrorInfo: 'other' } } });
  engine.emit('notification', 'turn/completed', { threadId: 'th', turn: { status: 'completed' } });
  await tick();
  assert.strictEqual(engine.calls.length, 0);
});

test('the wiring: main remembers turns, renderer plans for the learned window', () => {
  const main = read('src/main.cjs');
  // Recovery runs after compaction. An unchanged memory snapshot may have been
  // omitted from the live send, but the retry must use the full original input.
  assert.ok(/contextGuard\.remember\(\{ \.\.\.clean, input: fullTurn\.input \}\)/.test(main));
  assert.ok(main.indexOf('const fullTurn = params;') < main.indexOf('if (delivery) params = delivery.params;'));
  assert.ok(/onContextOverflow/.test(main));
  const app = require('./renderer-source.cjs').appSource();
  assert.ok(/S\.learnedWindows\[modelId\]/.test(app), 'effective window uses learned windows');
  assert.ok(/cfg\.model_context_window = w/.test(app));
  assert.ok(/ran out of room in the model's context window/.test(read('src/renderer/thread.js')), 'friendly message');
  assert.ok(/CoCode 会自动压缩较早的对话/.test(app), 'the ring says CoCode, not Codex');
});

// ---- Claude: 立即压缩 ----------------------------------------------------------------

test('opencode threads compact through summarize and show a divider', async () => {
  const engine = new ClaudeEngine({ settings: () => ({ model: 'claude-x', retry: {} }) });
  engine.threads = [{ id: 'ses_1', cwd: '/tmp', model: 'claude-x' }];
  let saved = [];
  engine._turns = () => [];
  engine._saveTurns = (_id, turns) => { saved = turns; };
  engine._usageForAsync = async () => null;
  const calls = [];
  const entry = { sessions: new Set(['ses_1']) };
  engine.sessionConn.set('ses_1', entry);
  engine._http = async (...args) => { calls.push(args); return true; };
  const notes = [];
  engine.on('notification', (m, p) => notes.push([m, p]));
  await engine.request('thread/compact/start', { threadId: 'ses_1' });
  assert.strictEqual(calls[0][1], 'POST');
  assert.strictEqual(calls[0][2], '/session/ses_1/summarize');
  assert.deepStrictEqual(calls[0][4], { providerID: 'anthropic', modelID: 'claude-x', auto: false });
  assert.ok(calls[0][5] >= 60000, 'summarizing gets minutes, not the default 30 s');
  const done = notes.find((n) => n[0] === 'turn/completed')[1].turn;
  assert.strictEqual(done.status, 'completed');
  assert.deepStrictEqual(done.items.map((i) => i.type), ['contextCompaction']);
  assert.strictEqual(saved.length, 1, 'kept in the thread history');
  engine.state.set('ses_1', {});
  await assert.rejects(engine.request('thread/compact/start', { threadId: 'ses_1' }), /当前任务结束后/);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.stack || err.message}`);
    }
  }
  fs.rmSync(process.env.CODEX_AGENT_HOME, { recursive: true, force: true });
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

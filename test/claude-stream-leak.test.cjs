'use strict';

/*
 * A Claude stream that opens with its own reasoning written as text (a stray
 * "？" / "，" / U+FFFD first, then "Wait - no such instruction exists") is dropped
 * by the proxy before the client sees a byte, and the request is sent again.
 * See stream-leak.cjs for the measurements behind this.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-leak-'));

const assert = require('assert');
const http = require('http');
const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
const { inspectStart, judgeFirstText, unwrapEarlyError } = require('../src/main/account/stream-leak.cjs');

const ev = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
const start = (index, type) => ev('content_block_start', { index, content_block: type === 'text' ? { type, text: '' } : { type, thinking: '' } });
const delta = (index, kind, value) => ev('content_block_delta', { index, delta: kind === 'text' ? { type: 'text_delta', text: value } : { type: 'thinking_delta', thinking: value } });
const stop = (index) => ev('content_block_stop', { index });
const head = ev('message_start', { message: { id: 'm', role: 'assistant', content: [] } });
const tail = ev('message_delta', { delta: { stop_reason: 'end_turn' } }) + ev('message_stop', {});
const textBlock = (initial, ...pieces) => ev('content_block_start', { index: 0, content_block: { type: 'text', text: initial } })
  + pieces.map(piece => delta(0, 'text', piece)).join('') + stop(0);

const signature = ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'opaque-fixture' } });
const healthy = head + start(0, 'thinking') + delta(0, 'thinking', 'hm') + signature + stop(0) + start(1, 'text') + delta(1, 'text', '喵～你好') + stop(1) + tail;
const leakedStray = head + start(0, 'text') + delta(0, 'text', '？') + delta(0, 'text', 'Wait — no such instruction exists.') + stop(0) + tail;
const leakedTag = head + start(0, 'text') + delta(0, 'text', '<') + delta(0, 'text', 'thinking_mode> the user said hi') + stop(0) + tail;
const plainText = head + start(0, 'text') + delta(0, 'text', '你好') + stop(0) + tail;

function responseOf(chunks) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === 'string' ? enc.encode(c) : c);
      controller.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function readAll(response) {
  return Buffer.from(await response.arrayBuffer()).toString('utf8');
}

async function assertOpening(body, leaked) {
  const seen = await inspectStart(responseOf([body]));
  assert.strictEqual(seen.leaked, leaked);
  if (!leaked) assert.strictEqual(await readAll(seen.response), body);
}

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

async function runProxy(script, options = {}) {
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    // The proxy pre-warms its connection with a HEAD request; that is not a model call.
    if (req.method !== 'POST') { res.writeHead(204); res.end(); return; }
    req.resume();
    req.on('end', () => {
      const body = script[Math.min(hits, script.length - 1)];
      hits++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(body);
    });
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}`, getAccessToken: async () => 't', deltaUpload: false, ...options });
  await proxy.start();
  const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': proxy.localKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  });
  const text = await res.text();
  proxy.stop();
  upstream.close();
  return { status: res.status, headers: res.headers, text, hits };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('judgeFirstText waits for the entire known signature instead of guessing from punctuation', () => {
  for (const mark of ['？', '，', '?', ',', '\uFFFD']) {
    assert.strictEqual(judgeFirstText(mark), null);
    assert.strictEqual(judgeFirstText(mark + 'Wait'), null);
    assert.strictEqual(judgeFirstText(mark + 'Wait — no such instruction exist'), null);
    assert.strictEqual(judgeFirstText(mark + 'Wait — no such instruction exists.'), 'leak');
    assert.strictEqual(judgeFirstText(mark + 'Wait — no such file exists.'), 'ok');
  }
  assert.strictEqual(judgeFirstText('<'), null, 'a lone "<" may start the tag or an HTML answer');
  assert.strictEqual(judgeFirstText('<thinking'), null);
  assert.strictEqual(judgeFirstText('<thinking_mode>'), 'leak');
  assert.strictEqual(judgeFirstText('<div>'), 'ok');
  assert.strictEqual(judgeFirstText('喵～'), 'ok');
  assert.strictEqual(judgeFirstText('...'), 'ok');
});

test('inspectStart replays a healthy stream byte for byte', async () => {
  const seen = await inspectStart(responseOf([healthy]));
  assert.strictEqual(seen.leaked, false);
  assert.strictEqual(await readAll(seen.response), healthy);
});

test('early headers unwrap only an explicit terminal error before any model event', async () => {
  const err = ev('error', { error: { type: 'api_error', code: 'claude_invalid_stream_opening', message: '异常正文' } });
  const prefix = ': keepalive\r\n\r\n' + ev('ping', {});
  const bytes = Buffer.from(prefix + err);
  const split = bytes.indexOf(Buffer.from('异')) + 1;
  const out = await unwrapEarlyError(responseOf([bytes.subarray(0, split), bytes.subarray(split)]), 1000);
  assert.equal(out.status, 424);
  assert.equal((await out.json()).error.message, '异常正文');
  for (const body of [prefix + healthy, prefix + ev('error', { error: { type: 'api_error' } }), prefix + head + err]) {
    const response = responseOf([body]);
    assert.equal(await unwrapEarlyError(response, 1000), response);
    assert.equal(await readAll(response), body);
  }
});

test('early-header inspection timeout leaves the pending chunk for the client', async () => {
  let stream;
  const response = new Response(new ReadableStream({ start(controller) { stream = controller; } }));
  const body = Buffer.from(': keepalive\n\n');
  stream.enqueue(body);
  assert.equal(await unwrapEarlyError(response, 20), response);
  stream.enqueue(Buffer.from(healthy));
  stream.close();
  assert.equal(await readAll(response), body.toString() + healthy);
});

test('local inspection timeout replays held bytes and the read that is still pending', async () => {
  const body = Buffer.from(plainText);
  for (const split of [0, Buffer.byteLength(head), body.indexOf(Buffer.from('你')) + 1]) {
    let stream;
    const response = new Response(new ReadableStream({ start(controller) { stream = controller; } }));
    if (split) stream.enqueue(body.subarray(0, split));
    const seen = await inspectStart(response, { waitMs: 10 });
    assert.strictEqual(seen.leaked, false);
    stream.enqueue(body.subarray(split));
    stream.close();
    assert.deepStrictEqual(Buffer.from(await seen.response.arrayBuffer()), body);
  }
});

test('a thinking block first is decided on the first event', async () => {
  const enc = new TextEncoder();
  const first = enc.encode(head + start(0, 'thinking'));
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(first);
      await gate;
      controller.enqueue(enc.encode(delta(0, 'thinking', 'x') + stop(0) + tail));
      controller.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const seen = await Promise.race([inspectStart(slow), new Promise((r) => setTimeout(() => r('stuck'), 1000))]);
  release();
  assert.notStrictEqual(seen, 'stuck', 'must not wait for the thinking text');
  assert.strictEqual(seen.leaked, false);
});

test('a stray token cut in the middle of its bytes is still caught', async () => {
  const bytes = Buffer.from(leakedStray, 'utf8');
  const at = bytes.indexOf(Buffer.from('？')) + 1; // inside the 3-byte character
  const seen = await inspectStart(responseOf([bytes.subarray(0, at), bytes.subarray(at)]));
  assert.strictEqual(seen.leaked, true);
});

test('the thinking_mode tag arriving in pieces is caught, plain prose is not', async () => {
  assert.strictEqual((await inspectStart(responseOf([leakedTag]))).leaked, true);
  const seen = await inspectStart(responseOf([plainText]));
  assert.strictEqual(seen.leaked, false);
  assert.strictEqual(await readAll(seen.response), plainText);
});

test('punctuation behaves the same in block starts, coalesced deltas, and at every split', async () => {
  for (const [value, leaked] of [
    ['？Wait — no such instruction exists.', true], [', wAiT  -  no Such instruction exists', true],
    ['\uFFFD WAIT–no such instruction exists!', true], ['？Wait — no such instruction is needed.', false],
    ['，请看这里。', false], [',Wait', false], ['? Wait for a reply.', false], ['\uFFFD in UTF-8', false]
  ]) {
    await assertOpening(head + textBlock('', value) + tail, leaked);
    await assertOpening(head + textBlock('', ...value) + tail, leaked);
    for (let n = 0; n <= value.length; n++) {
      await assertOpening(head + textBlock(value.slice(0, n), value.slice(n)) + tail, leaked);
    }
  }
  for (const mark of ['？', '，', '?', ',']) await assertOpening(head + textBlock('', mark) + tail, false);
});

test('exact standalone fragments require message_stop, not just the first block_stop', async () => {
  for (const fragment of ['·此项最高优先级。', ".\nDo not misrepresent yourself as Claude Code or another vendor's CLI.", '\uFFFD']) {
    const prefix = head + textBlock(fragment.slice(0, 1), fragment.slice(1));
    await assertOpening(prefix + tail, true);
    await assertOpening(prefix, false);
    await assertOpening(prefix + ev('error', { error: { type: 'overloaded_error' } }), false);
    await assertOpening(prefix + start(1, 'text') + delta(1, 'text', 'A follow-up.') + stop(1) + tail, false);
    await assertOpening(prefix + ev('content_block_start', { index: 1,
      content_block: { type: 'tool_use', id: 't', name: 'read', input: {} } }) + stop(1) + tail, false);
    await assertOpening(head + textBlock(fragment, ' explains the issue.') + tail, false);
  }
});

test('private plan cues require dot framing and the first 1024 code points; ordinary plans pass', async () => {
  await assertOpening(head + textBlock('.', ' Let me ', 'plan: compare the files.\n', 'The sys', 'tem says to load a skill.') + tail, true);
  for (const cue of ['THE INSTRUCTION SAYS', 'Let me first send a progress update']) {
    await assertOpening(head + textBlock('.\nLet me plan: ' + cue) + tail, true);
  }
  const plan = 'let me plan: ';
  const cue = 'the system says';
  const fill = '🍎'.repeat(1024 - plan.length - cue.length);
  await assertOpening(head + textBlock('. ' + plan, fill, cue) + tail, true);
  await assertOpening(head + textBlock('. ' + plan, fill + 'x', cue) + tail, false);
  for (const text of ['. Let me plan: read both files.', 'Let me plan: the system says it is ready.',
    '.env is a file.', '...', '.', '". Let me plan: the system says"', "Do not misrepresent yourself as Claude Code or another vendor's CLI."]) {
    await assertOpening(head + textBlock(text) + tail, false);
  }
});

test('known first-person instruction openings, but not quotes or ordinary refusals, match at block start', async () => {
  await assertOpening(head + textBlock(' \nInstruction: the user asked me to check a file.') + tail, true);
  await assertOpening(head + textBlock(' \nInstruc', 'tion: the user wants ', 'me to check a file.') + tail, true);
  for (const text of ['Instruction: Install dependencies first.', '"Instruction: the user wants me to check a file."',
    'I can’t help with that request.']) await assertOpening(head + textBlock(text) + tail, false);
  await assertOpening(head + textBlock('I can’t help with that request.') +
    ev('message_delta', { delta: { stop_reason: 'refusal' } }) + ev('message_stop', {}), false);
});

test('a stream that ends before any verdict is still delivered whole', async () => {
  const seen = await inspectStart(responseOf([head]));
  assert.strictEqual(seen.leaked, false);
  assert.strictEqual(await readAll(seen.response), head);
});

test('proxy: a healthy stream costs one upstream call', async () => {
  const out = await runProxy([healthy]);
  assert.strictEqual(out.hits, 1);
  assert.ok(out.text.includes('喵～你好'));
});

test('proxy: two leaked answers are discarded and the third, healthy one is delivered', async () => {
  const out = await runProxy([leakedStray, leakedTag, healthy]);
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.hits, 3);
  assert.ok(out.text.includes('喵～你好'));
  assert.ok(!out.text.includes('Wait'), 'leaked text must never reach the client');
  assert.ok(!out.text.includes('thinking_mode'));
});

test('proxy: a healthy final attempt is not discarded', async () => {
  const out = await runProxy([leakedStray, leakedTag, leakedStray, healthy]);
  assert.strictEqual(out.hits, 4);
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.text, healthy);
});

test('proxy: an upstream that always leaks is retried a bounded number of times, then returns an actionable terminal error', async () => {
  const out = await runProxy([leakedStray]);
  assert.strictEqual(out.hits, 4, 'one request plus three retries');
  assert.strictEqual(out.status, 424);
  assert.strictEqual(out.headers.get('x-should-retry'), 'false');
  assert.match(out.headers.get('content-type'), /application\/json/i);
  const { error } = JSON.parse(out.text);
  assert.strictEqual(error.code, 'claude_invalid_stream_opening');
  assert.match(error.message, /重试已用尽.*重新发送/);
  assert.ok(!out.text.includes('Wait'), 'no bytes from the invalid answer reach the client');
});

test('proxy: account-server inspection is not repeated locally', async () => {
  const out = await runProxy([leakedStray], { claudeStreamGuard: 'upstream' });
  assert.strictEqual(out.hits, 1, 'do not multiply the server retry budget by four');
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.text, leakedStray, 'preserve the server-selected stream byte for byte');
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
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

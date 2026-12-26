'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const {
  FRAME_BYTES, toPcm16, resampleLinear, takeFrames, parseTencentMessage, createTencentStream
} = require('../src/main/voice-stream.cjs');

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    this.listeners = new Map();
    FakeWebSocket.last = this;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
  emit(type, event) {
    for (const fn of this.listeners.get(type) || []) fn(event);
  }
}

test('PCM conversion keeps 16-bit mono boundaries', () => {
  const pcm = toPcm16(Float32Array.of(-1, -0.5, 0, 0.5, 1));
  assert.equal(pcm.length, 10);
  assert.deepEqual([0, 2, 4, 6, 8].map((offset) => pcm.readInt16LE(offset)), [-32768, -16384, 0, 16384, 32767]);
  assert.throws(() => toPcm16(new Float64Array(1)), /Invalid voice samples/);
});

test('48 kHz audio is resampled to 16 kHz before framing', () => {
  const resampled = resampleLinear(new Float32Array(9600), 48000, 16000);
  assert.equal(resampled.length, 3200);
  assert.equal(toPcm16(resampled).length, FRAME_BYTES);
});

test('frames are split at 200 ms and a short tail is kept', () => {
  const pcm = Buffer.alloc(FRAME_BYTES + 100, 1);
  const { frames, rest } = takeFrames(pcm);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].length, FRAME_BYTES);
  assert.equal(rest.length, 100);
});

test('Tencent messages map to ready, partial, final, done and error', () => {
  assert.deepEqual(parseTencentMessage('{"code":0,"message":"success","voice_id":"v"}'), { type: 'ready' });
  assert.deepEqual(
    parseTencentMessage('{"code":0,"result":{"slice_type":1,"index":0,"voice_text_str":"你"}}'),
    { type: 'partial', text: '你', index: 0 }
  );
  assert.deepEqual(
    parseTencentMessage('{"code":0,"result":{"slice_type":2,"index":1,"voice_text_str":"你好"}}'),
    { type: 'final', text: '你好', index: 1 }
  );
  assert.deepEqual(parseTencentMessage('{"code":0,"final":1}'), { type: 'done' });
  assert.deepEqual(parseTencentMessage('{"code":4008,"message":"等待超时"}'), { type: 'error', message: '等待超时', retryable: true });
  for (const code of [4001, 4002, 4003, 4004, 4005, 4006, 6001]) {
    assert.equal(parseTencentMessage(JSON.stringify({ code })).retryable, undefined);
  }
  assert.equal(parseTencentMessage('not json'), null);
});

test('takeover worklet delivers the first cloud packet at 200 ms, with unchanged dictation blocks', () => {
  let Worklet;
  const blocks = [];
  class AudioWorkletProcessor {
    constructor() { this.port = { postMessage: ({ samples }) => blocks.push(samples.length) }; }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/voice/voice-capture.js'), 'utf8'),
    { sampleRate: 16000, AudioWorkletProcessor, registerProcessor: (_, type) => { Worklet = type; } });
  for (const cloudTakeover of [true, false]) {
    const worklet = new Worklet({ processorOptions: { cloudTakeover } });
    blocks.length = 0;
    for (let i = 0; i < 25; i++) worklet.process([[new Float32Array(128)]]);
    assert.deepEqual(blocks, cloudTakeover ? [640, 640, 640, 640, 640] : [1280, 1280]);
  }
});

test('takeover requests its own signed scene, paces a handshake backlog and signals transport retries', async () => {
  const events = [], signed = [];
  const stream = createTencentStream({
    getUrl: async (...args) => { signed.push(args); return { url: 'wss://asr.cloud.tencent.com/asr/v2/1' }; },
    sendEvent: (event) => events.push(event), WebSocketImpl: FakeWebSocket
  });
  const pending = stream.start({ language: 'zh', scene: 'takeover', streamId: 8 });
  await new Promise((done) => setImmediate(done));
  const ws = FakeWebSocket.last;
  ws.emit('message', { data: '{"code":0,"voice_id":"v"}' });
  await pending;
  assert.deepEqual(signed, [['zh', 'takeover']]);
  for (let i = 0; i < 15; i++) stream.push(new Float32Array(640));
  assert.deepEqual(ws.sent.map((frame) => frame.length), [FRAME_BYTES]);
  await new Promise((done) => setTimeout(done, 240));
  assert.ok(ws.sent.length >= 2);
  ws.emit('close');
  assert.equal(events[0].retryable, true);
  assert.equal(events[0].streamId, 8);
});

test('a cancelled sign request reconciles its usage even if the server responds late', async () => {
  const usage = [];
  let finish;
  const stream = createTencentStream({
    getUrl: () => new Promise((resolve) => { finish = resolve; }),
    onUsage: (...args) => usage.push(args), WebSocketImpl: FakeWebSocket
  });
  const pending = stream.start({ scene: 'takeover' });
  await new Promise((done) => setImmediate(done));
  stream.cancel();
  finish({ voiceId: 'cancelled', url: 'wss://asr.cloud.tencent.com/asr/v2/1' });
  await assert.rejects(pending, /已取消/);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(usage, [['cancelled', 0]]);
});

test('stream sends 200 ms frames, an end marker, and forwards final text', async () => {
  const events = [];
  const stream = createTencentStream({
    getUrl: async () => ({ url: 'wss://asr.cloud.tencent.com/asr/v2/1?x=1', engine: '16k_zh', expiresAt: 123 }),
    sendEvent: (event) => events.push(event),
    WebSocketImpl: FakeWebSocket
  });
  FakeWebSocket.last = null;
  const started = stream.start({ language: 'zh' });
  await new Promise((resolve) => setImmediate(resolve));
  const ws = FakeWebSocket.last;
  assert.ok(ws, 'websocket was created');
  ws.emit('message', { data: '{"code":0,"message":"success","voice_id":"v"}' });
  assert.deepEqual(await started, { engine: '16k_zh', expiresAt: 123 });

  assert.equal(stream.push(new Float32Array(3200)), true);
  assert.equal(ws.sent.length, 1, 'the first full frame leaves before the timer or stop');
  stream.stop();
  assert.deepEqual(ws.sent[0].length, FRAME_BYTES);
  assert.equal(ws.sent.at(-1), '{"type":"end"}');

  ws.emit('message', { data: '{"code":0,"result":{"slice_type":2,"index":0,"voice_text_str":"识别成功"}}' });
  ws.emit('message', { data: '{"code":0,"final":1}' });
  assert.deepEqual(events, [
    { type: 'final', text: '识别成功', index: 0 },
    { type: 'done' }
  ]);
});

test('voice events retain the renderer stream ID and the start time of each sentence across a reconnect', async () => {
  const events = [];
  const stream = createTencentStream({
    getUrl: async () => ({ url: 'wss://asr.cloud.tencent.com/asr/v2/1' }),
    sendEvent: (event) => events.push(event),
    WebSocketImpl: FakeWebSocket
  });
  for (const streamId of [1, 2]) {
    const started = stream.start({ streamId });
    await new Promise((resolve) => setImmediate(resolve));
    const ws = FakeWebSocket.last;
    ws.emit('message', { data: '{"code":0,"voice_id":"v"}' });
    await started;
    for (const slice_type of [1, 2]) {
      ws.emit('message', { data: JSON.stringify({ code: 0,
        result: { index: 0, slice_type, voice_text_str: '测试', start_time: 0, end_time: 320 } }) });
    }
    if (streamId === 1) ws.emit('message', { data: '{"code":0,"final":1}' });
    else ws.emit('error');
    assert.deepEqual(events.slice(-3).map((e) => e.streamId), [streamId, streamId, streamId]);
    assert.equal(events.at(-3).startMs, 0);
    assert.equal(events.at(-2).startMs, 0);
    assert.equal(events.at(-2).endMs, 320);
  }
  assert.deepEqual(events.map((e) => e.type), ['partial', 'final', 'done', 'partial', 'final', 'error']);
});

test('stream reports a server error after the handshake', async () => {
  const events = [];
  const stream = createTencentStream({
    getUrl: async () => ({ url: 'wss://asr.cloud.tencent.com/asr/v2/1?x=1', engine: '16k_zh' }),
    sendEvent: (event) => events.push(event),
    WebSocketImpl: FakeWebSocket
  });
  FakeWebSocket.last = null;
  const started = stream.start();
  await new Promise((resolve) => setImmediate(resolve));
  const ws = FakeWebSocket.last;
  assert.ok(ws, 'websocket was created');
  ws.emit('message', { data: '{"code":0,"voice_id":"v"}' });
  await started;
  ws.emit('message', { data: '{"code":4008,"message":"后台识别服务器音频分片等待超时"}' });
  assert.deepEqual(events, [{ type: 'error', message: '后台识别服务器音频分片等待超时' }]);
});

test('reports the sent audio duration once when the session finishes', async () => {
  const usage = [];
  const stream = createTencentStream({
    getUrl: async () => ({ url: 'wss://asr.cloud.tencent.com/asr/v2/1?x=1', engine: '16k_zh', voiceId: 'voice-1' }),
    sendEvent: () => {},
    onUsage: (voiceId, seconds) => { usage.push({ voiceId, seconds }); },
    WebSocketImpl: FakeWebSocket
  });
  FakeWebSocket.last = null;
  const started = stream.start();
  await new Promise((resolve) => setImmediate(resolve));
  const ws = FakeWebSocket.last;
  ws.emit('message', { data: '{"code":0,"voice_id":"voice-1"}' });
  await started;
  assert.equal(stream.push(new Float32Array(32000)), true); // 2 seconds at 16 kHz
  stream.stop();
  ws.emit('message', { data: '{"code":0,"final":1}' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(usage, [{ voiceId: 'voice-1', seconds: 2 }]);
});

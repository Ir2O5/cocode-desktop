'use strict';

// Tencent Cloud realtime ASR over WebSocket. Audio is 16 kHz mono PCM; the
// protocol expects about 200 ms per binary frame and a final {"type":"end"}.
const SAMPLE_RATE = 16000;
const FRAME_MS = 200;
const FRAME_BYTES = (SAMPLE_RATE * 2 * FRAME_MS) / 1000; // 6400
const MAX_BUFFER_BYTES = SAMPLE_RATE * 2 * 300; // 5 minutes of PCM
const HANDSHAKE_MS = 10000;
const STOP_MS = 8000;

function toPcm16(samples) {
  if (!(samples instanceof Float32Array)) throw new TypeError('Invalid voice samples');
  const pcm = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] || 0));
    pcm.writeInt16LE(Math.round(value * (value < 0 ? 32768 : 32767)), i * 2);
  }
  return pcm;
}

function resampleLinear(samples, from, to) {
  if (!samples.length || from === to) return samples;
  const ratio = from / to;
  const length = Math.max(1, Math.round(samples.length * to / from));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const fraction = pos - index;
    const a = samples[Math.min(index, samples.length - 1)] || 0;
    const b = samples[Math.min(index + 1, samples.length - 1)] || a;
    out[i] = a + (b - a) * fraction;
  }
  return out;
}

function takeFrames(pcm, size = FRAME_BYTES) {
  const frames = [];
  let offset = 0;
  while (offset + size <= pcm.length) {
    frames.push(pcm.subarray(offset, offset + size));
    offset += size;
  }
  return { frames, rest: pcm.subarray(offset) };
}

/** Tencent ASR JSON → a small event, or null for messages we ignore. */
function parseTencentMessage(raw) {
  let data;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch (_) {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (data.code !== 0) {
    const retryable = [4008, 4009, 5000, 5001, 5002].includes(data.code);
    return { type: 'error', message: String(data.message || `语音服务错误 (${data.code})`), ...(retryable ? { retryable: true } : {}) };
  }
  if (data.final === 1) return { type: 'done' };
  const result = data.result;
  if (!result) return data.voice_id ? { type: 'ready' } : null;
  const text = String(result.voice_text_str || '').trim();
  if (!text) return null;
  const index = result.index == null ? null : Number(result.index);
  const slice = Number(result.slice_type);
  const startMs = Number(result.start_time);
  const timing = result.start_time != null && Number.isFinite(startMs) && startMs >= 0 ? { startMs } : {};
  if (slice === 2) {
    const endMs = Number(result.end_time);
    return { type: 'final', text, index, ...timing, ...(endMs > 0 && Number.isFinite(endMs) ? { endMs } : {}) };
  }
  if (slice === 1) return { type: 'partial', text, index, ...timing };
  return null;
}

function createTencentStream({ getUrl, sendEvent = () => {}, onUsage = null, WebSocketImpl = globalThis.WebSocket } = {}) {
  if (typeof getUrl !== 'function') throw new TypeError('getUrl is required');
  let current = null;

  const emit = (session, payload) => {
    try { sendEvent(session.streamId == null ? payload : { ...payload, streamId: session.streamId }); } catch (_) {}
  };

  function reportUsage(session) {
    if (!session || session.reported || !session.info || !session.info.voiceId) return;
    session.reported = true;
    const seconds = Math.max(0, Math.min(300, Math.round((session.sentBytes || 0) / (SAMPLE_RATE * 2))));
    if (typeof onUsage === 'function') {
      Promise.resolve()
        .then(() => onUsage(session.info.voiceId, seconds))
        .catch(() => {});
    }
  }

  function finish(session) {
    if (!session || session.finished) return;
    session.finished = true;
    clearTimeout(session.handshake);
    clearTimeout(session.stopTimer);
    clearInterval(session.timer);
    session.handshake = null;
    session.stopTimer = null;
    session.timer = null;
    const ws = session.ws;
    session.ws = null;
    if (ws && ws.readyState < 2) {
      try { ws.close(1000); } catch (_) {}
    }
    if (current === session) current = null;
  }

  function fail(session, err, retryable = false) {
    if (!session || session.finished) return;
    const wasReady = session.ready;
    reportUsage(session);
    finish(session);
    if (!wasReady) return session.reject(err);
    emit(session, { type: 'error', message: err.message || '语音服务连接失败',
      ...(retryable && session.takeover && !session.stopping ? { retryable: true } : {}) });
  }

  function pump(session) {
    if (!session.ws || session.ws.readyState !== 1 || session.finished) return;
    if (session.takeover && session.timer) return;
    if (session.stopping && session.buffer.length < FRAME_BYTES) return endStream(session);
    if (session.buffer.length < FRAME_BYTES) return;
    // A fresh socket can receive the worklet's entire handshake backlog at
    // once. Pace that audio on the same 200 ms clock as live input.
    if (session.takeover) {
      const now = performance.now();
      const delay = session.nextFrameAt - now;
      if (delay > 1) {
        session.timer = setTimeout(() => {
          session.timer = null;
          pump(session);
        }, Math.ceil(delay));
        session.timer.unref?.();
        return;
      }
      session.nextFrameAt = Math.max(session.nextFrameAt + FRAME_MS, now + FRAME_MS - 5);
    }
    const frame = session.buffer.subarray(0, FRAME_BYTES);
    session.buffer = session.buffer.subarray(FRAME_BYTES);
    try {
      session.ws.send(frame);
      session.sentBytes += frame.length;
      if (session.takeover && (session.stopping || session.buffer.length >= FRAME_BYTES)) pump(session);
    } catch (err) {
      fail(session, new Error(`语音服务发送失败：${err.message}`), true);
    }
  }

  function start({ language = 'auto', streamId, scene } = {}) {
    if (!WebSocketImpl) return Promise.reject(new Error('当前运行环境不支持 WebSocket'));
    cancel();
    const session = {
      ws: null, buffer: Buffer.alloc(0), timer: null, handshake: null, stopTimer: null,
      ready: false, stopping: false, done: false, finished: false, reject: null,
      info: null, sentBytes: 0, reported: false, streamId: Number.isSafeInteger(streamId) ? streamId : null,
      takeover: scene === 'takeover', nextFrameAt: 0
    };
    current = session;
    return new Promise((resolve, reject) => {
      session.reject = reject;
      Promise.resolve()
        .then(() => getUrl(language, session.takeover ? 'takeover' : undefined))
        .then((info) => {
          session.info = info;
          // The account service reserved a session before cancellation.
          // Reconcile it even when the signed URL arrived after the stop.
          if (session.finished) return reportUsage(session);
          if (!info || typeof info.url !== 'string' || !info.url.startsWith('wss://asr.cloud.tencent.com/asr/v2/')) {
            throw new Error('语音服务返回的地址无效');
          }
          let ws;
          try {
            ws = new WebSocketImpl(info.url);
          } catch (err) {
            throw new Error(`无法连接语音服务：${err.message}`);
          }
          session.ws = ws;
          try { ws.binaryType = 'arraybuffer'; } catch (_) {}
          session.handshake = setTimeout(() => fail(session, new Error('语音服务连接超时')), HANDSHAKE_MS);
          ws.addEventListener('message', (event) => {
            if (session.finished) return;
            const message = parseTencentMessage(event.data);
            if (!message) return;
            if (message.type === 'error') return fail(session, new Error(message.message), message.retryable);
            if (!session.ready) {
              if (message.type !== 'ready') return;
              session.ready = true;
              clearTimeout(session.handshake);
              session.handshake = null;
              if (session.takeover) pump(session);
              else {
                session.timer = setInterval(() => pump(session), FRAME_MS);
                session.timer.unref?.();
              }
              const ready = { engine: info.engine || '', expiresAt: info.expiresAt || 0 };
              if (info.voiceId) ready.voiceId = info.voiceId;
              if (info.mode) ready.mode = info.mode;
              resolve(ready);
              return;
            }
            if (message.type === 'partial' || message.type === 'final') emit(session, message);
            else if (message.type === 'done') {
              session.done = true;
              clearInterval(session.timer);
              session.timer = null;
              reportUsage(session);
              emit(session, { type: 'done' });
              finish(session);
            }
          });
          ws.addEventListener('error', () => fail(session, new Error('语音服务连接失败'), true));
          ws.addEventListener('close', () => {
            if (!session.finished && !session.done) {
              fail(session, new Error(session.stopping ? '语音服务在返回结果前断开' : '语音服务连接已断开'), true);
            }
          });
        })
        .catch((err) => fail(session, err instanceof Error ? err : new Error(String(err))));
    });
  }

  function push(samples, rate = SAMPLE_RATE) {
    const session = current;
    if (!session || session.finished || session.stopping) return false;
    if (!(samples instanceof Float32Array) || !samples.length) return false;
    const inputRate = Number(rate) > 0 ? Number(rate) : SAMPLE_RATE;
    const input = inputRate === SAMPLE_RATE ? samples : resampleLinear(samples, inputRate, SAMPLE_RATE);
    const pcm = toPcm16(input);
    session.buffer = session.buffer.length ? Buffer.concat([session.buffer, pcm]) : pcm;
    if (session.buffer.length > MAX_BUFFER_BYTES) {
      session.buffer = session.buffer.subarray(session.buffer.length - MAX_BUFFER_BYTES);
    }
    // Send as soon as a full frame is available.
    if (session.ready && session.buffer.length >= FRAME_BYTES) pump(session);
    return true;
  }

  function stop() {
    const session = current;
    if (!session || session.finished) return { ok: true };
    if (session.stopping) return { ok: true };
    session.stopping = true;
    if (session.takeover && session.buffer.length >= FRAME_BYTES && session.ws?.readyState === 1) {
      pump(session);
      return { ok: true };
    }
    return endStream(session);
  }

  function endStream(session) {
    clearInterval(session.timer);
    session.timer = null;
    if (session.ws && session.ws.readyState === 1) {
      try {
        const { frames, rest } = takeFrames(session.buffer);
        for (const frame of frames) {
          session.ws.send(frame);
          session.sentBytes += frame.length;
        }
        if (rest.length) {
          session.ws.send(rest);
          session.sentBytes += rest.length;
        }
        session.buffer = Buffer.alloc(0);
        session.ws.send(JSON.stringify({ type: 'end' }));
      } catch (err) {
        return fail(session, new Error('语音服务发送失败：' + err.message));
      }
      session.stopTimer = setTimeout(() => fail(session, new Error('语音服务返回结果超时')), STOP_MS);
    } else {
      fail(session, new Error('语音服务尚未连接'));
    }
    return { ok: true };
  }

  function cancel() {
    const session = current;
    if (!session) return { ok: true };
    reportUsage(session);
    if (!session.ready && session.reject) {
      try { session.reject(new Error('语音服务已取消')); } catch (_) {}
    }
    finish(session);
    return { ok: true };
  }

  return { start, push, stop, cancel };
}

module.exports = {
  SAMPLE_RATE, FRAME_BYTES, toPcm16, resampleLinear, takeFrames, parseTencentMessage, createTencentStream
};

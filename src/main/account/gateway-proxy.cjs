'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable } = require('stream');
const { performance } = require('perf_hooks');
const { guardBody } = require('./loop-guard.cjs');
const { shrinkRequest } = require('./request-guard.cjs');
const { DeltaBases, sha256, MIN_BODY: DELTA_MIN_BODY } = require('./delta-upload.cjs');
const toolShape = require('./tool-shape.cjs');
const { restrictChildTools, isChildRequest } = require('../subagent-depth.cjs');
const { CONTRACT_MARK } = require('../subagent-contract.cjs');
const { recordChildFailure } = require('../subagent-tiers.cjs');
const autoBg = require('./auto-bg.cjs');
const toolPairing = require('./tool-pairing.cjs');
const citation = require('./citation.cjs');
const webSearch = require('./web-search.cjs');
const reasoningCompat = require('./reasoning-compat.cjs');
const { toolProgress } = require('./tool-progress.cjs');
const { ImageTurns, prepareImageTurn, imageResponse } = require('./image-turn.cjs');

/* Not on Windows yet: `bg run` through the PowerShell sandbox is not verified. */
const autoBackgroundOn = () => process.platform !== 'win32' && process.env.COCODE_AUTO_BG !== '0';
const overflow = require('./overflow.cjs');
const { AnthropicTrace } = require('./anthropic-trace.cjs');
const { stripSseComments, keepaliveFor, isCommentOnlySse } = require('./sse-comments.cjs');
const streamLeak = require('./stream-leak.cjs');
const { RECEIPT_HEADER, SESSION_HEADER, PARENT_HEADER } = require('./turn-costs.cjs');
const { loadSettings } = require('../settings.cjs');
const { readCatalogSlugs, resolveCatalogSlug } = require('../model-catalog.cjs');
const { familyOf } = require('../model-profiles.cjs');

// The CoCode account gateway applies this limit after decompressing the body.
const COCODE_GEMINI_REQUEST_LIMIT = 32 * 1024 * 1024;
const GEMINI_PAYLOAD_WARNING_FRACTION = 3 / 8; // warn at 12 MiB for the account gateway
const GEMINI_NATIVE_REQUEST = /^\/v1beta\/models\/([a-z0-9_.%/-]+):(?:streamGenerateContent|generateContent|countTokens)$/i;

let electronNet;
try {
  electronNet = require('electron').net;
} catch (_) {}
const safeFetch = (url, init) => (electronNet && typeof electronNet.fetch === 'function' ? electronNet.fetch(url, init) : fetch(url, init));


const { COBOT_REQUEST_HEADER, CoBotRequestPacer } = require('../cobot-request-pacer.cjs');

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'content-length', 'authorization', 'accept-encoding'
]);

/**
 * Headers the loopback proxy may forward upstream. Besides the hop-by-hop set,
 * Sec-Fetch-* is dropped: Electron's net.fetch rejects a request that sets it
 * itself (net::ERR_INVALID_ARGUMENT). Gemini CLI sends `sec-fetch-mode: cors`,
 * which used to kill every native Gemini turn at this proxy.
 */
function forwardHeaders(raw) {
  const headers = {};
  for (const [k, v] of Object.entries(raw || {})) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower.startsWith('sec-fetch-')) continue;
    if (['x-goog-api-key', 'x-api-key', 'x-cocode-allow-private', COBOT_REQUEST_HEADER, RECEIPT_HEADER, SESSION_HEADER, PARENT_HEADER].includes(lower)) continue;
    headers[k] = v;
  }
  return headers;
}

// Longest wait the engine may be told to sit out between retries (seconds).
const MAX_RETRY_AFTER_SEC = 3;

// Number of replacements for a known invalid opening; inspect the last one too.
const MAX_LEAK_RETRIES = 3;

// A request that never answers must not hang the turn forever: a stalled upload
// or a dead upstream would otherwise leave the UI spinning for hours.
const REQUEST_TIMEOUT_MS = (() => {
  const override = Number(process.env.CODECODE_GATEWAY_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : 600 * 1000;
})();
const TIMEOUT_CODE = 'gateway_timeout';

// Once a stream has started, a provider that simply stops sending is the failure
// users experience as a freeze. Codex enforces its own 90s idle rule; the Claude
// channel does not, so the proxy closes the gap. Long enough not to guillotine a
// slow thinker, short enough to fail before a user gives up.
const STREAM_IDLE_MS = (() => {
  const override = Number(process.env.COCODE_STREAM_IDLE_MS);
  return Number.isFinite(override) && override > 0 ? override : 600 * 1000;
})();

// How long an SSE response may go quiet before the proxy writes a comment line.
// Well under Cloudflare's 100s and every common idle timeout.
const KEEPALIVE_MS = (() => {
  const override = Number(process.env.COCODE_KEEPALIVE_MS);
  return Number.isFinite(override) && override > 0 ? override : 8 * 1000;
})();

// Safety truncation rate limiter: 5 strikes within 3 minutes (180s)
const SAFETY_WINDOW_MS = 3 * 60 * 1000;
const SAFETY_MAX_STRIKES = 5;
const safetyStrikes = [];

function checkSafetyStrike(chunk) {
  if (!chunk || !chunk.length) return false;
  const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (/"finishReason"\s*:\s*"SAFETY"|"finish_reason"\s*:\s*"(?:SAFETY|content_filter)"/i.test(str)) {
    const now = Date.now();
    while (safetyStrikes.length && (now - safetyStrikes[0]) > SAFETY_WINDOW_MS) {
      safetyStrikes.shift();
    }
    safetyStrikes.push(now);
    return safetyStrikes.length >= SAFETY_MAX_STRIKES;
  }
  return false;
}

/*
 * One line per request, so "it disconnected" becomes a fact with a cause:
 * end=done|stalled|upstream-error|client-closed, plus size and duration.
 * Appended to <config>/logs/gateway.log; failures only would hide the pattern.
 */
const LOG_DIR = require('path').join(require('../paths.cjs').CONFIG_DIR, 'logs');
const LOG_FILE = require('path').join(LOG_DIR, 'gateway.log');

// A second CoCode window sharing this home (a dev build, a test profile) rewrites
// codex_home/config.toml to its own proxy port. codex keeps the key it read at
// launch, so with one random key per process that request dies as "invalid local
// gateway key" even though both proxies serve the same user. One key per config
// home lets every loopback proxy here accept the same client.
const LOCAL_KEY_FILE = require('path').join(require('../paths.cjs').CONFIG_DIR, 'gateway.key');

function readLocalKey() {
  try {
    const key = fs.readFileSync(LOCAL_KEY_FILE, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
      // A pre-existing file may have been created with a wider mode.
      try { fs.chmodSync(LOCAL_KEY_FILE, 0o600); } catch (_) {}
      return key;
    }
  } catch (_) {}
  return null;
}

function sharedLocalKey() {
  const existing = readLocalKey();
  if (existing) return existing;
  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(require('../paths.cjs').CONFIG_DIR, { recursive: true });
    // 'wx': two instances starting together must not overwrite each other's key.
    fs.writeFileSync(LOCAL_KEY_FILE, `${fresh}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return fresh;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const raced = readLocalKey();
      if (raced) return raced;
      // The file exists but is damaged: replace it so future launches are stable.
      try {
        fs.writeFileSync(LOCAL_KEY_FILE, `${fresh}\n`, { encoding: 'utf8', mode: 0o600 });
        return fresh;
      } catch (_) {}
    }
    console.warn(`[gateway] local key file unavailable (${err && err.message}); using a process-local key`);
    return crypto.randomBytes(24).toString('hex');
  }
}

function modelOf(body) {
  if (!body || !body.length) return '-';
  const head = body.subarray(0, 4096).toString('utf8');
  const m = /"model"\s*:\s*"([^"]{1,80})"/.exec(head);
  return m ? m[1] : '-';
}

/**
 * Last-resort retry body for the thinking-modification 400: keep every message,
 * drop every thinking block. A transcript without thinking is accepted; one
 * whose thinking blocks no longer match their signatures is rejected outright.
 */
function withoutThinking(buffer) {
  let body;
  try {
    body = JSON.parse(buffer.toString('utf8'));
  } catch (_) {
    return null;
  }
  if (!body || !Array.isArray(body.messages)) return null;
  let changed = false;
  for (const message of body.messages) {
    if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const kept = message.content.filter((block) => block && block.type !== 'thinking' && block.type !== 'redacted_thinking');
    if (kept.length !== message.content.length) {
      message.content = kept;
      changed = true;
    }
  }
  return changed ? Buffer.from(JSON.stringify(body), 'utf8') : null;
}

const THINKING_MODIFIED = /(?:thinking|redacted_thinking)[\s\S]{0,400}(?:cannot be modified|must remain as they were|signature)/i;

function logStream({ started, bytes, status, end, model, channels, timing, note }) {
  const line = `${new Date().toISOString()} model=${model} status=${status} `
    + `dur=${((Date.now() - started) / 1000).toFixed(1)}s bytes=${bytes} end=${end}`
    + (timing ? ` timing=${JSON.stringify(timing)}` : '')
    + (channels ? ` channels=${JSON.stringify(channels)}` : '')
    + (note ? ` note=${JSON.stringify(String(note).slice(0, 300))}` : '') + '\n';
  try {
    const fs = require('fs');
    fs.mkdirSync(LOG_DIR, { recursive: true });
    // Keep the file small: this is a diagnostic trail, not an archive.
    try {
      if (fs.statSync(LOG_FILE).size > 4 * 1024 * 1024) fs.truncateSync(LOG_FILE, 0);
    } catch (_) {}
    fs.appendFileSync(LOG_FILE, line);
  } catch (_) {
    /* logging must never break a request */
  }
  if (end !== 'done') console.warn(`[gateway] ${line.trim()}`);
}

function streamErrorCode(err) {
  const codes = [];
  const names = new Set(['Error', 'TypeError', 'AbortError', 'TimeoutError', 'SocketError', 'NetworkError', 'DOMException']);
  for (const value of [err?.name, err?.code, err?.cause?.name, err?.cause?.code]) {
    if (typeof value === 'string' && (names.has(value) || /^(?:ERR_|UND_ERR_|HPE_|Z_|E)[A-Z0-9_]{1,55}$/.test(value)) && !codes.includes(value)) {
      codes.push(value);
    }
  }
  return codes.join('/') || 'unknown';
}


/**
 * A 5xx with an empty body reaches codex as "Unknown error". Name the likely
 * cause and the next step instead, so the user is not left guessing whether
 * CoCode is down: an intermediary (a local proxy/VPN, a dead edge) refused the
 * connection before the request ever reached the server.
 */
function explainUpstreamStatus(status) {
  if (status === 502) {
    return '上游网关返回 502（Bad Gateway）：请求没有到达 CoCode 服务器，通常是本机代理/VPN 或网络设备拦截了连接。请关闭代理或更换节点后重试。';
  }
  if (status === 503) return '上游网关暂时不可用（503），请稍后重试。';
  if (status === 504) return '上游网关响应超时（504），请检查网络或代理后重试。';
  return `上游网关返回 HTTP ${status}，请稍后重试。`;
}

/** OpenAI models read namespaced tools natively; every other family gets them flattened. */
function defaultAdaptTools(model) {
  try {
    return require('../model-profiles.cjs').familyOf(String(model || '')).id !== 'openai';
  } catch (_) {
    return !/^(gpt|o\d|codex|chatgpt)/i.test(String(model || ''));
  }
}

const CACHE_REPORT_TTL_MS = 10 * 60 * 1000;
const CACHE_REPORT_LIMIT = 256;
const CACHE_TAP_MAX_CHARS = 8 << 20;

/**
 * Read `input_tokens_details.cache_reported` out of a Responses payload, or
 * fall back to "cached_tokens exists". CoCode's gateway adds the extension on
 * chat→Responses conversion; codex ignores it, the local proxy does not.
 */
function cacheReportFromPayload(text) {
  let obj;
  try { obj = JSON.parse(text); } catch (_) { return undefined; }
  const usage = (obj && obj.response && obj.response.usage) || (obj && obj.usage);
  const details = usage && usage.input_tokens_details;
  if (!details || typeof details !== 'object') return undefined;
  if (details.cache_reported === true || details.cache_reported === false) return details.cache_reported;
  return Object.prototype.hasOwnProperty.call(details, 'cached_tokens');
}

/** Bounded side-channel reader for the SSE frame that carries usage. */
class CacheUsageTap {
  constructor(sse = false, onReport = null) {
    this.sse = sse;
    this.onReport = onReport;
    this.buf = '';
    this.result = undefined;
  }

  feed(chunk) {
    this.buf += chunk.toString('utf8');
    if (this.buf.length > CACHE_TAP_MAX_CHARS) this.buf = this.buf.slice(-(CACHE_TAP_MAX_CHARS / 2));
    if (!this.sse) return;
    let match;
    while ((match = /\r?\n\r?\n/.exec(this.buf))) {
      const frame = this.buf.slice(0, match.index);
      this.buf = this.buf.slice(match.index + match[0].length);
      this._frame(frame);
    }
  }

  _frame(frame) {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]' || !data.includes('"usage"')) continue;
      const reported = cacheReportFromPayload(data);
      if (reported !== undefined) {
        this.result = reported;
        if (this.onReport) this.onReport(reported);
      }
    }
  }

  finish() {
    if (this.buf) {
      const whole = this.buf;
      this.buf = '';
      const direct = cacheReportFromPayload(whole);
      if (direct !== undefined) {
        this.result = direct;
        if (this.onReport) this.onReport(direct);
      } else {
        this._frame(whole);
      }
    }
    return this.result;
  }
}

/**
 * Loopback proxy between codex and the account gateway.
 *
 * codex only supports static bearer tokens for custom providers, but account access
 * tokens expire. codex talks to http://127.0.0.1:<port>/v1 using a per-launch local
 * key; the proxy swaps it for the current access token and retries once after a
 * refresh when the gateway answers 401. Tokens therefore never enter codex's env.
 */
class GatewayProxy {
  /**
   * @param {object} opts
   * @param {() => string|null} opts.getUpstream
   * @param {(forceRefresh: boolean) => Promise<string>} opts.getAccessToken
   * @param {boolean} [opts.deltaUpload]  incremental upload; only the CoCode account server supports it
   * @param {'local'|'upstream'} [opts.claudeStreamGuard]  which layer owns Claude start inspection and retries
   * @param {(model: string) => boolean} [opts.adaptTools]  flatten namespaced tools for this model (tool-shape.cjs)
   * @param {(info: {model: string, limit: number|null, message: string}) => void} [opts.onContextOverflow]
   *        a Responses request did not fit the model's context (overflow.cjs)
   * @param {(info: {threadId: string, turnId: string, streamId: number, characters: number|null}) => void} [opts.onToolProgress]
   * @param {number} [opts.geminiPayloadLimit] uncompressed native request limit; 0 for user-provided endpoints
   * @param {(sessionId: string, bytes: number, limit: number) => void} [opts.onGeminiPayload]
   */
  constructor({ getUpstream, getAccessToken, search = null, deltaUpload = true, claudeStreamGuard = 'local', adaptTools = defaultAdaptTools, onContextOverflow = null, onToolProgress = null, turnCosts = null, geminiPayloadLimit = 0, onGeminiPayload = null }) {
    this.getUpstream = getUpstream;
    this.getAccessToken = getAccessToken;
    this.search = search;
    this.deltaUpload = deltaUpload;
    this.claudeStreamGuard = claudeStreamGuard;
    this.adaptTools = adaptTools;
    this.onContextOverflow = onContextOverflow;
    this.onToolProgress = onToolProgress;
    this.turnCosts = turnCosts;
    this.geminiPayloadLimit = geminiPayloadLimit;
    this.onGeminiPayload = onGeminiPayload;
    this.botPacer = new CoBotRequestPacer();
    this.localKey = sharedLocalKey();
    // Request bodies the account server has confirmed it stored (incremental upload).
    this.deltaBases = new DeltaBases();
    this.imageTurns = new ImageTurns();
    this.cacheReports = new Map(); // prompt_cache_key -> { reported, at }
    this.server = null;
    this.port = 0;
    this.starting = null;
  }

  get baseUrl() {
    return this.port ? `http://127.0.0.1:${this.port}/v1` : null;
  }

  _recordCacheReport(keys, reported) {
    if (reported === undefined) return;
    const now = Date.now();
    for (const key of [].concat(keys || [])) {
      if (!key) continue;
      this.cacheReports.set(key, { reported, at: now });
    }
    if (this.cacheReports.size <= CACHE_REPORT_LIMIT) return;
    for (const [k, v] of this.cacheReports) {
      if (now - v.at > CACHE_REPORT_TTL_MS || this.cacheReports.size > CACHE_REPORT_LIMIT) this.cacheReports.delete(k);
      if (this.cacheReports.size <= CACHE_REPORT_LIMIT) break;
    }
  }

  cacheReportedFor(key) {
    if (!key) return undefined;
    const rec = this.cacheReports.get(key);
    if (!rec) return undefined;
    if (Date.now() - rec.at > CACHE_REPORT_TTL_MS) {
      this.cacheReports.delete(key);
      return undefined;
    }
    return rec.reported;
  }

  async start() {
    if (this.starting) return this.starting;
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        const timedOut = err.name === 'TimeoutError'
          || err.code === TIMEOUT_CODE
          || (err.cause && err.cause.name === 'TimeoutError');
        if (timedOut) {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(504, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: {
                message: `上游 ${Math.round(REQUEST_TIMEOUT_MS / 1000)} 秒无响应，已放弃本次请求`,
                type: TIMEOUT_CODE,
                code: TIMEOUT_CODE
              }
            }));
          } else {
            res.destroy(err);
          }
          return;
        }
        if (err.name === 'AbortError' || (err.cause && err.cause.name === 'AbortError')) {
          if (!res.writableEnded) res.destroy();
          return;
        }
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `账号网关不可用：${err.message}`, type: 'gateway_error' } }));
        } else {
          res.destroy(err);
        }
      });
    });
    this.starting = new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    }).then(() => {
      this.port = this.server.address().port;
      this.prewarm();
    }, (err) => {
      this.server = null;
      throw err;
    }).finally(() => { this.starting = null; });
    return this.starting;
  }

  /**
   * Pre-warm DNS resolution, TCP 3-way handshake and TLS session in the background
   * so the user's first prompt doesn't pay the ~830ms cross-border cold-start penalty.
   */
  async prewarm() {
    const upstream = this.getUpstream();
    if (!upstream) return;
    try {
      const origin = new URL(upstream).origin;
      await safeFetch(`${origin}/`, { method: 'HEAD', signal: AbortSignal.timeout(4000) }).catch(() => {});
    } catch (_) {}
  }

  stop() {
    if (this.server) this.server.close();
    this.server = null;
    this.port = 0;
    this.imageTurns.active.clear();
  }

  async _handleSearch(body, res) {
    const reply = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (body.length > 16 * 1024) return reply(413, { error: { code: 'payload_too_large', message: '搜索请求体过大' } });
    let payload;
    try {
      payload = body.length ? JSON.parse(body.toString('utf8')) : {};
    } catch (_) {
      return reply(400, { error: { code: 'invalid_query', message: '搜索请求格式不正确' } });
    }
    if (typeof this.search !== 'function') {
      return reply(503, { error: { code: 'search_unavailable', message: '在线搜索暂不可用' } });
    }
    try {
      reply(200, await this.search(payload));
    } catch (err) {
      const status = Number(err && err.status) || 502;
      reply(status, { error: { code: (err && err.code) || 'search_unavailable', message: (err && err.message) || '在线搜索暂时不可用' } });
    }
  }

  async _handle(req, res) {
    const startedAt = Date.now();
    const receivedAt = performance.now();
    // Gemini-native clients send the key as x-goog-api-key or ?key=; Anthropic-native ones as x-api-key.
    const url = new URL(req.url, 'http://local');
    const anthropic = Boolean(req.headers['x-api-key']);
    const presented = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-api-key'] || req.headers['x-goog-api-key'] || url.searchParams.get('key');
    if (presented !== this.localKey) {
      const message = '本地网关密钥不匹配：CoCode 可能同时运行了多个实例，或刚刚重启过。请重启 CoCode 后重试。';
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message, type: 'invalid_local_key', code: 'invalid_local_key' } }));
      logStream({ started: startedAt, bytes: 0, status: 401, end: 'local-key-rejected', model: '-' });
      return;
    }
    const upstream = this.getUpstream();
    if (!upstream) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '未登录账号，请在设置中重新登录。', type: 'not_logged_in' } }));
      return;
    }

    const native = req.method === 'POST' && GEMINI_NATIVE_REQUEST.exec(url.pathname);
    const limit = native && this.geminiPayloadLimit;
    const rejectPayload = (bytes) => {
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: { code: 413, status: 'INVALID_ARGUMENT', message: `Gemini 请求体超过 ${Math.round(limit / 1048576)} MiB 上限，请删减附件后重试。` } }));
      req.resume();
      logStream({ started: startedAt, bytes: 0, status: 413, end: 'request-too-large', model: native[1],
        note: `request-bytes=${bytes} limit=${limit}` });
    };
    const declared = Number(req.headers['content-length']);
    if (limit && declared > limit) return rejectPayload(declared);
    const chunks = [];
    let bodyBytes = 0;
    // Don't destroy the socket before returning the 413 on a chunked upload.
    for await (const chunk of limit ? req.iterator({ destroyOnReturn: false }) : req) {
      bodyBytes += chunk.length;
      if (limit && bodyBytes > limit) return rejectPayload(bodyBytes);
      chunks.push(chunk);
    }
    let body = chunks.length ? Buffer.concat(chunks, bodyBytes) : undefined;
    const decodeNative = limit && body?.length && /^(?:x-)?gzip$/i.test(String(req.headers['content-encoding'] || '').trim());
    if (decodeNative) {
      try {
        body = zlib.gunzipSync(body, { maxOutputLength: limit });
      } catch (err) {
        if (err.code === 'ERR_BUFFER_TOO_LARGE') return rejectPayload(`>${limit}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: '无法解压 Gemini 请求体。' } }));
        return;
      }
    }
    // CoCode account search: the websearch CLI talks only to this loopback route,
    // authenticated by the local gateway key; the access token stays in the app.
    if (req.method === 'POST' && url.pathname === '/v1/search') {
      await this._handleSearch(body || Buffer.alloc(0), res);
      return;
    }
    const charge = req.method === 'POST' ? this.turnCosts?.request(url.pathname, req.headers) : null;
    const model = native ? native[1] : modelOf(body);
    // Gemini-only: append a stop directive when the transcript shows a tool loop.
    const guarded = guardBody(body, req.headers['content-type']);
    // Reduce upload size with deterministic per-image re-encoding.
    // The agent owns compaction for every model. A sliding image window or
    // threshold-based tool truncation rewrites previously cached history.
    const shrunk = shrinkRequest(guarded, req.headers['content-type'], {
      keepContent: true,
      // OpenAI ranks developer above system. Only flatten the role for
      // providers whose API rejects it.
      keepDeveloper: familyOf(model).id === 'openai'
    });
    if (shrunk.stats) {
      const mb = (n) => (n / 1048576).toFixed(1);
      console.log(
        `[request-guard] body ${mb(shrunk.stats.before)}MB → ${mb(shrunk.stats.after)}MB ` +
        `(resized ${shrunk.stats.resized}, dropped ${shrunk.stats.dropped}, truncated ${shrunk.stats.truncated}, stripped ${shrunk.stats.stripped})`
      );
    }
    let full = shrunk.buffer;
    if (limit && full?.length > limit) return rejectPayload(full.length);
    if (limit && full?.length >= limit * GEMINI_PAYLOAD_WARNING_FRACTION && req.headers[SESSION_HEADER]) {
      try { this.onGeminiPayload?.(req.headers[SESSION_HEADER], full.length, limit); } catch (_) {}
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && full && full.length > 0;
    const route = url.pathname;
    const cacheKeys = [];
    if (hasBody && /\/responses$/.test(route)) {
      try {
        const parsed = JSON.parse(full.toString('utf8'));
        if (parsed && typeof parsed.prompt_cache_key === 'string') cacheKeys.push(parsed.prompt_cache_key);
      } catch (_) {}
    }
    // Codex's thread id reaches the proxy in one of these headers depending on
    // the build; record every alias so the renderer can look up by threadId.
    for (const name of ['session_id', 'session-id', 'thread-id', 'thread_id']) {
      const value = req.headers[name];
      if (typeof value === 'string' && value.trim() && !cacheKeys.includes(value.trim())) cacheKeys.push(value.trim());
    }
    let imageRequest = null;
    if (hasBody && /\/responses$/.test(route)) {
      const turn = this.imageTurns.fromHeaders(req.headers, model);
      if (turn) {
        const request = JSON.parse(full);
        const prepared = prepareImageTurn(request, turn);
        if (prepared.error) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: prepared.error } }));
          return;
        }
        full = Buffer.from(JSON.stringify(prepared.body));
        if (prepared.endpoint) imageRequest = { request, endpoint: prepared.endpoint };
      }
    }
    // GPT-family replies cite real sources only when the built-in web_search
    // tool is offered; without it the model imitates ChatGPT's turn…view…
    // markers, which have no URL behind them.
    if (hasBody && !imageRequest && /\/responses$/.test(route) && webSearch.isGptModel(model)) {
      const withSearch = webSearch.ensureWebSearch(full, model);
      if (withSearch !== full) {
        full = withSearch;
        console.log(`[request-guard] added the web_search tool for ${model}`);
      }
    }
    // Delegation stops at one level: a child never sees spawn_agent, whatever the
    // model family. Must run before the tools are flattened below.
    if (hasBody && /\/responses$/.test(route)) {
      const limited = restrictChildTools(full);
      if (limited.stripped) {
        full = limited.buffer;
        console.log(`[request-guard] removed spawn_agent from a sub-agent request (${model})`);
      }
    }
    // MultiAgentV2 sometimes puts plaintext in an encrypted_content part. OpenAI
    // rejects that as a decrypt failure, so normalize it for every family before
    // the per-family tool shaping runs.
    if (hasBody && /\/responses$/.test(route)) {
      const normalized = toolShape.normalizeAgentMessages(full);
      if (normalized.changed) {
        full = normalized.buffer;
        console.log('[request-guard] normalized agent transport (' + model + ')');
      }
    }
    // OpenAI reserves the `collaboration` namespace and requires its exact
    // schema, which also encrypts every task message server-side. Rename the
    // namespace on the way out so the tasks stay plaintext and a third-party
    // child can read them; the response is mapped back below. If there is
    // nothing to alias, fall back to restoring the native schema.
    let plaintextCollab = false;
    if (hasBody && /\/responses$/.test(route) && !this.adaptTools(model)) {
      const aliased = toolShape.aliasCollaborationRequest(full);
      if (aliased.changed) {
        full = aliased.buffer;
        plaintextCollab = Boolean(aliased.aliased);
        console.log(`[request-guard] aliased collaboration tools for plaintext delivery (${model})`);
      } else {
        const native = toolShape.restoreNativeSchema(full);
        if (native.changed) {
          full = native.buffer;
          console.log(`[request-guard] restored reserved collaboration schema (${model})`);
        }
      }
    }
    // Third-party models cannot call codex's namespaced (MCP) tools; flatten them
    // here and restore the namespace on the way back (see tool-shape.cjs).
    let toolMap = null;
    if (hasBody && /\/responses$/.test(route) && this.adaptTools(model)) {
      const shaped = toolShape.shapeRequest(full);
      if (shaped.unreadableMail) {
        res.writeHead(422, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'agent_message_not_portable',
          message: '此子任务来自旧的加密通道，请由父会话重新发送任务。 / This agent message cannot be read on this channel. Resend the task from the parent.' } }));
        return;
      }
      full = shaped.buffer;
      toolMap = shaped.map;
    }
    // Long commands move to the background on their own (auto-bg.cjs). The model
    // always gets its own commands back, even with the feature switched off.
    if (hasBody && /\/responses$/.test(route)) full = autoBg.restoreRequest(full);
    // A transcript that lost one tool result fails the whole turn upstream
    // ("insufficient tool messages following tool_calls message"). Fill the
    // gap instead, and log what was missing so the losing layer is attributable.
    if (hasBody && /\/responses$/.test(route)) {
      const paired = toolPairing.repairToolCalls(full);
      if (paired.repaired.length) {
        const detail = paired.repaired
          .map((call) => `${call.name || '?'}(${call.call_id}) after=${call.after}`)
          .join(', ');
        console.warn(`[request-guard] repaired ${paired.repaired.length} orphaned tool call(s): ${detail}`);
        full = paired.buffer;
      }
    }
    // Upload only what changed since a body the server already holds; the server
    // rebuilds the identical request. Falls back to the full body on any doubt.
    let delta = hasBody && !imageRequest && this.deltaUpload ? this.deltaBases.plan(route, full) : null;
    let fullSha = hasBody && !imageRequest && this.deltaUpload && full.length >= DELTA_MIN_BODY ? (delta ? delta.sha : sha256(full)) : null;
    const encode = (buf) => {
      if (buf && buf.length > 64 * 1024) {
        try {
          const compressed = zlib.gzipSync(buf);
          if (compressed.length < buf.length) return { body: compressed, gzip: true };
        } catch (_) {}
      }
      return { body: buf, gzip: false };
    };

    url.searchParams.delete('key');
    const query = url.searchParams.toString() ? `?${url.searchParams}` : '';
    // /v1/... maps onto the gateway base; other API roots (/v1beta for Gemini) onto its origin.
    const target = /^\/v1(\/|$)/.test(url.pathname)
      ? upstream.replace(/\/+$/, '') + (imageRequest?.endpoint || url.pathname.replace(/^\/v1/, '')) + query
      : new URL(upstream).origin + url.pathname + query;
    const gemini = !/^\/v1(\/|$)/.test(url.pathname);
    const botRequest = req.method === 'POST' && route === '/v1/chat/completions' && req.headers[COBOT_REQUEST_HEADER] === '1';
    const headers = forwardHeaders(req.headers);
    if (gemini && typeof req.headers[SESSION_HEADER] === 'string') {
      const sessionId = req.headers[SESSION_HEADER].trim();
      if (sessionId && sessionId.length <= 512 && !/[\u0000-\u001f\u007f]/.test(sessionId)) {
        headers['x-session-id'] = sessionId;
      }
    }
    if (decodeNative) delete headers['content-encoding'];

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        try { controller.abort(); } catch (_) {}
      }
    });
    // Bound only the wait for response headers — upload plus time-to-first-byte.
    // Once the body starts streaming the deadline is released: a legitimately
    // long answer must not be guillotined at the five-minute mark. Gaps inside
    // the stream are the client's business (retry.idleTimeoutSec).
    const deadlineCtl = new AbortController();
    const deadlineTimer = setTimeout(() => deadlineCtl.abort(), REQUEST_TIMEOUT_MS);
    if (deadlineTimer.unref) deadlineTimer.unref();
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, deadlineCtl.signal])
      : deadlineCtl.signal;

    let attempts = 0;
    let headersMs = null;
    const elapsed = () => Math.round(performance.now() - receivedAt);
    const send = async (forceRefresh, useDelta) => {
      const out = hasBody ? encode(useDelta && delta ? delta.frame : full) : null;
      const key = await this.getAccessToken(forceRefresh);
      if (botRequest) await this.botPacer.reserve(signal);
      const receipt = charge?.next();
      attempts++;
      const response = await safeFetch(target, {
        method: req.method,
        headers: {
          ...headers,
          ...(imageRequest ? { accept: 'application/json' } : {}),
          ...(out && out.gzip ? { 'content-encoding': 'gzip' } : {}),
          ...(useDelta && delta ? { 'x-cocode-delta': '1' } : {}),
          ...(receipt ? { [RECEIPT_HEADER]: receipt } : {}),
          ...(loadSettings().allowPrivateRequests ? { 'x-cocode-allow-private': '1' } : {}),
          Authorization: `Bearer ${key}`,
          ...(gemini ? { 'x-goog-api-key': key } : {}),
          ...(anthropic ? { 'x-api-key': key } : {})
        },
        body: out ? out.body : undefined,
        signal
      });
      if (receipt && response.status === 401) charge.unauthorized(receipt);
      headersMs = elapsed();
      return response;
    };

    let upstreamRes;
    try {
      upstreamRes = await send(false, Boolean(delta));
      if (upstreamRes.status === 409 && delta) {
        // The server no longer has that base (restart, expiry): send the whole body.
        await upstreamRes.body?.cancel();
        this.deltaBases.forget(delta.base);
        delta = null;
        upstreamRes = await send(false, false);
      }
      if (upstreamRes.status === 401) {
        await upstreamRes.body?.cancel();
        upstreamRes = await send(true, false);
      }
      if (botRequest && upstreamRes.status === 429 && this.botPacer.backOff(upstreamRes.headers)) {
        // No model output or tool execution occurred for this rejected HTTP request.
        await upstreamRes.body?.cancel();
        upstreamRes = await send(false, false);
        if (upstreamRes.status === 429) this.botPacer.backOff(upstreamRes.headers);
      }
      for (let retries = 0; retries < 8 && upstreamRes.status === 404 &&
           /\/responses$/.test(route) && webSearch.isGptModel(model); retries++) {
        const raw = await upstreamRes.clone().text();
        const compatible = reasoningCompat.removeMissingReasoning(full, raw);
        if (!compatible) break;
        await upstreamRes.body?.cancel();
        full = compatible;
        delta = null;
        fullSha = null;
        console.warn(`[request-guard] retrying ${model} without an unavailable reasoning item`);
        upstreamRes = await send(false, false);
      }
      if (upstreamRes.status === 400 && anthropic && /\/messages$/.test(route)) {
        const raw = Buffer.from(await upstreamRes.arrayBuffer());
        if (THINKING_MODIFIED.test(raw.toString('utf8'))) {
          const fallback = withoutThinking(full);
          if (fallback) {
            console.warn('[gateway] thinking history was rewritten; retrying without thinking blocks');
            full = fallback;
            delta = null;
            upstreamRes = await send(false, false);
          } else {
            upstreamRes = new Response(raw, { status: 400, headers: { 'content-type': 'application/json' } });
          }
        } else {
          upstreamRes = new Response(raw, { status: 400, headers: { 'content-type': 'application/json' } });
        }
      }
    } catch (err) {
      clearTimeout(deadlineTimer);
      // An aborted controller surfaces as a plain AbortError, which the outer
      // handler would treat as a client disconnect and drop silently. Re-label
      // our own deadline so the client gets a 504 it can retry.
      if (deadlineCtl.signal.aborted && !controller.signal.aborted) {
        logStream({ started: startedAt, bytes: 0, status: 0, end: 'timeout', model });
        const timedOut = new Error(`gateway timeout after ${REQUEST_TIMEOUT_MS}ms`);
        timedOut.code = TIMEOUT_CODE;
        throw timedOut;
      }
      // A network-level failure never produced an upstream response, so the old
      // code left no trace at all — exactly the case users report as "just 502".
      logStream({ started: startedAt, bytes: 0, status: 0, end: 'upstream-error', model, note: err && (err.message || err.name) });
      throw err;
    }
    clearTimeout(deadlineTimer);
    if (imageRequest && upstreamRes.ok) {
      const payload = await upstreamRes.json().catch(() => null);
      upstreamRes = payload && imageResponse(payload, imageRequest.request) || new Response(JSON.stringify({
        error: { message: '生图服务没有返回图片。', code: 'no_image' }
      }), { status: 422, headers: { 'content-type': 'application/json' } });
    }
    const claudeSse = (r) => anthropic && /\/messages$/.test(route) && r.status === 200 && r.body
      && /text\/event-stream/i.test(r.headers.get('content-type') || '');
    if (this.claudeStreamGuard === 'upstream' && claudeSse(upstreamRes)
        && upstreamRes.headers.get('x-cocode-early-stream') === '1') {
      upstreamRes = await streamLeak.unwrapEarlyError(upstreamRes, STREAM_IDLE_MS);
    }
    // Account requests have already spent the server's retry budget. Inspecting
    // again here turned four upstream attempts into sixteen before first text.
    for (let leaks = 0; this.claudeStreamGuard !== 'upstream' && claudeSse(upstreamRes); leaks++) {
      const seen = await streamLeak.inspectStart(upstreamRes);
      if (!seen.leaked) {
        upstreamRes = seen.response;
        break;
      }
      if (leaks === MAX_LEAK_RETRIES) {
        upstreamRes = new Response(JSON.stringify({ type: 'error', error: {
          type: 'api_error', code: 'claude_invalid_stream_opening',
          message: '模型连续返回异常正文，自动重试已用尽，本次请求未完成。请稍后重新发送。'
        } }), { status: 424, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } });
        break;
      }
      console.warn(`[gateway] ${model} opened with leaked reasoning; asking again (${leaks + 1}/${MAX_LEAK_RETRIES})`);
      logStream({ started: Date.now(), bytes: 0, status: 200, end: 'leak-retry', model });
      upstreamRes = await send(false, false);
    }
    // Only a rejected child request can cool down a tier. Never replay its work.
    if (!upstreamRes.ok && body?.includes(CONTRACT_MARK)) {
      let request;
      try { request = JSON.parse(body.toString('utf8')); } catch (_) {}
      const system = request?.systemInstruction?.parts || request?.system_instruction?.parts || request?.system;
      const child = typeof system === 'string' ? system.includes(CONTRACT_MARK)
        : Array.isArray(system) && system.some((part) => part?.text?.includes?.(CONTRACT_MARK));
      if (child || isChildRequest(request)) recordChildFailure(request?.model || model, upstreamRes.status);
    }
    const stored = upstreamRes.headers.get('x-cocode-body-stored');
    if (fullSha && stored === fullSha) this.deltaBases.remember(route, fullSha, full);

    const outHeaders = {};
    upstreamRes.headers.forEach((v, k) => {
      if (HOP_BY_HOP.has(k) || k === 'content-encoding') return;
      // The engine honours Retry-After verbatim; a gateway that asks for two
      // minutes turns one dropped stream into a ten-minute silence. Keep the
      // signal but cap the wait so retries stay short and visible.
      if (k === 'retry-after') {
        if (botRequest) { outHeaders[k] = v; return; }
        const secs = Number(v);
        outHeaders[k] = Number.isFinite(secs) ? String(Math.min(Math.max(secs, 1), MAX_RETRY_AFTER_SEC)) : v;
        return;
      }
      if (k === 'retry-after-ms') {
        if (botRequest) { outHeaders[k] = v; return; }
        const ms = Number(v);
        outHeaders[k] = Number.isFinite(ms) ? String(Math.min(Math.max(ms, 500), MAX_RETRY_AFTER_SEC * 1000)) : v;
        return;
      }
      outHeaders[k] = v;
    });
    const sse = /text\/event-stream/i.test(String(outHeaders['content-type'] || ''));
    const responsesRoute = /\/responses$/.test(route);
    // 5xx answers are buffered so an empty one can be replaced with an explanation.
    // A bare 502 from a local proxy used to surface as codex's "Unknown error".
    if (responsesRoute && upstreamRes.status >= 500) {
      const raw = upstreamRes.body ? Buffer.from(await upstreamRes.arrayBuffer()) : Buffer.alloc(0);
      const text = raw.toString('utf8').trim();
      if (!text) {
        res.writeHead(upstreamRes.status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          error: {
            message: explainUpstreamStatus(upstreamRes.status),
            type: 'upstream_gateway_error',
            code: 'upstream_' + upstreamRes.status
          }
        }));
        logStream({ started: startedAt, bytes: 0, status: upstreamRes.status, end: 'empty-upstream-error', model });
        return;
      }
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(raw);
      logStream({ started: startedAt, bytes: raw.length, status: upstreamRes.status, end: 'upstream-error-body', model });
      return;
    }
    const reportOverflow = (info) => {
      if (!this.onContextOverflow) return;
      try { this.onContextOverflow({ model, ...info }); } catch (err) { console.error('[gateway] overflow hook:', err.message); }
    };
    // "Context too long" arrives as an HTTP error in a dozen spellings; codex only
    // recovers from the SSE `response.failed` form (overflow.cjs). Other errors
    // are passed on unchanged.
    if (responsesRoute && upstreamRes.status >= 400 && upstreamRes.status < 500 && upstreamRes.body) {
      const raw = Buffer.from(await upstreamRes.arrayBuffer());
      const hit = overflow.classifyError(upstreamRes.status, raw.toString('utf8'));
      if (hit) {
        reportOverflow(hit);
        const body = overflow.sseFailure(hit.message);
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(body);
        logStream({ started: Date.now(), bytes: raw.length, status: upstreamRes.status, end: 'context-overflow', model });
        return;
      }
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(raw);
      logStream({ started: Date.now(), bytes: raw.length, status: upstreamRes.status, end: 'done', model });
      return;
    }
    const wrapShell = responsesRoute && autoBackgroundOn();
    // Load the catalog only when this response actually overrides a child model.
    let slugs;
    const resolveSpawnModel = responsesRoute && upstreamRes.ok
      ? (name) => resolveCatalogSlug(name, slugs ??= readCatalogSlugs())
      : null;
    const adaptCalls = toolMap || resolveSpawnModel || plaintextCollab;
    if ((adaptCalls || wrapShell) && upstreamRes.body && !sse) {
      // A non-streaming answer is small; buffer it so the calls can be rewritten.
      const raw = Buffer.from(await upstreamRes.arrayBuffer());
      let fixed = adaptCalls ? toolShape.restoreJson(raw, toolMap, resolveSpawnModel, plaintextCollab) : raw;
      if (wrapShell && upstreamRes.status < 400) fixed = autoBg.wrapJson(fixed);
      if (cacheKeys.length && responsesRoute) {
        const tap = new CacheUsageTap(false, (reported) => this._recordCacheReport(cacheKeys, reported));
        tap.feed(fixed);
        tap.finish();
      }
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(fixed);
      logStream({ started: Date.now(), bytes: fixed.length, status: upstreamRes.status, end: 'done', model });
      return;
    }
    res.writeHead(upstreamRes.status, outHeaders);
    if (!upstreamRes.body) {
      res.end();
      return;
    }
    const started = Date.now();
    let bytes = 0;
    const bodyStream = Readable.fromWeb(upstreamRes.body);
    const cacheTap = cacheKeys.length && responsesRoute
      ? new CacheUsageTap(sse, (reported) => this._recordCacheReport(cacheKeys, reported)) : null;
    const channelTrace = sse && /\/messages$/.test(route)
      ? new AnthropicTrace({ startedAt: receivedAt }) : null;
    const progress = sse && route === '/v1/responses' && upstreamRes.ok && this.onToolProgress
      ? toolProgress(req.headers, this.onToolProgress) : null;
    if (progress) res.once('close', progress.close);
    // All these timings are relative to the local proxy receiving the request.
    // The response body here is measured after any opening stream guard.
    let bodyMs = null;

    // A stream that stops producing bytes is exactly what users call "卡死": the
    // socket stays open, nothing arrives, and no timeout ever fires. Codex has its
    // own 90s idle rule, but the Claude channel (opencode/SDK) has none, so the
    // proxy is the last place that can turn silence into a retryable error.
    let idleTimer = null;
    let endReason = 'done';
    let finished = false;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        endReason = 'stalled';
        try { controller.abort(); } catch (_) {}
        bodyStream.destroy(new Error(`stream stalled for ${STREAM_IDLE_MS}ms`));
      }, STREAM_IDLE_MS);
      if (idleTimer.unref) idleTimer.unref();
    };
    const finish = (reason, note) => {
      if (finished) return;
      finished = true;
      if (endReason === 'done') endReason = reason;
      if (cacheTap) cacheTap.finish();
      clearTimeout(idleTimer);
      if (beat) clearInterval(beat);
      logStream({
        started, bytes, status: upstreamRes.status, end: endReason, model,
        channels: channelTrace?.finish(),
        timing: channelTrace || responsesRoute ? { attempts, headersMs, bodyMs } : undefined,
        note
      });
    };

    armIdle();
    // Keep-alive for SSE: Cloudflare, Caddy and any local proxy drop a connection
    // that goes quiet, which is what turns "the model is thinking" into a dropped
    // stream. Codex's idle timer only resets when eventsource yields an event, so
    // Responses gets response.in_progress. Gemini still gets a blank line.
    let beat = null;
    let lastByteAt = Date.now();
    // A comment may only go between events: written after a chunk that stopped
    // mid-line it would be glued onto that `data:` line and corrupt the event.
    let atBoundary = true;
    let boundaryTail = '';
    if (sse) {
      beat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        if (!atBoundary) return;
        if (Date.now() - lastByteAt < KEEPALIVE_MS) return;
        try { res.write(keepaliveFor(gemini, responsesRoute)); } catch (_) {}
        lastByteAt = Date.now();
      }, Math.min(KEEPALIVE_MS, 5000));
      if (beat.unref) beat.unref();
    }
    bodyStream.on('data', (chunk) => {
      bytes += chunk.length;
      bodyMs ??= elapsed();
      cacheTap?.feed(chunk);
      channelTrace?.write(chunk);
      // Comment frames forwarded from upstream do not reset Codex's timer, so they
      // must not count as activity or this proxy never sends a real event either.
      if (!(responsesRoute && isCommentOnlySse(chunk))) lastByteAt = Date.now();
      boundaryTail = (boundaryTail + chunk.subarray(Math.max(0, chunk.length - 4)).toString('latin1')).slice(-4);
      atBoundary = boundaryTail.endsWith('\n\n') || boundaryTail.endsWith('\r\n\r\n');
      armIdle();

      if (checkSafetyStrike(chunk)) {
        endReason = 'safety-limit';
        console.warn('[gateway] Safety truncation threshold reached: 5 times within 3 minutes');
        try {
          if (sse) {
            res.write(`data: {"error":{"message":"对话涉及敏感内容，建议更换话题","code":"safety_limit_exceeded","type":"safety_limit_exceeded"}}\n\n`);
            res.write('data: [DONE]\n\n');
          }
        } catch (_) {}
        try { controller.abort(); } catch (_) {}
        try { bodyStream.destroy(); } catch (_) {}
        try { res.end(); } catch (_) {}
        return;
      }
    });
    bodyStream.on('error', (err) => {
      finish(endReason === 'stalled' ? 'stalled' : 'upstream-error', streamErrorCode(err));
      if (!res.writableEnded) res.destroy(err);
    });
    bodyStream.on('end', () => finish('done'));
    res.on('close', () => {
      if (!res.writableEnded) finish('client-closed');
    });
    let out = bodyStream;
    // Upstream keep-alive comments end Gemini CLI streams in "Incomplete JSON segment at the end".
    if (gemini && sse) out = out.pipe(stripSseComments());
    if (adaptCalls && sse) out = out.pipe(toolShape.restoreStream(toolMap, resolveSpawnModel, plaintextCollab));
    if (wrapShell && sse) out = out.pipe(autoBg.wrapStream());
    if (responsesRoute && sse) out = out.pipe(overflow.fixStream(reportOverflow, progress));
    // GPT web replies carry ChatGPT's citation markers; they are metadata, not text.
    if (responsesRoute && sse) out = out.pipe(citation.fixStream());
    out.pipe(res);
  }
}

module.exports = { GatewayProxy, CacheUsageTap, cacheReportFromPayload, COCODE_GEMINI_REQUEST_LIMIT, forwardHeaders, withoutThinking, streamErrorCode };

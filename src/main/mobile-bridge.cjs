'use strict';

const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { loadSettings, updateSettings } = require('./settings.cjs');
const { compactItem, compactThread } = require('./mobile-commands.cjs');
const { LiveMobileTurns } = require('./mobile-live.cjs');
const { approvalView, approvalResult, APPROVAL_METHODS, HttpError, ApprovalHub } = require('./mobile-approvals.cjs');

const DEFAULT_PORT = 47831;
const PORT_TRIES = 12;
const MAX_BODY = 256 * 1024;
const MAX_ATTACHMENT_BODY = 12 * 1024 * 1024;
const EVENT_BUFFER = 800;
const POLL_MAX_WAIT = 25;
const MAX_CLIENT_FAILS = 12;
// Undelivered deltas of these types merge up to this many characters; past it a
// new event starts instead of dropping the head of the text (the phone appends).
const MERGE_LIMITS = { turn_delta: 20000, turn_reasoning: 20000, tool_output: 8000 };

const NOTIFY_METHODS = new Set([
  'turn/started',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta'
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultName() {
  const host = (os.hostname() || '').replace(/\.local$/i, '');
  return host ? `${host} 的 Mac` : '我的电脑';
}

function base64url(value) {
  return Buffer.from(value, 'utf-8').toString('base64url');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  try { return crypto.timingSafeEqual(left, right); } catch (_) { return false; }
}

/** Pick the address a phone on the same Wi-Fi can reach. */
function primaryAddress() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      if (/^(docker|veth|br-|vmnet|utun|tun|llw|awdl)/i.test(name)) continue;
      candidates.push({ name, address: item.address });
    }
  }
  const preferred = candidates.find((c) => /^(en0|en1|eth0|wlan0|Wi-?Fi)$/i.test(c.name));
  return (preferred || candidates[0] || { address: '127.0.0.1' }).address;
}

function allAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) out.push(item.address);
    }
  }
  return [...new Set(out)];
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body), 'utf-8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(data);
}

function apiError(res, status, code, message) {
  json(res, status, { ok: false, error: { code, message } });
}

/**
 * What a phone needs to render an approval without knowing the codex protocol.
 * Kept in one place so the result built from a decision always matches the
 * request shape that produced it.
 */
/**
 * LAN bridge for the native CoCode mobile app.
 *
 * A phone pairs by scanning a QR code on the desktop, then talks to this HTTP
 * server over the local network. It is a long-poll design for the same reason
 * as the account relay: no WebSocket dependency, and it works through the same
 * corporate/guest Wi-Fi that allows plain HTTP. The desktop never needs to be
 * reachable from the internet, and the relay is only the fallback.
 *
 * Events: 'status' (status object)
 */
class MobileBridge extends EventEmitter {
  constructor({
    runCommand,
    respondRequest,
    appVersion = '',
    relayUrl = '',
    accountName = '',
    onMobileEvent,
    describeThread,
    threadRunning,
    accountPush,
    isBotThread,
    confirmPair,
    engineStatus = null,
    getSettings = loadSettings,
    setSettings = updateSettings
  }) {
    super();
    this.getSettings = getSettings;
    this.setSettings = setSettings;
    this.runCommand = runCommand;
    this.respondRequest = respondRequest;
    this.appVersion = appVersion;
    this.relayUrl = relayUrl;
    this.accountName = accountName;
    this.onMobileEvent = onMobileEvent;
    this.describeThread = describeThread;
    this.threadRunning = threadRunning;
    this.accountPush = accountPush;
    this.isBotThread = isBotThread;
    this.engineStatus = engineStatus;
    this.server = null;
    this.port = 0;
    this.running = false;
    this.lastError = null;
    this.streamId = crypto.randomUUID();
    this.seq = 0;
    this.deliveryBoundary = 0;
    this.sourceSeq = 0;
    this.buffer = [];
    this.waiters = new Set();
    this.watched = [];
    this.recentTasks = new Map();
    this.liveTurns = new LiveMobileTurns(compactItem);
    this.threads = new Map();
    this.hub = new ApprovalHub({
      respondRequest: (id, result, by) => this.respondRequest(id, result, by || 'phone'),
      notify: (type, payload) => this._push(type, payload)
    });
    this.pairFails = new Map();
    this.loginPairKeys = new Map();
    this.inflight = 0;
    this.confirmPair = confirmPair;
    this.pairPending = false;
  }

  config() {
    const s = this.getSettings().mobile || {};
    const lan = s.lan || {};
    let pairKey = String(lan.pairKey || '');
    let desktopId = String(lan.desktopId || '');
    let devices = Array.isArray(lan.devices) ? [...lan.devices] : [];
    let dirty = false;

    // 确保设备唯一 ID 和持久配对密钥存在（设备唯一二维码）
    if (!desktopId) {
      desktopId = `desk_${crypto.randomUUID()}`;
      dirty = true;
    }
    if (!pairKey) {
      pairKey = crypto.randomBytes(16).toString('hex');
      dirty = true;
    }

    // 兼容迁移旧的单设备结构
    if (lan.tokenHash && lan.device && !devices.some((d) => d.id === lan.device.id)) {
      devices.push({
        ...lan.device,
        tokenHash: String(lan.tokenHash),
        pairedAt: lan.device.pairedAt || Date.now(),
        lastSeenAt: lan.device.lastSeenAt || Date.now()
      });
      dirty = true;
    }

    if (dirty) {
      const cur = this.getSettings().mobile || {};
      this.setSettings({
        mobile: {
          ...cur,
          lan: {
            ...(cur.lan || {}),
            desktopId,
            pairKey,
            devices
          }
        }
      });
    }

    return {
      enabled: lan.enabled !== false,
      port: lan.port === 0 ? 0 : (Number(lan.port) || DEFAULT_PORT),
      desktopId,
      pairKey,
      devices,
      name: String(s.name || defaultName())
    };
  }

  status() {
    const c = this.config();
    const safeDevices = (c.devices || []).map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      pairedAt: d.pairedAt,
      lastSeenAt: d.lastSeenAt,
      ip: d.ip || ''
    }));
    return {
      enabled: c.enabled,
      running: this.running,
      port: this.port,
      addresses: this.running ? allAddresses() : [],
      primary: this.running ? primaryAddress() : '',
      desktopId: c.desktopId,
      devices: safeDevices,
      device: safeDevices[0] || null,
      paired: safeDevices.length > 0,
      remote: this.remoteStatus?.(),
      pairing: {
        key: c.pairKey,
        code: c.pairKey.slice(0, 6).toUpperCase()
      },
      name: c.name,
      lastError: this.lastError,
      version: this.appVersion,
      cursor: this.seq,
      streamId: this.streamId,
      engine: this.engineStatus ? this.engineStatus() : null
    };
  }

  _emitStatus() {
    this.emit('status', this.status());
  }

  /** What a paired phone may see: no pairing key, no other phones or their addresses. */
  phoneStatus() {
    const c = this.config();
    return {
      enabled: c.enabled,
      running: this.running,
      desktopId: c.desktopId,
      ...this._relayIdentity(),
      name: c.name,
      version: this.appVersion,
      cursor: this.seq,
      streamId: this.streamId,
      accountPush: this.accountPush?.() === true,
      engine: this.engineStatus ? this.engineStatus() : null,
      pendingApprovals: this.hub.list().length
    };
  }

  _saveLan(patch) {
    const cur = this.getSettings().mobile || {};
    this.setSettings({ mobile: { ...cur, lan: { ...(cur.lan || {}), ...patch } } });
  }

  async enable() {
    this._saveLan({ enabled: true });
    await this.start();
    return this.status();
  }

  async disable() {
    this._saveLan({ enabled: false });
    this.stop();
    return this.status();
  }

  async start() {
    if (this.running) return this.status();
    this.lastError = null;
    const wanted = this.config().port;
    let lastErr = null;
    for (let i = 0; i < PORT_TRIES; i += 1) {
      const port = wanted + i;
      try {
        const actualPort = await this._listen(port);
        this.port = actualPort;
        this.running = true;
        if (actualPort) this._saveLan({ port: actualPort });
        this._emitStatus();
        return this.status();
      } catch (err) {
        lastErr = err;
        if (err.code !== 'EADDRINUSE') break;
      }
    }
    this.lastError = lastErr ? lastErr.message : '无法启动局域网服务';
    this._emitStatus();
    throw lastErr || new Error(this.lastError);
  }

  _listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._route(req, res).catch((err) => {
          if (res.headersSent) { try { res.end(); } catch (_) {} return; }
          const status = err instanceof HttpError ? err.status : 500;
          const code = err instanceof HttpError ? err.code : 'internal';
          apiError(res, status, code, err.message || '服务器错误');
        });
      });
      server.keepAliveTimeout = 65_000;
      server.headersTimeout = 70_000;
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        server.removeListener('error', reject);
        server.on('error', (err) => {
          this.lastError = err.message;
          this._emitStatus();
        });
        this.server = server;
        resolve(server.address().port);
      });
    });
  }

  stop() {
    this.running = false;
    this.port = 0;
    this.loginPairKeys.clear();
    if (this.server) {
      const server = this.server;
      this.server = null;
      try { server.close(); } catch (_) {}
      try { server.closeAllConnections && server.closeAllConnections(); } catch (_) {}
    }
    this._wakeAll();
    this._emitStatus();
  }

  async unpair() {
    const cur = this.getSettings().mobile || {};
    const lan = { ...(cur.lan || {}) };
    delete lan.tokenHash;
    delete lan.device;
    lan.devices = [];
    this.setSettings({ mobile: { ...cur, lan } });
    this._wakeAll();
    this._emitStatus();
    return this.status();
  }

  async removeDevice(deviceId) {
    const cur = this.getSettings().mobile || {};
    const lan = { ...(cur.lan || {}) };
    const list = Array.isArray(lan.devices) ? lan.devices : [];
    lan.devices = list.filter((d) => d.id !== deviceId);
    if (lan.device && lan.device.id === deviceId) {
      delete lan.device;
      delete lan.tokenHash;
    }
    this.setSettings({ mobile: { ...cur, lan } });
    this._wakeAll();
    this._emitStatus();
    return this.status();
  }

  async resetPairKey() {
    const pairKey = crypto.randomBytes(16).toString('hex');
    this._saveLan({ pairKey });
    this._emitStatus();
    return this.running ? this.pairing() : null;
  }

  /** 设备唯一二维码：包含设备唯一ID与配对密钥，支持长期有效且直接扫码添加设备 */
  _relayIdentity() {
    const id = this.remoteStatus?.()?.enabled ? this.getSettings().mobile?.relay?.id : '';
    return typeof id === 'string' && /^dev_[a-f0-9]{1,64}$/.test(id) ? { rid: id } : {};
  }

  pairing(forceNew = false) {
    if (!this.running) throw new Error('局域网服务没有启动');
    if (forceNew) {
      const newKey = crypto.randomBytes(16).toString('hex');
      this._saveLan({ pairKey: newKey });
    }
    const c = this.config();
    const code = c.pairKey.slice(0, 6).toUpperCase();
    const address = primaryAddress();
    // The phone falls back to the account relay when the LAN stops answering.
    // Telling it which relay device this computer is spares it from guessing by name.
    const payload = {
      v: 3,
      kind: 'lan',
      name: c.name,
      url: `http://${address}:${this.port}`,
      id: c.desktopId,
      key: c.pairKey,
      code,
      ...this._relayIdentity(),
    };
    if (forceNew) this._emitStatus();
    return {
      qr: `cocode://pair?d=${base64url(JSON.stringify(payload))}`,
      payload: JSON.stringify(payload),
      ...payload,
      expiresAt: 0,
      uniqueQr: true,
      addresses: allAddresses()
    };
  }

  loginPairing() {
    const address = primaryAddress();
    if (!this.running || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(address)) return null;
    const now = Date.now();
    for (const [key, expiry] of this.loginPairKeys) {
      if (expiry <= now) this.loginPairKeys.delete(key);
    }
    while (this.loginPairKeys.size >= 20) this.loginPairKeys.delete(this.loginPairKeys.keys().next().value);
    const key = crypto.randomBytes(32).toString('hex');
    this.loginPairKeys.set(key, now + 14 * 60_000);
    return { url: `http://${address}:${this.port}`, key, name: this.config().name };
  }

  _checkPairLimit(ip) {
    const now = Date.now();
    const row = this.pairFails.get(ip) || { at: 0, count: 0 };
    if (now - row.at > 60_000) { row.at = now; row.count = 0; }
    row.count += 1;
    this.pairFails.set(ip, row);
    if (row.count > MAX_CLIENT_FAILS) throw new HttpError(429, 'too_many', '尝试次数太多，请一分钟后再试');
  }

  async _pair(body, ip, isClosed = () => false) {
    this._checkPairLimit(ip);
    const c = this.config();
    const reqKey = String(body.key || '').trim();
    const reqCode = String(body.code || '').trim().toUpperCase();
    if (body.desktopId && body.desktopId !== c.desktopId) {
      throw new HttpError(409, 'wrong_desktop', '此地址上的电脑与配对码不一致，请重新扫码');
    }
    const installId = typeof body.installId === 'string' ? body.installId : '';
    if (installId && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(installId)) {
      throw new HttpError(400, 'bad_device_id', '手机设备标识无效');
    }

    let matched = false;
    let verifiedAccount = false;
    if (reqKey && this.loginPairKeys.get(reqKey) > Date.now()) {
      this.loginPairKeys.delete(reqKey);
      matched = true;
      verifiedAccount = true;
    } else if (reqKey && c.pairKey && safeEqual(reqKey, c.pairKey)) {
      matched = true;
    } else if (!reqKey && reqCode && safeEqual(reqCode, c.pairKey.slice(0, 6).toUpperCase())) {
      matched = true;
    }

    if (!matched) {
      throw new HttpError(403, 'pair_invalid', '配对密钥或配对码不正确，请扫描电脑上的设备唯一二维码');
    }

    const device = {
      name: String(body.name || '我的手机').slice(0, 60),
      platform: String(body.platform || '').slice(0, 20),
    };
    const deviceId = installId ? `mob_${installId}` : `mob_${crypto.randomUUID()}`;
    if (this.confirmPair) {
      if (this.pairPending) throw new HttpError(409, 'pair_pending', '电脑正在处理另一项配对请求，请稍后再试');
      this.pairPending = true;
      try {
        const allowed = await this.confirmPair({ ...device, id: deviceId, ip, verifiedAccount });
        if (!allowed) throw new HttpError(403, 'pair_declined', '桌面端未允许此设备配对');
      } finally {
        this.pairPending = false;
      }
      if (isClosed() || !this.running || this.config().pairKey !== c.pairKey) {
        throw new HttpError(409, 'pair_expired', '配对请求已失效，请重新扫码');
      }
    }

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const currentDevices = this.config().devices;
    const old = currentDevices.find((d) => d.id === deviceId);
    Object.assign(device, { id: deviceId, pairedAt: old?.pairedAt || Date.now(), lastSeenAt: Date.now(), tokenHash, ip });
    const updatedDevices = [device, ...currentDevices.filter((d) => d.id !== deviceId)];

    this.pairFails.delete(ip);
    this._saveLan({ tokenHash: '', device: null, devices: updatedDevices });
    this._emitStatus();

    const safeDevice = { id: device.id, name: device.name, platform: device.platform, pairedAt: device.pairedAt, lastSeenAt: device.lastSeenAt };
    return { token, device: safeDevice, desktop: { id: c.desktopId, name: c.name, version: this.appVersion, ...this._relayIdentity() } };
  }

  _auth(req) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) throw new HttpError(401, 'unauthorized', '还没有配对这台电脑');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const c = this.config();
    const list = Array.isArray(c.devices) ? c.devices : [];

    const matched = list.find((d) => safeEqual(hash, d.tokenHash));
    if (!matched) {
      // 兼容旧的单一 tokenHash
      if (c.tokenHash && safeEqual(hash, c.tokenHash)) {
        return c;
      }
      throw new HttpError(401, 'unauthorized', '配对已经失效或已被解绑，请重新扫码添加设备');
    }

    // 活跃更新：由 _touchDevice 节流写回设置
    matched.ip = req.socket.remoteAddress || matched.ip;
    c.deviceId = matched.id;
    c.deviceIp = matched.ip;
    return c;
  }

  async _readBody(req, limit = MAX_BODY) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          reject(new HttpError(413, 'too_large', '请求太大'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) { resolve({}); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); }
        catch (_) { reject(new HttpError(400, 'bad_json', '请求格式不正确')); }
      });
      req.on('error', reject);
    });
  }

  async _route(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
      });
      res.end();
      return;
    }
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const ip = req.socket.remoteAddress || '';

    if (url.pathname === '/' || url.pathname === '/pair') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CoCode 移动端配对</title>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f1115;color:#e8eaf0;padding:40px 24px;line-height:1.7">
<h2 style="margin:0 0 8px">CoCode 桌面端正在运行</h2>
<p style="color:#9aa3b2;margin:0 0 24px">请用 CoCode App 扫描电脑上设置里的二维码，而不是直接打开这个网页。</p>
<p style="color:#6b7280;font-size:13px">如果在同一 Wi-Fi 下仍无法连接，请确认电脑防火墙允许局域网访问。</p>`);
      return;
    }

    if (url.pathname === '/v1/hello' && req.method === 'GET') {
      const c = this.config();
      json(res, 200, {
        ok: true,
        app: 'CoCode',
        desktopId: c.desktopId,
        name: c.name,
        version: this.appVersion,
        paired: c.devices.length > 0
      });
      return;
    }

    if (url.pathname === '/v1/pair' && req.method === 'POST') {
      const body = await this._readBody(req);
      const result = await this._pair(body, ip, () => res.destroyed);
      json(res, 200, { ok: true, ...result });
      return;
    }

    const cfg = this._auth(req);

    if (url.pathname === '/v1/status' && req.method === 'GET') {
      this._touchDevice(cfg);
      json(res, 200, { ok: true, ...this.phoneStatus() });
      return;
    }

    if (url.pathname === '/v1/command' && req.method === 'POST') {
      const hasAttachments = req.headers['x-cocode-mobile-attachment'] === '1';
      const body = await this._readBody(req, hasAttachments ? MAX_ATTACHMENT_BODY : MAX_BODY);
      this._touchDevice(cfg);
      const type = String(body.type || '');
      const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
      if (!type) throw new HttpError(400, 'bad_command', '缺少命令类型');
      if (hasAttachments && type !== 'send_message') throw new HttpError(400, 'bad_command', '仅任务消息支持上传附件');
      if (type === 'approval') {
        json(res, 200, { ok: true, data: this.respondApproval(String(payload.id || ''), String(payload.decision || ''), 'phone', payload.requestKey) });
        return;
      }
      if (type === 'pending_approvals' || type === 'recent_tasks') {
        json(res, 200, { ok: true, data: this.activityCommand(type) });
        return;
      }
      if (this.inflight >= 4) throw new HttpError(429, 'busy', '电脑正在处理其他请求，请稍后再试');
      this.inflight += 1;
      try {
        const data = await this.runCommand(type, payload, `lan:${cfg.deviceId}`);
        if (type === 'read_thread') this._watch(String(payload.threadId || ''));
        if ((type === 'send_message' || type === 'new_thread') && data && data.threadId) this._watch(data.threadId);
        json(res, 200, { ok: true, data });
      } finally {
        this.inflight -= 1;
      }
      return;
    }

    if (url.pathname === '/v1/events' && req.method === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0;
      const wait = Math.min(Math.max(Number(url.searchParams.get('wait')) || POLL_MAX_WAIT, 1), POLL_MAX_WAIT);
      const batch = await this._waitEvents(after, wait * 1000, url.searchParams.get('stream'), res);
      if (res.destroyed) return;
      this._auth(req);
      this._touchDevice(cfg);
      json(res, 200, { ok: true, streamId: this.streamId, ...batch });
      return;
    }

    if (url.pathname === '/v1/pending-approvals' && req.method === 'GET') {
      json(res, 200, { ok: true, approvals: this.hub.list() });
      return;
    }

    throw new HttpError(404, 'not_found', '接口不存在');
  }

  /** Persist when a paired phone was last seen, at most once a minute per phone. */
  _touchDevice(cfg) {
    if (!cfg.deviceId) return;
    // Re-read: an events poll ends up to 25 s after auth, and a phone removed in
    // between must not be written back.
    const list = this.config().devices;
    const entry = list.find((d) => d.id === cfg.deviceId);
    if (!entry || Date.now() - (entry.lastSeenAt || 0) < 60_000) return;
    const devices = list.map((d) => (d.id === entry.id ? { ...d, lastSeenAt: Date.now(), ip: cfg.deviceIp || d.ip } : d));
    this._saveLan({ devices });
    this._emitStatus();
  }

  _waitEvents(after, waitMs, streamId, response) {
    if ((streamId && streamId !== this.streamId) || after > this.seq || after < this._earliestSeq() - 1) {
      return Promise.resolve({ reset: true, cursor: this.seq, events: [] });
    }
    const ready = this._take(after);
    if (ready.length) return Promise.resolve({ reset: false, cursor: ready[ready.length - 1].seq, events: ready });
    return new Promise((resolve) => {
      const close = () => waiter.resolve(null);
      const waiter = {
        after,
        resolve: (batch) => {
          clearTimeout(timer);
          response?.off('close', close);
          this.waiters.delete(waiter);
          resolve(batch);
        }
      };
      const timer = setTimeout(() => {
        waiter.resolve({ reset: false, cursor: this.seq, events: [] });
      }, waitMs);
      this.waiters.add(waiter);
      response?.once('close', close);
      if (response?.destroyed) close();
    });
  }

  /** Events after `after`, marked as delivered so a later delta starts a new seq. */
  _take(after) {
    const ready = this.buffer.filter((e) => e.seq > after);
    for (const event of ready) event.delivered = true;
    if (ready.length) this.deliveryBoundary = this.sourceSeq;
    return ready;
  }

  _earliestSeq() {
    return this.buffer.length ? this.buffer[0].seq : this.seq + 1;
  }

  _wakeAll() {
    for (const waiter of [...this.waiters]) {
      const ready = this._take(waiter.after);
      waiter.resolve({ reset: false, cursor: ready.length ? ready[ready.length - 1].seq : this.seq, events: ready });
    }
  }

  _push(type, payload) {
    const source = { stream: this.streamId, seq: ++this.sourceSeq };
    this.emit('phone-event', { type, payload, source });
    const last = this.buffer[this.buffer.length - 1];
    // Merge only into an event no phone has read yet. Reusing the seq of an
    // already-delivered delta would append text that the next long poll (which
    // starts after that seq) can never see. Reasoning and command output stream
    // token by token too; merging them keeps a burst from pushing the buffer
    // past EVENT_BUFFER, which would force every phone into a full resync.
    const limit = MERGE_LIMITS[type];
    if (limit && last && !last.delivered && last.type === type
      && last.payload.threadId === payload.threadId && last.payload.itemId === payload.itemId) {
      const text = last.payload.text + payload.text;
      if (text.length <= limit) {
        last.payload.text = text;
        last.source = source;
        this._wakeAll();
        return;
      }
    }
    const event = { seq: ++this.seq, at: Date.now(), type, payload, source };
    this.buffer.push(event);
    if (this.buffer.length > EVENT_BUFFER) this.buffer.splice(0, this.buffer.length - EVENT_BUFFER);
    this._wakeAll();
  }

  _watch(threadId) {
    if (!threadId) return;
    this.watched = [threadId, ...this.watched.filter((id) => id !== threadId)].slice(0, 30);
  }

  watch(threadId) {
    this._watch(threadId);
  }

  rememberThread(thread) {
    if (!thread?.id) return;
    this.threads.delete(thread.id);
    this.threads.set(thread.id, thread);
    if (this.threads.size > 100) this.threads.delete(this.threads.keys().next().value);
  }

  snapshotCursor() {
    // A later delta must get a fresh sequence, otherwise a phone that already
    // loaded this snapshot would ignore a coalesced delta under the old seq.
    const last = this.buffer.at(-1);
    if (last) last.delivered = true;
    this.deliveryBoundary = this.sourceSeq;
    return this.seq;
  }

  snapshotSource() {
    this.snapshotCursor();
    return { stream: this.streamId, seq: this.sourceSeq };
  }

  _task(threadId, turn, status, emitActivity) {
    if (!turn?.id) return;
    const prior = this.recentTasks.get(threadId);
    if (status !== 'running' && prior?.status === 'running' && prior.turnId !== turn.id &&
        this.liveTurns.get(threadId)?.id === prior.turnId) return;
    const thread = this.threads.get(threadId);
    const first = (turn.items || []).find((item) => item.type === 'userMessage');
    const prompt = first?.text || (first && compactItem(first)?.text);
    const name = thread?.name && thread.name !== '新对话' ? thread.name : (prompt?.trim().split('\n')[0] || prior?.title || '未命名对话');
    const task = { threadId, turnId: turn.id, title: name.slice(0, 100), cwd: thread?.cwd || prior?.cwd || '',
      status, at: turn.completedAt || turn.startedAt || Date.now() };
    const key = `${threadId}:${turn.id}:${status}`;
    this.recentTasks.delete(threadId);
    this.recentTasks.set(threadId, { ...task, key });
    if (this.recentTasks.size > 30) this.recentTasks.delete(this.recentTasks.keys().next().value);
    if (emitActivity && (this.running || this.remoteStatus?.()?.enabled)) this._push('task_activity', task);
    if (status !== 'running' && this.describeThread) {
      void this.describeThread(threadId).then((meta) => {
        this._updateTaskThread(threadId, meta, key);
      }).catch(() => {});
    }
    return task;
  }

  _updateTaskThread(threadId, meta, key) {
    if (!meta) return;
    this.rememberThread({ ...this.threads.get(threadId), ...meta, id: threadId });
    const task = this.recentTasks.get(threadId);
    if (!task || key && task.key !== key) return;
    const title = meta.name && meta.name !== '新对话' ? meta.name.slice(0, 100) : task.title;
    const cwd = meta.cwd || task.cwd;
    if (title === task.title && cwd === task.cwd) return;
    const updated = { ...task, title, cwd };
    this.recentTasks.set(threadId, updated);
    if (this.running || this.remoteStatus?.()?.enabled) this._push('task_activity', updated);
  }

  activityCommand(type) {
    if (type === 'pending_approvals') return { approvals: this.hub.list() };
    const tasks = [...this.recentTasks.values()].reverse().map(({ key, ...task }) => ({
      ...task,
      ...(task.status === 'running' && this.threadRunning?.(task.threadId) === false ? { status: 'interrupted' } : {})
    }));
    return { tasks };
  }

  /** Engine notification → phone event. Only conversations opened from the phone stream. */
  onNotification(method, params) {
    if (!params) return;
    const threadId = params.threadId;
    const bot = threadId && this.isBotThread?.(threadId);
    const watched = threadId && this.watched.includes(threadId);
    let task;
    if (method === 'thread/started' && params.thread?.id) this.rememberThread(compactThread(params.thread));
    if (!bot) {
      this.liveTurns.notification(method, params);
      if (method === 'item/completed' && params.item?.type === 'userMessage') {
        const active = this.recentTasks.get(threadId);
        const text = compactItem(params.item)?.text?.split('\n')[0];
        if (text && active?.turnId === params.turnId && active.title === '未命名对话') {
          const task = { ...active, title: text.slice(0, 100) };
          this.recentTasks.set(threadId, task);
          if (this.running || this.remoteStatus?.()?.enabled) this._push('task_activity', task);
        }
      }
      if (method === 'thread/name/updated' && params.threadName) this._updateTaskThread(threadId, { name: params.threadName });
      if (method === 'thread/deleted') {
        this.threads.delete(threadId);
        this.recentTasks.delete(threadId);
        if (this.running || this.remoteStatus?.()?.enabled) this._push('task_removed', { threadId });
      }
      if (method === 'turn/started' && threadId) task = this._task(threadId, params.turn, 'running', !watched);
      if (method === 'turn/completed' && threadId) task = this._task(threadId, params.turn, params.turn?.status || 'completed', !watched);
    }
    // Keep the reconnect snapshot above, but avoid resolving the account and
    // relay URLs for every token of a conversation no phone is watching.
    const deliver = watched && !bot && NOTIFY_METHODS.has(method);
    const resolved = method === 'serverRequest/resolved';
    if (!deliver && !resolved && method !== 'turn/completed') return;
    if (!this.running && !this.remoteStatus?.()?.enabled) return;
    if (resolved) {
      // The engine withdrew the request (turn interrupted, timed out): drop the phone card.
      this.hub.markResolved(params.requestId, 'engine');
      return;
    }
    if (method === 'turn/completed' && threadId && params.turn?.id && ['completed', 'complete'].includes(params.turn.status)) {
      this.onMobileEvent?.(this.isBotThread?.(threadId) ? 'bot' : 'tasks', params.turn.id);
    }
    if (!deliver) return;
    if (method === 'turn/started') {
      this._push('turn_started', { ...task, threadId, turnId: params.turn?.id, startedAt: params.turn?.startedAt || Date.now() });
    } else if (method === 'turn/completed') {
      const t = params.turn || {};
      this._push('turn_completed', {
        ...task,
        threadId,
        turnId: t.id,
        status: t.status || 'completed',
        at: t.completedAt || Date.now(),
        error: t.error ? String(t.error.message || t.error) : ''
      });
    } else if (method === 'item/agentMessage/delta') {
      this._push('turn_delta', { threadId, turnId: params.turnId, itemId: params.itemId, text: String(params.delta || '') });
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      this._push('turn_reasoning', { threadId, turnId: params.turnId, itemId: params.itemId, text: String(params.delta || '') });
    } else if (method === 'item/commandExecution/outputDelta') {
      this._push('tool_output', { threadId, turnId: params.turnId, itemId: params.itemId, text: String(params.delta || '').slice(-4000) });
    } else if (method === 'item/started') {
      const item = compactItem(params.item);
      if (item) this._push('item_started', { threadId, turnId: params.turnId, item });
    } else if (method === 'item/completed') {
      const item = compactItem(params.item);
      if (item) this._push('item_completed', { threadId, turnId: params.turnId, item });
    }
  }

  /**
   * A codex approval that arrived while the phone is paired. The desktop UI
   * still shows its own card; the first answer (phone or desktop) wins, and the
   * other side is told it was already handled instead of hitting a dead request.
   */
  onServerRequest(id, method, params, extra = {}) {
    if (!this.running && !this.remoteStatus?.()?.enabled) return false;
    const handled = this.hub.onServerRequest(id, method, params, extra);
    if (handled) this.onMobileEvent?.('approvals', String(id));
    return handled;
  }

  isResolved(id) {
    return this.hub.isResolved(id);
  }

  markResolved(id, by) {
    this.hub.markResolved(id, by);
  }

  respondApproval(id, decision, by, requestKey) {
    return this.hub.respond(id, decision, by, requestKey);
  }
}

module.exports = {
  MobileBridge,
  approvalView,
  approvalResult,
  primaryAddress,
  allAddresses,
  defaultName,
  DEFAULT_PORT
};

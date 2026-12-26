'use strict';

const net = require('node:net');
const { MobileFileError } = require('./mobile-files.cjs');
const { HttpError } = require('./mobile-approvals.cjs');
const { encryptSecret, decryptSecret } = require('./secrets.cjs');
const { accountServerUrl, legacyAccountServerUrl, mobileRelayOrigins } = require('../../package.json').codexAgent;
const officialAccountServers = new Set([accountServerUrl, legacyAccountServerUrl].filter(Boolean));
const DELTAS = new Set(['turn_delta', 'turn_reasoning', 'tool_output']);
const BACKGROUND_READS = new Set(['list_models', 'list_projects', 'list_threads', 'read_thread', 'bot_list', 'bot_history']);
const PRIMARY_RETRY_MS = 30_000;

function delay(ms, signal) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

function publicRelayOrigins(primary, additional = []) {
  const result = [];
  for (const raw of [primary, ...additional]) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
          url.pathname === '/' && !url.search && !url.hash && url.hostname.includes('.') &&
          !net.isIP(url.hostname) && !/\.(?:local|localhost|internal|test|invalid)$/.test(url.hostname)) result.push(url.origin);
    } catch (_) {}
  }
  return [...new Set(result)].slice(0, 2);
}

function accountRelayOrigins(primary, overrides = []) {
  const [origin] = publicRelayOrigins(primary);
  if (!officialAccountServers.has(origin)) return origin ? [origin] : [];
  // The dedicated relay hostname is preferred so moving the phone-link relay
  // server does not require touching the account API domain; overrides may
  // replace the fallback origin for development.
  const [relay] = publicRelayOrigins(mobileRelayOrigins[0] || '');
  if (!relay) return publicRelayOrigins(origin, overrides);
  return publicRelayOrigins(relay, [...overrides, origin, ...mobileRelayOrigins.slice(1)]);
}

class MobileRelay {
  constructor({ account, bridge, settings, update, run, origins, fetcher = fetch, platform = process.platform }) {
    Object.assign(this, { account, bridge, settings, update, run, origins, fetcher, platform });
    this.controller = null;
    this.online = false;
    this.eventQueue = [];
    this.attempt = null;
    this.readyUntil = new Map();
    this.readyChecks = new Map();
    this.flushEvents = null;
  }

  scope() {
    const user = this.account.session?.user;
    if (!user || this.settings().authMode !== 'account') return '';
    return `${this.account.serverUrl}:${user.uid || user.id || user.email}`;
  }

  owns(saved) {
    const scope = this.scope();
    if (!scope || !saved?.scope) return false;
    if (saved.scope === scope) return true;
    if (!officialAccountServers.has(this.account.serverUrl)) return false;
    const suffix = scope.slice(this.account.serverUrl.length);
    return [...officialAccountServers].some((server) => saved.scope === server + suffix);
  }

  status() {
    const saved = this.settings().mobile?.relay;
    const scope = this.scope();
    const available = Boolean(scope && this.origins().length);
    const enabled = Boolean(available && saved?.enabled && this.owns(saved));
    return { available, enabled, online: enabled && this.online,
      ...(available ? {} : { unavailableReason: scope ? 'server' : 'account' }) };
  }

  async enable() {
    if (!this.scope() || !this.origins().length) throw new Error('请先登录支持 HTTPS 中继的 CoCode 账号');
    this.attempt ??= this._enable().finally(() => { this.attempt = null; });
    return this.attempt;
  }

  async _enable() {
    const scope = this.scope();
    const c = this.bridge.config();
    const registered = await this.account._authed(async (token) => {
      let failure;
      for (const origin of this.origins()) {
        try {
          return await this.request(origin, '/v1/relay/devices', {
            token, body: { name: c.name, platform: this.platform, desktopId: c.desktopId }
          });
        } catch (err) {
          if (err.status && err.status < 500) throw err;
          failure = err;
        }
      }
      throw failure || new Error('没有可用的中继入口');
    });
    if (scope !== this.scope()) throw new Error('账号已变更，请重试');
    if (!/^dev_[a-f0-9]+$/.test(registered.id) || !/^ccd_[\w-]+$/.test(registered.token)) throw new Error('中继未返回有效的桌面连接');
    this.stop();
    this.update({ enabled: true, id: registered.id, scope, credential: encryptSecret(registered.token) });
    this.start();
  }

  async disable() {
    const saved = this.settings().mobile?.relay;
    this.stop();
    this.update({ ...saved, enabled: false });
    if (saved?.id && this.owns(saved)) {
      await this.account._authed(async (token) => {
        let failure;
        for (const origin of this.origins()) {
          try { return await this.request(origin, `/v1/relay/devices/${saved.id}`, { token, method: 'DELETE' }); }
          catch (err) {
            if (err.status && err.status < 500) throw err;
            failure = err;
          }
        }
        throw failure || new Error('没有可用的中继入口');
      });
      this.update({});
    }
  }

  async verifyOrigin(origin) {
    if (!mobileRelayOrigins.includes(origin) || this.readyUntil.get(origin) > Date.now()) return;
    if (!this.readyChecks.has(origin)) {
      const check = this.fetcher(`${origin}/v1/relay/ready`, {
        redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(1_500)
      }).then((probe) => {
        if (probe.status !== 204 || probe.headers.get('X-CoCode-Relay') !== 'v1') throw new Error('not ready');
        this.readyUntil.set(origin, Date.now() + 30_000);
      }).finally(() => this.readyChecks.delete(origin));
      this.readyChecks.set(origin, check);
    }
    await this.readyChecks.get(origin);
  }

  async request(origin, path, { token, body, method = 'POST', signal, timeout = 15_000 } = {}) {
    let res;
    try {
      await this.verifyOrigin(origin);
      signal?.throwIfAborted();
      const deadline = AbortSignal.timeout(timeout);
      res = await this.fetcher(origin + path, {
        method, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body && { body: JSON.stringify(body) })
      });
    } catch (_) { throw new Error('无法连接中继入口'); }
    if (!res.ok) {
      const err = new Error(`中继请求失败（${res.status}）`);
      err.status = res.status;
      throw err;
    }
    try { return await res.json(); }
    catch (_) { throw new Error('中继入口未返回有效响应'); }
  }

  start() {
    if (this.controller || !this.status().enabled || !this.origins().length) return;
    const saved = this.settings().mobile.relay;
    let token;
    try { token = decryptSecret(saved.credential); } catch (_) { return; }
    if (!token) return;
    this.controller = new AbortController();
    const { signal } = this.controller;
    void this.loop(saved, token, signal).finally(() => {
      if (this.controller?.signal === signal) this.stop();
    });
  }

  stop() {
    this.controller?.abort();
    this.controller = null;
    this.online = false;
    this.flushEvents = null;
    this.mergeTail = null;
    this.eventQueue.length = 0;
    this.bridge._emitStatus();
  }

  event(event) {
    if (!this.controller) return;
    const payload = event.type === 'turn_completed' && event.payload.error &&
      !['额度不足', '余额不足'].includes(event.payload.error) ?
      { ...event.payload, error: '桌面任务未完成，请到电脑端查看详细信息' } : event.payload;
    const delta = DELTAS.has(event.type);
    const last = this.eventQueue.at(-1);
    const previous = last?.payload;
    const source = previous?._cocodeSource;
    // A phone can already have the prefix through a LAN read or a history
    // snapshot. Never combine data across that delivery boundary.
    if (delta && last === this.mergeTail && last?.type === event.type && source && event.source &&
        source.stream === event.source.stream && source.seq + 1 === event.source.seq &&
        source.seq > (this.bridge?.deliveryBoundary || 0) &&
        previous.threadId === payload.threadId && previous.turnId === payload.turnId && previous.itemId === payload.itemId &&
        typeof previous.text === 'string' && typeof payload.text === 'string' && previous.text.length + payload.text.length <= 8000) {
      previous.text += payload.text;
      previous._cocodeSource = event.source;
      return;
    }
    const entry = { type: event.type, payload: event.source ? { ...payload, _cocodeSource: event.source } : payload };
    this.eventQueue.push(entry);
    this.mergeTail = delta ? entry : null;
    if (this.eventQueue.length > 400) {
      this.eventQueue = this.eventQueue.filter(({ type }) => type === 'command_result');
      this.eventQueue.push({ type: 'reset', payload: {} });
      this.mergeTail = null;
    }
    this.flushEvents?.(delta ? 35 : 0);
  }

  async command(command) {
    const { id: commandId, type, payload = {}, client } = command;
    try {
      const data = type === 'approval' ? this.bridge.respondApproval(String(payload.id), String(payload.decision), 'phone', payload.requestKey) :
        type === 'pending_approvals' || type === 'recent_tasks' ? this.bridge.activityCommand(type) :
          await this.run(type, payload, `relay:${client || commandId}`);
      const result = JSON.stringify(data ?? null);
      if (Buffer.byteLength(result) <= 50_000) return { commandId, ok: true, data };
      // Each server event has a 64 KiB limit. Split larger history responses,
      // never replaying them as a second desktop command.
      const bytes = Buffer.from(result);
      const total = Math.ceil(bytes.length / 30000);
      if (total > 160) throw new Error('桌面返回的数据太大，请缩小查询范围');
      return Array.from({ length: total }, (_, index) => ({
        commandId, index, total, chunk: bytes.subarray(index * 30000, (index + 1) * 30000).toString('base64')
      }));
    } catch (err) {
      if (err instanceof MobileFileError) return { commandId, ok: false, code: err.code, error: err.message };
      if (type === 'approval' && err instanceof HttpError && [404, 409, 410].includes(err.status)) {
        return { commandId, ok: false, status: err.status, code: err.code,
          error: err.code === 'approval_replaced' ? '审批内容已更新，请重新查看' : '这项审批已处理或已过期' };
      }
      return { commandId, ok: false, error: '桌面没有完成该操作，请确认项目、权限和文件状态后重试' };
    }
  }

  async loop(saved, token, signal) {
    const base = `/v1/relay/devices/${saved.id}`;
    let retryPrimaryAt = 0;
    let nextNameAnnouncement = 0;
    const active = () => !signal.aborted && this.owns(saved);
    const ingress = () => {
      const origins = this.origins();
      return Date.now() < retryPrimaryAt && origins[1] ? origins[1] : origins[0];
    };
    const failed = (origin, err) => {
      if (!active()) return false;
      if (err.status === 401 || err.status === 403) {
        if (this.controller?.signal === signal) this.stop();
        return false;
      }
      if (origin === ingress()) {
        retryPrimaryAt = origin === this.origins()[0] ? Date.now() + PRIMARY_RETRY_MS : 0;
      }
      return true;
    };

    // Command pickup is at-most-once. Keep its long poll open while a separate
    // ordered sender forwards output, approvals and receipts as they arrive.
    let timer;
    let sending = false;
    let retrying = false;
    const flush = (ms = 0) => {
      if (!active() || sending || !this.eventQueue.length) return;
      if (timer && (ms || retrying)) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        timer = null;
        if (!active()) return;
        const origin = ingress();
        if (!origin) return;
        sending = true;
        const events = this.eventQueue.splice(0, 24);
        if (!this.eventQueue.length) this.mergeTail = null;
        let wait = 0;
        try {
          await this.request(origin, `${base}/events`, { token, body: { events }, signal, timeout: 8000 });
          retrying = false;
        } catch (err) {
          if (!failed(origin, err)) return;
          this.eventQueue.unshift(...events);
          wait = !retrying && ingress() !== origin ? 0 : 1000;
          retrying = true;
        } finally {
          sending = false;
        }
        flush(wait);
      }, ms);
    };
    this.flushEvents = flush;
    flush();
    const sendResult = async (command) => {
      const result = await this.command(command);
      if (!active()) return;
      for (const payload of Array.isArray(result) ? result : [result]) this.eventQueue.push({ type: 'command_result', payload });
      flush();
    };
    const reads = new Set();
    try {
      while (active()) {
        // When uploads stall, stop picking up more private results. Leave
        // commands with the relay until capacity returns or pickup expires.
        if (this.eventQueue.length >= 160) {
          await delay(100, signal);
          continue;
        }
        const origin = ingress();
        if (!origin) break;
        try {
          const announce = Date.now() >= nextNameAnnouncement;
          const body = { wait: 10, ...(announce && { name: this.bridge.config().name }) };
          const batch = await this.request(origin, `${base}/poll`, { token, body, signal });
          if (announce) nextNameAnnouncement = Date.now() + 30_000;
          if (!active()) break;
          if (!this.online) { this.online = true; this.bridge._emitStatus(); }
          for (const command of batch.commands || []) {
            while (active() && this.eventQueue.length >= 160) await delay(100, signal);
            if (!active()) break;
            // Loading a model catalog or large history must not hold an
            // approval hostage. Mutations and file operations remain ordered.
            if (BACKGROUND_READS.has(command.type) && reads.size < 3) {
              const work = sendResult(command).finally(() => reads.delete(work));
              reads.add(work);
            } else {
              await sendResult(command);
            }
          }
        } catch (err) {
          if (!failed(origin, err)) break;
          if (this.online) { this.online = false; this.bridge._emitStatus(); }
          await delay(ingress() === origin || origin !== this.origins()[0] ? 1000 : 50, signal);
        }
      }
    } finally {
      clearTimeout(timer);
      if (this.flushEvents === flush) this.flushEvents = null;
    }
  }
}

module.exports = { MobileRelay, publicRelayOrigins, accountRelayOrigins };

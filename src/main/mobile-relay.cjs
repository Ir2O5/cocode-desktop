'use strict';

const net = require('node:net');
const { MobileFileError } = require('./mobile-files.cjs');
const { encryptSecret, decryptSecret } = require('./secrets.cjs');
const { accountServerUrl, mobileRelayOrigins } = require('../../package.json').codexAgent;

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
  if (origin !== accountServerUrl) return origin ? [origin] : [];
  return publicRelayOrigins(origin, [...overrides, ...mobileRelayOrigins]);
}

class MobileRelay {
  constructor({ account, bridge, settings, update, run, origins, fetcher = fetch, platform = process.platform }) {
    Object.assign(this, { account, bridge, settings, update, run, origins, fetcher, platform });
    this.controller = null;
    this.online = false;
    this.eventQueue = [];
    this.attempt = null;
    this.readyUntil = new Map();
  }

  scope() {
    const user = this.account.session?.user;
    if (!user || this.settings().authMode !== 'account') return '';
    return `${this.account.serverUrl}:${user.uid || user.id || user.email}`;
  }

  status() {
    const saved = this.settings().mobile?.relay;
    const scope = this.scope();
    const available = Boolean(scope && this.origins().length);
    const enabled = Boolean(available && saved?.enabled && saved.scope === scope);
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
    if (saved?.id && saved.scope === this.scope()) {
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

  async request(origin, path, { token, body, method = 'POST', signal } = {}) {
    let res;
    try {
      if (mobileRelayOrigins.includes(origin) && !(this.readyUntil.get(origin) > Date.now())) {
        const timeout = AbortSignal.timeout(4_000);
        const probe = await this.fetcher(`${origin}/v1/relay/ready`, {
          redirect: 'error', cache: 'no-store', credentials: 'omit',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout
        });
        if (probe.status !== 204 || probe.headers.get('X-CoCode-Relay') !== 'v1') throw new Error('not ready');
        this.readyUntil.set(origin, Date.now() + 30_000);
      }
      res = await this.fetcher(origin + path, {
        method, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(35_000)]) : AbortSignal.timeout(15_000),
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
    this.eventQueue.length = 0;
    this.bridge._emitStatus();
  }

  event(event) {
    if (!this.controller) return;
    const payload = event.type === 'turn_completed' && event.payload.error &&
      !['额度不足', '余额不足'].includes(event.payload.error) ?
      { ...event.payload, error: '桌面任务未完成，请到电脑端查看详细信息' } : event.payload;
    this.eventQueue.push({ type: event.type, payload: event.source ? { ...payload, _cocodeSource: event.source } : payload });
    if (this.eventQueue.length > 400) {
      this.eventQueue = this.eventQueue.filter(({ type }) => type === 'command_result');
      this.eventQueue.push({ type: 'reset', payload: {} });
    }
  }

  async command(command) {
    const { id: commandId, type, payload = {}, client } = command;
    try {
      const data = type === 'approval' ? this.bridge.respondApproval(String(payload.id), String(payload.decision), 'phone') :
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
      return { commandId, ok: false, error: '桌面没有完成该操作，请确认项目、权限和文件状态后重试' };
    }
  }

  async loop(saved, token, signal) {
    const base = `/v1/relay/devices/${saved.id}`;
    let index = 0;
    let nextNameAnnouncement = 0;
    while (!signal.aborted && this.scope() === saved.scope) {
      const origins = this.origins();
      const origin = origins[index % origins.length];
      if (!origin) break;
      try {
        if (this.eventQueue.length) {
          const events = this.eventQueue.splice(0, 24);
          try { await this.request(origin, `${base}/events`, { token, body: { events }, signal }); }
          catch (err) { if (!signal.aborted) this.eventQueue.unshift(...events); throw err; }
        }
        // Polling delivers commands at-most-once. Never abort a poll merely to
        // flush events; a delivered command could be lost with its response.
        const announce = Date.now() >= nextNameAnnouncement;
        const body = { wait: this.eventQueue.length ? 0 : 2, ...(announce && { name: this.bridge.config().name }) };
        const batch = await this.request(origin, `${base}/poll`, { token, body, signal });
        if (announce) nextNameAnnouncement = Date.now() + 30_000;
        if (signal.aborted || this.scope() !== saved.scope) break;
        if (!this.online) { this.online = true; this.bridge._emitStatus(); }
        for (const command of batch.commands || []) {
          if (signal.aborted) break;
          const result = await this.command(command);
          if (!signal.aborted) {
            for (const payload of Array.isArray(result) ? result : [result]) this.eventQueue.push({ type: 'command_result', payload });
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        if (err.status === 401 || err.status === 403) break;
        if (this.online) { this.online = false; this.bridge._emitStatus(); }
        index++;
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, 1000);
          signal.addEventListener('abort', done, { once: true });
        });
      }
    }
  }
}

module.exports = { MobileRelay, publicRelayOrigins, accountRelayOrigins };

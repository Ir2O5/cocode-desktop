'use strict';

const { browserLogin } = require('./browser-login.cjs');
const fs = require('fs');
const { app } = require('electron');
const { EventEmitter } = require('events');
const { ACCOUNT_FILE, ensureAppDirs, writeFileAtomic } = require('../paths.cjs');
const { encryptSecret, decryptSecret, isCurrentFormat } = require('../secrets.cjs');
const { AccountError } = require('./provider.cjs');
const { HttpAccountProvider } = require('./http-provider.cjs');
const { MockAccountProvider } = require('./mock-provider.cjs');

const { accountServerUrl: OFFICIAL_ACCOUNT_SERVER, legacyAccountServerUrl } = require('../../../package.json').codexAgent;
const LEGACY_ACCOUNT_SERVER = legacyAccountServerUrl || 'https://cocode.one';
const LEGACY_ACCOUNT_SERVERS = new Set([LEGACY_ACCOUNT_SERVER]);
const OFFICIAL_ACCOUNT_SERVERS = new Set([OFFICIAL_ACCOUNT_SERVER, LEGACY_ACCOUNT_SERVER].filter(Boolean));
const REFRESH_SKEW_MS = 60 * 1000;

// The mock provider is for development only: unpackaged runs, or CODEX_AGENT_ENABLE_MOCK=1.
function mockAllowed() {
  return !app.isPackaged || process.env.CODEX_AGENT_ENABLE_MOCK === '1';
}

function createProvider(serverUrl) {
  if (!serverUrl) return null;
  if (serverUrl.startsWith('mock://')) {
    if (!mockAllowed()) throw new AccountError('not_configured', '无效的账号服务器地址');
    return new MockAccountProvider(serverUrl);
  }
  if (!/^https?:\/\//i.test(serverUrl)) throw new AccountError('not_configured', '账号服务器地址必须以 http:// 或 https:// 开头');
  return new HttpAccountProvider(serverUrl);
}

/**
 * Owns the account-server session: persistence (encrypted), token refresh and
 * device-code polling. Emits 'changed' whenever status() would return something new.
 */
class AccountManager extends EventEmitter {
  constructor() {
    super();
    this.serverUrl = '';
    this.provider = null;
    this.serverInfo = null;
    this.session = null;
    this.refreshing = null;
    this.devicePoll = null;
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(ACCOUNT_FILE)) return;
      const data = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf-8'));
      const saved = String(data.serverUrl || '');
      const legacy = LEGACY_ACCOUNT_SERVERS.has(saved.replace(/\/+$/, ''));
      this.serverUrl = legacy && OFFICIAL_ACCOUNT_SERVER ? OFFICIAL_ACCOUNT_SERVER : saved;
      this.serverInfo = data.serverInfo || null;
      const raw = decryptSecret(data.sessionEnc);
      this.session = raw ? JSON.parse(raw) : null;
      this.provider = createProvider(this.serverUrl);
      if (legacy && OFFICIAL_ACCOUNT_SERVER) {
        try { this._save(); } catch (_) {}
      }
    } catch (err) {
      console.error('[account] failed to load session:', err.message);
      this.session = null;
    }
  }

  _save() {
    ensureAppDirs();
    writeFileAtomic(ACCOUNT_FILE, JSON.stringify({
      serverUrl: this.serverUrl,
      serverInfo: this.serverInfo,
      sessionEnc: this.session ? encryptSecret(JSON.stringify(this.session)) : ''
    }, null, 2), 0o600);
    this.emit('changed', this.status());
  }

  /**
   * Rewrite the stored session in the current encryption format.
   *
   * A profile written by an older build carries a Keychain-encrypted session
   * (`enc:`). Reading it once is enough — this re-saves it with the local vault
   * so no later launch can trip over the Keychain again.
   */
  migrateSecretFormat() {
    if (!this.session) return false;
    try {
      const raw = fs.readFileSync(ACCOUNT_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (isCurrentFormat(data.sessionEnc)) return false;
      this._save();
      return true;
    } catch (_) {
      return false;
    }
  }

  /** The server sends `/v1/avatar/<uid>?v=…`; every renderer wants an absolute URL. */
  _absoluteAvatar(url) {
    if (!url) return null;
    if (/^https?:\/\//i.test(url)) return url;
    const base = (this.serverUrl || '').replace(/\/+$/, '');
    if (!base) return url;
    return `${base}${url.startsWith('/') ? '' : '/'}${url}`;
  }

  status() {
    const user = this.session ? this.session.user : null;
    return {
      serverUrl: this.serverUrl,
      serverInfo: this.serverInfo,
      loggedIn: Boolean(this.session),
      user: user ? { ...user, avatarUrl: this._absoluteAvatar(user.avatarUrl) } : null,
      expiresAt: this.session ? this.session.expiresAt : null,
      deviceLogin: this.devicePoll ? this.devicePoll.info : null
    };
  }

  /**
   * Re-read /v1/me so a display name or avatar changed on the website reaches
   * the desktop client. The avatar URL carries ?v=<avatar_updated_at>, so a new
   * picture is a new URL and the <img> reloads instead of showing a cached one.
   */
  async refreshProfile() {
    if (!this.session || !this.provider) return this.status();
    const token = await this.getAccessToken();
    const user = await this.provider.getProfile(token);
    if (!user || typeof user !== 'object') return this.status();
    this.session = { ...this.session, user: { ...(this.session.user || {}), ...user } };
    this._save();
    return this.status();
  }

  /** Upstream gateway for GatewayProxy; null when logged out. */
  gatewayUpstream() {
    return this.session && this.serverInfo ? this.serverInfo.gatewayBaseUrl : null;
  }

  async _connect(serverUrl) {
    const url = (serverUrl || '').trim().replace(/\/+$/, '');
    if (!url) throw new AccountError('not_configured', '请先填写账号服务器地址');
    const provider = createProvider(url);
    const serverInfo = await provider.getServerInfo();
    return { url, provider, serverInfo };
  }

  async _adopt({ url, provider, serverInfo }, session) {
    this.serverUrl = url;
    this.provider = provider;
    this.serverInfo = serverInfo;
    this.session = session;
    if (!session.user) {
      try {
        session.user = await provider.getProfile(session.accessToken);
      } catch (_) {}
    }
    this._save();
  }

  async getServerInfo(serverUrl) {
    return (await this._connect(serverUrl)).serverInfo;
  }

  async loginWithPassword(serverUrl, account, password) {
    const conn = await this._connect(serverUrl);
    const session = await conn.provider.loginWithPassword(account, password);
    await this._adopt(conn, session);
    return this.status();
  }

  /**
   * Log in through the browser: the user types their password in a real page,
   * the browser redirects back to us with a one-time code, we exchange it for a
   * session. No device code to read out, nothing to type on the client.
   */
  async browserLogin(serverUrl, openExternal) {
    const conn = await this._connect(serverUrl);
    const code = await browserLogin({ serverUrl: conn.url, openExternal });
    const session = await conn.provider.exchangeBrowserCode(code);
    await this._adopt(conn, session);
    return this.status();
  }

  async sendEmailCode(serverUrl, email, opts) {
    const conn = await this._connect(serverUrl);
    return conn.provider.sendEmailCode(email, opts);
  }

  async loginWithEmailCode(serverUrl, email, code) {
    const conn = await this._connect(serverUrl);
    const session = await conn.provider.loginWithEmailCode(email, code);
    await this._adopt(conn, session);
    return this.status();
  }

  async startDeviceLogin(serverUrl) {
    this.cancelDeviceLogin();
    const conn = await this._connect(serverUrl);
    const info = await conn.provider.startDeviceLogin();
    const poll = { info, timer: null, cancelled: false };
    this.devicePoll = poll;

    const tick = async () => {
      if (poll.cancelled) return;
      try {
        if (Date.now() > info.expiresAt) throw new AccountError('expired', '设备码已过期，请重新发起登录');
        const session = await conn.provider.pollDeviceLogin(info.deviceCode);
        if (poll.cancelled) return;
        if (session) {
          this.devicePoll = null;
          await this._adopt(conn, session);
          return;
        }
        poll.timer = setTimeout(tick, info.intervalSec * 1000);
      } catch (err) {
        if (poll.cancelled) return;
        this.devicePoll = null;
        this.emit('deviceLoginFailed', { code: err.code, message: err.message });
        this.emit('changed', this.status());
      }
    };
    poll.timer = setTimeout(tick, info.intervalSec * 1000);
    this.emit('changed', this.status());
    return info;
  }

  cancelDeviceLogin() {
    if (!this.devicePoll) return;
    this.devicePoll.cancelled = true;
    clearTimeout(this.devicePoll.timer);
    this.devicePoll = null;
    this.emit('changed', this.status());
  }

  async logout() {
    this.cancelDeviceLogin();
    const { provider, session } = this;
    this.session = null;
    this._save();
    if (provider && session) {
      try {
        await provider.logout(session);
      } catch (_) {}
    }
  }

  /** Returns a valid access token, refreshing (single-flight) when close to expiry. */
  async getAccessToken(forceRefresh = false) {
    if (!this.session || !this.provider) throw new AccountError('unauthorized', '未登录账号');
    const fresh = this.session.expiresAt - Date.now() > REFRESH_SKEW_MS;
    if (fresh && !forceRefresh) return this.session.accessToken;
    if (!this.refreshing) {
      const expired = this.session;
      const provider = this.provider;
      const stillCurrent = () => this.provider === provider && this.session?.refreshToken === expired.refreshToken;
      this.refreshing = provider.refresh(expired.refreshToken)
        .then((next) => {
          if (!stillCurrent()) return;
          this.session = { ...next, user: next.user || expired.user, apiKey: next.apiKey || expired.apiKey || null };
          this._save();
        })
        .catch((err) => {
          if (stillCurrent() && (err.code === 'unauthorized' || [400, 401, 403].includes(err.status))) {
            // Refresh token rejected or account disabled: the user has to sign in again.
            this.session = null;
            this._save();
          }
          throw err;
        })
        .finally(() => {
          this.refreshing = null;
        });
    }
    await this.refreshing;
    if (!this.session) throw new AccountError('unauthorized', '未登录账号');
    return this.session.accessToken;
  }

  /** Credential for the model gateway: the account's own key when the server issued one. */
  async getGatewayKey(forceRefresh = false) {
    const token = await this.getAccessToken(forceRefresh);
    return (this.session && this.session.apiKey) || token;
  }

  async _authed(fn) {
    try {
      return await fn(await this.getAccessToken(false));
    } catch (err) {
      if (err.status !== 401) throw err;
      return fn(await this.getAccessToken(true));
    }
  }

  getUsage() {
    return this._authed((t) => this.provider.getUsage(t));
  }

  /** CoCode account search (DeepSeek). Loopback only: the CLI never sees the access token. */
  async search(payload) {
    if (!this.session || !this.provider || typeof this.provider.search !== 'function') {
      throw new AccountError('unauthorized', '登录后才能使用 CoCode 在线搜索');
    }
    return this._authed((t) => this.provider.search(t, payload));
  }

  listSessions() {
    return this._authed((token) => this.provider.listSessions(token));
  }

  revokeSession(deviceId) {
    return this._authed((token) => this.provider.revokeSession(token, deviceId));
  }

  noticeScope() {
    const id = this.session?.user?.id;
    return id && this.provider?.accountNotices ? JSON.stringify([this.serverUrl, id]) : null;
  }

  accountNotices(scope, action) {
    const provider = this.provider;
    return this._authed((token) => {
      if (this.provider !== provider || this.noticeScope() !== scope) throw new AccountError('account_changed', '账号已切换');
      return provider.accountNotices(token, action);
    });
  }

  createMobileQr(pair) {
    if (!this.session || !this.serverUrl.startsWith('https://') || !this.provider?.createMobileQr) {
      throw new AccountError('not_configured', '请先登录支持扫码的 CoCode 账号');
    }
    const server = new URL(this.serverUrl);
    // Older mobile builds only accept the pre-migration official origin when
    // scanning a login code; keep emitting it for official accounts until that
    // client retires (2027-05-31). Custom servers keep their own origin.
    const qrOrigin = OFFICIAL_ACCOUNT_SERVERS.has(server.origin) ? LEGACY_ACCOUNT_SERVER : server.origin;
    return this._authed(async (token) => {
      const { ticket, expiresIn } = await this.provider.createMobileQr(token, pair);
      const data = Buffer.from(JSON.stringify({ ticket, server: qrOrigin })).toString('base64url');
      return { qr: `cocode://mobile-login?d=${data}`, expiresAt: Date.now() + expiresIn * 1000 };
    });
  }

  async notifyMobile(kind, eventId) {
    if (this.session && this.serverUrl.startsWith('https://') && this.provider?.notifyMobile) {
      await this._authed((token) => this.provider.notifyMobile(token, kind, eventId));
    }
  }

  getDailyUsage() {
    return this._authed((t) => this.provider.getDailyUsage(t));
  }

  getReceiptCost(scope, ids) {
    const provider = this.provider;
    return this._authed((token) => {
      if (this.provider !== provider || this.noticeScope() !== scope || !provider?.getReceiptCost) {
        throw new AccountError('account_changed', '账号已切换或不支持扣费回执', 403);
      }
      return provider.getReceiptCost(token, ids);
    });
  }

  redeem(code) {
    return this._authed((t) => this.provider.redeem(t, code));
  }

  /** Signed in: filed under the account. Otherwise (API-key mode) it is sent without a token. */
  sendFeedback(payload) {
    if (this.session) return this._authed((t) => this.provider.sendFeedback(t, payload));
    return this.provider.sendFeedback(null, payload);
  }

  listModels() {
    return this._authed((t) => this.provider.listModels(t));
  }
}

module.exports = { AccountManager };

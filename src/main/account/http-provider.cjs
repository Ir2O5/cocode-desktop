'use strict';

const crypto = require('crypto');
const os = require('os');
const { AccountProvider, AccountError } = require('./provider.cjs');
const { machineId } = require('../local-vault.cjs');

let electronApp;
let electronNet;
try {
  const electron = require('electron');
  electronApp = electron.app;
  electronNet = electron.net;
} catch (_) {}
const safeFetch = (url, init) => (electronNet && typeof electronNet.fetch === 'function' ? electronNet.fetch(url, init) : fetch(url, init));

let cachedDesktopDeviceId = '';
function desktopDeviceId() {
  if (cachedDesktopDeviceId) return cachedDesktopDeviceId;
  let profileDir = '';
  try {
    profileDir = (electronApp && typeof electronApp.getPath === 'function' && electronApp.getPath('userData')) || '';
  } catch (_) {}
  const seed = `${machineId()}|${profileDir || os.homedir()}`;
  cachedDesktopDeviceId = `cc_d_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)}`;
  return cachedDesktopDeviceId;
}

const TIMEOUT_MS = 15000;

/** Implements AccountProvider against the REST contract in 服务器安全/account-server-api.md. */
class HttpAccountProvider extends AccountProvider {
  constructor(serverUrl) {
    super();
    this.base = serverUrl.replace(/\/+$/, '');
  }

  async _call(method, path, { body, token, extraHeaders } = {}) {
    const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await safeFetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (err) {
      throw new AccountError('network', `无法连接账号服务器：${err.message}`);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {}
    if (res.ok) return { status: res.status, data };

    const serverMessage = data && data.error && (data.error.message || data.error.code);
    const serverCode = data && data.error && data.error.code;
    // An account server that predates this endpoint forwards it to the model
    // gateway, whose 404 reads "Invalid URL (POST /v1/...)".
    if (typeof serverMessage === 'string' && /^Invalid URL \(/.test(serverMessage)) {
      throw new AccountError('unsupported', '账号服务器版本较旧，暂不支持此功能，请更新服务端后再试', res.status);
    }
    if (res.status === 401) throw new AccountError(serverCode || 'unauthorized', serverMessage || '登录已失效', 401);
    if (res.status === 428 || serverCode === 'authorization_pending') return { status: 428, data };
    if (res.status >= 400 && res.status < 500) throw new AccountError(serverCode || 'invalid_request', serverMessage || `请求失败 (${res.status})`, res.status);
    throw new AccountError('server', serverMessage || `账号服务器错误 (${res.status})`, res.status);
  }

  static toSession(data) {
    if (!data || !data.accessToken) throw new AccountError('server', '账号服务器返回的会话无效');
    return {
      accessToken: data.accessToken,
      refreshToken: data.refreshToken || '',
      expiresAt: Date.now() + (Number(data.expiresIn) || 3600) * 1000,
      user: data.user || null,
      apiKey: data.apiKey || data.gatewayKey || null
    };
  }

  async getServerInfo() {
    const { data } = await this._call('GET', '/v1/meta');
    if (!data || !data.gatewayBaseUrl) throw new AccountError('server', '账号服务器未提供 gatewayBaseUrl');
    return { loginMethods: ['password'], ...data };
  }

  async loginWithPassword(account, password) {
    // `account` is sent as-is plus as `email` or `username`, so either server style works.
    const body = {
      account,
      identifier: account,
      password,
      deviceId: desktopDeviceId(),
      ...(account.includes('@') ? { email: account } : { email: account, username: account })
    };
    try {
      const { data } = await this._call('POST', '/v1/auth/login', { body });
      return HttpAccountProvider.toSession(data);
    } catch (err) {
      if (err.status === 401) throw new AccountError('invalid_credentials', err.message || '账号或密码错误', 401);
      throw err;
    }
  }

  async sendEmailCode(email, { captchaToken } = {}) {
    const { data } = await this._call('POST', '/v1/auth/email/send-code', {
      body: { email, purpose: 'login', client: 'cocode-desktop', ...(captchaToken ? { captchaToken } : {}) }
    });
    return { cooldownSec: Number(data && data.cooldownSec) || 60, devDebugCode: (data && data.devDebugCode) || null };
  }

  async loginWithEmailCode(email, code) {
    const { data } = await this._call('POST', '/v1/auth/email/login', {
      body: { email, code, deviceId: desktopDeviceId() }
    });
    return HttpAccountProvider.toSession(data);
  }

  async startDeviceLogin() {
    const { data } = await this._call('POST', '/v1/auth/device/start', { body: {} });
    return {
      deviceCode: data.deviceCode,
      userCode: data.userCode,
      verificationUrl: data.verificationUrl,
      intervalSec: Number(data.interval) || 5,
      expiresAt: Date.now() + (Number(data.expiresIn) || 600) * 1000
    };
  }

  async pollDeviceLogin(deviceCode) {
    const { status, data } = await this._call('POST', '/v1/auth/device/poll', {
      body: { deviceCode, deviceId: desktopDeviceId() }
    });
    if (status === 428) return null;
    return HttpAccountProvider.toSession(data);
  }

  async exchangeBrowserCode(code) {
    const { data } = await this._call('POST', '/v1/auth/browser/exchange', {
      body: { code, deviceId: desktopDeviceId() }
    });
    return HttpAccountProvider.toSession(data);
  }

  async createMobileQr(token, pair) {
    const { data } = await this._call('POST', '/v1/auth/mobile/qr', { token, body: { pair } });
    return data;
  }

  async notifyMobile(token, kind, eventId) {
    await this._call('POST', '/v1/auth/mobile/desktop-event', { token, body: { kind, eventId } });
  }

  async refresh(refreshToken) {
    const { data } = await this._call('POST', '/v1/auth/refresh', { body: { refreshToken } });
    return HttpAccountProvider.toSession(data);
  }

  async logout(session) {
    await this._call('POST', '/v1/auth/logout', { body: { refreshToken: session.refreshToken }, token: session.accessToken });
  }

  async getProfile(accessToken) {
    const { data } = await this._call('GET', '/v1/me', { token: accessToken });
    return data.user || data;
  }

  async getUsage(accessToken) {
    const { data } = await this._call('GET', '/v1/usage', { token: accessToken });
    return { quotas: [], ...data };
  }

  async listSessions(token) {
    const { data } = await this._call('GET', '/v1/auth/devices', { token });
    return data;
  }

  async revokeSession(token, deviceId) {
    const { data } = await this._call('POST', '/v1/auth/devices/revoke', { token, body: { deviceId } });
    return data;
  }

  async accountNotices(token, action) {
    const { data } = action
      ? await this._call('POST', '/v1/notifications/state', { token, body: action })
      : await this._call('GET', '/v1/notifications', { token });
    return data;
  }

  async getDailyUsage(accessToken) {
    const { data } = await this._call('GET', '/v1/usage/daily', { token: accessToken });
    return { data: [], ...(data || {}) };
  }

  async getReceiptCost(token, ids) {
    const { data } = await this._call('POST', '/v1/usage/receipts', { token, body: { ids } });
    return data;
  }

  async search(token, payload) {
    const { data } = await this._call('POST', '/v1/search', { token, body: payload });
    return data;
  }

  async sendFeedback(accessToken, payload) {
    const { data } = await this._call('POST', '/v1/feedback', { token: accessToken || undefined, body: payload });
    return data || {};
  }

  async redeem(accessToken, code) {
    const { data } = await this._call('POST', '/v1/redeem', { token: accessToken, body: { code } });
    return data || {};
  }

  async listModels(accessToken) {
    // Public model names only (e.g. Gemini-4-carbon): internal ids name the
    // provider route and channel, and a client has no use for them. The gateway
    // maps public names back; older ids stored on this computer still work.
    const { data } = await this._call('GET', '/v1/models', {
      token: accessToken,
      extraHeaders: { 'X-CoCode-Model-Names': 'public', 'X-CoCode-Model-Sections': 'mainstream' }
    });
    return (data && data.data) || [];
  }
}

module.exports = { HttpAccountProvider };

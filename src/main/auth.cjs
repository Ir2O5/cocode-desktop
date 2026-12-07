'use strict';
const { t } = require('./i18n.cjs');

const { EventEmitter } = require('events');
const { loadSettings, updateSettings, setApiKey, getApiKey } = require('./settings.cjs');
const { nativeLevelsFor, nativeDefaultFor } = require('./model-profiles.cjs');
const geminiEffort = require('./gemini-effort.cjs');
const { modelConfig: imageConfigFor } = require('../shared/image-options.js');

let electronNet;
try {
  electronNet = require('electron').net;
} catch (_) {}
const safeFetch = (url, init) => (electronNet && typeof electronNet.fetch === 'function' ? electronNet.fetch(url, init) : fetch(url, init));


const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

/**
 * Model-picker sections, in display order. The server tags a model with one of
 * these in `/v1/models` (`section`); untagged models stay in the plain list.
 */
const MODEL_SECTIONS = ['value', 'mainstream', 'flagship', 'discount'];

/**
 * Model-specific restrictions win, followed by family field matching, then
 * provider metadata. Generic GPT matching exposes the full effort vocabulary;
 * unknown GPT variants are not a guarantee of upstream support for every level.
 */
function effortsFor(id, fallback) {
  const levels = nativeLevelsFor(id);
  return levels ? levels.map((l) => l.effort) : (fallback || DEFAULT_EFFORTS);
}

/** Labels for levels whose meaning is not a rank (e.g. 不思考 / 思考). */
function effortLabelsFor(id) {
  const out = {};
  for (const l of nativeLevelsFor(id) || []) if (l.label) out[l.effort] = l.label;
  return out;
}

/**
 * Provider models encode the thinking level in the id (`…-flash-high`). Use that
 * as the picker default so the request does not ask for `medium` on a `-high`
 * variant; fall back to the provider's default, then to the middle of the list.
 */
function defaultEffortFor(id, efforts, preferred) {
  const suffix = /-(low|medium|high|xhigh)$/i.exec(String(id || ''));
  const level = suffix && suffix[1].toLowerCase();
  if (level && efforts.includes(level)) return level;
  if (preferred && efforts.includes(preferred)) return preferred;
  if (efforts.includes('medium')) return 'medium';
  // Two-state families (think / do not think): default to thinking. An agent that
  // silently stops reasoning is worse than one that costs a little more.
  if (efforts.includes('high')) return 'high';
  return efforts[0];
}

// Official account server (package.json → codexAgent.accountServerUrl); the
// environment variable points development runs at another server.
const ACCOUNT_SERVER_DEFAULT = process.env.CODEX_AGENT_ACCOUNT_SERVER || require('../../package.json').codexAgent.accountServerUrl || '';

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** GET {baseUrl}/models on an OpenAI-style (`{data: [{id}]}`) endpoint. */
async function fetchModelList(baseUrl, bearer, extraHeaders) {
  const res = await safeFetch(`${normalizeBaseUrl(baseUrl)}/models`, {
    headers: { ...(extraHeaders || {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw new Error(`HTTP ${res.status}${text ? `：${text}` : ''}`);
  }
  const data = await res.json();
  const models = (data.data || data.models || [])
    .map((m) => (typeof m === 'string' ? { id: m } : m))
    .filter((m) => m && typeof m.id === 'string' && m.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  geminiEffort.setRoutes(models);
  return models.map((m) => {
    const { id } = m;
    const efforts = effortsFor(id);
    return { id, displayName: m.displayName || id, efforts, effortLabels: effortLabelsFor(id), defaultEffort: defaultEffortFor(id, efforts, nativeDefaultFor(id) || 'medium'),
      imageOptions: imageConfigFor(m), imagePrices: m.imagePrices || null };
  });
}

/**
 * Coordinates the two sign-in modes:
 *  - account : our own account server for third-party providers (AccountManager + GatewayProxy)
 *  - apiKey  : the user's own key for any Responses-API compatible endpoint
 *
 * Emits 'changed' when the auth status may have changed.
 */
class AuthService extends EventEmitter {
  constructor({ engine, accountManager, gatewayProxy }) {
    super();
    this.engine = engine;
    this.accountManager = accountManager;
    this.gatewayProxy = gatewayProxy;

    accountManager.on('changed', (status) => {
      // Device-code login finishes asynchronously; switch to account mode once it does.
      if (this.pendingAccountActivation && status.loggedIn) {
        this.pendingAccountActivation = false;
        this._activate('account').catch(() => {});
      }
      this.emit('changed');
    });
    accountManager.on('deviceLoginFailed', (err) => {
      this.pendingAccountActivation = false;
      this.emit('deviceLoginFailed', err);
    });
  }

  async _activate(mode) {
    const before = loadSettings().authMode;
    updateSettings({ authMode: mode });
    if (mode === 'account') await this.gatewayProxy.start();
    await this.engine.restart({ force: before !== mode });
    this.emit('changed');
  }

  /** Pull a fresh /v1/me (avatar, display name) and return the full auth state. */
  async refreshAccountProfile() {
    if (!this.accountManager) return this.status();
    await this.accountManager.refreshProfile();
    return this.status();
  }

  async status() {
    const settings = loadSettings();
    const result = {
      mode: settings.authMode,
      api: { baseUrl: settings.api.baseUrl, hasApiKey: Boolean(settings.api.apiKeyEnc) },
      account: { ...this.accountManager.status(), defaultServerUrl: this.defaultServerUrl() },
      ready: false
    };
    if (settings.authMode === 'apiKey') {
      result.ready = Boolean(settings.api.baseUrl);
    } else if (settings.authMode === 'account') {
      result.ready = result.account.loggedIn;
    }
    return result;
  }

  // ---- API key -------------------------------------------------------------

  async testApi({ baseUrl, apiKey }) {
    const key = apiKey || getApiKey();
    try {
      const models = await fetchModelList(baseUrl, key);
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async saveApi({ baseUrl, apiKey, model }) {
    const url = normalizeBaseUrl(baseUrl);
    if (!/^https?:\/\//i.test(url)) throw new Error(t('API 地址必须以 http:// 或 https:// 开头'));
    if (apiKey !== undefined && apiKey !== null) setApiKey(apiKey);
    const patch = { api: { baseUrl: url } };
    if (model !== undefined) patch.model = model;
    updateSettings(patch);
    if (loadSettings().authMode === 'apiKey') await this.engine.restart();
    else await this._activate('apiKey');
    this.emit('changed');
  }

  // ---- Account server ------------------------------------------------------

  /** The account server: what the user typed, else the saved one, else the build default. */
  defaultServerUrl() {
    return loadSettings().account.serverUrl || ACCOUNT_SERVER_DEFAULT;
  }

  _server(serverUrl) {
    return (serverUrl || '').trim() || this.defaultServerUrl();
  }

  async accountLogin({ serverUrl, account, email, password }) {
    const server = this._server(serverUrl);
    const name = String(account || email || '').trim();
    if (!name || !password) throw new Error(t('请输入账号和密码'));
    await this.accountManager.loginWithPassword(server, name, password);
    updateSettings({ account: { serverUrl: server } });
    await this._activate('account');
  }

  /**
   * Browser login: open the login page, wait for the redirect back to localhost,
   * then finish exactly like any other account login (remember the server,
   * start the account engine). Without this last step the session was stored but
   * the app stayed on the login screen.
   */
  async accountBrowserLogin(serverUrl, openExternal) {
    const server = this._server(serverUrl);
    await this.accountManager.browserLogin(server, openExternal);
    updateSettings({ account: { serverUrl: server } });
    await this._activate('account');
  }

  async accountSendCode({ serverUrl, email }) {
    const addr = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) throw new Error(t('请输入有效的邮箱地址'));
    const res = await this.accountManager.sendEmailCode(this._server(serverUrl), addr, {});
    // The server only returns a debug code in development; never surface it in release builds.
    return { cooldownSec: res.cooldownSec, devDebugCode: this.engine.app.isPackaged ? null : res.devDebugCode };
  }

  async accountCodeLogin({ serverUrl, email, code }) {
    const server = this._server(serverUrl);
    if (!/^\d{4,8}$/.test(String(code || '').trim())) throw new Error(t('请输入邮件中的验证码'));
    await this.accountManager.loginWithEmailCode(server, String(email || '').trim(), String(code).trim());
    updateSettings({ account: { serverUrl: server } });
    await this._activate('account');
  }

  async accountDeviceStart({ serverUrl }) {
    serverUrl = this._server(serverUrl);
    this.pendingAccountActivation = true;
    updateSettings({ account: { serverUrl } });
    return this.accountManager.startDeviceLogin(serverUrl);
  }

  accountDeviceCancel() {
    this.pendingAccountActivation = false;
    this.accountManager.cancelDeviceLogin();
  }

  // ---- Common --------------------------------------------------------------

  /** Sign out of the current mode and return to onboarding. */
  async logout() {
    const mode = loadSettings().authMode;
    if (mode === 'account') {
      await this.accountManager.logout();
    } else if (mode === 'apiKey') {
      setApiKey('');
    }
    updateSettings({ authMode: null });
    await this.engine.restart({ force: true });
    this.emit('changed');
  }

  async usage() {
    const mode = loadSettings().authMode;
    if (mode === 'account') return { kind: 'account', data: await this.accountManager.getUsage() };
    return { kind: 'none', data: null };
  }

  /** Both only exist for an account login; an API-key user has no wallet on our server. */
  async dailyUsage() {
    if (loadSettings().authMode !== 'account') throw new Error('仅账号登录可用');
    return this.accountManager.getDailyUsage();
  }

  async redeem(code) {
    if (loadSettings().authMode !== 'account') throw new Error('仅账号登录可用');
    const text = String(code || '').trim().slice(0, 64);
    if (!text) throw new Error('请输入卡密');
    return this.accountManager.redeem(text);
  }

  /** One-click feedback: the redacted context the user confirmed, plus their note. */
  async feedback(payload) {
    const p = payload || {};
    const body = {
      source: String(p.source || 'client').slice(0, 40),
      message: String(p.message || '').slice(0, 4000),
      note: String(p.note || '').slice(0, 4000),
      context: p.context && typeof p.context === 'object' ? p.context : {}
    };
    if (!body.message.trim() && !body.note.trim()) throw new Error('请写一句备注再发送');
    return this.accountManager.sendFeedback(body);
  }

  /** Provider models; also registers them in codex's model catalog (context window). */
  async listModels() {
    const models = await this._listModels();
    this.engine.syncCatalog(models.map((m) => m.id)).catch((err) => console.error('[catalog]', err.message));
    return models;
  }

  async _listModels() {
    const settings = loadSettings();
    if (settings.authMode === 'apiKey') return fetchModelList(settings.api.baseUrl, getApiKey());
    if (settings.authMode === 'account') {
      const models = await this.accountManager.listModels().catch(() => []);
      if (models.length) {
        geminiEffort.setRoutes(models);
        return models.map((m) => {
          const efforts = effortsFor(m.id, m.reasoningEfforts);
          const preferred = efforts.includes(m.defaultReasoningEffort) ? m.defaultReasoningEffort : nativeDefaultFor(m.id);
          return {
            id: m.id,
            displayName: m.displayName || m.id,
            description: m.description,
            efforts,
            effortLabels: effortLabelsFor(m.id),
            defaultEffort: defaultEffortFor(m.id, efforts, preferred),
            isDefault: m.isDefault,
            imageOptions: imageConfigFor(m),
            imagePrices: m.imagePrices || null,
            price: m.price && typeof m.price === 'object' ? m.price : null, // 元 / 百万 token
            // 折扣倍率：模型行小字要显示它，服务端 /v1/models 已带上
            multiplier: Number.isFinite(Number(m.multiplier)) ? Number(m.multiplier) : null,
            // 模型选择器只显示客户端识别的分区。
            section: MODEL_SECTIONS.includes(m.section) ? m.section : null,
            sectionNote: m.section && typeof m.sectionNote === 'string' ? m.sectionNote.slice(0, 60) : null
          };
        });
      }
      // Server has no model catalogue: ask the gateway directly.
      await this.gatewayProxy.start();
      return fetchModelList(this.gatewayProxy.baseUrl, this.gatewayProxy.localKey, { 'X-CoCode-Model-Names': 'public' });
    }
    geminiEffort.setRoutes([]);
    return [];
  }
}

module.exports = { AuthService, MODEL_SECTIONS };

'use strict';
const { t } = require('./i18n.cjs');

const { EventEmitter } = require('events');
const { loadSettings, updateSettings, setApiKey, getApiKey } = require('./settings.cjs');
const { nativeLevelsFor, nativeDefaultFor, modelInfoFor } = require('./model-profiles.cjs');
const { readOfferedModels } = require('./model-catalog.cjs');
const { routingModels, coolingModels, clearFailures } = require('./subagent-tiers.cjs');
const geminiEffort = require('./gemini-effort.cjs');
const { modelConfig: imageConfigFor } = require('../shared/image-options.js');

let electronNet;
try {
  electronNet = require('electron').net;
} catch (_) {}
const safeFetch = (url, init) => (electronNet && typeof electronNet.fetch === 'function' ? electronNet.fetch(url, init) : fetch(url, init));


const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

/**
 * Model-picker sections. The server tags a model with one or more of these in
 * `/v1/models` (`sections`, plus the legacy single `section`); untagged models
 * stay in the plain list. MODEL_SECTION_ORDER is also the priority order that
 * picks the legacy `section`: flagship > mainstream > value > discount.
 */
const MODEL_SECTIONS = ['value', 'mainstream', 'flagship', 'discount'];
const MODEL_SECTION_ORDER = ['flagship', 'mainstream', 'value', 'discount'];
// Preset accent colours the server may attach to a model (pricing.MODEL_ACCENTS).
const MODEL_ACCENTS = ['amber', 'red', 'pink', 'purple', 'blue', 'green'];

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
// environment variable points development runs at another server. The legacy
// origin stays served until 2027-05-31 and is normalised to the new default.
const { accountServerUrl: OFFICIAL_ACCOUNT_SERVER, legacyAccountServerUrl } = require('../../package.json').codexAgent;
const ACCOUNT_SERVER_DEFAULT = process.env.CODEX_AGENT_ACCOUNT_SERVER || OFFICIAL_ACCOUNT_SERVER || '';
const LEGACY_ACCOUNT_SERVERS = new Set([legacyAccountServerUrl || 'https://cocode.one'].filter(Boolean));

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** The base that `/models` and `/responses` hang off; people also paste a full endpoint address. */
function apiBaseUrl(url) {
  return normalizeBaseUrl(url).replace(/\/(?:responses|chat\/completions|completions|messages|models)$/i, '');
}

/** GET {baseUrl}/models on an OpenAI-style endpoint; returns its rows as sent. */
async function fetchModelRows(baseUrl, bearer, extraHeaders, timeoutMs = 10000) {
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 10000;
  const res = await safeFetch(`${normalizeBaseUrl(baseUrl)}/models`, {
    headers: { ...(extraHeaders || {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    signal: AbortSignal.timeout(limit)
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw Object.assign(new Error(`HTTP ${res.status}${text ? `：${text}` : ''}`), { status: res.status });
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) {} // a website's HTML page answers 200 too
  // Third-party endpoints vary: OpenAI uses `{data:[…]}`, some servers return
  // `{models:[…]}` or `{result:[…]}`, and a few return a bare array.
  const rows = Array.isArray(data) ? data : data && [data.data, data.models, data.result].find(Array.isArray);
  if (!rows) throw Object.assign(new Error(t('返回的内容不是模型列表，请检查 API 地址')), { status: res.status });
  return rows;
}

/**
 * Read a user's own endpoint. An address without a version segment is tried as
 * given, then with `/v1`; `baseUrl` in the result is the one that answered.
 */
async function readApiModels(baseUrl, key) {
  const base = apiBaseUrl(baseUrl);
  const bases = /\/v\d[^/]*(?:\/|$)/i.test(base) ? [base] : [base, `${base}/v1`];
  let failure = null;
  for (const candidate of bases) {
    try {
      return { baseUrl: candidate, rows: await fetchModelRows(candidate, key) };
    } catch (err) {
      if (!err.status) throw err; // unreachable: another path on the same host will not help
      // A rejected key says more than a missing page.
      if (!failure || ![401, 403].includes(failure.status)) failure = err;
    }
  }
  throw failure;
}

// Listed by many endpoints, but none of these can hold a conversation.
const NON_CHAT_MODEL = /(?:^|[-_./:\s])(?:embed(?:ding)?s?|whisper|tts|moderation|rerank(?:er)?|transcribe|transcription|bge)(?=$|[-_./:\s\d])/i;
const PRICE_UNIT = '元 / 百万 token';

/** What the picker shows besides the name, as sent by a CoCode server. */
function pickerFields(m) {
  // `sections` 是新服务端的多分区数组；旧服务端只给单值 `section`。
  const rawSections = Array.isArray(m.sections) ? m.sections : (m.section ? [m.section] : []);
  const sections = MODEL_SECTION_ORDER.filter((id) => rawSections.includes(id));
  return {
    isDefault: m.isDefault === true,
    imageOptions: imageConfigFor(m),
    isVideo: m.isVideo === true || Boolean(m.videoOptions),
    imagePrices: m.imagePrices || null,
    price: m.price && typeof m.price === 'object' ? m.price : null, // 元 / 百万 token
    // 折扣倍率：模型行的折扣标签由它算出
    multiplier: Number(m.multiplier) > 0 ? Number(m.multiplier) : null,
    // 模型选择器只显示客户端识别的分区；第一个是供旧逻辑使用的主分区。
    section: sections[0] || null,
    sections,
    sectionNote: sections.length && typeof m.sectionNote === 'string' ? m.sectionNote.slice(0, 60) : null,
    // 服务端下发的强调色；旧服务端没有这个字段，未知值一律忽略。
    accent: MODEL_ACCENTS.includes(m.accent) ? m.accent : null
  };
}

/** Shape rows from any OpenAI-style endpoint for the picker. */
function formatApiModels(rows) {
  const byId = new Map();
  for (const row of rows) {
    const m = typeof row === 'string' ? { id: row } : row;
    const id = String((m && (m.id || m.model || m.name)) || '').trim().replace(/^models\//, '');
    if (id && !byId.has(id) && !NON_CHAT_MODEL.test(id)) byId.set(id, { ...m, id });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)).map((m) => {
    const { id } = m;
    const efforts = effortsFor(id, Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length ? m.reasoningEfforts : null);
    const name = [m.displayName, m.display_name, m.name].find((v) => typeof v === 'string' && v.trim());
    // Other providers price in other currencies and units; showing those as ¥ would be wrong.
    const priced = m.priceUnit === PRICE_UNIT;
    return {
      id,
      displayName: name ? name.trim().replace(/^models\//, '') : id,
      description: typeof m.description === 'string' ? m.description.replace(/\s+/g, ' ').trim().slice(0, 600) : '',
      efforts,
      effortLabels: effortLabelsFor(id),
      defaultEffort: defaultEffortFor(id, efforts, nativeDefaultFor(id) || 'medium'),
      inputModalities: modelInfoFor(id).inputModalities || null,
      audioInput: Boolean(modelInfoFor(id).audioInput),
      ...pickerFields(priced ? m : { ...m, price: null, imagePrices: null, multiplier: null })
    };
  });
}

/** Shape account-server rows for the picker (efforts, sections, prices). */
function formatAccountModels(models) {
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
      inputModalities: modelInfoFor(m.id).inputModalities || null,
      audioInput: Boolean(modelInfoFor(m.id).audioInput),
      ...pickerFields(m)
    };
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
  constructor({ engine, accountManager, gatewayProxy, promptFeed }) {
    super();
    this.engine = engine;
    this.accountManager = accountManager;
    this.gatewayProxy = gatewayProxy;
    this.promptFeed = promptFeed;
    this._modelsInflight = null;
    this._lastModels = null; // { at, models }: shared across conversations
    this.modelsEpoch = 0; // grows when the provider changes; older lists no longer apply
    this._catalogSync = null;
    this._cooling = '';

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

  /** The provider changed: a list fetched (or still being fetched) from the old one must not be reused. */
  _forgetModels() {
    this.modelsEpoch++;
    clearFailures();
    this._lastModels = null;
    this._modelsInflight = null;
  }

  async _activate(mode) {
    const before = loadSettings().authMode;
    updateSettings({ authMode: mode });
    this._forgetModels();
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
      const read = await readApiModels(baseUrl, key);
      return { ok: true, baseUrl: read.baseUrl, models: formatApiModels(read.rows) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async saveApi({ baseUrl, apiKey, model }) {
    let url = apiBaseUrl(baseUrl);
    if (!/^https?:\/\//i.test(url)) throw new Error(t('API 地址必须以 http:// 或 https:// 开头'));
    if (apiKey !== undefined && apiKey !== null) setApiKey(apiKey);
    const before = loadSettings();
    const patch = {};
    if (model !== undefined) patch.model = model;
    // Save the address that really answers (with /v1 when it was left out), since
    // chat requests use it too. An endpoint without a model list is still saved.
    try {
      const read = await readApiModels(url, getApiKey());
      const moved = before.authMode !== 'apiKey' || normalizeBaseUrl(before.api.baseUrl) !== read.baseUrl;
      url = read.baseUrl;
      const current = String(before.model || '').toLowerCase();
      // The old provider's model does not exist here; an empty choice picks a default.
      if (model === undefined && moved && read.rows.length && !formatApiModels(read.rows).some((m) => m.id.toLowerCase() === current)) patch.model = '';
    } catch (err) {
      console.warn('[models] endpoint has no readable model list:', err.message);
    }
    updateSettings({ ...patch, api: { baseUrl: url } });
    this._forgetModels();
    if (loadSettings().authMode === 'apiKey') await this.engine.restart();
    else await this._activate('apiKey');
    this.emit('changed');
  }

  // ---- Account server ------------------------------------------------------

  /** The account server: what the user typed, else the saved one, else the build default. */
  defaultServerUrl() {
    const saved = normalizeBaseUrl(loadSettings().account.serverUrl);
    if (!saved || LEGACY_ACCOUNT_SERVERS.has(saved)) return ACCOUNT_SERVER_DEFAULT;
    return saved;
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
    this._forgetModels();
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

  /**
   * Provider models; also registers them in codex's model catalog (context window).
   * `force` is for an explicit refresh (the picker's refresh button / a newly
   * saved endpoint); background reloads reuse a recent list across windows.
   */
  async listModels({ force = false } = {}) {
    const models = await this.fetchModels({ maxAgeMs: force ? 0 : 10_000, forcePrompts: force });
    this._syncModels(models).catch((err) => console.error('[catalog]', err.message));
    return models;
  }

  /**
   * Fetch the live list again and wait until the local catalog reflects it.
   * Called before a turn starts so the sub-agent model picker (Codex's
   * list_agent_models / spawn_agent choices, plus the Claude and Gemini agent
   * configs) is rebuilt from the models the provider offers right now.
   */
  async refreshModels() {
    const models = await this.fetchModels();
    await this._syncModels(models);
    return models;
  }

  /**
   * Fetch the live provider list without touching the local catalog.
   *
   * With `maxAgeMs`, a recent answer is reused — including one fetched by
   * another conversation or the model picker — so parallel conversations do
   * not pile up /v1/models requests. Concurrent callers always share the one
   * in-flight request, whatever their max age.
   */
  fetchModels({ maxAgeMs = 0, forcePrompts = false } = {}) {
    if (maxAgeMs > 0 && this._lastModels && Date.now() - this._lastModels.at < maxAgeMs) {
      return Promise.resolve(this._lastModels.models);
    }
    if (this._modelsInflight) return this._modelsInflight;
    const epoch = this.modelsEpoch;
    const request = Promise.resolve()
      .then(() => this._listModels())
      .then(async (models) => {
        if (epoch !== this.modelsEpoch) return this.fetchModels();
        if (this.promptFeed && Array.isArray(models) && models.length) {
          // Give new model notes a chance to reach the first turn. A slow site
          // finishes in the background, without holding up the provider list.
          const ids = models.map((m) => m?.id).filter(Boolean);
          let timer;
          try {
            await Promise.race([
              this.promptFeed.refresh(ids, { force: forcePrompts }),
              new Promise((resolve) => { timer = setTimeout(resolve, 900); })
            ]);
          } catch (err) {
            console.warn('[prompts] model refresh skipped:', err.message);
          } finally {
            clearTimeout(timer);
          }
          if (epoch !== this.modelsEpoch) return this.fetchModels();
        }
        if (Array.isArray(models) && models.length) this._lastModels = { at: Date.now(), models };
        return models;
      })
      .finally(() => { if (this._modelsInflight === request) this._modelsInflight = null; });
    this._modelsInflight = request;
    return request;
  }

  /** Rebuild the local catalog from an already fetched list. */
  syncModels(models) {
    return this._syncModels(models);
  }

  /** Rebuild the local catalog when needed and notify native engines on change. */
  _syncModels(models) {
    const rows = routingModels(models);
    const ids = rows.map((row) => row.id);
    if (!ids.length) return Promise.resolve();
    const key = JSON.stringify(rows);
    // Compare inside the queue so a second refresh can restore the original tags.
    if (this._catalogSync && this._catalogSync.key === key) return this._catalogSync.promise;
    const prev = this._catalogSync ? this._catalogSync.promise.catch(() => {}) : Promise.resolve();
    const promise = prev.then(async () => {
      const before = JSON.stringify(readOfferedModels());
      await this.engine.syncCatalog(ids, rows);
      const cooling = coolingModels().join('\0');
      if (JSON.stringify(readOfferedModels()) !== before || cooling !== this._cooling) {
        this._cooling = cooling;
        this.emit('modelsChanged', { ids });
      }
    });
    const entry = { key, promise };
    this._catalogSync = entry;
    promise.finally(() => { if (this._catalogSync === entry) this._catalogSync = null; }).catch(() => {});
    return promise;
  }

  async _listModels() {
    const settings = loadSettings();
    if (settings.authMode === 'apiKey') {
      if (!settings.api.baseUrl) return [];
      const { baseUrl, rows } = await readApiModels(settings.api.baseUrl, getApiKey());
      // Addresses saved by older versions may lack /v1; chat requests need it as well.
      if (baseUrl !== settings.api.baseUrl && loadSettings().api.baseUrl === settings.api.baseUrl) updateSettings({ api: { baseUrl } });
      geminiEffort.setRoutes(rows.filter((m) => m && typeof m.id === 'string'));
      return formatApiModels(rows);
    }
    if (settings.authMode === 'account') {
      const models = await this.accountManager.listModels().catch(() => []);
      if (models.length) return formatAccountModels(models);
      // Server has no model catalogue: ask the gateway directly.
      await this.gatewayProxy.start();
      const rows = await fetchModelRows(this.gatewayProxy.baseUrl, this.gatewayProxy.localKey, { 'X-CoCode-Model-Names': 'public' });
      geminiEffort.setRoutes(rows.filter((m) => m && typeof m.id === 'string'));
      return formatApiModels(rows);
    }
    geminiEffort.setRoutes([]);
    return [];
  }
}

module.exports = { AuthService, MODEL_SECTIONS, MODEL_ACCENTS };

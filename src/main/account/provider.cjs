'use strict';

/**
 * Account-server provider interface.
 *
 * The account server is not built yet; the desktop app only depends on this
 * interface. HTTP wire format: 服务器安全/account-server-api.md.
 *
 * Types (plain objects):
 *   ServerInfo  { name, gatewayBaseUrl, loginMethods: ('email_code'|'password'|'device')[], signupUrl?, websiteUrl? }
 *   User        { id, email, name?, plan? }
 *   Session     { accessToken, refreshToken, expiresAt (ms epoch), user: User, apiKey? }
 *               apiKey: optional per-user gateway key; when present it is sent to the
 *               model gateway instead of the access token. Never shown to the user.
 *   CodeSent    { cooldownSec, devDebugCode? }
 *   DeviceLogin { deviceCode, userCode, verificationUrl, intervalSec, expiresAt (ms epoch) }
 *   Usage       { plan?, periodEnd?, quotas: [{ id, label, used, limit, unit, resetsAt? }], balance?: { amount, currency } }
 *   ModelInfo   { id, displayName?, description?, reasoningEfforts?: string[], defaultReasoningEffort?, isDefault? }
 */
class AccountProvider {
  /** @returns {Promise<ServerInfo>} */
  async getServerInfo() { throw new NotImplementedError('getServerInfo'); }

  /** `account` is an email address or a username. @returns {Promise<Session>} */
  async loginWithPassword(_account, _password) { throw new NotImplementedError('loginWithPassword'); }

  /** Send a one-time login code to `email`. @returns {Promise<CodeSent>} */
  async sendEmailCode(_email, _opts) { throw new NotImplementedError('sendEmailCode'); }

  /** @returns {Promise<Session>} */
  async loginWithEmailCode(_email, _code) { throw new NotImplementedError('loginWithEmailCode'); }

  /** @returns {Promise<DeviceLogin>} */
  async startDeviceLogin() { throw new NotImplementedError('startDeviceLogin'); }

  /**
   * Poll once. Resolves to a Session when approved, null while still pending.
   * Rejects with AccountError('expired' | 'denied') when the code can no longer succeed.
   * @returns {Promise<Session|null>}
   */
  async pollDeviceLogin(_deviceCode) { throw new NotImplementedError('pollDeviceLogin'); }

  /** Exchange a one-time browser-login code for a session. */
  async exchangeBrowserCode(_code) { throw new NotImplementedError('exchangeBrowserCode'); }

  /** @returns {Promise<Session>} */
  async refresh(_refreshToken) { throw new NotImplementedError('refresh'); }

  /** Best effort: revoke the refresh token server-side. */
  async logout(_session) {}

  /** @returns {Promise<User>} */
  async getProfile(_accessToken) { throw new NotImplementedError('getProfile'); }

  /** @returns {Promise<Usage>} */
  async getUsage(_accessToken) { throw new NotImplementedError('getUsage'); }

  /** Daily spend, oldest first. @returns {Promise<{ data: { date, amount, tokens }[], total?: { amount, tokens } }>} */
  async getDailyUsage(_accessToken) { throw new NotImplementedError('getDailyUsage'); }

  /** Redeem a card key. @returns {Promise<{ amount, message, balance? }>} */
  async redeem(_accessToken, _code) { throw new NotImplementedError('redeem'); }

  /** Error feedback; the token is optional (API-key users can send it too). @returns {Promise<{ ticket }>} */
  async sendFeedback(_accessToken, _payload) { throw new NotImplementedError('sendFeedback'); }

  /** @returns {Promise<ModelInfo[]>} */
  async listModels(_accessToken) { throw new NotImplementedError('listModels'); }
}

/**
 * Errors surfaced to the UI. `code` is one of:
 * invalid_credentials | unauthorized | expired | denied | network | server | not_configured | not_implemented
 */
class AccountError extends Error {
  constructor(code, message, status) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

class NotImplementedError extends AccountError {
  constructor(method) {
    super('not_implemented', `Account provider does not implement ${method}()`);
  }
}

module.exports = { AccountProvider, AccountError, NotImplementedError };

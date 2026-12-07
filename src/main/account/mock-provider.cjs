'use strict';

const crypto = require('crypto');
const { AccountProvider, AccountError } = require('./provider.cjs');

/**
 * In-memory provider used while the real account server does not exist.
 * Enabled by setting the server URL to `mock://` (optionally `mock://<gateway base url>`).
 * Any email or username with a non-empty password logs in; the password "wrong" is
 * rejected. Email codes: the code is returned as devDebugCode (always 123456).
 * Model traffic is forwarded to the gateway URL, default http://127.0.0.1:57321/v1.
 */
class MockAccountProvider extends AccountProvider {
  constructor(serverUrl) {
    super();
    const rest = serverUrl.replace(/^mock:\/\//, '');
    this.gatewayBaseUrl = rest || process.env.CODEX_AGENT_MOCK_GATEWAY || 'http://127.0.0.1:57321/v1';
    this.devices = new Map();
  }

  _session(email) {
    return {
      accessToken: `mock_at_${crypto.randomBytes(12).toString('hex')}`,
      refreshToken: `mock_rt_${crypto.randomBytes(12).toString('hex')}`,
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { id: 'mock-user', email: email.includes('@') ? email : `${email}@example.com`, name: email.split('@')[0], plan: 'Pro (Mock)' },
      apiKey: `mock_key_${crypto.randomBytes(8).toString('hex')}`
    };
  }

  async getServerInfo() {
    return { name: 'Mock 账号服务', gatewayBaseUrl: this.gatewayBaseUrl, loginMethods: ['email_code', 'password', 'device'] };
  }

  async sendEmailCode(email) {
    if (!/^\S+@\S+\.\S+$/.test(email || '')) throw new AccountError('invalid_email', '请输入有效的邮箱地址', 400);
    return { cooldownSec: 60, devDebugCode: '123456' };
  }

  async loginWithEmailCode(email, code) {
    if (String(code).trim() !== '123456') throw new AccountError('invalid_code', '验证码错误', 400);
    return this._session(email);
  }

  async loginWithPassword(email, password) {
    if (!email || !password || password === 'wrong') throw new AccountError('invalid_credentials', '邮箱或密码错误', 401);
    return this._session(email);
  }

  async startDeviceLogin() {
    const deviceCode = crypto.randomBytes(8).toString('hex');
    this.devices.set(deviceCode, 0);
    return {
      deviceCode,
      userCode: crypto.randomBytes(3).toString('hex').toUpperCase(),
      verificationUrl: 'https://example.com/device',
      intervalSec: 1,
      expiresAt: Date.now() + 5 * 60 * 1000
    };
  }

  async pollDeviceLogin(deviceCode) {
    if (!this.devices.has(deviceCode)) throw new AccountError('expired', '设备码已过期');
    const polls = this.devices.get(deviceCode) + 1;
    this.devices.set(deviceCode, polls);
    if (polls < 3) return null;
    this.devices.delete(deviceCode);
    return this._session('device-user@example.com');
  }

  async refresh(refreshToken) {
    if (!refreshToken) throw new AccountError('unauthorized', '登录已失效', 401);
    return this._session('refreshed@example.com');
  }

  async getProfile() {
    return { id: 'mock-user', email: 'mock@example.com', name: 'mock', plan: 'Pro (Mock)' };
  }

  async getUsage() {
    const in5h = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
    const in7d = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
    return {
      plan: 'Pro (Mock)',
      quotas: [
        { id: '5h', label: '5 小时额度', used: 23, limit: 100, unit: '%', resetsAt: in5h },
        { id: 'weekly', label: '每周额度', used: 41, limit: 100, unit: '%', resetsAt: in7d }
      ],
      balance: { amount: 88.5, currency: 'CNY' }
    };
  }

  async getDailyUsage() {
    const data = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000);
      const tokens = Math.round(200000 + ((i * 7919) % 13) * 150000);
      data.push({ date: d.toISOString().slice(0, 10), amount: Math.round(tokens / 40000) / 10, tokens });
    }
    return { data, total: { amount: 126.4, tokens: 5200000 } };
  }

  async redeem(_token, code) {
    if (!/^[A-Za-z0-9-]{6,}$/.test(String(code || ''))) throw new AccountError('code_not_found', '卡密无效，请检查是否输错', 404);
    return { amount: 10, message: '兑换成功，¥10.00 已到账', balance: { amount: 98.5, currency: 'CNY' } };
  }

  async sendFeedback(_token, payload) {
    if (!payload || (!payload.message && !payload.note)) throw new AccountError('empty_feedback', '反馈内容不能为空', 400);
    return { success: true, ticket: 'FB-MOCK-000000' };
  }

  async listModels() {
    return [{ id: 'fake-model', displayName: '测试模型', description: '开发用', isDefault: true, price: { input: 2, output: 8, cache: 0.5 } }];
  }
}

module.exports = { MockAccountProvider };

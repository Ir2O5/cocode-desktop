'use strict';

// The account server signs a short-lived Tencent Cloud realtime ASR URL for a
// logged-in CoCode account. The Tencent SecretKey stays on the server; this
// process only ever sees the signed wss URL.
const TIMEOUT_MS = 10000;

let defaultFetch = typeof fetch === 'function' ? fetch : null;
try {
  const { net } = require('electron');
  if (net && typeof net.fetch === 'function') defaultFetch = (url, init) => net.fetch(url, init);
} catch (_) {}

function createVoiceAuth({ getAccessToken, getServerUrl, fetchImpl = defaultFetch } = {}) {
  if (typeof getAccessToken !== 'function' || typeof getServerUrl !== 'function') {
    throw new TypeError('getAccessToken and getServerUrl are required');
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is unavailable');

  async function request(method, path, body) {
    const token = await getAccessToken();
    if (!token) throw new Error('请先登录 CoCode 账号');
    const base = String((await getServerUrl()) || '').replace(/\/+$/, '');
    if (!base) throw new Error('账号服务器未配置');
    const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    if (!res.ok) {
      const message = data && data.error && data.error.message;
      throw new Error(message || `语音服务请求失败 (${res.status})`);
    }
    return data;
  }

  async function getTencentUrl(language = 'auto', scene) {
    const body = { language: language || 'auto' };
    if (scene === 'takeover') body.scene = scene;
    const data = await request('POST', '/v1/voice/tencent-sign', body);
    if (!data || typeof data.url !== 'string' || !data.url.startsWith('wss://asr.cloud.tencent.com/asr/v2/')) {
      throw new Error('语音服务返回的地址无效');
    }
    return data;
  }

  async function reportUsage(voiceId, seconds) {
    if (!voiceId) return null;
    const value = Math.max(0, Math.min(300, Math.round(Number(seconds) || 0)));
    return request('POST', '/v1/voice/usage', { voiceId, seconds: value });
  }

  async function getRegion() {
    return request('GET', '/v1/voice/region');
  }

  // The account endpoint requires a session. For local-only speech, use
  // the same edge's country code without credentials, cookies or audio.
  async function getPublicRegion() {
    const url = new URL('/cdn-cgi/trace', require('../../package.json').codexAgent.accountServerUrl);
    const response = await fetchImpl(url.href, {
      method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const country = response.ok && /^loc=([A-Z]{2})$/m.exec(await response.text())?.[1];
    if (!country || country === 'XX') throw new Error('无法确认当前网络地区');
    return { country, allowed: country === 'CN' };
  }

  return { getTencentUrl, reportUsage, getRegion, getPublicRegion };
}

module.exports = { createVoiceAuth };

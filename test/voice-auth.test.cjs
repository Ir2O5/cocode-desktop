'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createVoiceAuth } = require('../src/main/voice-auth.cjs');

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

test('local voice checks only the country code without sending credentials', async () => {
  for (const code of ['CN', 'US', 'HK', 'XX', '']) {
    const auth = createVoiceAuth({
      getAccessToken() { assert.fail('no token required'); },
      getServerUrl: () => '',
      fetchImpl: async (url, init) => {
        assert.equal(new URL(url).pathname, '/cdn-cgi/trace');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.headers, undefined);
        assert.equal(init.cache, 'no-store');
        return response(200, 'fl=sample\nloc=' + code + '\n');
      }
    });
    if (!code || code === 'XX') await assert.rejects(auth.getPublicRegion(), /网络地区/);
    else assert.deepEqual(await auth.getPublicRegion(), { country: code, allowed: code === 'CN' });
  }
});

test('requests a short-lived signed URL with the account token', async () => {
  let seen;
  const auth = createVoiceAuth({
    getAccessToken: async () => 'cca_token',
    getServerUrl: async () => 'https://cocode.one/',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return response(200, { url: 'wss://asr.cloud.tencent.com/asr/v2/1?x=1', engine: '16k_zh', expiresAt: 123 });
    }
  });
  const data = await auth.getTencentUrl('zh');
  assert.equal(seen.url, 'https://cocode.one/v1/voice/tencent-sign');
  assert.equal(seen.init.headers.Authorization, 'Bearer cca_token');
  assert.equal(JSON.parse(seen.init.body).language, 'zh');
  assert.equal(JSON.parse(seen.init.body).scene, undefined);
  assert.equal(data.engine, '16k_zh');
  await auth.getTencentUrl('en', 'takeover');
  assert.deepEqual(JSON.parse(seen.init.body), { language: 'en', scene: 'takeover' });
});

test('refuses without a login token or a server URL', async () => {
  const noToken = createVoiceAuth({
    getAccessToken: async () => '',
    getServerUrl: async () => 'https://cocode.one',
    fetchImpl: async () => response(200, {})
  });
  await assert.rejects(noToken.getTencentUrl(), /请先登录/);

  const noServer = createVoiceAuth({
    getAccessToken: async () => 'cca_token',
    getServerUrl: async () => '',
    fetchImpl: async () => response(200, {})
  });
  await assert.rejects(noServer.getTencentUrl(), /账号服务器未配置/);
});

test('propagates the server error message and rejects a non-Tencent URL', async () => {
  const denied = createVoiceAuth({
    getAccessToken: async () => 'cca_token',
    getServerUrl: async () => 'https://cocode.one',
    fetchImpl: async () => response(401, { error: { message: '登录已过期，请重新登录' } })
  });
  await assert.rejects(denied.getTencentUrl(), /登录已过期/);

  const bad = createVoiceAuth({
    getAccessToken: async () => 'cca_token',
    getServerUrl: async () => 'https://cocode.one',
    fetchImpl: async () => response(200, { url: 'https://example.com/audio' })
  });
  await assert.rejects(bad.getTencentUrl(), /地址无效/);
});

test('reports the actual audio seconds for a signed session', async () => {
  let seen;
  const auth = createVoiceAuth({
    getAccessToken: async () => 'cca_token',
    getServerUrl: async () => 'https://cocode.one',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return response(200, { ok: true, seconds: 42 });
    }
  });
  const result = await auth.reportUsage('voice123', 42.4);
  assert.equal(seen.url, 'https://cocode.one/v1/voice/usage');
  assert.equal(seen.init.headers.Authorization, 'Bearer cca_token');
  assert.deepEqual(JSON.parse(seen.init.body), { voiceId: 'voice123', seconds: 42 });
  assert.equal(result.ok, true);
});

test('reads the server-side region guard before starting cloud voice', async () => {
  let seen;
  const auth = createVoiceAuth({
    getAccessToken: async () => 'cca_token',
    getServerUrl: async () => 'https://cocode.one',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return response(200, { country: 'US', allowed: false, message: '境外' });
    }
  });
  const result = await auth.getRegion();
  assert.equal(seen.url, 'https://cocode.one/v1/voice/region');
  assert.equal(seen.init.method, 'GET');
  assert.equal(result.allowed, false);
  assert.equal(result.country, 'US');
});

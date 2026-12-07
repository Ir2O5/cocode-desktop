'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MobileRelay, accountRelayOrigins, publicRelayOrigins } = require('../src/main/mobile-relay.cjs');
const { MobileFileError } = require('../src/main/mobile-files.cjs');

test('private file results preserve actionable codes but not arbitrary filesystem errors', async () => {
  const relay = new MobileRelay({ run: () => { throw new MobileFileError('file_exists'); } });
  const cmd = { id: 'test', type: 'file_upload_start', payload: {}, client: 'phone' };
  assert.deepEqual(await relay.command(cmd), { commandId: 'test', ok: false, code: 'file_exists', error: '目标文件已存在，不会覆盖' });
  relay.run = () => { throw Object.assign(new Error('/private/file'), { code: 'EACCES' }); };
  const result = await relay.command(cmd);
  assert.equal(result.code, undefined);
  assert.doesNotMatch(result.error, /private/);
});

test('settings retain an explicit unavailable reason and forward desktop snapshot revisions', () => {
  let mode = 'apikey';
  let supported = true;
  const relay = new MobileRelay({ account: { serverUrl: 'https://cocode.one', session: { user: { uid: 'test' } } },
    settings: () => ({ authMode: mode }), origins: () => supported ? ['https://cocode.one'] : [] });
  assert.equal(relay.status().unavailableReason, 'account');
  mode = 'account';
  supported = false;
  assert.equal(relay.status().unavailableReason, 'server');
  supported = true;
  assert.deepEqual(relay.status(), { available: true, enabled: false, online: false });
  relay.controller = new AbortController();
  const source = { stream: 'desktop-run', seq: 17 };
  const payload = { threadId: 'thread', text: '继续' };
  relay.event({ type: 'turn_delta', source, payload });
  payload.text += '（本地队列合并）';
  assert.deepEqual(relay.eventQueue[0].payload._cocodeSource, source);
  assert.equal(relay.eventQueue[0].payload.text, '继续', 'coalescing the LAN buffer cannot change a queued relay delta');
});

test('relay trusts only configured public HTTPS origins, without redirects', async () => {
  assert.deepEqual(publicRelayOrigins('https://relay.example.com', [
    'https://192.0.2.8', 'https://[2001:db8::1]', 'https://local.internal',
    'http://fallback.example.com', 'https://example.com/v1', 'https://user@relay.example.com',
    'https://fallback.example.com/', 'https://ignored.example.com'
  ]), ['https://relay.example.com', 'https://fallback.example.com']);
  const relay = new MobileRelay({ fetcher: async (url, init) => {
    assert.equal(url, 'https://relay.example.com/v1/relay/devices');
    assert.equal(init.redirect, 'error');
    throw new Error('private upstream details');
  } });
  await assert.rejects(relay.request('https://relay.example.com', '/v1/relay/devices', { token: 'test' }),
    /^Error: 无法连接中继入口$/);
});

test('relay preserves file ownership and splits oversized successful responses', async () => {
  const string = '长文本。'.repeat(18_000);
  const relay = new MobileRelay({ run: async (type, payload, client) => {
    assert.equal(type, 'read_thread');
    assert.equal(payload.threadId, 'test-thread');
    assert.equal(client, 'relay:session-scope');
    return { string };
  } });
  const parts = await relay.command({ id: 'c', type: 'read_thread', payload: { threadId: 'test-thread' }, client: 'session-scope' });
  assert.ok(parts.length > 1);
  assert.ok(parts.every((entry, index) => entry.commandId === 'c' && entry.index === index && entry.total === parts.length));
  const decoded = Buffer.concat(parts.map((part) => Buffer.from(part.chunk, 'base64'))).toString('utf8');
  assert.deepEqual(JSON.parse(decoded), { string });
});

test('official relay backup sends no bearer token until the ingress is ready', async () => {
  const [primary, backup] = accountRelayOrigins('https://cocode.one');
  assert.equal(primary, 'https://cocode.one');
  assert.equal(backup, 'https://xn--9iqr62bpna403f.xyz');
  assert.deepEqual(accountRelayOrigins('https://custom.example.org', [backup]), ['https://custom.example.org']);
  let ready = false;
  const requests = [];
  const relay = new MobileRelay({ fetcher: async (url, init) => {
    requests.push([new URL(url).pathname, init.headers?.Authorization]);
    if (url.endsWith('/ready')) {
      return ready ? new Response(null, { status: 204, headers: { 'X-CoCode-Relay': 'v1' } }) : new Response('site');
    }
    return Response.json({ devices: [] });
  } });
  const request = () => relay.request(backup, '/v1/relay/devices', { method: 'GET', token: 'test' });
  await assert.rejects(request(), /无法连接中继入口/);
  assert.deepEqual(requests, [['/v1/relay/ready', undefined]]);
  ready = true;
  assert.deepEqual(await request(), { devices: [] });
  assert.deepEqual(requests.slice(1), [['/v1/relay/ready', undefined], ['/v1/relay/devices', 'Bearer test']]);
});

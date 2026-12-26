'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-relay-'));
process.env.CODEX_AGENT_HOME = home;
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

test('official relay prefers relay.cocode.one and sends no bearer token until the ingress is ready', async () => {
  assert.deepEqual(accountRelayOrigins('https://api.cocode.one'), ['https://relay.cocode.one', 'https://api.cocode.one']);
  assert.deepEqual(accountRelayOrigins('https://cocode.one'), ['https://relay.cocode.one', 'https://cocode.one']);
  assert.deepEqual(accountRelayOrigins('https://custom.example.org'), ['https://custom.example.org']);
  const relayOrigin = 'https://relay.cocode.one';
  let ready = false;
  const requests = [];
  const relay = new MobileRelay({ fetcher: async (url, init) => {
    requests.push([new URL(url).pathname, init.headers?.Authorization]);
    if (url.endsWith('/ready')) {
      return ready ? new Response(null, { status: 204, headers: { 'X-CoCode-Relay': 'v1' } }) : new Response('site');
    }
    return Response.json({ devices: [] });
  } });
  const request = () => relay.request(relayOrigin, '/v1/relay/devices', { method: 'GET', token: 'test' });
  await assert.rejects(request(), /无法连接中继入口/);
  assert.deepEqual(requests, [['/v1/relay/ready', undefined]]);
  ready = true;
  assert.deepEqual(await request(), { devices: [] });
  assert.deepEqual(requests.slice(1), [['/v1/relay/ready', undefined], ['/v1/relay/devices', 'Bearer test']]);
});

test('legacy official account server migrates to api.cocode.one without touching custom servers', () => {
  const { updateSettings } = require('../src/main/settings.cjs');
  const { AuthService } = require('../src/main/auth.cjs');
  const { AccountManager } = require('../src/main/account/manager.cjs');
  const accountFile = path.join(home, 'account.json');

  updateSettings({ account: { serverUrl: 'https://cocode.one' } });
  const auth = new AuthService({ engine: {}, accountManager: new EventEmitter(), gatewayProxy: {} });
  assert.equal(auth.defaultServerUrl(), 'https://api.cocode.one');
  fs.writeFileSync(accountFile, JSON.stringify({ serverUrl: 'https://cocode.one', serverInfo: null, sessionEnc: '' }));
  const migrated = new AccountManager();
  assert.equal(migrated.serverUrl, 'https://api.cocode.one');
  assert.equal(JSON.parse(fs.readFileSync(accountFile, 'utf8')).serverUrl, 'https://api.cocode.one');

  updateSettings({ account: { serverUrl: 'https://custom.example.org' } });
  assert.equal(auth.defaultServerUrl(), 'https://custom.example.org');
  fs.writeFileSync(accountFile, JSON.stringify({ serverUrl: 'https://custom.example.org', serverInfo: null, sessionEnc: '' }));
  assert.equal(new AccountManager().serverUrl, 'https://custom.example.org');
});

function harness(options = {}) {
  const account = { serverUrl: 'https://api.cocode.one', session: { user: { uid: 'fixture' } } };
  const bridge = { config: () => ({ name: 'Desktop' }), _emitStatus() {}, deliveryBoundary: 0 };
  const saved = { scope: 'https://cocode.one:fixture', enabled: true, id: 'dev_0123' };
  const relay = new MobileRelay({
    account, bridge, settings: () => ({ authMode: 'account', mobile: { relay: saved } }),
    origins: () => accountRelayOrigins(account.serverUrl), ...options
  });
  const controller = relay.controller = new AbortController();
  return { relay, account, bridge, saved, controller, run: () => relay.loop(saved, 'fixture', controller.signal) };
}

function heldPoll(signal) {
  return new Promise((resolve) => {
    const done = () => resolve({ commands: [] });
    if (signal.aborted) done();
    else signal.addEventListener('abort', done, { once: true });
  });
}

test('a saved official relay survives API domain migration only for the original account', () => {
  const { relay, account } = harness();
  assert.equal(relay.status().enabled, true);
  account.session.user.uid = 'other';
  assert.equal(relay.status().enabled, false);
  account.session.user.uid = 'fixture';
  account.serverUrl = 'https://custom.example.org';
  assert.equal(relay.status().enabled, false);
});

test('a text burst reaches a phone while command pickup is still pending, without dropping or duplicating text', { timeout: 3000 }, async (t) => {
  const { relay, controller, run } = harness();
  t.after(() => controller.abort());
  let polls = 0;
  let started;
  const uploads = [];
  relay.request = async (origin, path, { body, signal }) => {
    if (path.endsWith('/poll')) {
      polls++;
      started = performance.now();
      for (let i = 1; i <= 401; i++) {
        relay.event({ type: 'turn_delta', source: { stream: 'a', seq: i },
          payload: { threadId: 't', turnId: 'r', itemId: 'text', text: String(i) + ',' } });
      }
      return heldPoll(signal);
    }
    uploads.push({ origin, events: body.events, elapsed: performance.now() - started });
    controller.abort();
    return { ok: true };
  };
  await run();
  assert.equal(polls, 1);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].origin, 'https://relay.cocode.one');
  const { events, elapsed } = uploads[0];
  assert.ok(elapsed < 500);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'turn_delta');
  assert.equal(events[0].payload.text, Array.from({ length: 401 }, (_, i) => (i + 1) + ',').join(''));
  assert.equal(events[0].payload._cocodeSource.seq, 401);
  t.diagnostic('401 fragments to first upload on local relay: ' + Math.round(elapsed) + ' ms');
});

test('merging deltas respects snapshot, item, source, and turn boundaries', () => {
  const { relay, bridge } = harness();
  const send = (seq, itemId = 'i', turnId = 't', stream = 's') => relay.event({
    type: 'turn_reasoning', source: { stream, seq }, payload: { threadId: 'a', itemId, turnId, text: String(seq) }
  });
  send(1); send(2);
  bridge.deliveryBoundary = 2;
  send(3); send(4); send(5, 'other'); send(6, 'other', 'next'); send(7, 'other', 'next', 'restarted');
  assert.deepEqual(relay.eventQueue.map((e) => e.payload.text), ['12', '34', '5', '6', '7']);
});

test('pending approvals and command receipts are independent of a slow catalog read', { timeout: 3000 }, async (t) => {
  const { relay, bridge, controller, run } = harness();
  t.after(() => controller.abort());
  let release;
  let reads = 0;
  relay.run = () => new Promise((resolve) => { release = resolve; });
  bridge.respondApproval = () => ({ approved: true });
  const receipts = [];
  relay.request = async (origin, path, { body, signal }) => {
    if (path.endsWith('/poll')) {
      if (!reads++) return { commands: [{ id: 'slow', type: 'list_models' }, { id: 'now', type: 'approval', payload: { id: 1, decision: 'accept' } }] };
      return heldPoll(signal);
    }
    receipts.push(...body.events.map((e) => e.payload.commandId));
    if (receipts.length === 1) release({ models: [] });
    else controller.abort();
    return { ok: true };
  };
  await run();
  assert.deepEqual(receipts, ['now', 'slow']);
});

test('a failed upload retries the original batch in order, without executing the command again', { timeout: 3000 }, async (t) => {
  let calls = 0;
  const { relay, controller, run } = harness({ run: async () => { calls++; return { accepted: true }; } });
  t.after(() => controller.abort());
  let picked = false;
  const sent = [];
  relay.request = async (origin, path, { body, signal }) => {
    if (path.endsWith('/poll')) {
      if (picked) return heldPoll(signal);
      picked = true;
      return { commands: [{ id: 'submit', type: 'send_message' }] };
    }
    sent.push({ origin, command: body.events[0].payload.commandId });
    if (sent.length === 1) throw new Error('lost response');
    controller.abort();
    return { ok: true };
  };
  await run();
  assert.equal(calls, 1);
  assert.deepEqual(sent, [{ origin: 'https://relay.cocode.one', command: 'submit' },
    { origin: 'https://api.cocode.one', command: 'submit' }]);
});

test('a delayed mobile approval cannot apply to a replacement with the same engine number', async () => {
  const { MobileBridge } = require('../src/main/mobile-bridge.cjs');
  const answers = [];
  const bridge = new MobileBridge({ respondRequest: (...args) => answers.push(args) });
  bridge.remoteStatus = () => ({ enabled: true });
  const relay = new MobileRelay({ bridge });
  const request = (command) => bridge.onServerRequest(7, 'item/commandExecution/requestApproval', { threadId: 't', command });
  const decide = (requestKey) => relay.command({ type: 'approval', id: 'receipt', payload: { id: '7', decision: 'accept', requestKey } });
  request('old task');
  const old = bridge.activityCommand('pending_approvals').approvals[0];
  bridge.markResolved(7, 'desktop');
  request('different task');
  const current = bridge.activityCommand('pending_approvals').approvals[0];
  assert.notEqual(old.requestKey, current.requestKey);
  const stale = await decide(old.requestKey);
  assert.equal(stale.status, 409);
  assert.equal(stale.code, 'approval_replaced');
  assert.equal(answers.length, 0);
  assert.equal((await decide(current.requestKey)).ok, true);
  assert.equal((await decide(current.requestKey)).code, 'already_resolved');
  assert.equal(answers.length, 1);
});

test('closing a phone poll immediately frees a quiet LAN listener', async () => {
  const { MobileBridge } = require('../src/main/mobile-bridge.cjs');
  const bridge = new MobileBridge({});
  const response = new EventEmitter();
  const poll = bridge._waitEvents(0, 25000, bridge.streamId, response);
  assert.equal(bridge.waiters.size, 1);
  response.emit('close');
  assert.equal(await poll, null);
  assert.equal(bridge.waiters.size, 0);
  assert.equal(response.listenerCount('close'), 0);
});

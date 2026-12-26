'use strict';

/* LAN bridge: pairing, auth, commands, long-poll events and approvals. */

const assert = require('assert');
const { MobileBridge } = require('../src/main/mobile-bridge.cjs');
const { approvalResult, approvalView } = require('../src/main/mobile-approvals.cjs');

async function main() {
  // An unwatched stream still builds a reconnect snapshot without checking
  // relay availability on every token. Watching mid-turn must work immediately.
  {
    let checks = 0, enabled = false;
    const events = [], completions = [];
    const local = new MobileBridge({ onMobileEvent: (...args) => completions.push(args) });
    local.remoteStatus = () => { checks++; return { enabled }; };
    local.on('phone-event', (event) => events.push(event));
    const params = { threadId: 'desktop', turnId: 'turn', itemId: 'answer' };
    const append = (delta) => local.onNotification('item/agentMessage/delta', { ...params, delta });
    local.onNotification('turn/started', { threadId: 'desktop', turn: { id: 'turn' } });
    checks = 0;
    append('a'.repeat(19999));
    append('bc');
    append('d');
    assert.strictEqual(checks, 0);
    assert.strictEqual(local.liveTurns.get('desktop').items[0].text, 'a'.repeat(19999) + 'b');
    local.watch('desktop');
    append('offline');
    enabled = true;
    append('online');
    assert.deepStrictEqual(events.map((e) => e.payload.text), ['online']);
    local.onNotification('turn/started', { threadId: 'other', turn: { id: 'other-turn' } });
    local.onNotification('turn/completed', { threadId: 'other', turn: { id: 'other-turn', status: 'completed' } });
    assert.deepStrictEqual(completions, [['tasks', 'other-turn']]);
  }

  // ---- pure result shapes -------------------------------------------------
  assert.deepStrictEqual(
    approvalResult('item/commandExecution/requestApproval', {}, 'accept'),
    { decision: 'accept' }
  );
  assert.deepStrictEqual(
    approvalResult('item/permissions/requestApproval', { permissions: { network: true } }, 'session'),
    { permissions: { network: true }, scope: 'session' }
  );
  assert.deepStrictEqual(
    approvalResult('mcpServer/elicitation/request', {}, 'decline'),
    { action: 'decline', content: null, _meta: null }
  );
  const mcp = 'mcpServer/elicitation/request';
  const form = { mode: 'form', requestedSchema: { type: 'object', properties: { choice: { type: 'string' } } } };
  for (const desktopOnly of [form, { mode: 'url', url: 'https://example.test/' }]) {
    assert.deepStrictEqual(approvalView('test', mcp, desktopOnly).actions.map((action) => action.key), ['decline', 'cancel']);
    assert.throws(() => approvalResult(mcp, desktopOnly, 'accept'), { code: 'not_approvable' });
    assert.deepStrictEqual(approvalResult(mcp, desktopOnly, 'decline'), { action: 'decline', content: null, _meta: null });
  }
  const emptyForm = { mode: 'form', requestedSchema: { type: 'object', properties: {} } };
  assert.deepStrictEqual(approvalResult(mcp, emptyForm, 'accept'), { action: 'accept', content: {}, _meta: null });
  assert.throws(() => approvalResult('item/permissions/requestApproval', {}, 'acceptForSession'), /不支持/);

  // ---- a bridge with an in-memory settings file ---------------------------
  let store = { mobile: { enabled: false, lan: { enabled: true, port: 0 } } };
  const responded = [];
  const commands = [];
  let deliver = true;
  const bridge = new MobileBridge({
    runCommand: async (type, payload) => {
      commands.push({ type, payload });
      if (type === 'list_projects') return { projects: [{ id: 'p1', name: 'demo', path: '/tmp/demo' }] };
      if (type === 'read_thread') return { thread: { id: payload.threadId, name: 'T' }, turns: [] };
      if (type === 'send_message') return { threadId: payload.threadId || 't_new', turnId: 'u1', created: !payload.threadId };
      return {};
    },
    respondRequest: (id, result) => {
      if (!deliver) return false;
      responded.push({ id, result });
      return true;
    },
    appVersion: '9.9.9',
    getSettings: () => JSON.parse(JSON.stringify(store)),
    setSettings: (patch) => { store = { ...store, ...patch }; }
  });

  await bridge.start();
  assert.ok(bridge.port > 0, 'bridge listened on a port');
  const base = `http://127.0.0.1:${bridge.port}`;

  // Unpaired requests are rejected.
  let res = await fetch(`${base}/v1/status`);
  assert.strictEqual(res.status, 401);

  const pair = bridge.pairing();
  assert.ok(pair.qr.startsWith('cocode://pair?d='), 'QR payload uses the app scheme');
  assert.ok(pair.code.length === 6, 'six digit code');

  const signInKey = 'd'.repeat(64);
  bridge.loginPairKeys.set(signInKey, Date.now() + 60000);
  const redeem = () => fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: signInKey, name: 'QR phone' })
  });
  assert.strictEqual((await redeem()).status, 200, 'verified sign-in can pair once');
  assert.strictEqual((await redeem()).status, 403, 'verified sign-in key cannot be replayed');

  res = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '000000', name: 'iPhone' })
  });
  assert.strictEqual(res.status, 403, 'wrong code is refused');

  res = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pair.code, name: 'iPhone 17', platform: 'ios' })
  });
  assert.strictEqual(res.status, 200);
  const paired = await res.json();
  assert.ok(paired.token && paired.device.name === 'iPhone 17');
  const auth = { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' };

  // The device QR is long-lived, so the same code may pair another phone.
  res = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pair.code, name: 'iPad' })
  });
  assert.strictEqual(res.status, 200, 'the unique device code stays valid');

  res = await fetch(`${base}/v1/status`, { headers: auth });
  assert.strictEqual(res.status, 200);
  const status = await res.json();
  assert.strictEqual(status.version, '9.9.9');
  assert.strictEqual(status.pairing, undefined, 'a phone never receives the long-lived pairing key');
  assert.strictEqual(status.devices, undefined, 'a phone never sees other phones or their addresses');

  // Commands go through the shared runner.
  res = await fetch(`${base}/v1/command`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'list_projects', payload: {} })
  });
  const list = await res.json();
  assert.strictEqual(list.data.projects[0].name, 'demo');

  // Opening a thread makes it eligible for streaming events.
  await fetch(`${base}/v1/command`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'read_thread', payload: { threadId: 't1' } })
  });

  // Long poll returns as soon as an event arrives.
  const pollPromise = fetch(`${base}/v1/events?after=0&wait=10`, { headers: auth }).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 120));
  bridge.onNotification('turn/started', { threadId: 't1', turn: { id: 'u1' } });
  const batch = await pollPromise;
  assert.ok(batch.events.some((e) => e.type === 'turn_started'), 'turn_started delivered');
  const cursor = batch.cursor;

  // Unwatched conversations get a thin activity indicator, not a transcript.
  bridge.onNotification('turn/started', { threadId: 'other', turn: { id: 'u9' } });
  bridge.onNotification('item/agentMessage/delta', { threadId: 'other', turnId: 'u9', itemId: 'private', delta: 'not watched' });
  const activity = await fetch(`${base}/v1/events?after=${cursor}&wait=1`, { headers: auth }).then((r) => r.json());
  assert.deepStrictEqual(activity.events.map((event) => event.type), ['task_activity']);
  const stale = await fetch(`${base}/v1/events?after=${cursor + 1000}&wait=1`, { headers: auth }).then((r) => r.json());
  assert.strictEqual(stale.reset, true, 'legacy phones recover when their cursor is ahead');
  assert.strictEqual(stale.cursor, activity.cursor);

  // A delta read by one long poll must not swallow the next delta: the phone
  // asks for events after that seq, so appending to the old event would lose it.
  bridge.onNotification('item/agentMessage/delta', { threadId: 't1', turnId: 'u2', itemId: 'a9', delta: '第一段' });
  const firstDelta = await fetch(`${base}/v1/events?after=${activity.cursor}&wait=2`, { headers: auth }).then((r) => r.json());
  const firstEvent = firstDelta.events.find((e) => e.type === 'turn_delta');
  assert.ok(firstEvent && firstEvent.payload.text.includes('第一段'));
  bridge.onNotification('item/agentMessage/delta', { threadId: 't1', turnId: 'u2', itemId: 'a9', delta: '第二段' });
  const secondDelta = await fetch(`${base}/v1/events?after=${firstDelta.cursor}&wait=2`, { headers: auth }).then((r) => r.json());
  const secondEvent = secondDelta.events.find((e) => e.type === 'turn_delta');
  assert.ok(secondEvent, 'the next delta arrives after the first poll');
  assert.equal(secondEvent.payload.text, '第二段');
  let cursor2 = secondDelta.cursor;

  // Unread reasoning and command output merge like message deltas, so a token
  // stream occupies one buffered event instead of hundreds.
  bridge.onNotification('item/reasoning/textDelta', { threadId: 't1', turnId: 'u2', itemId: 'r9', delta: '先看' });
  bridge.onNotification('item/reasoning/textDelta', { threadId: 't1', turnId: 'u2', itemId: 'r9', delta: '目录' });
  bridge.onNotification('item/commandExecution/outputDelta', { threadId: 't1', turnId: 'u2', itemId: 'c9', delta: 'ok ' });
  bridge.onNotification('item/commandExecution/outputDelta', { threadId: 't1', turnId: 'u2', itemId: 'c9', delta: 'done' });
  const merged = await fetch(`${base}/v1/events?after=${cursor2}&wait=2`, { headers: auth }).then((r) => r.json());
  assert.deepStrictEqual(merged.events.map((e) => [e.type, e.payload.text]),
    [['turn_reasoning', '先看目录'], ['tool_output', 'ok done']]);
  cursor2 = merged.cursor;

  // Approval: pushed to the phone, answered once, second answer refused.
  assert.strictEqual(bridge.onServerRequest('req1', 'item/commandExecution/requestApproval', {
    threadId: 't1', command: 'npm test', cwd: '/tmp/demo'
  }), true);
  const approvalPoll = await fetch(`${base}/v1/events?after=${cursor2}&wait=3`, { headers: auth }).then((r) => r.json());
  const approval = approvalPoll.events.find((e) => e.type === 'approval_request');
  assert.ok(approval, 'approval_request delivered');
  assert.strictEqual(approval.payload.kind, 'command');
  assert.strictEqual(approval.payload.command, 'npm test');

  res = await fetch(`${base}/v1/command`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'approval', payload: { id: 'req1', decision: 'acceptForSession' } })
  });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(responded, [{ id: 'req1', result: { decision: 'acceptForSession' } }]);
  assert.strictEqual(bridge.isResolved('req1'), true);

  res = await fetch(`${base}/v1/command`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'approval', payload: { id: 'req1', decision: 'accept' } })
  });
  assert.strictEqual(res.status, 409, 'a request is only answered once');

  // Desktop answering first wins; the phone's late answer is refused.
  bridge.onServerRequest('req2', 'item/fileChange/requestApproval', { threadId: 't1', grantRoot: '/tmp/demo' });
  bridge.markResolved('req2', 'desktop');
  res = await fetch(`${base}/v1/command`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'approval', payload: { id: 'req2', decision: 'accept' } })
  });
  assert.strictEqual(res.status, 409);

  // codex sends numeric JSON-RPC ids; the phone answers with a string and the
  // engine must get the original number back.
  bridge.onServerRequest(7, 'item/commandExecution/requestApproval', { threadId: 't1', command: 'ls' });
  res = await fetch(`${base}/v1/pending-approvals`, { headers: auth });
  const pendingList = await res.json();
  assert.deepStrictEqual(pendingList.approvals.map((a) => a.id), ['7'], 'pending approvals are listed with string ids');
  res = await fetch(`${base}/v1/command`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'approval', payload: { id: '7', decision: 'accept' } })
  });
  assert.strictEqual(res.status, 200, 'a numeric codex id is answerable from the phone');
  assert.deepStrictEqual(responded.at(-1), { id: 7, result: { decision: 'accept' } });
  assert.strictEqual(bridge.isResolved(7), true);

  // The engine withdrew the request (turn interrupted): the card goes away.
  bridge.onServerRequest(8, 'item/fileChange/requestApproval', { threadId: 't1' });
  bridge.onNotification('serverRequest/resolved', { threadId: 't1', requestId: '8' });
  res = await fetch(`${base}/v1/pending-approvals`, { headers: auth });
  assert.deepStrictEqual((await res.json()).approvals, [], 'withdrawn requests leave the phone list');

  // Answering a request the engine already forgot is reported, not painted as success.
  deliver = false;
  bridge.onServerRequest('req3', 'item/commandExecution/requestApproval', { threadId: 't1', command: 'ls' });
  res = await fetch(`${base}/v1/command`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'approval', payload: { id: 'req3', decision: 'accept' } })
  });
  assert.strictEqual(res.status, 410);
  deliver = true;

  // Resetting the QR also retires the old six-character code.
  const oldCode = pair.code;
  await bridge.resetPairKey();
  res = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: oldCode, name: 'Old QR' })
  });
  assert.strictEqual(res.status, 403, 'the old code stops working after a reset');
  await bridge.unpair();
  res = await fetch(`${base}/v1/status`, { headers: auth });
  assert.strictEqual(res.status, 401);

  bridge.stop();
  console.log('mobile-bridge: ok, commands=' + commands.length);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

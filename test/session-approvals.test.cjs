'use strict';

const assert = require('node:assert/strict');
const { SessionApprovals } = require('../src/main/session-approvals.cjs');
const { ApprovalHub } = require('../src/main/mobile-approvals.cjs');

const command = 'item/commandExecution/requestApproval';
const file = 'item/fileChange/requestApproval';
const permissions = 'item/permissions/requestApproval';
const policy = new SessionApprovals();
const phoneEvents = [];
const engineAnswers = [];
const approve = { decision: 'acceptForSession' };
const hub = new ApprovalHub({
  respondRequest: (id, decision) => respond(id, decision),
  notify: (type, payload) => phoneEvents.push({ type, payload })
});

function respond(id, decision, delivered = true) {
  const request = policy.take(id);
  engineAnswers.push({ id, decision, delivered });
  policy.remember(request, decision, delivered);
  if (delivered) hub.markResolved(id, 'desktop');
  return delivered;
}

function request(id, method, threadId) {
  const params = { threadId };
  if (policy.register(id, method, params)) respond(id, approve);
  else hub.onServerRequest(id, method, params);
}

request('first', command, 'a');
assert.equal(hub.list().length, 1);
respond('first', approve);
phoneEvents.length = 0;
request('silent', command, 'a');
assert.deepEqual(engineAnswers.at(-1), { id: 'silent', decision: approve, delivered: true });
assert.deepEqual(hub.list(), []);
assert.deepEqual(phoneEvents, [], 'automatically accepted requests never enter the phone queue');

request('different-method', file, 'a');
request('different-thread', command, 'b');
request('permission', permissions, 'a');
assert.deepEqual(hub.list().map(x => x.id), ['different-method', 'different-thread', 'permission']);
respond('different-thread', approve, false);
request('still-needs-approval', command, 'b');
assert.ok(hub.list().some(x => x.id === 'still-needs-approval'));
hub.respond('different-method', 'acceptForSession', 'phone');
request('phone-granted', file, 'a');
assert.ok(!hub.list().some(x => x.id === 'phone-granted'));
policy.notification('thread/deleted', { threadId: 'a' });
request('deleted-grant', command, 'a');
assert.ok(hub.list().some(x => x.id === 'deleted-grant'));
console.log('session-approvals: silent before mobile publication; method, thread and delivery isolated');

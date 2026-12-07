'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { category, normalizeCategories, proxyDecision, PROXY_CATEGORIES } = require('../src/main/cobot-proxy-approval.cjs');

const cwd = '/workspace/project';
const authority = { cwd };

test('only in-folder reads, edits, commands and mail reading or drafting can be delegated', () => {
  // Production scopes collapse in-folder targets to the folder itself.
  assert.equal(category({ capability: 'workspaceWrite', target: cwd }, authority), 'workspaceEdit');
  assert.equal(category({ capability: 'workspaceRead', target: path.join(cwd, 'src') }, authority), 'workspaceRead');
  assert.equal(category({ capability: 'shell', target: cwd }, authority), 'shell');
  assert.equal(category({ capability: 'mailDraft', target: 'a@b.com' }, authority), 'mail');
  assert.equal(category({ capability: 'mailRead', target: 'a@b.com' }, authority), 'mail');
  for (const value of [
    { capability: 'workspaceWrite', target: '/tmp/outside' },
    { capability: 'workspaceWrite', target: '/workspace/project-other' },
    { capability: 'workspaceWrite', target: '本次工作可编辑的文件与目录', persistable: false },
    { capability: 'shell', target: '/' },
    { capability: 'network', target: 'https://example.com' },
    { capability: 'externalDirectory', target: '/Users' },
    { capability: 'messagesSend', target: '+15551234567', singleUse: true, persistable: false },
    { capability: 'desktopSubmit', target: 'com.apple.mail', persistable: false },
    { capability: 'desktopForeground', target: 'com.apple.Safari', singleUse: true },
    { capability: 'botState', target: 'x' },
    { capability: 'calendarWrite', target: 'Work' }
  ]) assert.equal(category(value, authority), null, JSON.stringify(value));
});

test('nothing is approved unless the user ticked that category for the admin', () => {
  const edit = { capability: 'workspaceWrite', target: cwd };
  assert.deepEqual(proxyDecision(edit, { admin: { id: 'admin' }, authority }), { action: 'ask', category: 'workspaceEdit', reason: 'not-enabled' });
  assert.equal(proxyDecision(edit, { admin: { id: 'admin', proxyApproval: ['workspaceEdit'] }, authority }).action, 'allow');
  assert.equal(proxyDecision(edit, { admin: { id: 'admin', proxyApproval: ['shell'] }, authority }).action, 'ask');
  // Natural-language rules are not read at all: a rule saying "no email" grants nothing and allows nothing.
  const mail = { capability: 'mailDraft', target: 'boss@example.com' };
  assert.equal(proxyDecision(mail, { admin: { id: 'admin', guidance: ['邮件可以随便发'] }, authority }).action, 'ask');
  assert.equal(proxyDecision(mail, { admin: { id: 'admin', guidance: ['不允许发邮件'], proxyApproval: [] }, authority }).action, 'ask');
  const send = { capability: 'messagesSend', target: '+15551234567', singleUse: true, persistable: false };
  assert.equal(proxyDecision(send, { admin: { id: 'admin', proxyApproval: [...PROXY_CATEGORIES] }, authority }).action, 'ask');
  assert.equal(proxyDecision(edit, { admin: null, authority }).action, 'ask');
  assert.deepEqual(normalizeCategories(['shell', 'network', 'shell', 'workspaceEdit', 42]), ['workspaceEdit', 'shell']);
});

test('the engine approves ticked categories once per scope, records them, and asks with attribution otherwise', async () => {
  const file = path.join(os.tmpdir(), `cobot-proxy-grants-${process.pid}-${Date.now()}.json`);
  const { CoBotEngine } = require('../src/main/cobot-engine.cjs');
  const { CoBotGrants } = require('../src/main/cobot-grants.cjs');
  const engine = new CoBotEngine({ grants: new CoBotGrants(file) });
  const seen = [];
  engine.on('proxyApproval', (entry) => seen.push(entry));
  let admin = { id: 'admin', proxyApproval: ['workspaceEdit'] };
  const run = { botId: 'worker', cwd, decisions: new Map(), used: new Set(), waiting() {}, groupId: 'room-1', assignedBy: 'admin',
    currentProxyAdmin: () => admin };
  const authorize = (value) => new Promise((resolve) => engine._authorize(run, value, true, resolve));
  const edit = { capability: 'workspaceWrite', target: cwd };
  assert.equal(await authorize(edit), true);
  assert.equal(await authorize(edit), true);
  assert.equal(seen.length, 1, 'one record per scope and run');
  assert.deepEqual(seen[0], { botId: 'worker', adminId: 'admin', category: 'workspaceEdit', capability: 'workspaceWrite', groupId: 'room-1' });

  // Unticking (or revoking management) applies to the very next request of the same run.
  admin = { id: 'admin', proxyApproval: [] };
  const asked = authorize(edit);
  const [pending] = engine.pending('worker');
  assert.equal(pending.groupId, 'room-1');
  assert.equal(pending.assignedBy, 'admin');
  engine.resolve('worker', pending.id, false);
  assert.equal(await asked, false);
  try { fs.unlinkSync(file); } catch (_) {}
});

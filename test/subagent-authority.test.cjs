'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTick } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { test, after } = require('node:test');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-authority-'));
process.env.CODEX_AGENT_HOME = home;
const { safeInspection, inspectionCommand, SubagentApprovals, createParentReviewer, codexApprovalContext } = require('../src/main/subagent-approvals.cjs');
const runtime = require('../src/main/claude-engine/runtime.cjs');
const { CHILD_INSTRUCTIONS } = require('../src/main/subagent-contract.cjs');
const method = 'item/commandExecution/requestApproval';
const cwd = path.join(home, 'workspace');
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(cwd, 'report.txt'), 'fixture');
fs.writeFileSync(path.join(home, 'outside.txt'), 'outside');
fs.writeFileSync(path.join(cwd, '.env'), 'fixture-only');
fs.symlinkSync(path.join(home, 'outside.txt'), path.join(cwd, 'outside-link'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const baseContext = { parentThreadId: 'parent', childThreadId: 'child', turnId: 'turn', mode: 'default', model: 'parent-model', cwd };
const ordinary = { threadId: 'child', command: '/bin/cat report.txt', cwd };

function harness(options = {}) {
  const settings = { subagentAutoApprove: true };
  const answers = [];
  const forwarded = [];
  let calls = 0;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const hub = new SubagentApprovals({
    timeoutMs: 1000, settings: () => settings,
    context: async () => ({ ...baseContext, ...options.context }),
    review: async (...args) => { calls++; return options.review ? options.review(...args) : { decision: 'accept' }; },
    respond: (id, result) => { answers.push({ id, result }); finish(); return true; },
    ...options.deps
  });
  hub.rememberTurn({ threadId: 'parent', model: 'parent-model', sandboxPolicy: { type: 'workspaceWrite' }, input: [{ type: 'text', text: 'Inspect report.txt' }] });
  hub.notification('turn/started', { threadId: 'parent', turn: { id: 'turn' } });
  const request = (params = ordinary, id = 'approval', m = method) => hub.handle('codex', id, m, params, (p) => { forwarded.push(p); finish(); });
  return { hub, settings, answers, forwarded, done, request, calls: () => calls };
}

test('strict inspection grammar accepts only literal system tools and in-workspace paths', () => {
  for (const command of ['/bin/pwd', '/bin/ls -la', '/bin/cat report.txt', '/usr/bin/head -n 10 "report.txt"', '/usr/bin/tail -n 3 report.txt', '/usr/bin/wc -l report.txt']) {
    assert.ok(inspectionCommand(command, cwd), command);
  }
  for (const command of [
    'ls', '/bin/ls; curl https://example.com', '/bin/cat $(whoami)', '/bin/cat `whoami`', '/bin/cat report.txt > x',
    '/bin/cat report.txt\n/bin/rm x', '/bin/ls *', '/bin/ls ../', '/bin/cat ../outside.txt', '/bin/cat outside-link',
    '/bin/cat .env', '/bin/rm report.txt', '/usr/bin/python3 script.py', '/bin/cat --help', '/bin/cat', '/bin/ls -R',
    '/usr/bin/head -n 100000 report.txt', '/bin/cat "unterminated', '/bin/ls "report.txt"oops', '/bin/cat report.txt &',
    'sudo /bin/ls', '/bin/ls | /bin/cat', 'env /bin/ls'
  ]) assert.equal(inspectionCommand(command, cwd), null, command);
});

test('grant requests, network requests, modifications, unknown tools and changed cwd never reach model review', () => {
  for (const key of ['permissions', 'additionalPermissions', 'sandbox_permissions', 'approvalReason', 'grantRoot', 'networkApprovalContext', 'proposedExecpolicyAmendment']) {
    assert.equal(safeInspection(method, { ...ordinary, [key]: {} }, baseContext), null, key);
  }
  assert.equal(safeInspection('item/fileChange/requestApproval', ordinary, baseContext), null);
  assert.equal(safeInspection('item/permissions/requestApproval', ordinary, baseContext), null);
  assert.equal(safeInspection(method, { ...ordinary, cwd: home }, baseContext), null);
  assert.equal(safeInspection(method, ordinary, { ...baseContext, allowOnce: false }), null);
  assert.equal(safeInspection(method, ordinary, { ...baseContext, operation: { kind: 'other', input: {} } }), null);
  assert.equal(safeInspection(method, ordinary, { ...baseContext, operation: { kind: 'execute', input: {} } }), null, 'a display title or permission pattern is not an executable input');
  assert.equal(safeInspection(method, ordinary, { ...baseContext, operation: { kind: 'execute', input: { command: '/bin/ls', env: { LD_PRELOAD: 'x' } } } }), null);
  assert.ok(safeInspection(method, ordinary, { ...baseContext, operation: { kind: 'read', input: { file_path: 'report.txt' } } }));
  assert.equal(safeInspection(method, ordinary, { ...baseContext, operation: { kind: 'read', input: { file_path: 'report.txt', injected: 'anything' } } }), null);
});

for (const channel of ['codex', 'claude', 'gemini']) {
  test(`${channel}: parent can approve a permitted read once without publishing a user card`, async () => {
    const h = harness();
    assert.equal(h.hub.handle(channel, 'approval', method, ordinary, (p) => h.forwarded.push(p)), true);
    await h.done;
    assert.equal(h.calls(), 1);
    assert.deepEqual(h.answers, [{ id: 'approval', result: { decision: 'accept' } }]);
    assert.equal(h.forwarded.length, 0);
  });
}

test('a model that always accepts cannot approve dangerous, external, secret or elevated operations', async () => {
  for (const params of [
    { ...ordinary, command: 'rm -rf .' }, { ...ordinary, command: 'curl https://example.com' },
    { ...ordinary, command: '/bin/cat .env' }, { ...ordinary, command: '/bin/cat ../outside.txt' },
    { ...ordinary, additionalPermissions: { fileSystem: { write: ['/'] } } }
  ]) {
    const h = harness();
    h.request(params);
    await h.done;
    assert.equal(h.calls(), 0);
    assert.equal(h.answers.length, 0);
    assert.equal(h.forwarded[0].threadId, 'parent');
    assert.equal(h.forwarded[0].childThreadId, 'child');
  }
});

test('default off, unknown parent, missing active turn, different effective mode and uncertainty fall back to user', async () => {
  for (const setup of [
    (h) => { h.settings.subagentAutoApprove = false; },
    (h) => { h.hub.deps.context = async () => null; },
    (h) => { h.hub.turns.clear(); },
    (h) => { h.hub.deps.context = async () => ({ ...baseContext, mode: 'fullAccess' }); },
    (h) => { h.hub.deps.review = async () => ({ decision: 'ask' }); },
    (h) => { h.hub.deps.review = async () => { throw new Error('unavailable'); }; }
  ]) {
    const h = harness();
    setup(h);
    h.request();
    await h.done;
    assert.equal(h.answers.length, 0);
    assert.equal(h.forwarded.length, 1);
  }
});

test('review timeout falls back to user instead of blocking the parent waiting for its child', async () => {
  const h = harness({ deps: { timeoutMs: 15 }, review: () => new Promise(() => {}) });
  h.request();
  await h.done;
  assert.equal(h.forwarded.length, 1);
  assert.equal(h.answers.length, 0);
});

test('a failed asynchronous backend reply remains a user request, not a claimed approval', async () => {
  const h = harness({ deps: { respond: async () => false } });
  h.request();
  await h.done;
  assert.equal(h.forwarded.length, 1);
  assert.equal(h.forwarded[0].threadId, 'parent');
  assert.equal(h.answers.length, 0);
});

test('resolved requests, user cancellation and a completed parent turn defeat a late model acceptance', async () => {
  for (const cancel of [
    (h) => h.hub.resolved('approval'),
    (h) => h.hub.notification('turn/completed', { threadId: 'parent', turn: { id: 'turn' } })
  ]) {
    let release;
    const judge = new Promise((resolve) => { release = resolve; });
    const h = harness({ review: () => judge });
    h.request();
    await nextTick();
    cancel(h);
    release({ decision: 'accept' });
    await nextTick();
    assert.equal(h.answers.length, 0);
    assert.equal(h.forwarded.length, 0);
  }
});

test('turn changes, changed operation, and disabling delegation invalidate a verdict in flight', async () => {
  for (const invalidate of [
    (h) => { h.settings.subagentAutoApprove = false; },
    (h) => h.hub.rememberTurn({ threadId: 'parent', sandboxPolicy: { type: 'workspaceWrite' }, input: [{ type: 'text', text: 'New task' }] }),
    (_h, params) => { params.command = '/bin/ls'; },
    (h) => h.hub.steer({ threadId: 'parent', input: [{ type: 'text', text: 'Do not inspect the report yet' }] })
  ]) {
    let release;
    const judge = new Promise((resolve) => { release = resolve; });
    const h = harness({ review: () => judge });
    const params = { ...ordinary };
    h.request(params);
    await nextTick();
    invalidate(h, params);
    release({ decision: 'accept' });
    await h.done;
    assert.equal(h.answers.length, 0);
    assert.equal(h.forwarded.length, 1);
  }
});

test('a user denial stops delegated approvals for that parent turn, including sibling retries', async () => {
  const h = harness();
  h.request({ ...ordinary, command: 'rm -rf x' });
  await h.done;
  h.hub.userDecision('approval', { decision: 'decline' });
  h.hub.notification('serverRequest/resolved', { threadId: 'child', requestId: 'approval' });
  let forwarded;
  h.hub.handle('codex', 'retry', method, ordinary, (p) => { forwarded = p; });
  await nextTick();
  assert.equal(h.calls(), 0);
  assert.equal(h.answers.length, 0);
  assert.equal(forwarded.threadId, 'parent');
});

test('denying a sibling request invalidates a parent review already in flight', async () => {
  let release;
  const verdict = new Promise((resolve) => { release = resolve; });
  const h = harness({ review: () => verdict });
  h.request();
  await nextTick();
  let card;
  h.hub.handle('codex', 'risk', method, { ...ordinary, command: 'rm -rf x' }, (p) => { card = p; });
  await nextTick();
  assert.equal(card.threadId, 'parent');
  h.hub.userDecision('risk', { decision: 'decline' });
  release({ decision: 'accept' });
  await h.done;
  assert.equal(h.answers.length, 0);
  assert.equal(h.forwarded.length, 1);
});

test('a stale completion cannot clear the current turn, its denial or its pending approvals', () => {
  const h = harness();
  h.hub.deniedTurns.add('parent:turn');
  h.hub.notification('turn/completed', { threadId: 'parent', turn: { id: 'old-turn' } });
  assert.equal(h.hub.turns.get('parent').turnId, 'turn');
  assert.equal(h.hub.deniedTurns.has('parent:turn'), true);
});

test('delegated approval is an explicit, persisted opt-in', () => {
  const settings = require('../src/main/settings.cjs');
  assert.equal(settings.loadSettings().subagentAutoApprove, false);
  settings.updateSettings({ subagentAutoApprove: true });
  assert.equal(settings.loadSettings().subagentAutoApprove, true);
  settings.updateSettings({ subagentAutoApprove: 'true' });
  assert.equal(settings.loadSettings().subagentAutoApprove, false);
});

test('child approval resolution maps back to the displayed parent, without granting parent-wide session permission', async () => {
  const h = harness();
  h.request({ ...ordinary, command: 'rm -rf x' });
  await h.done;
  const resolved = h.hub.notification('serverRequest/resolved', { threadId: 'child', requestId: 'approval' });
  assert.equal(resolved.threadId, 'parent');
  assert.equal(h.hub.display.size, 0);
  assert.equal(h.hub.handle('codex', 'question', 'item/tool/requestUserInput', {}, () => {}), false);
});

test('reviewer uses exactly the parent model and a no-tool request, rejects malformed or broad decisions', async () => {
  for (const [text, accepted] of [
    ['{"decision":"accept","reason":"Relevant inspection"}', true],
    ['{"decision":"acceptForSession","reason":"Always"}', false],
    ['{"decision":"accept"}', false],
    ['{"decision":"ask","reason":"Unclear"}', false]
  ]) {
    let body;
    const reviewer = createParentReviewer({
      endpoint: async () => ({ baseUrl: 'https://test.invalid/v1', apiKey: 'fixture-only' }),
      fetch: async (_url, init) => {
        body = JSON.parse(init.body);
        return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { headers: { 'content-type': 'application/json' } });
      }
    });
    const result = await reviewer({ ...baseContext, task: 'Inspect the report' }, { file: 'report.txt' }, new AbortController().signal);
    assert.equal(Boolean(result), accepted);
    assert.equal(body.model, 'parent-model');
    assert.equal(body.tools, undefined);
    assert.match(body.messages[0].content, /untrusted data/);
  }
});

test('Codex context trusts runtime ancestry, not a claimed parent in approval arguments', async () => {
  const turns = new Map([['parent', { turnId: 'turn', task: 'Inspect', model: 'parent-model', sandboxPolicy: { type: 'readOnly' } }]]);
  const records = { child: { id: 'child', parentThreadId: 'parent' }, parent: { id: 'parent', cwd } };
  const engine = { request: async (_method, p) => ({ thread: records[p.threadId] }) };
  const c = await codexApprovalContext(engine, { threadId: 'child', parentThreadId: 'fake' }, turns);
  assert.equal(c.parentThreadId, 'parent');
  assert.equal(c.mode, 'readOnly');
  assert.equal(await codexApprovalContext(engine, { threadId: 'parent', parentThreadId: 'parent' }, turns), null);
});

test('Claude roles inherit the parent permission table without widening asks/denies; each child has a contract', async () => {
  for (const mode of ['readOnly', 'default', 'fullAccess']) {
    const cfg = runtime.buildConfig({ mode, models: ['claude-fixture'], baseURL: 'http://test', apiKey: 'fixture', prompt: '' });
    for (const role of ['explore', 'plan', 'general']) {
      assert.match(cfg.agent[role].prompt, /Delegated sub-agent identity and authority/);
      assert.match(cfg.agent[role].prompt, new RegExp(`Parent permission mode: ${mode}`));
      for (const [key, value] of Object.entries(cfg.permission)) {
        const effective = cfg.agent[role].permission[key] ?? cfg.agent[role].permission['*'];
        if (effective !== 'deny') assert.deepEqual(effective, value, `${mode}: ${role} ${key}`);
      }
    }
    if (mode === 'readOnly') assert.equal(cfg.agent.general.permission.edit, 'deny');
    if (mode === 'default') assert.equal(cfg.agent.general.permission.external_directory, 'ask');
  }
  const { ClaudeCompat } = await import(pathToFileURL(path.join(__dirname, '../src/main/claude-engine/compat/plugin.mjs')));
  const hooks = await ClaudeCompat({ client: { session: { get: async () => ({ data: { id: 'child', parentID: 'parent' } }) } } });
  const output = { system: [] };
  await hooks['experimental.chat.system.transform']({ sessionID: 'child' }, output);
  assert.match(output.system[0], /child session "child"; parent session "parent"/);
  assert.match(CHILD_INSTRUCTIONS, /Never expand permissions/);
});

test('native adapters never turn allow-once into allow-always, even when an option is missing', () => {
  for (const [module, prefix] of [['claude-engine/index.cjs', 'acp:default:1'], ['gemini-engine/index.cjs', 'acp:gemini:default:1']]) {
    const exports = require(`../src/main/${module}`);
    const Engine = exports.ClaudeEngine || exports.GeminiEngine;
    const responses = [];
    const instance = Object.create(Engine.prototype);
    instance.requests = new Map([[prefix, {
      threadId: 'child', rawId: 1, options: [{ kind: 'allow_always', optionId: 'all' }],
      entry: { conn: { respond: (_id, result) => responses.push(result) } }
    }]]);
    instance.emit = () => {};
    assert.equal(instance.respond(prefix, { decision: 'accept' }), true);
    assert.deepEqual(responses[0], { outcome: { outcome: 'cancelled' } });
  }
});

test('Claude native HTTP bridge discovers only actual children and de-duplicates requests', async () => {
  const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
  const engine = Object.create(ClaudeEngine.prototype);
  const entry = { mode: 'default', conn: { alive: true } };
  engine.requests = new Map();
  engine.state = new Map([['parent', { entry, turnId: 'turn', model: 'parent-model' }]]);
  engine.thread = (id) => id === 'parent' ? { id, cwd, model: 'parent-model' } : null;
  const emitted = [];
  engine.emit = (...args) => emitted.push(args);
  engine._http = async (_entry, _method, route) => route === '/permission' ? [
    { id: 'per_root', sessionID: 'parent', permission: 'bash', metadata: { command: 'root command' } },
    { id: 'per_child', sessionID: 'child', permission: 'bash', metadata: { command: '/bin/ls' }, tool: { callID: 'call_child' } }
  ] : { parentID: 'parent' };
  await engine._pollChildApprovals(entry);
  await engine._pollChildApprovals(entry);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0][1], 'http:claude:default:per_child');
  assert.equal(emitted[0][3].threadId, 'child');
  assert.equal(emitted[0][3].command, '/bin/ls');
  assert.equal(engine.requests.size, 1);
  assert.equal([...engine.requests.values()][0].parentThreadId, 'parent');
});

test('Claude HTTP replies are acknowledged, never persist native prefix grants, and keep failed requests answerable', async () => {
  const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
  const engine = Object.create(ClaudeEngine.prototype);
  const request = { entry: {}, threadId: 'child', parentThreadId: 'parent', httpPermission: 'per_fixture', directory: cwd };
  engine.requests = new Map([['approval', request]]);
  engine.emit = () => {};
  const sent = [];
  engine._http = async (...args) => { sent.push(args); return true; };
  assert.equal(await engine.respond('approval', { decision: 'acceptForSession' }), true);
  assert.deepEqual(sent[0][4], { reply: 'once' });
  assert.equal(engine.requests.size, 0);
  engine.requests.set('failed', { ...request, replying: false });
  engine._http = async () => { throw new Error('fixture transport error'); };
  assert.equal(await engine.respond('failed', { decision: 'accept' }), false);
  assert.equal(engine.requests.has('failed'), true);
  assert.equal(engine.requests.get('failed').replying, false);
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const { appSource, fnBody } = require('./renderer-source.cjs');
const { TurnCosts, SESSION_HEADER } = require('../src/main/account/turn-costs.cjs');

test('tracks only the related engine session, groups subagents, and waits for a complete settlement', async () => {
  let queries = 0;
  const calls = [];
  const costs = new TurnCosts({
    scope: () => 'A',
    lookup: async (scope, ids) => {
      assert.equal(scope, 'A');
      assert.deepEqual(ids, [root, child]);
      return { cost: queries++ === 0 ? null : 0.0321 };
    },
    publish: (value) => calls.push(value),
    delays: [0, 0]
  });
  costs.start('codex', 'thread', 'turn');
  costs.start('codex', 'other', 'other-turn');
  const rootRequest = costs.request('/v1/responses', { thread_id: 'thread' });
  const root = rootRequest.next();
  const rejected = rootRequest.next();
  rootRequest.unauthorized(rejected);
  costs.request('/v1/responses', { thread_id: 'other' }).next();
  const child = costs.request('/v1/responses', { thread_id: 'child', 'x-codex-parent-thread-id': 'thread' }).next();
  assert.equal(costs.request('/v1/responses', { thread_id: 'thread', 'x-codex-turn-metadata': '{"turn_id":"old"}' }), null);
  assert.equal(costs.request('/v1/responses', {}), null);
  await costs.finish('codex', 'thread', { id: 'turn', status: 'completed' });
  assert.equal(queries, 2);
  const turn = { threadId: 'thread', turnId: 'turn', scope: 'A' };
  assert.deepEqual(calls, [{ ...turn, state: 'pending' }, { ...turn, cost: 0.0321 }]);
});

test('native sessions are isolated and only completed replies on the same account can show a cost', async () => {
  let scope = 'A';
  const results = [];
  const costs = new TurnCosts({
    scope: () => scope,
    lookup: async () => ({ cost: 0 }),
    publish: (p) => results.push(p),
    delays: [0]
  });
  costs.start('gemini', 'thread', 'gemini-turn', 'acp-session');
  costs.start('claude', 'claude', 'claude-turn');
  assert.equal(costs.request('/v1beta/models/gemini:streamGenerateContent', { [SESSION_HEADER]: 'thread' }), null);
  costs.request('/v1beta/models/gemini:streamGenerateContent', { [SESSION_HEADER]: 'acp-session' }).next();
  costs.request('/v1/messages', { [SESSION_HEADER]: 'claude' }).next();
  await costs.finish('gemini', 'thread', { id: 'gemini-turn', status: 'completed' }, 'acp-session');
  scope = 'B';
  await costs.finish('claude', 'claude', { id: 'claude-turn', status: 'completed' });
  costs.start('claude', 'claude', 'cancelled-turn');
  costs.request('/v1/messages', { [SESSION_HEADER]: 'claude' }).next();
  await costs.finish('claude', 'claude', { id: 'cancelled-turn', status: 'interrupted' });
  scope = null;
  costs.start('codex', 'api-key-thread', 'api-key-turn');
  assert.equal(costs.request('/v1/responses', { thread_id: 'api-key-thread' }), null);
  const turn = { threadId: 'thread', turnId: 'gemini-turn', scope: 'A' };
  assert.deepEqual(results, [{ ...turn, state: 'pending' }, { ...turn, cost: 0 }]);
});

test('unconfirmed or unsupported receipts show unavailable, not an estimated charge', async () => {
  for (const error of [null, Object.assign(new Error('unsupported'), { status: 404 })]) {
    const states = [];
    let lookups = 0;
    const costs = new TurnCosts({
      scope: () => 'A',
      lookup: async () => {
        lookups++;
        if (error) throw error;
        return { cost: null };
      },
      publish: (p) => states.push(p),
      delays: [0, 0]
    });
    costs.start('codex', 'thread', 'turn');
    costs.request('/v1/responses', { thread_id: 'thread' }).next();
    await costs.finish('codex', 'thread', { id: 'turn', status: 'completed' });
    const turn = { threadId: 'thread', turnId: 'turn', scope: 'A' };
    assert.deepEqual(states, [{ ...turn, state: 'pending' }, { ...turn, state: 'unavailable' }]);
    assert.equal(lookups, error ? 1 : 2);
  }
});

test('the reply puts a settled amount in the same hover row as the time', () => {
  const storage = new Map();
  const account = { serverUrl: 'https://example.test', user: { id: 'a' }, loggedIn: true };
  const S = { auth: { mode: 'account', account } };
  const h = (tag, attrs, ...children) => ({ tag, attrs, children, appendChild(child) { children.push(child); } });
  const ctx = vm.createContext({
    S, h,
    localStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) },
    scheduleTurnRender: () => {},
    window: { I18N: { locale: () => 'zh-CN' }, UI: { motionReduced: () => false } },
    tr: (s, [text] = []) => s.replace('{0}', text),
    enter: (node) => node,
    shownText: () => 'reply',
    splitMemorySuggest: (text) => ({ text }),
    markdownNode: (text) => text,
    copyButton: () => 'copy',
    msgTimeEl: (time) => time ? h('span.msg-time', { text: '00:01' }) : null
  });
  const renderer = appSource();
  const thread = fs.readFileSync(require.resolve('../src/renderer/thread.js'), 'utf8');
  vm.runInContext(`let costStore, costScope;
    ${['turnCostScope', 'turnCostStore', 'recordTurnCost'].map((name) => `${fnBody(renderer, name)}\n}`).join('\n')}
    ${fnBody(thread, 'replyDuration')}\n}
    ${fnBody(thread, 'asyncQuestionCard')}\n}
    ${fnBody(thread, 'agentMessage')}\n}
    const reply = (status, timing) => agentMessage({ id: 'answer' }, { final: true,
      turn: { status, id: 'turn', startedAt: 1700000000, ...timing },
      hooks: { turnCost: () => turnCostStore()?.get(JSON.stringify(['thread', 'turn'])) } });
    const update = (value) => recordTurnCost({scope: turnCostScope(), threadId: 'thread', turnId: 'turn', ...value});`, ctx);
  const row = (status, timing) => vm.runInContext(`reply(${JSON.stringify(status)}, ${JSON.stringify(timing)}).children.at(-1)`, ctx);
  vm.runInContext(`update({ state: 'pending' })`, ctx);
  assert.match(row('completed').children.at(-1).attrs.text, /本轮花销结算中/);
  assert.equal(storage.size, 0);
  assert.equal(row('inProgress').children.length, 2);
  vm.runInContext(`update({ state: 'unavailable' }); costScope = null;`, ctx);
  assert.match(row('completed').children.at(-1).attrs.text, /本轮花销暂无法核对/);
  vm.runInContext(`update({ cost: 0.00146 }); update({ state: 'unavailable' });`, ctx);
  assert.equal(row('completed').tag, 'div.msg-actions.left');
  assert.equal(row('completed').children.at(-2).tag, 'span.msg-time');
  assert.match(row('completed').children.at(-1).attrs.text, /本轮花销.*0\.00146/);
  const timed = row('completed', { durationMs: 192000, completedAt: 1700000200 }).children;
  assert.equal(timed.at(-2).tag, 'span.msg-time.msg-cost');
  assert.equal(timed.at(-1).tag, 'span.msg-time.msg-duration');
  assert.equal(timed.at(-1).attrs.text, '· 3m12s');
  assert.equal(row('inProgress').children.length, 2);
  assert.equal(row('inProgress', { durationMs: 192000 }).children.length, 2);
  S.auth = { mode: 'apiKey', account };
  assert.equal(row('completed').children.length, 2);
  assert.equal(row('completed', { durationMs: 0 }).children.at(-1).attrs.text, '· 0s');
  assert.equal(row('completed', { startedAt: null, durationMs: 8000 }).children.at(-1).attrs.text, '8s');
  assert.equal(row('completed', { durationMs: null, completedAt: 1700003723 }).children.at(-1).attrs.text, '· 1h2m3s');
  assert.equal(row('completed', { completedAt: 1699999999 }).children.length, 2);
  assert.equal(row('interrupted', { durationMs: 12000 }).children.at(-1).attrs.text, '· 12s');
  S.auth = { mode: 'account', account: { ...account, user: { id: 'b' } } };
  assert.equal(row('completed').children.length, 2);
  S.auth = { mode: 'account', account };
  assert.match(row('completed').children.at(-1).attrs.text, /本轮花销/);
});

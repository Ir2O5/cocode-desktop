'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { AcpConnection } = require('../src/main/claude-engine/acp-connection.cjs');
const { GeminiEngine, mergeMessageChunks } = require('../src/main/gemini-engine/index.cjs');
const { appSource } = require('./renderer-source.cjs');

test('a steered user message separates the reasoning before and after it', async () => {
  const engine = new GeminiEngine({});
  engine.threads = [{ id: 'thread', acpId: 'session' }];
  const st = { turnId: 'turn', items: [], open: new Map(), started: new Set() };
  engine.state.set('thread', st);
  engine.acpThread.set('session', 'thread');
  engine.sessionConn.set('thread', { conn: { alive: true, request: async () => ({ queued: true }) } });
  const thought = (text) => engine._onNotification(null, 'session/update', {
    sessionId: 'session', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }
  });
  thought('Before');
  await engine.request('turn/steer', {
    threadId: 'thread', expectedTurnId: 'turn', clientUserMessageId: 'user',
    input: [{ type: 'text', text: 'Clarification' }]
  });
  thought('After');
  assert.deepEqual(st.items.map((i) => [i.type, i.summary?.[0] || i.content[0].text]), [
    ['reasoning', 'Before'], ['userMessage', 'Clarification'], ['reasoning', 'After']
  ]);
  assert.notEqual(st.items[0].id, st.items[2].id);
});

test('reopening a transcript keeps interrupted and recovered segments separate', () => {
  const [turn] = mergeMessageChunks([{ items: [
    { id: 'old', type: 'reasoning', summary: ['Old'], status: 'interrupted' },
    { id: 'new', type: 'reasoning', summary: ['Recovered'], status: 'completed' }
  ] }]);
  assert.equal(turn.items.length, 2);
});

test('completed tool replays from old sessions do not renew the watchdog or trigger the guard', () => {
  const engine = new GeminiEngine({});
  const st = { turnId: 'turn', items: [], open: new Map(), started: new Set(), lastEvent: 1 };
  engine.state.set('thread', st);
  engine.acpThread.set('session', 'thread');
  engine._pastToolIds = () => new Set(['tool:previous']);
  engine._onNotification(null, 'session/update', { sessionId: 'session', update: {
    sessionUpdate: 'tool_call', toolCallId: 'previous', kind: 'read', status: 'completed'
  } });
  assert.equal(st.lastEvent, 1);
  assert.equal(st.items.length, 0);
  assert.equal(st.budget, undefined);
});

test('large Gemini payload warnings are scoped to the session and shown once per turn', () => {
  const engine = new GeminiEngine({});
  const notices = [];
  engine.on('notice', (event) => notices.push(event));
  engine.acpThread.set('session', 'thread');
  engine.state.set('thread', { turnId: 'turn' });
  for (const session of ['other', 'session', 'session']) engine.notePayloadSize(session, 17 * 1024 * 1024, 32 * 1024 * 1024);
  assert.equal(notices.length, 1);
  assert.deepEqual([notices[0].kind, notices[0].threadId, notices[0].turnId], ['payload', 'thread', 'turn']);
  assert.match(notices[0].message, /17\.0 MiB.*32 MiB/);
});

test('notifications from other or completed turns and duplicate warnings do not pop up', () => {
  const source = appSource();
  const functions = source.slice(source.indexOf('function onEngineNotice('), source.indexOf('function upsertItem('));
  const view = { id: 'current', turns: [{ id: 'done', status: 'completed' }, { id: 'live', status: 'inProgress' }] };
  const S = { activeThreadId: 'current', views: new Map([['current', view]]) };
  const shown = [];
  const { onEngineNotice, ensureTurn } = new Function('S', 'window', 'toast', `${functions}; return { onEngineNotice, ensureTurn };`)(
    S, {}, (message) => shown.push(message));
  const warn = (threadId, turnId) => onEngineNotice({ threadId, turnId, kind: 'exploration', message: 'Reminder' });
  warn('background', 'live');
  warn('current', 'done');
  warn('current', 'live');
  warn('current', 'live');
  assert.deepEqual(shown, ['Reminder']);

  const placeholder = { id: 'pending_local', _placeholder: true };
  view.turns.push(placeholder);
  const laterEvent = ensureTurn(view, 'old-turn');
  assert.notEqual(laterEvent, placeholder);
  assert.equal(view.turns.at(-1), placeholder);
});

test('the fatal heap header survives a stack larger than the stderr tail', async () => {
  const conn = new AcpConnection({
    command: process.execPath, env: {}, cwd: process.cwd(), name: 'Gemini',
    args: ['-e', `process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - ');
      process.stderr.write('JavaScript heap out of memory\\n' + 'x'.repeat(12000));
      process.exitCode = 134;`]
  });
  const [, termination] = await once(conn, 'exit');
  assert.equal(termination.code, 134);
  assert.equal(conn.heapExhausted, true);
  assert.doesNotMatch(conn.stderrTail, /FATAL ERROR/);
});

test('an engine under heap pressure waits for active RPCs before recycling', async () => {
  const engine = new GeminiEngine({ settings: () => ({}) });
  const mode = 'fullAccess';
  const shellPolicyKey = engine._shellPolicy(mode).key;
  const pending = new Map([[1, {}]]);
  let killed = false;
  const existing = {
    conn: { alive: true, pending, kill: () => { killed = true; } },
    busy: 0, shellPolicyKey, recycleWhenIdle: true
  };
  const replacement = { shellPolicyKey };
  engine.conns.set(mode, existing);
  engine.sessionConn.set('thread', existing);
  engine._startConnection = async () => replacement;
  assert.equal(await engine._connection(mode), existing);
  assert.equal(killed, false);
  pending.clear();
  assert.equal(await engine._connection(mode), replacement);
  assert.equal(killed, true);
  assert.equal(engine.sessionConn.has('thread'), false, 'next use reloads the persisted session');
});

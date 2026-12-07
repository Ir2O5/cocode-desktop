'use strict';

/*
 * The reduced `conversationEvents` engine in the plugin stage: the routing
 * deepseek-harness-pets relies on (match → start / update per turn id), plus
 * the service being wired into the stage and the real plugin using it.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { createConversationEvents } = require('../src/plugin-stage/conversation-events.js');

let failed = 0;
let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 3).join('\n       ')}`);
  }
};

// The same shape as src/index.js of deepseek-harness-pets.
function petNode(log) {
  const DURABLE = new Set(['turn/end', 'step/start', 'step/end', 'tool/call', 'tool/result', 'user/message', 'assistant/message']);
  const idOf = (e) => (e && e.data ? e.data.turn ?? e.data.turnId : null) ?? null;
  return {
    match(event) {
      if (event.type === 'turn/start') return { id: String(idOf(event) ?? 'seq'), role: 'start', event };
      if (DURABLE.has(event.type)) {
        const id = idOf(event);
        return id == null ? null : { id: String(id), role: 'update', event };
      }
      return null;
    },
    start(ctx, m) {
      log.push(['start', m.id]);
      return { turns: (ctx.state && ctx.state.turns || 0) + 1 };
    },
    update(ctx, m) {
      log.push(['update', m.id, m.event.type]);
      return { turns: ctx.state.turns, last: m.event.type };
    }
  };
}

test('turn events route to one context by turn id', () => {
  const log = [];
  const engine = createConversationEvents();
  engine.register(petNode(log));
  engine.dispatch({ type: 'turn/start', data: { turn: 'T1' } });
  engine.dispatch({ type: 'tool/call', data: { turn: 'T1', callId: 'c', name: 'bash' } });
  engine.dispatch({ type: 'turn/end', data: { turn: 'T1', reason: { kind: 'completed' } } });
  assert.deepStrictEqual(log.map((x) => x.slice(0, 2)), [['start', 'T1'], ['update', 'T1'], ['update', 'T1']]);
});

test('an update without its start is ignored, never folded into another turn', () => {
  const log = [];
  const engine = createConversationEvents();
  engine.register(petNode(log));
  engine.dispatch({ type: 'turn/start', data: { turn: 'T1' } });
  engine.dispatch({ type: 'tool/call', data: { turn: 'ORPHAN', callId: 'c' } });
  assert.deepStrictEqual(log, [['start', 'T1']]);
});

test('a new turn gets a fresh context', () => {
  const states = [];
  const engine = createConversationEvents();
  engine.register({
    match: (e) => e.type === 'turn/start' ? { id: e.data.turn, role: 'start' } : null,
    start: (ctx) => { states.push(ctx.state); return { n: 1 }; }
  });
  engine.dispatch({ type: 'turn/start', data: { turn: 'A' } });
  engine.dispatch({ type: 'turn/start', data: { turn: 'B' } });
  assert.deepStrictEqual(states, [undefined, undefined]);
});

test('a throwing definition does not block the next one', () => {
  const log = [];
  const engine = createConversationEvents();
  engine.register({
    match: () => { throw new Error('boom'); }
  });
  engine.register(petNode(log));
  engine.dispatch({ type: 'turn/start', data: { turn: 'T1' } });
  assert.deepStrictEqual(log, [['start', 'T1']]);
});

test('the stage exposes conversationEvents/settingsScope and dispatches translated events', () => {
  const stage = fs.readFileSync(path.join(__dirname, '..', 'src/plugin-stage/stage.js'), 'utf8');
  assert.match(stage, /conversationEvents: convEvents/);
  assert.match(stage, /settingsScope: \{/);
  assert.match(stage, /convEvents\.dispatch\(rec\.event\)/);
  const html = fs.readFileSync(path.join(__dirname, '..', 'src/plugin-stage/stage.html'), 'utf8');
  assert.match(html, /conversation-events\.js/);
});

test('deepseek-harness-pets registers through conversationEvents', () => {
  const src = process.env.DSH_PLUGIN_SRC || path.join(require('os').tmpdir(), 'opencode', 'dshplugins');
  const file = path.join(src, 'deepseek-harness-pets', 'lib', 'client.js');
  if (!fs.existsSync(file)) {
    console.log('       (plugin source not present, skipped)');
    return;
  }
  assert.match(fs.readFileSync(file, 'utf8'), /ctx\.conversationEvents\.register\(/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

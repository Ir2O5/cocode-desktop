'use strict';

/*
 * When opencode compacts a long session it prunes old tool outputs and sends a
 * tool_call_update for each of those earlier calls. Those calls belong to
 * finished turns: they must not show up as new rows after the current reply
 * (seen 2026-10-31: seven first-turn commands appended, reversed, under the
 * third turn's answer).
 */

const assert = require('assert');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

const THREAD = 'stale-tools';
const engine = new ClaudeEngine({ settings: () => ({ model: 'claude-test', retry: {} }) });
engine._turns = () => [
  { id: 't0', status: 'completed', items: [{ type: 'userMessage', id: 'u0' }, { type: 'commandExecution', id: 'tool:old_1', command: 'ls -la' }] }
];
const st = { turnId: 't2', items: [], open: new Map(), current: null };
engine.state.set(THREAD, st);
engine._refreshUsageSoon = () => {};

const update = (u) => engine._onNotification(null, 'session/update', { sessionId: THREAD, update: u });

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.stack || err.message}`);
  }
};

test('an update for a call from an earlier turn is ignored', () => {
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'old_1', status: 'completed', title: 'bash', rawInput: { command: 'ls -la' } });
  assert.strictEqual(st.items.length, 0, JSON.stringify(st.items));
});

test('a new call in this turn is still recorded and updated', () => {
  update({ sessionUpdate: 'tool_call', toolCallId: 'new_1', status: 'pending', title: 'bash', kind: 'execute', rawInput: { command: 'pwd' } });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'new_1', status: 'completed', rawOutput: { output: '/x' } });
  assert.strictEqual(st.items.length, 1);
  assert.strictEqual(st.items[0].id, 'tool:new_1');
});

test('an update for an unknown call (no prior tool_call) still creates a row', () => {
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'never_seen', status: 'in_progress', title: 'bash', kind: 'execute', rawInput: { command: 'date' } });
  assert.ok(st.items.some((i) => i.id === 'tool:never_seen'));
});

console.log(`\n${3 - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

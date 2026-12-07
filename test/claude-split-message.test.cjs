'use strict';

/* One assistant message can contain text -> thinking -> text. The two text
   segments must stay as separate items. Reusing the message id made the UI
   replace the first segment, so it flashed for a moment and disappeared. */

const assert = require('assert');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');

function state() {
  return { turnId: 'turn_test', items: [], open: new Map(), current: null };
}

const engine = new ClaudeEngine({ settings: () => ({ model: 'claude-test' }) });
const thread = 'split-test';
const blank = state();
engine.state.set(thread, blank);
for (const sessionUpdate of ['agent_thought_chunk', 'agent_message_chunk']) {
  engine._onNotification({}, 'session/update', { sessionId: thread, update: {
    sessionUpdate, messageId: 'blank', content: { type: 'text', text: '' }
  } });
}
assert.deepStrictEqual(blank.items, [], 'empty ACP notifications are not timeline entries');
engine.state.delete(thread);

// text A -> thinking -> text B, all under the same ACP message id
const st = state();
const a = engine._textItem(thread, st, 'message', 'msg_same');
a.text += 'first segment';
const th = engine._textItem(thread, st, 'thought', 'msg_same');
th.summary[0] += 'thinking in between';
const b = engine._textItem(thread, st, 'message', 'msg_same');
b.text += 'second segment';

const messages = st.items.filter((i) => i.type === 'agentMessage');
assert.strictEqual(messages.length, 2, 'both text segments must be kept');
assert.notStrictEqual(messages[0].id, messages[1].id, 'item ids must be unique');
assert.deepStrictEqual(messages.map((m) => m.text), ['first segment', 'second segment']);

// chunks of one continuous text segment still share one item
const st2 = state();
const c1 = engine._textItem(thread, st2, 'message', 'msg_cont');
c1.text += 'a';
const c2 = engine._textItem(thread, st2, 'message', 'msg_cont');
c2.text += 'b';
assert.strictEqual(c1, c2, 'consecutive chunks of one segment reuse the item');
assert.strictEqual(c2.text, 'ab');

// three segments in one message: every id stays unique
const st3 = state();
for (const word of ['one', 'two', 'three']) {
  const m = engine._textItem(thread, st3, 'message', 'msg_three');
  m.text += word;
  engine._textItem(thread, st3, 'thought', 'msg_three');
}
const three = st3.items.filter((i) => i.type === 'agentMessage');
assert.strictEqual(new Set(three.map((m) => m.id)).size, 3, 'every segment gets a unique id');

// The resumed segment has a suffixed UI id, but ACP keeps the original id for
// every delta. Those deltas must not turn into one paragraph per token.
const st4 = state();
engine._textItem(thread, st4, 'message', 'msg_resumed').text += '\uFFFD';
engine._textItem(thread, st4, 'thought', 'msg_resumed').summary[0] += 'planning';
const pieces = ['本', '喵先', '去', '翻翻可', '可人设现', '在长', '什么样', '喵 (=｀ω´=)'];
const resumed = pieces.map((piece) => {
  const item = engine._textItem(thread, st4, 'message', 'msg_resumed');
  item.text += piece;
  return item;
});
assert.ok(resumed.every((item) => item === resumed[0]), 'all resumed deltas share one item');
assert.strictEqual(resumed[0].text, pieces.join(''));
assert.strictEqual(st4.items.length, 3, 'one opening text, one thought and one resumed text');

// Repeated switches must also coalesce thought deltas and retain real boundaries.
const st5 = state();
for (let n = 0; n < 3; n++) {
  const thought = engine._textItem(thread, st5, 'thought', 'msg_switch');
  thought.summary[0] += 'think ';
  assert.strictEqual(engine._textItem(thread, st5, 'thought', 'msg_switch'), thought);
  const message = engine._textItem(thread, st5, 'message', 'msg_switch');
  message.text += 'reply ';
  assert.strictEqual(engine._textItem(thread, st5, 'message', 'msg_switch'), message);
}
assert.strictEqual(st5.items.length, 6);
assert.strictEqual(new Set(st5.items.map((i) => i.id)).size, 6);
engine._complete(thread, st5, st5.open.get(st5.current));
st5.current = null;
const afterTool = engine._textItem(thread, st5, 'message', 'msg_switch');
afterTool.text += 'after tool';
assert.strictEqual(engine._textItem(thread, st5, 'message', 'msg_switch'), afterTool);
assert.strictEqual(st5.items.length, 7, 'a tool boundary must start a new segment');
st5.textPrefix = 'recovery1:';
assert.notStrictEqual(engine._textItem(thread, st5, 'message', 'msg_switch'), afterTool);

console.log('claude-split-message: ok');

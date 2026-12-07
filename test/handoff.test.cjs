'use strict';

/*
 * Switching a general-engine conversation to a Claude model.
 * Run: node test/handoff.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const H = require('../src/renderer/handoff.js');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
  catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
}

const user = (text) => ({ type: 'userMessage', content: [{ type: 'text', text }] });
const agent = (text) => ({ type: 'agentMessage', text });

process.stdout.write('\nhandoff: when\n');

test('a general-engine conversation moving to Claude is handed off', () => {
  assert.strictEqual(H.needsHandoff({ id: 't1' }, 'claude-sonnet-5-5', true), 'toClaude');
  assert.strictEqual(H.needsHandoff({ id: 't1' }, 'anthropic/claude-opus', undefined), 'toClaude');
});

test('a general-engine conversation picking Gemini stays where it is', () => {
  // The general engine runs Gemini; turning the native setting on only affects
  // new conversations, so the old one is not forked into a new one.
  assert.strictEqual(H.needsHandoff({ id: 't1' }, 'gemini-3.8-flash-tiered', true), false);
  assert.strictEqual(H.needsHandoff({ id: 't1' }, 'gemini-3.8-flash-tiered', false), false);
});

test('a Claude conversation moving to another model is handed off to the general engine', () => {
  // opencode only registers Claude models: "model not found: anthropic/gemini-3.8-flash-tiered".
  assert.strictEqual(H.needsHandoff({ engine: 'claude' }, 'gemini-3.8-flash-tiered', true), 'toGeneral');
  assert.strictEqual(H.needsHandoff({ engine: 'claude' }, 'deepseek-v4', true), 'toGeneral');
  // Even with the Claude engine since switched off, its old conversations cannot run Gemini.
  assert.strictEqual(H.needsHandoff({ engine: 'claude' }, 'gpt-5.5', false), 'toGeneral');
});

test('a Gemini-native conversation only runs Gemini models; Claude goes to its own engine', () => {
  assert.strictEqual(H.needsHandoff({ engine: 'gemini' }, 'gemini-3.8-flash-tiered', true), false);
  assert.strictEqual(H.needsHandoff({ engine: 'gemini' }, 'claude-sonnet-5-5', true), 'toClaude');
  assert.strictEqual(H.needsHandoff({ engine: 'gemini' }, 'deepseek-v4', true), 'toGeneral');
});

test('leaving a native conversation for another vendor stays on the general engine', () => {
  assert.strictEqual(H.forcesGeneral('toGeneral'), true);
  assert.strictEqual(H.forcesGeneral('toClaude'), false);
  const app = require('./renderer-source.cjs').appSource();
  assert.ok(/cocodeEngine: 'general'/.test(app));
  const main = read('src/main.cjs');
  assert.ok(/geminiStart && !forceGeneral && wantsGemini\(params\)/.test(main));
  assert.ok(/delete params\.cocodeEngine/.test(main), 'the flag never reaches an engine');
});

test('the earlier turns are carried as read-only copies', () => {
  const turns = [
    { id: 'a', status: 'completed', items: [user('一'), agent('二')] },
    { id: 'b', status: 'inProgress', items: [{ ...user('三'), _editing: true }] },
    { id: 'p', _placeholder: true, items: [user('x')] }
  ];
  const out = H.inherit(turns);
  assert.deepStrictEqual(out.map((t) => t.id), ['a', 'b']);
  assert.ok(out.every((t) => t._inherited));
  assert.strictEqual(out[1].status, 'interrupted', 'a copied running turn is not shown as running');
  assert.strictEqual(out[1].items[0]._editing, undefined);
  assert.strictEqual(turns[0]._inherited, undefined, 'the original conversation is not touched');
  assert.notStrictEqual(out[0].items, turns[0].items);
  const thread = read('src/renderer/thread.js');
  assert.ok(/!turn\._placeholder && !turn\._inherited && item\.type === 'userMessage'/.test(thread), 'no edit on carried turns');
  assert.ok(/hooks\.branch && !turn\._placeholder && !turn\._inherited/.test(thread), 'no branch from carried turns');
});

test('carrying a turn whose pacer is live does not throw on the circular item', () => {
  // Claude → DeepSeek while a thinking trace was being written out:
  // `_rpace.item` points at the item that owns `_rpace`, and the JSON copy
  // reported "Converting circular structure to JSON" instead of switching.
  const thinking = { type: 'reasoning', id: 'r1', summary: ['思考'], content: [], status: 'inProgress' };
  thinking._rpace = { active: true, shown: 1, item: thinking, tick: () => {}, min: 40 };
  const reply = { type: 'agentMessage', id: 'm1', text: '在写' };
  reply._pace = { active: true, shown: 1, item: reply, tick: () => {}, min: 30 };
  const turn = {
    id: 'c', status: 'inProgress', startedAt: 1700, _localStart: 1700000,
    _model: 'claude-sonnet-5-5', _pendingUser: [{ type: 'userMessage', clientId: 'x' }],
    items: [thinking, reply]
  };
  let out;
  assert.doesNotThrow(() => { out = H.inherit([turn]); });
  assert.strictEqual(out[0].status, 'interrupted');
  assert.strictEqual(out[0]._model, 'claude-sonnet-5-5', 'the model divider survives');
  assert.strictEqual(out[0]._localStart, 1700000, 'the local clock survives');
  assert.strictEqual(out[0]._pendingUser, undefined, 'pending-user state is not carried');
  assert.strictEqual(out[0].items[0]._rpace, undefined);
  assert.strictEqual(out[0].items[1]._pace, undefined);
  assert.strictEqual(out[0].items[0].summary[0], '思考');
  assert.strictEqual(out[0].items[1].text, '在写');
});

test('turning the Gemini native setting off keeps native conversations native', () => {
  // needsHandoff no longer takes the setting at all: an extra argument is ignored.
  assert.strictEqual(H.needsHandoff({ engine: 'gemini' }, 'gemini-3.8-flash-tiered', true, false), false);
  const main = read('src/main.cjs');
  assert.ok(!/Gemini 原生引擎已关闭/.test(main), 'the main process no longer refuses an owned native conversation');
});

test('same-engine sends, a missing model, or the engine switched off are left alone', () => {
  assert.strictEqual(H.needsHandoff({ engine: 'claude' }, 'claude-sonnet-5-5', true), false);
  assert.strictEqual(H.needsHandoff({ id: 't1' }, 'gpt-5.5', true), false);
  assert.strictEqual(H.needsHandoff({ id: 't1' }, 'claude-sonnet-5-5', false), false);
  assert.strictEqual(H.needsHandoff({ engine: 'claude' }, '', true), false);
  assert.strictEqual(H.needsHandoff(null, 'claude-sonnet-5-5', true), false);
});

process.stdout.write('\nhandoff: digest\n');

test('keeps both sides in reading order and the files that changed', () => {
  const view = { turns: [
    { items: [user('写个脚本'), agent('好的，已写好'), { type: 'fileChange', changes: [{ path: '/a/b.py' }] }] },
    { items: [user('再加测试'), agent('测试已加')] }
  ] };
  const d = H.digest(view);
  assert.ok(d.indexOf('用户：写个脚本') < d.indexOf('助手：好的，已写好'));
  assert.ok(d.indexOf('助手：好的，已写好') < d.indexOf('用户：再加测试'));
  assert.ok(d.includes('- /a/b.py'));
});

test('the newest turns win when the budget runs out', () => {
  const turns = [];
  for (let i = 0; i < 40; i++) turns.push({ items: [user(`问题${i}`), agent(`${i}`.repeat(3900))] });
  const d = H.digest({ turns });
  assert.ok(d.length < 30000);
  assert.ok(d.includes('问题39') && !d.includes('问题0\n'));
  assert.ok(/更早的 \d+ 轮对话已省略/.test(d));
});

test('an empty conversation gives nothing to carry', () => {
  assert.strictEqual(H.digest({ turns: [] }), '');
  assert.strictEqual(H.digest({ turns: [{ _placeholder: true, items: [user('x')] }] }), '');
});

test('the app notes are stripped from user text before it is carried', () => {
  const d = H.digest({ turns: [{ items: [user('你好'), agent('hi')] }] }, (t) => ({ text: t.toUpperCase() }));
  assert.ok(d.includes('用户：你好'.replace('你好', '你好'.toUpperCase())));
});

process.stdout.write('\nhandoff: sending\n');

test('the digest goes in front of the first text part, images untouched', () => {
  const input = [{ type: 'localImage', path: '/x.png' }, { type: 'text', text: '继续' }];
  const out = H.withContext(input, '用户：a');
  assert.deepStrictEqual(out[0], input[0]);
  assert.ok(out[1].text.startsWith('<previous_conversation>') && out[1].text.endsWith('继续'));
  assert.strictEqual(input[1].text, '继续', 'the original is not mutated');
});

test('no context leaves the input as it was', () => {
  const input = [{ type: 'text', text: 'x' }];
  assert.strictEqual(H.withContext(input, ''), input);
});

test('the block is recognised so it can be hidden and never nested', () => {
  const out = H.withContext([{ type: 'text', text: '继续' }], '用户：a');
  assert.strictEqual(out[0].text.replace(H.BLOCK_RE, ''), '继续');
});

process.stdout.write('\nhandoff: wiring\n');

test('the user bubble does not show the digest', () => {
  assert.ok(/HANDOFF_NOTE_RE/.test(read('src/renderer/thread.js')));
});

test('submit() branches on the handoff before creating the thread, with the draft adjacency intact', () => {
  const app = require('./renderer-source.cjs').appSource();
  assert.ok(/window\.Handoff\.needsHandoff\(from\.meta, selection\.model, S\.settings\.claudeNative\)/.test(app));
  // The open conversation's own engine decides, not the global setting.
  assert.ok(/openMeta\.engine === 'gemini'/.test(app));
  assert.ok(app.indexOf('handedOff = direction') < app.indexOf("api.rpc('thread/start'"));
  assert.ok(/handedOff === 'toGeneral'/.test(app), 'the reverse direction says what happened');
  assert.ok(/S\.activeThreadId = threadId;\n    restoreDraft\(\)/.test(app));
});

test('the page loads handoff.js, and the main process refuses Claude on the general engine', () => {
  assert.ok(/src="handoff\.js"/.test(read('src/renderer/index.html')));
  const main = read('src/main.cjs');
  assert.ok(/function claudeNeedsEngine/.test(main));
  assert.ok(/if \(claudeNeedsEngine\(method, params\)\)/.test(main));
});

test('the main process refuses a non-Gemini model on a Gemini conversation before it reaches the engine', () => {
  const main = read('src/main.cjs');
  assert.ok(/method === 'turn\/start' && params\.model && familyOf\(params\.model\)\.id !== 'gemini'/.test(main));
  assert.ok(/if \(params\.threadId && gemini\.owns\(params\.threadId\)\)/.test(main));
});

test('the main process refuses a non-Claude model on a Claude conversation before it reaches opencode', () => {
  const main = read('src/main.cjs');
  assert.ok(/method === 'turn\/start' && params\.model && familyOf\(params\.model\)\.id !== 'claude'/.test(main));
  const guard = main.indexOf("familyOf(params.model).id !== 'claude'");
  assert.ok(guard > 0 && guard < main.indexOf('return sendTurn(claude, params);\n    }'), 'checked before forwarding');
  assert.match(main, /const sendTurn = async \(owner, next\) => \{\s*const result = await owner\.request\(method, next\);/, 'still forwards to the selected engine');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

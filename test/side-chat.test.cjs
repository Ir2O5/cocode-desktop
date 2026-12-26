'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SideChats, NAME_PREFIX } = require('../src/main/side-chat.cjs');

function harness() {
  const calls = [];
  const events = [];
  let service = null;
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/start') {
      // The app-server announces a new thread before answering the request.
      assert.equal(service.handleNotification('thread/started', { thread: { id: 'th_side', name: 'x' } }), true);
      return { thread: { id: 'th_side' } };
    }
    if (method === 'turn/start') return { turn: { id: 'turn_1' } };
    return {};
  };
  service = new SideChats({ rpc, notify: (channel, payload) => events.push({ channel, payload }), translate: (s) => s });
  const base = { id: 'sc_1', threadId: 'th_main', cwd: '/work', model: 'gpt-5', effort: 'high', title: 'Main chat' };
  return { service, calls, events, base };
}

test('first ask creates a read-only side thread and sends the question', async () => {
  const { service, calls, events, base } = harness();
  const result = await service.ask({ ...base, text: '这是什么意思？' });
  assert.equal(result.threadId, 'th_side');
  const start = calls.find((c) => c.method === 'thread/start');
  assert.equal(start.params.cwd, '/work');
  assert.equal(start.params.model, 'gpt-5');
  assert.equal(start.params.approvalPolicy, 'never');
  assert.equal(start.params.sandbox, 'read-only');
  assert.match(start.params.developerInstructions, /侧边聊天/);
  const turn = calls.find((c) => c.method === 'turn/start');
  assert.equal(turn.params.threadId, 'th_side');
  assert.deepEqual(turn.params.input, [{ type: 'text', text: '这是什么意思？', text_elements: [] }]);
  assert.equal(turn.params.sandboxPolicy.type, 'readOnly');
  // The thread/started notification was swallowed, not forwarded.
  assert.equal(events.length, 0);
  assert.equal(calls.some((c) => c.method === 'thread/name/set' && c.params.name.startsWith(NAME_PREFIX)), true);
});

test('later asks reuse the thread and never show it in lists or searches', async () => {
  const { service, calls, base } = harness();
  await service.ask({ ...base, text: '第一问' });
  service.handleNotification('turn/completed', { threadId: 'th_side', turn: { status: 'completed' } });
  await service.ask({ ...base, text: '第二问' });
  assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1);
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 2);
  assert.equal(service.owns('th_side'), true);
  assert.equal(service.owns('th_main'), false);
  assert.equal(service.orphan({ id: 'x', name: `${NAME_PREFIX}旧侧聊` }), true);
  assert.equal(service.orphan({ id: 'x', name: '普通会话' }), false);
});

test('side-chat notifications are routed to the panel and others are left alone', async () => {
  const { service, events, base } = harness();
  await service.ask({ ...base, text: '第一问' });
  assert.equal(service.handleNotification('item/agentMessage/delta', { threadId: 'th_side', delta: '你好' }), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].channel, 'side-chat:event');
  assert.equal(events[0].payload.id, 'sc_1');
  assert.equal(events[0].payload.method, 'item/agentMessage/delta');
  // Tool traffic stays internal.
  assert.equal(service.handleNotification('item/completed', { threadId: 'th_side', item: { type: 'commandExecution' } }), true);
  assert.equal(events.length, 1);
  // A main-conversation notification is not touched.
  assert.equal(service.handleNotification('item/agentMessage/delta', { threadId: 'th_main', delta: 'x' }), false);
});

test('dispose interrupts a running turn and archives the thread', async () => {
  const { service, calls, base } = harness();
  await service.ask({ ...base, text: '第一问' });
  service.handleNotification('turn/started', { threadId: 'th_side', turn: { id: 'turn_2' } });
  await service.dispose('sc_1');
  const interrupt = calls.find((c) => c.method === 'turn/interrupt');
  assert.equal(interrupt.params.threadId, 'th_side');
  assert.equal(calls.some((c) => c.method === 'thread/archive' && c.params.threadId === 'th_side'), true);
  assert.equal(service.owns('th_side'), false);
});

test('input validation rejects empty questions and missing folders', async () => {
  const { service, base } = harness();
  await assert.rejects(() => service.ask({ ...base, text: '   ' }), /请输入问题/);
  await assert.rejects(() => service.ask({ id: 'sc_2', cwd: '', text: 'hi' }), /缺少工作文件夹/);
});

test('a message selection adds the side-chat action and opens the panel', async () => {
  const { EventEmitter } = require('node:events');
  const { attachEditingMenu } = require('../src/main/context-menu.cjs');
  let template = null;
  const injected = [];
  const menu = { buildFromTemplate(items) { template = items; return { popup() {} }; } };
  const win = { isDestroyed: () => false, webContents: new EventEmitter() };
  win.webContents.executeJavaScript = async (code) => {
    if (String(code).includes('.agent-msg')) return { selected: '选中的文字', message: '完整回复正文' };
    injected.push(String(code));
    return true;
  };
  attachEditingMenu(win, menu, (s) => s);
  win.webContents.emit('context-menu', {}, { selectionText: '选中的文字', editFlags: { canCopy: true }, x: 4, y: 5 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(Array.isArray(template));
  const item = template.find((entry) => entry.label === '在侧边栏提问');
  assert.ok(item, 'the side-chat item is present');
  item.click();
  assert.ok(injected.some((code) => code.includes('window.SideChat') && code.includes('选中的文字') && code.includes('完整回复正文')));
});

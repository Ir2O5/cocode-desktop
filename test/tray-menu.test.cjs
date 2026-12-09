'use strict';

/*
 * The status menu is the only place the tray can do more than "open" and
 * "quit". These checks pin what each section contains, what is filtered out,
 * and that picking an entry reopens the right conversation or view.
 *
 * Run: node test/tray-menu.test.cjs
 */

const assert = require('assert');
const { trayMenuTemplate } = require('../src/main/tray-menu.cjs');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
  }
}

const t = (text, params) => String(text).replace(/\{(\d+)\}/g, (_, i) => (params ? params[i] : `{${i}}`));

function fixture(overrides = {}) {
  const calls = [];
  const deps = {
    t,
    activeIds: new Set(['a1']),
    ownsBotThread: (id) => id === 'bot-thread',
    openThread: (id) => calls.push(['thread', id]),
    openBot: (bot) => calls.push(['bot', bot.id]),
    openNotification: (entry) => calls.push(['notice', entry.id]),
    markAllRead: () => calls.push(['mark-all']),
    openNotificationCenter: () => calls.push(['notices']),
    openSettings: () => calls.push(['settings']),
    openWindow: () => calls.push(['window']),
    quit: () => calls.push(['quit']),
    ...overrides
  };
  const data = {
    threads: [
      { id: 'a1', name: '正在运行的对话', status: { type: 'active' } },
      { id: 'r1', name: '最近的对话' },
      { id: 'r2', name: '第二个对话' },
      { id: 'gone', name: '已归档', archived: true },
      { id: 'sub', name: '子智能体', parentThreadId: 'a1' },
      { id: 'bot-thread', name: 'CoBot 会话' },
      ...Array.from({ length: 6 }, (_, i) => ({ id: `x${i}`, name: `更多对话 ${i}` }))
    ],
    notifications: [
      { id: 'n1', title: '任务已完成', read: false, createdAt: 10 },
      { id: 'n2', title: '需要确认', read: false, createdAt: 20 },
      { id: 'n3', title: '旧通知', read: true, createdAt: 30 }
    ],
    bots: [
      { id: 'b-idle', name: '阿蓝', online: true },
      { id: 'b-work', name: '小橘', isWorking: true, liveProgress: { phase: 'waiting' } },
      { id: 'b-ask', name: '灰灰', pendingApprovals: [{ id: 'p1' }] }
    ],
    ...(overrides.data || {})
  };
  const menu = trayMenuTemplate(data, deps);
  return { menu, calls, deps };
}

test('root sections carry counts and stay in order', () => {
  const { menu } = fixture();
  assert.deepStrictEqual(menu.map((item) => item.label || item.type),
    ['打开 CoCode', 'separator', '最近对话', '活跃对话（1）', '通知（2 条未读）', 'CoBot（2 活跃）', 'separator', '设置…', '退出 CoCode']);
});

test('recent list drops archived, sub-agent and CoBot threads, and caps at eight', () => {
  const { menu } = fixture();
  const recent = menu[2].submenu;
  assert.strictEqual(recent.length, 8);
  assert.ok(recent.every((item) => !/已归档|子智能体|CoBot 会话/.test(item.label)));
  assert.strictEqual(recent[0].label, '● 正在运行的对话');
});

test('active list only contains live threads', () => {
  const { menu } = fixture();
  assert.deepStrictEqual(menu[3].submenu.map((item) => item.label), ['正在运行的对话']);
});

test('notification list puts unread first and offers mark-all-read', () => {
  const { menu } = fixture();
  const items = menu[4].submenu;
  assert.strictEqual(items[0].label, '全部标为已读');
  assert.deepStrictEqual(items[1], { type: 'separator' });
  assert.deepStrictEqual(items.slice(2, 4).map((item) => item.label), ['● 需要确认', '● 任务已完成']);
  assert.strictEqual(items.at(-1).label, '打开通知中心');
});

test('CoBot list puts approvals first and labels the state', () => {
  const { menu } = fixture();
  const items = menu[5].submenu;
  assert.strictEqual(items[0].label, '灰灰 · 1 项待批准');
  assert.ok(items.some((item) => item.label === '小橘 · 等待中'));
  assert.ok(items.some((item) => item.label === '阿蓝 · 在线'));
});

test('entries reopen the matching conversation or view', () => {
  const { menu, calls } = fixture();
  menu[2].submenu[0].click();
  menu[3].submenu[0].click();
  menu[4].submenu[0].click();
  menu[4].submenu[2].click();
  menu[5].submenu[0].click();
  menu[5].submenu[1].click();
  menu[0].click();
  menu[7].click();
  menu[8].click();
  assert.deepStrictEqual(calls, [
    ['thread', 'a1'],
    ['thread', 'a1'],
    ['mark-all'],
    ['notice', 'n2'],
    ['bot', 'b-ask'],
    ['bot', 'b-work'],
    ['window'],
    ['settings'],
    ['quit']
  ]);
});

test('empty data renders disabled placeholders', () => {
  const { menu } = fixture({ data: { threads: [], notifications: [], bots: [] } });
  assert.strictEqual(menu[2].submenu[0].label, '暂无最近对话');
  assert.strictEqual(menu[3].submenu[0].label, '暂无活跃对话');
  assert.strictEqual(menu[4].submenu[0].label, '暂无通知');
  assert.strictEqual(menu[5].submenu[0].label, '暂无 CoBot');
  assert.strictEqual(menu[3].submenu[0].enabled, false);
});

if (failures.length) {
  console.log(`\n${failures.length} failing`);
  process.exit(1);
}
console.log(`\n${passed} passed`);

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { toolProgress } = require('../src/main/account/tool-progress.cjs');
const { appSource, fnBody } = require('./renderer-source.cjs');

const headers = { thread_id: 'thread', 'x-codex-turn-metadata': '{"turn_id":"turn"}' };

test('counts incoming tool input, throttles updates and clears exactly once', () => {
  const updates = [];
  let now = 0;
  const progress = toolProgress(headers, (p) => updates.push(p), () => now);
  const delta = (type, item_id, text) => progress.observe({ type: `response.${type}.delta`, item_id, delta: text });
  delta('function_call_arguments', 'one', 'secret');
  delta('custom_tool_call_input', 'two', '💡');
  progress.observe({ type: 'response.function_call_arguments.done', item_id: 'one' });
  now = 1000;
  delta('custom_tool_call_input', 'two', 'a');
  progress.observe({ type: 'response.output_item.done', item: { id: 'two' } });
  progress.close();
  delta('function_call_arguments', 'late', 'ignored');

  const ids = { threadId: 'thread', turnId: 'turn', streamId: updates[0]?.streamId };
  assert.deepEqual(updates, [6, 9, null].map((characters) => ({ ...ids, characters })));
  assert.equal(toolProgress({ thread_id: 'thread' }, () => {}), null);
  assert.equal(toolProgress({ ...headers, 'x-codex-parent-thread-id': 'parent' }, () => {}), null);
});

test('disconnect clears an unfinished tool call and ignores buffered deltas', () => {
  const updates = [];
  const progress = toolProgress(headers, (p) => updates.push(p.characters));
  const event = { type: 'response.function_call_arguments.delta', item_id: 'partial', delta: '{' };
  progress.observe(event);
  progress.close();
  progress.observe(event);
  progress.close();
  assert.deepEqual(updates, [1, null]);
});

test('renderer applies progress only to the correct running turn and newest stream', () => {
  const turn = { id: 'turn', status: 'inProgress' };
  const ended = { id: 'ended', status: 'completed' };
  const renders = [];
  const ctx = vm.createContext({
    S: { views: new Map([['thread', { turns: [turn, ended] }]]) },
    scheduleTurnRender: (...args) => renders.push(args)
  });
  vm.runInContext(`${fnBody(appSource(), 'onNotification')}\n}`, ctx);
  const push = (streamId, characters, turnId = 'turn', threadId = 'thread') => {
    ctx.onNotification('turn/toolProgress', { threadId, turnId, streamId, characters });
  };
  push(1, 100, 'turn', 'wrong-thread');
  push(1, 100, 'ended');
  push(1, 100);
  push(2, 70);
  push(1, null);
  push(1, 200);
  assert.equal(turn._toolProgress, 70);
  push(2, null);
  assert.equal(turn._toolProgress, null);
  assert.equal(ended._toolProgress, undefined);
  assert.deepEqual(renders, Array.from({ length: 3 }, () => ['thread', 'turn']));
});

function activityContext() {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/thread.js'), 'utf8');
  const ctx = vm.createContext({
    atob,
    TextDecoder,
    document: { addEventListener() {} },
    window: {
      I18N: { t: (key, values) => key.replace('{0}', values?.[0]) },
      UI: { basename: (value) => path.win32.basename(value || '') }
    }
  });
  vm.runInContext(src.replace(/\}\)\(\);\s*$/, 'Object.assign(globalThis, { currentActivity, blockingActivity, activityLine });\n})();'), ctx);
  return ctx;
}

test('the folded screen trail names the action without treating a check or a failure as success', () => {
  const { activityLine } = activityContext();
  const label = (tool, status, extra) => activityLine({ type: 'mcpToolCall', server: 'cua-driver', tool, status, ...extra });
  assert.equal(label('verify_state', 'inProgress'), '正在核对窗口状态');
  assert.equal(label('verify_state', 'completed'), '已检查窗口状态');
  for (const [status, expected] of [['satisfied', '窗口状态符合预期'], ['unsatisfied', '窗口状态不符合预期'], ['unknown', '尚不能确认窗口状态']]) {
    assert.equal(label('verify_state', 'completed', { result: { structuredContent: { status } } }), expected);
  }
  assert.equal(label('click', 'failed'), '屏幕操作未完成');
  assert.equal(label('run_steps', 'completed', { result: { structuredContent: { ok: false, executed: 1, total: 3 } } }), '屏幕操作未完成');
  assert.equal(label('run_steps', 'completed', { result: { isError: true } }), '屏幕操作未完成');
  assert.equal(label('get_window_state', 'completed'), '已查看窗口');
  assert.equal(label('unknown', 'completed'), '已调用 cua-driver.unknown');
});

test('the activity label separates tool input generation from execution', () => {
  const { currentActivity } = activityContext();
  const turn = { _toolProgress: 24, items: [] };
  assert.equal(currentActivity(turn), '正在生成工具参数 · 24 字符');
  turn._toolProgress = null;
  turn.items.push({ type: 'commandExecution', status: 'inProgress' });
  assert.equal(currentActivity(turn), '正在运行命令');
});

test('questions and approvals have separate blocking labels scoped to the current turn', () => {
  const { blockingActivity } = activityContext();
  const view = { approvals: new Map() };
  const turn = { id: 'turn' };
  view.approvals.set(1, { method: 'item/commandExecution/requestApproval', params: { turnId: 'older' } });
  assert.equal(blockingActivity(turn, view), null);
  view.approvals.set(2, { method: 'item/tool/requestUserInput', params: { turnId: 'turn' } });
  assert.equal(blockingActivity(turn, view), '等待你的回答');
  view.approvals.set(3, { method: 'item/fileChange/requestApproval', params: {} });
  assert.equal(blockingActivity(turn, view), '等待你的批准');
  assert.equal(blockingActivity({ ...turn, _interruptRequested: true }, view), '正在停止');
  view.approvals.delete(3);
  view.approvals.delete(2);
  assert.equal(blockingActivity(turn, view), null);
});

test('recognizes only clear, running test and build invocations', () => {
  const { currentActivity } = activityContext();
  const activity = (command, status = 'inProgress', commandActions) => currentActivity({
    items: [{ type: 'commandExecution', status, command, commandActions }]
  });
  for (const command of [
    'npm test', 'pnpm run test:unit', 'node --test test/chat.test.cjs', 'pytest -q',
    'uv run python3 -m unittest', 'npx playwright test', 'go test ./...',
    "/bin/zsh -lc 'cd /workspace && npm test'",
    'bgjob start --desc "test suite" -- npm test'
  ]) assert.equal(activity(command), '正在运行测试', command);
  for (const command of ['npm run build', 'yarn build:web', 'cargo build --release', 'xcodebuild build -scheme CoCode']) {
    assert.equal(activity(command), '正在构建', command);
  }
  for (const command of [
    'echo npm test', 'npm run testdata', 'npm build', 'npm run build && npm test', 'npm test | head',
    'pytest --collect-only', 'cargo test --help', 'npx tsc --noEmit', 'git status'
  ]) assert.equal(activity(command), '正在运行命令', command);
  assert.equal(activity('npm test', 'completed'), '正在思考');
  assert.equal(activity('cat test/run.cjs', 'inProgress', [{ type: 'read' }]), '正在读取文件');
});

test('distinguishes browser and desktop operations without relabeling unrelated tools', () => {
  const { currentActivity } = activityContext();
  const activity = (tool, args, server = 'cua-driver', status = 'inProgress') => currentActivity({
    items: [{ type: 'mcpToolCall', status, server, tool, arguments: args }]
  });
  assert.equal(activity('browser_click'), '正在操作浏览器 · 正在点击网页');
  assert.equal(activity('get_browser_state', {}, 'cua_driver'), '正在操作浏览器 · 正在查看网页');
  assert.equal(activity('get_window_state'), '正在操作桌面 · 正在查看窗口');
  assert.equal(activity('run_steps', { steps: [{ tool: 'get_window_state' }, { tool: 'click' }] }), '正在操作桌面 · 正在执行 2 步');
  assert.equal(activity('run_steps', '{"steps":[{"tool":"browser_click"}]}'), '正在操作浏览器 · 正在点击网页');
  assert.equal(activity('run_steps', { steps: [{ tool: 'browser_click' }, { tool: 'click' }] }), '正在调用工具');
  assert.equal(activity('run_steps', '{'), '正在调用工具');
  assert.equal(activity('get_guide'), '正在阅读屏幕操控说明');
  assert.equal(activity('browser_click', {}, 'other-server'), '正在调用工具');
  assert.equal(activity('browser_click', {}, 'cua-driver', 'completed'), '正在思考');
  assert.equal(currentActivity({ items: [{ type: 'commandExecution', status: 'inProgress', command: 'cua-driver browser_click' }] }), '正在操作浏览器 · 正在点击网页');
});

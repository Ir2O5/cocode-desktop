'use strict';

const assert = require('assert');
const vm = require('vm');
const Handoff = require('../src/renderer/handoff.js');
const { appSource, fnBody } = require('./renderer-source.cjs');

async function send({ fromModel, toModel, engine, brokenCopy = false, cwd = '/workspace', replyCwd = '/workspace', outputs = [] }) {
  const reply = { type: 'agentMessage', id: 'reply', text: 'Earlier answer' };
  reply._pace = { item: reply, shown: 1 };
  const thinking = { type: 'reasoning', id: 'thinking', summary: ['Earlier reasoning'], content: [] };
  thinking._rpace = { item: thinking, shown: 1 };
  const original = {
    id: 'old', cwd, meta: { model: fromModel, ...(engine ? { engine } : {}) },
    turns: [{ id: 'previous', status: 'completed', _model: fromModel, items: [reply, thinking] }],
    resumed: true, loaded: true, outputs
  };
  const S = {
    activeThreadId: original.id, settings: { model: toModel, claudeNative: true, followUpMode: 'steer' },
    engine: { status: 'ready' }, engineGeneration: 1, submitting: null, attachments: [], quotes: [], annotations: [],
    views: new Map([[original.id, original]]), runningThreads: new Set(), threadLists: { project: [] },
    worktreeOwner: new Map()
  };
  const prompt = { value: 'Continue the task' };
  const calls = [];
  const toasts = [];
  const warnings = [];
  const handoff = brokenCopy ? { ...Handoff, inherit() { throw new Error('copy failed'); } } : Handoff;
  const context = vm.createContext({
    S, PERMISSIONS: { default: {} }, NEW_KEY: 'new', renderHooks: {},
    $: (id) => id === 'prompt' ? prompt : {},
    activeProject: () => ({ id: 'project', path: '/workspace' }),
    buildInput: (text) => [{ type: 'text', text }], effortForSend: () => 'high', summaryForSend: () => 'auto',
    permissionModeFor: () => 'default', approvalPolicyFor: () => 'never', fastTierFor: () => ({}),
    extraDirsOf: () => [], threadConfig: () => ({}), screenRules: () => '',
    engineReady: async () => {}, cwdForNewThread: async (cwd) => ({ cwd, copy: null }),
    newView: (meta) => ({ id: meta.id, meta, turns: [] }),
    api: { rpc: async (method, params) => {
      JSON.stringify(params);
      calls.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'new-thread' }, cwd: replyCwd };
      if (method === 'turn/start') return { turn: { id: 'new-turn', status: 'inProgress', items: [] } };
      throw new Error(`Unexpected RPC: ${method}`);
    } },
    adoptPlaceholder() {}, renderAttachments() {}, autoresize() {}, syncDraft() {}, updateComposerState() {},
    renderQueue() {}, renderHeader() {}, renderSidebar() {}, applyExtraRoots() {},
    moveExtraDirs() {}, attachWorktree() {}, rememberHandoffOrigin() {}, rememberThreadPref() {},
    rememberThreadPermission() {}, rememberThreadFastMode() {}, announceActiveThread() {},
    toast: (text) => toasts.push(text), tr: (text, args = []) => text.replace(/\{(\d+)\}/g, (_, i) => args[i]),
    console: { warn: (...args) => warnings.push(args), log() {}, error() {} },
    window: { Handoff: handoff, Panel: { follow() {} }, Personas: { contextLine: () => '' }, ThreadRender: {
      parseUserMessage: (text) => ({ text }), rerenderTurn() {}, renderAll() {}, scrollToBottom() {}
    } }
  });
  vm.runInContext(require('node:fs').readFileSync(require.resolve('../src/renderer/features/outputs.js'), 'utf8'), context);
  vm.runInContext('const { attachOutputs } = window.Features.outputs({ S });', context);
  const app = appSource();
  for (const name of ['startComposerTurn', 'submit']) {
    const body = fnBody(app, name);
    assert.ok(body, `${name} is missing`);
    vm.runInContext(`async ${body}\n}`, context);
  }
  await context.submit();
  return { original, S, calls, toasts, warnings, reply, thinking, prompt };
}

(async () => {
  for (const [fromModel, toModel] of [
    ['Deepseek-v4.1-flash', 'GPT-6.1-Terra'],
    ['GPT-6.1-Terra', 'Deepseek-v4.1-flash']
  ]) {
    const result = await send({ fromModel, toModel });
    assert.deepStrictEqual(result.calls.map((call) => call.method), ['turn/start']);
    assert.strictEqual(result.calls[0].params.threadId, 'old');
    assert.strictEqual(result.calls[0].params.model, toModel);
    assert.strictEqual(result.calls[0].params.input[0].text, 'Continue the task');
    assert.strictEqual(result.toasts.length, 0);
    assert.strictEqual(result.reply._pace.item, result.reply);
    assert.strictEqual(result.thinking._rpace.item, result.thinking);
    console.log(`  ok   ${fromModel} -> ${toModel} sends without copying the live pacer`);
  }

  for (const toModel of ['GPT-6.1-Terra', 'Deepseek-v4.1-flash']) {
    const result = await send({ fromModel: 'Claude-Sonnet-5.5', toModel, engine: 'claude' });
    assert.deepStrictEqual(result.calls.map((call) => call.method), ['thread/start', 'turn/start']);
    assert.strictEqual(result.calls[1].params.model, toModel);
    assert.ok(result.calls[1].params.input[0].text.endsWith('Continue the task'));
    const carried = result.S.views.get('new-thread').turns.find((turn) => turn.id === 'previous');
    assert.ok(carried && carried._inherited);
    assert.strictEqual(carried.items[0]._pace, undefined);
    assert.strictEqual(carried.items[1]._rpace, undefined);
    assert.strictEqual(carried.items[0].text, 'Earlier answer');
    assert.strictEqual(result.reply._pace.item, result.reply);
    assert.ok(!result.toasts.some((text) => text.includes('发送失败')));
    console.log(`  ok   native history -> ${toModel} sends and copies without runtime cycles`);
  }

  const result = await send({ fromModel: 'Claude-Sonnet-5.5', toModel: 'GPT-6.1-Terra', engine: 'claude', brokenCopy: true });
  assert.deepStrictEqual(result.calls.map((call) => call.method), ['thread/start', 'turn/start']);
  assert.ok(result.calls[1].params.input[0].text.includes('Earlier answer'));
  assert.strictEqual(result.warnings.length, 1);
  assert.ok(!result.toasts.some((text) => text.includes('发送失败')));
  console.log('  ok   a history-copy failure does not prevent sending');

  const cwd = String.raw`C:\CoCode\worktrees\slides`;
  const pptx = { path: `${cwd}\\deck.pptx`, turnId: 'previous', mtimeMs: 42 };
  const switched = await send({ fromModel: 'Claude-Opus-5.5', toModel: 'Gemini-4-neon', engine: 'claude', cwd, replyCwd: null, outputs: [pptx] });
  const child = switched.S.views.get('new-thread');
  assert.deepStrictEqual(switched.calls.map(({ method }) => method), ['thread/start', 'turn/start']);
  assert.strictEqual(switched.calls[0].params.cwd, cwd);
  assert.strictEqual(child.cwd, cwd, 'output scans must use the same workspace as the agent');
  assert.strictEqual(child.displayOutputs[0].path, pptx.path);
  assert.strictEqual(child.turns[0].outputs[0].path, pptx.path);
  assert.strictEqual(child.outputs, undefined, 'inherited output is not owned by the child thread');
  console.log('  ok   Claude -> Gemini keeps the actual Windows workspace and its PPTX in the outputs list');
  console.log('\n6 passed, 0 failed');
})().catch((err) => { console.error(err.stack); process.exitCode = 1; });

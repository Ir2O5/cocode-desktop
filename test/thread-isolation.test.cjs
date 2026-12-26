'use strict';

const assert = require('assert');
const vm = require('vm');
const { appSource, fnBody } = require('./renderer-source.cjs');
const APP = appSource();

function load(context, names) {
  for (const name of names) {
    const body = fnBody(APP, name);
    assert.ok(body, `${name} is missing`);
    vm.runInContext(`${APP.includes(`async function ${name}(`) ? 'async ' : ''}${body}\n}`, context);
  }
}

function setup() {
  const storage = new Map();
  const opus = { id: 'opus', meta: { model: 'claude-opus-5.5', engine: 'claude' }, turns: [], resumed: true, loaded: true };
  const deepseek = { id: 'deepseek', meta: { model: 'deepseek-v4.1-flash' }, turns: [], resumed: true, loaded: true };
  const S = {
    activeThreadId: 'deepseek', draftPermissionMode: null, draftFast: { enabled: false },
    settings: { model: 'deepseek-v4.1-flash', reasoningEffort: 'high', permissionMode: 'default' },
    views: new Map([['opus', opus], ['deepseek', deepseek]]),
    runningThreads: new Set(['opus', 'deepseek']), readyWaiters: [],
    models: [], engineGeneration: 1, booted: false
  };
  const recent = [];
  const context = vm.createContext({
    takeover: { owns: () => false, turnStarted() {}, turnEnded() {}, needsAnswer() {} },
    S, TURN_MODEL_KEY: 'cocode:turn-models', THREAD_PREFS_KEY: 'cocode:thread-prefs',
    recent,
    rememberRecentModel: (id) => { if (id) recent.push(id); },
    PERMISSIONS: { readOnly: { label: '只读' }, default: { label: '默认' }, fullAccess: { label: '完全访问' } },
    localStorage: { getItem: (k) => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    refreshAuth: async () => {}, renderSidebar() {}, scheduleTurnRender() {}, findThreadMeta: () => null,
    startUsageTurn() {}, finishUsageTurn() { return null; },
    isClaudeThread: (id) => S.views.get(id)?.meta?.engine === 'claude',
    ensureTurn(view, id) {
      let turn = view.turns.find((t) => t.id === id);
      if (!turn) { turn = { id, items: [] }; view.turns.push(turn); }
      return turn;
    },
    renderModelPill() {}, preferredEffortForModel: () => null, clampEffort: (_levels, effort) => effort,
    pluginNotification() {},
    window: { ThreadRender: { commitSwitch() {} }, UI: { applyFontSize() {} } }, console
  });
  load(context, ['loadThreadPrefs', 'threadPref', 'writeThreadPrefs', 'rememberThreadPref', 'permissionModeFor', 'rememberThreadPermission', 'setCurrentPermission', 'pinThreadPermission', 'recordTurnModel', 'onNotification', 'onEngineReady', 'knownModelId', 'syncModelToThread', 'isFastModel', 'fastModeOn', 'setFastMode', 'rememberThreadFastMode', 'fastTierFor']);
  return { context, S, storage, opus, deepseek, recent };
}

(async () => {
  {
    const { context, storage, opus, recent } = setup();
    opus.turns.push({ id: 'background-turn', _model: 'claude-opus-5.5', items: [] });
    context.onNotification('turn/started', { threadId: 'opus', turn: { id: 'background-turn', startedAt: 1 } });
    const recorded = JSON.parse(storage.get('cocode:turn-models'));
    assert.strictEqual(recorded.opus['background-turn'], 'claude-opus-5.5');
    assert.strictEqual(opus.turns[0]._model, 'claude-opus-5.5');
    assert.deepStrictEqual(recent, ['claude-opus-5.5'], 'a turn that really started records the model as recently used');
    console.log('ok: background Opus turn is not labelled with the foreground DeepSeek model');
  }
  {
    const { context, S, recent } = setup();
    S.views.set('child', { id: 'child', meta: { parentThreadId: 'opus', model: 'kimi-k3' }, turns: [], resumed: true, loaded: true });
    // A sub-agent thread (opened from 查看对话) and compaction turns are not the user's own messages.
    context.onNotification('turn/started', { threadId: 'child', turn: { id: 'child-turn', model: 'kimi-k3', startedAt: 1 } });
    assert.deepStrictEqual(recent, [], 'sub-agent turns never enter the recent list');
    context.onNotification('turn/started', { threadId: 'opus', turn: { id: 'compact-99', startedAt: 1 } });
    assert.deepStrictEqual(recent, [], 'compaction turns record no model');
    context.onNotification('turn/started', { threadId: 'opus', turn: { id: 'opus-turn-2', model: 'claude-opus-5.6', startedAt: 2 } });
    assert.deepStrictEqual(recent, ['claude-opus-5.6'], 'a real turn in the user conversation does');
    console.log('ok: only real turns in the user’s own conversations make a model recently used');
  }
  {
    const { context, S, opus, deepseek } = setup();
    opus.turns.push({ id: 'live-opus', status: 'inProgress' });
    deepseek.turns.push({ id: 'live-deepseek', status: 'inProgress' });
    let woke = false;
    S.readyWaiters.push(() => { woke = true; });
    await context.onEngineReady();
    assert.strictEqual(opus.turns[0].status, 'inProgress');
    assert.strictEqual(opus.loaded, true);
    assert.strictEqual(opus.resumed, true);
    assert.ok(S.runningThreads.has('opus'));
    assert.strictEqual(deepseek.turns[0].status, 'interrupted');
    assert.strictEqual(deepseek.resumed, false);
    assert.ok(!S.runningThreads.has('deepseek'));
    assert.ok(woke);
    console.log('ok: a general-engine restart does not interrupt a running Claude conversation');
  }
  {
    const { context, S, storage } = setup();
    context.recordTurnModel('unknown', 'unknown-turn');
    assert.strictEqual(storage.has('cocode:turn-models'), false);
    context.recordTurnModel('opus', 'historical', 'claude-opus-5.5');
    assert.strictEqual(JSON.parse(storage.get('cocode:turn-models')).opus.historical, 'claude-opus-5.5');
    S.activeThreadId = 'opus';
    context.syncModelToThread('claude-opus-5.5', 'opus');
    assert.strictEqual(S.settings.model, 'claude-opus-5.5');
    console.log('ok: model records never infer an unknown thread from the global picker');
  }
  {
    const { context, S, storage } = setup();
    context.syncModelToThread(null, 'not-yet-loaded');
    assert.ok(!storage.has('cocode:thread-prefs'), 'unknown threads must not be pinned to the previous picker');
    context.$ = () => null;
    load(context, ['adoptSettings']);
    S.activeThreadId = null;
    S.settings.model = 'claude-opus-5.5';
    context.adoptSettings({ model: 'deepseek-v4.1-flash', reasoningEffort: 'low', theme: 'dark' });
    assert.strictEqual(S.settings.model, 'claude-opus-5.5');
    assert.strictEqual(S.settings.reasoningEffort, 'high');
    assert.strictEqual(S.settings.theme, 'dark');
    console.log('ok: unknown threads and new drafts cannot inherit a late global model update');
  }
  {
    const { context, S } = setup();
    const gpt = { id: 'gpt', meta: { model: 'gpt-6-astra' }, turns: [], resumed: true, loaded: true };
    S.views.set(gpt.id, gpt);
    S.activeThreadId = gpt.id;
    S.settings = { model: gpt.meta.model, reasoningEffort: 'high', permissionMode: 'default' };
    context.setFastMode(true);
    S.engine = { status: 'ready' };
    S.attachments = [];
    S.runningThreads.clear();
    const prompt = { value: 'Continue the GPT task' };
    const calls = [];
    const painted = [];
    let wake;
    let waits = 0;
    Object.assign(context, {
      $: (id) => id === 'prompt' ? prompt : {},
      activeProject: () => ({ id: 'project', path: '/test' }),
      buildInput: (text) => [{ type: 'text', text }],
      effortForSend: () => 'high', summaryForSend: () => 'auto', renderHooks: {},
      PERMISSIONS: { default: {} }, renderAttachments() {}, autoresize() {}, syncDraft() {},
      updateComposerState() {}, renderQueue() {}, renderHeader() {}, applyExtraRoots() {},
      approvalPolicyFor: () => 'never',
      engineReady: () => ++waits === 1 ? new Promise((resolve) => { wake = resolve; }) : Promise.resolve(),
      api: { rpc: async (method, params) => {
        calls.push({ method, params });
        return { turn: { id: 'real-turn', status: 'inProgress', items: [] } };
      } },
      adoptPlaceholder() {},
      toast: (message) => { throw new Error(message); }, tr: (message, args = []) => message.replace(/\{(\d+)\}/g, (_, i) => args[i]),
      window: { ThreadRender: { rerenderTurn(view) { painted.push(view.id); }, scrollToBottom() {} } }
    });
    load(context, ['permissionModeFor', 'rememberThreadPermission', 'isMissingThreadError', 'startComposerTurn', 'submit']);
    const sending = context.submit();
    assert.strictEqual(gpt.turns[0]._model, 'gpt-6-astra');
    S.activeThreadId = 'deepseek';
    S.settings.model = 'deepseek-v4.1-flash';
    S.settings.reasoningEffort = 'low';
    wake();
    await sending;
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].method, 'turn/start');
    assert.strictEqual(calls[0].params.threadId, gpt.id);
    assert.strictEqual(calls[0].params.model, 'gpt-6-astra');
    assert.strictEqual(calls[0].params.effort, 'high');
    assert.strictEqual(calls[0].params.serviceTierForTurn, 'priority');
    assert.ok(!('serviceTier' in calls[0].params));
    assert.strictEqual(S.activeThreadId, 'deepseek');
    assert.deepStrictEqual(painted, [gpt.id], 'only the pre-switch optimistic turn may paint the transcript');
    console.log('ok: switching conversations while sending cannot redirect the message, model or Fast tier');
  }
  {
    const { context, S, storage } = setup();
    const gpt = 'gpt-6-astra';
    storage.set('cocode:fast-mode', '1');
    S.activeThreadId = 'first';
    assert.strictEqual(context.fastModeOn(), false, 'the old global toggle must not turn on existing threads');
    context.setFastMode(true);
    context.rememberThreadPref('first', { model: gpt, reasoningEffort: 'high' });
    context.rememberThreadPermission('first', 'readOnly');
    S.activeThreadId = 'second';
    assert.strictEqual(context.fastModeOn(), false);
    assert.strictEqual(context.fastTierFor(gpt, 'second').serviceTierForTurn, 'default');
    assert.strictEqual(context.fastTierFor(gpt, 'first').serviceTierForTurn, 'priority');
    assert.strictEqual(context.fastTierFor('deepseek-v4.1-flash', 'first').serviceTierForTurn, 'default');
    S.activeThreadId = null;
    assert.strictEqual(context.fastModeOn(), false);
    context.setFastMode(true);
    assert.strictEqual(context.fastTierFor(gpt, null).serviceTierForTurn, 'priority');
    S.activeThreadId = 'first';
    assert.strictEqual(context.fastModeOn(), true);
    assert.deepStrictEqual(JSON.parse(storage.get('cocode:thread-prefs')).first,
      { fastMode: true, model: gpt, effort: 'high', permissionMode: 'readOnly' });
    context.setFastMode(false);
    assert.strictEqual(context.fastTierFor(gpt, 'first').serviceTierForTurn, 'default');
    console.log('ok: Fast is stored per conversation and ignores the old global toggle');
  }
  {
    const { context } = setup();
    load(context, ['isMissingThreadError', 'startComposerTurn']);
    const params = { threadId: 'original', clientUserMessageId: 'message-1' };
    const missing = Object.assign(new Error('thread not found: original'), { code: -32600 });
    let sends, resumes, stop;
    for (const err of [new Error('turn/start timed out'), new Error('unexpected EOF'),
      new Error(missing.message), Object.assign(new Error('thread not found: other'), { code: -32600 }),
      Object.assign(new Error('thread not loaded: other'), { code: -32600 })]) {
      sends = resumes = 0;
      context.api = { rpc: async () => { sends++; throw err; } };
      context.resumeThreadSession = async () => { resumes++; };
      await assert.rejects(context.startComposerTurn(params, () => false), (e) => e === err);
      assert.deepStrictEqual([sends, resumes], [1, 0]);
    }
    for (const err of [
      Object.assign(new Error('thread not loaded: original'), { code: -32600 }),
      Object.assign(new Error('thread/read failed: thread not loaded: original'), { code: -32600 }),
      Object.assign(new Error('thread is not loaded'), { code: -32600 }),
      Object.assign(new Error('no active thread'), { code: -32600 })
    ]) {
      sends = resumes = 0;
      context.api = { rpc: async () => { sends++; if (sends === 1) throw err; return { turn: { id: 'ok' } }; } };
      context.resumeThreadSession = async (id) => { resumes++; assert.equal(id, params.threadId); };
      const res = await context.startComposerTurn(params, () => false);
      assert.deepStrictEqual(res, { turn: { id: 'ok' } });
      assert.deepStrictEqual([sends, resumes], [2, 1], err.message);
    }
    for (const outcome of ['still missing', 'no history', 'stopped']) {
      sends = resumes = 0;
      stop = false;
      context.api = { rpc: async () => { sends++; throw missing; } };
      context.resumeThreadSession = async (id) => {
        assert.equal(id, params.threadId);
        resumes++;
        if (outcome === 'no history') throw new Error('no rollout found');
        stop = outcome === 'stopped';
      };
      const result = context.startComposerTurn(params, () => stop);
      if (outcome === 'stopped') assert.equal(await result, null);
      else await assert.rejects(result, outcome === 'no history' ? /no rollout found/ : (e) => e === missing);
      assert.deepStrictEqual([sends, resumes], [outcome === 'still missing' ? 2 : 1, 1]);
    }
    console.log('ok: recovery never replays ambiguous failures or stopped sends, or loops on a missing thread');
  }
  {
    const { context, S } = setup();
    S.activeThreadId = null;
    S.activeProjectId = 'first';
    Object.assign(context, {
      api: { updateSettings() {} }, saveDraft() {}, resetNewExtras() {},
      renderHeader() {}, restoreDraft() {}
    });
    load(context, ['selectProject']);
    context.setFastMode(true);
    const originalDraft = S.draftFast;
    context.selectProject('second');
    assert.notStrictEqual(S.draftFast, originalDraft);
    assert.strictEqual(context.fastModeOn(), false);
    console.log('ok: moving to another project draft does not carry Fast');
  }
  {
    const { context, S } = setup();
    S.activeThreadId = 'deepseek';
    context.setCurrentPermission('fullAccess');
    assert.strictEqual(context.permissionModeFor(), 'fullAccess');
    assert.deepStrictEqual(JSON.parse(context.localStorage.getItem('cocode:thread-prefs')).deepseek, { permissionMode: 'fullAccess' });
    S.activeThreadId = 'opus';
    context.pinThreadPermission('opus');
    assert.strictEqual(context.permissionModeFor(), 'default', 'a conversation without its own level follows settings');
    S.activeThreadId = 'deepseek';
    assert.strictEqual(context.permissionModeFor(), 'fullAccess', 'switching back restores the conversation level');
    context.rememberThreadPref('deepseek', { model: 'deepseek-v4.1-flash', reasoningEffort: 'low' });
    assert.strictEqual(JSON.parse(context.localStorage.getItem('cocode:thread-prefs')).deepseek.permissionMode, 'fullAccess', 'a model change keeps the conversation permission');
    S.activeThreadId = null;
    assert.strictEqual(context.permissionModeFor(), 'default', 'a new conversation starts from the settings default');
    context.setCurrentPermission('readOnly');
    assert.strictEqual(context.permissionModeFor(), 'readOnly', 'the draft keeps a level chosen before the first message');
    console.log('ok: the composer permission follows the conversation, not the last picker position');
  }
  {
    const { context, S } = setup();
    context.$ = () => null;
    load(context, ['normalizeTurn', 'adoptPlaceholder']);
    const placeholder = { id: 'pending', _model: 'claude-opus-5.5', items: [] };
    const view = { id: 'opus', turns: [placeholder] };
    context.adoptPlaceholder(view, placeholder, { id: 'real', status: 'inProgress', items: [] });
    assert.strictEqual(placeholder._model, 'claude-opus-5.5');
    assert.strictEqual(placeholder.id, 'real');
    S.views.set('opus', view);
    context.onNotification('turn/started', { threadId: 'opus', turn: { id: 'real', model: 'claude-sonnet-5.5' } });
    assert.strictEqual(placeholder._model, 'claude-sonnet-5.5', 'the engine model is authoritative');
    console.log('ok: placeholder adoption keeps the send snapshot and engine metadata takes precedence');
  }
  {
    const { context, S, storage } = setup();
    S.settings.model = 'claude-opus-5.5';
    let finish;
    const recent = [];
    Object.assign(context, {
      $: () => null, draftKey: () => `t:${S.activeThreadId}`,
      drafts: {}, persistDrafts() {}, rememberModelEffort() {},
      renderTuning() {}, markCurrent() {}, renderDetail() {}, rememberRecentModel: (id) => recent.push(id), currentModel: () => null,
      api: { updateSettings: () => new Promise((resolve) => { finish = resolve; }) }
    });
    load(context, ['adoptSettings', 'choose']);
    const choosing = context.choose('deepseek-v4.1-flash');
    S.activeThreadId = 'opus';
    S.settings.model = 'claude-opus-5.5';
    finish({ model: 'deepseek-v4.1-flash', reasoningEffort: 'high' });
    await choosing;
    assert.strictEqual(S.settings.model, 'claude-opus-5.5');
    const prefs = JSON.parse(storage.get('cocode:thread-prefs'));
    assert.strictEqual(prefs.deepseek.model, 'deepseek-v4.1-flash');
    assert.strictEqual(prefs.opus.model, 'claude-opus-5.5');
    assert.deepStrictEqual(recent, [], 'picking a model without sending a message does not count as recently used');
    console.log('ok: a delayed DeepSeek picker save cannot overwrite the reopened Opus conversation');
  }
  {
    // A repeat-loop recovery turn takes the same replay path; otherwise an
    // engine restart leaves the automatic follow-up unsent.
    const sourceTurn = { id: 'turn-1', status: 'failed', _model: 'm', items: [] };
    const view = { id: 't1', meta: { model: 'm' }, turns: [sourceTurn] };
    const S = {
      activeThreadId: 't1', views: new Map([['t1', view]]),
      runningThreads: new Set(), queues: new Map(), engine: { status: 'ready' },
      models: [{ id: 'm', efforts: [{ effort: 'high' }], defaultEffort: 'high' }],
      settings: { reasoningEffort: 'high' }, tokenUsage: {}
    };
    let attempts = 0, resumes = 0, notified = 0;
    const context = vm.createContext({
      takeover: { owns: () => false, turnStarted() {}, turnEnded() {}, needsAnswer() {} },
      S, console: { warn() {} },
      window: { AutoContinue: { REPEAT_PROMPT: 'repeat', CONTINUE_PROMPT: 'continue' } },
      api: { rpc: async (method) => {
        assert.strictEqual(method, 'turn/start');
        attempts++;
        if (attempts === 1) throw Object.assign(new Error('thread not found: t1'), { code: -32600 });
        return { turn: { id: 'turn-2' } };
      } },
      threadPref: () => ({}), clampEffort: () => 'high',
      pinThreadPermission() {}, permissionModeFor: () => 'default', permissionFor: () => ({}),
      fastTierFor: () => ({}), approvalPolicyFor: () => 'never',
      applyExtraRoots() {}, renderSidebar() {}, updateComposerState() {},
      resumeThreadSession: async (id) => { assert.strictEqual(id, 't1'); resumes++; },
      notifyTurnFinished: () => { notified++; }
    });
    load(context, ['isMissingThreadError', 'resumeAndReplay', 'continueRepeat']);
    await context.continueRepeat('t1', sourceTurn);
    assert.deepStrictEqual([attempts, resumes, notified], [2, 1, 0]);
    assert.ok(S.runningThreads.has('t1'));
    console.log('ok: repeat-loop recovery resumes a missing thread and retries turn/start once');
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });

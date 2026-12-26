'use strict';

/*
 * Codex Goal mode + GPT-6.3 Astra Persistent mode.
 *
 * Locks down the wiring points that must stay in sync:
 *   1. Only GPT-6.3 Astra advertises the `persistent` level;
 *   2. The generated Codex catalog carries the bundled persistent prompt and
 *      24h turn budget for that model (the GPT-5.5 template has neither);
 *   3. Codex config enables the goals feature and main.cjs allows thread/goal/*;
 *   4. The renderer parses /goal and wires goal updates into the composer bar.
 *
 * Run: node test/goal-mode.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { nativeLevelsFor, catalogFor, nativeDefaultFor } = require('../src/main/model-profiles.cjs');
const { renderCodexConfig } = require('../src/main/codex-config.cjs');
const { appSource, fnBody } = require('./renderer-source.cjs');
const { isReleaseCheckout } = require('./artifact-policy.cjs');

const ROOT = path.join(__dirname, '..');
let pass = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`FAIL  ${name}\n      ${err.stack || err.message}`); process.exitCode = 1; }
}

console.log('Goal mode + persistent');

check('GPT-6.3 Astra 提供 persistent 档位，默认仍是 low', () => {
  const levels = nativeLevelsFor('GPT-6.3-Astra');
  assert.deepStrictEqual(levels.map((l) => l.effort), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.strictEqual(levels.at(-1).label, '∞');
  assert.strictEqual(nativeDefaultFor('GPT-6.3-Astra'), 'low');
  assert.ok(catalogFor('GPT-6.3-Astra').supported_reasoning_levels.some((l) => l.effort === 'persistent'));
});

check('其他 Astra 模型不开放 persistent', () => {
  for (const id of ['GPT-6.2-Astra', 'GPT-6.2-Sol', 'GPT-6-Astra']) {
    assert.ok(!nativeLevelsFor(id).some((l) => l.effort === 'persistent'), id);
    assert.ok(!catalogFor(id).supported_reasoning_levels.some((l) => l.effort === 'persistent'), id);
  }
});

function buildWith(script, home) {
  let out;
  try {
    const res = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, CODEX_AGENT_HOME: home }, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr || res.stdout);
    out = JSON.parse(res.stdout.trim());
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  return out;
}

function verifyCatalog(out) {
  assert.deepStrictEqual(out.levels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.strictEqual(out.agentEffort, 'xhigh');
  assert.strictEqual(out.agentVersion, 'v2');
  assert.strictEqual(out.agentAliasMatch, true);
  assert.strictEqual(out.noAgentEffort, null);
  assert.strictEqual(out.budgetSeconds, 86400);
  assert.strictEqual(out.refresh, 43200);
  assert.strictEqual(out.hasInstructions, true);
  assert.strictEqual(out.otherBudget, false);
  assert.strictEqual(out.aliasesMatch, true);
  assert.strictEqual(out.isolated, true);
  assert.strictEqual(out.distinctTemplates, 3);
}

check('固定样例生成 6.3 Astra persistent 目录（公开快照可运行）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-goal-fixture-'));
  fs.mkdirSync(path.join(home, 'codex_home'), { recursive: true });
  const ids = ['gpt-6.3-astra', 'gpt-6.2-astra', 'GPT-6.3-Astra', 'codex/GPT-6.3-Astra-2026-12-11', 'GPT-6.2-Sol'];
  const base = {
    'gpt-5.5': {
      slug: 'gpt-5.5', comp_hash: 'fixture', max_context_window: 400000,
      input_modalities: ['text', 'image'], model_messages: {}
    },
    'gpt-6.3-astra': {
      slug: 'gpt-6.3-astra', comp_hash: 'fixture', max_context_window: 872000,
      input_modalities: ['text', 'image', 'audio'], multi_agent_version: 'v2',
      experimental_supported_tools: ['multi_agent_v2_in_code_mode', 'request_user_input_async'],
      model_messages: {
        instructions_template: 'OpenAI GPT-6.3 Astra official template',
        persistent_instructions: 'You are working in persistent mode.',
        persistent_turn_budget: { budget_seconds: 86400, refresh_interval_seconds: 43200 }
      }
    },
    'gpt-6.2-astra': {
      slug: 'gpt-6.2-astra', comp_hash: 'fixture', max_context_window: 500000,
      input_modalities: ['text', 'image'],
      model_messages: { instructions_template: 'OpenAI GPT-6.2 Astra official template' }
    },
    'gpt-6.2-sol': {
      slug: 'gpt-6.2-sol', comp_hash: 'fixture', max_context_window: 500000,
      input_modalities: ['text', 'image'],
      model_messages: { instructions_template: 'OpenAI GPT-6.2 Sol official template' }
    }
  };
  const fixture = {
    entry: base['gpt-5.5'],
    entries: base,
    persistent: {
      'gpt-6.3-astra': {
        persistent_instructions: 'You are working in persistent mode.',
        persistent_turn_budget: { budget_seconds: 86400, refresh_interval_seconds: 43200 }
      }
    },
    multiAgent: { 'gpt-6.3-astra': 'xhigh' }
  };
  const script = `
    const mc = require(${JSON.stringify(path.join(ROOT, 'src/main/model-catalog.cjs'))});
    const fixture = ${JSON.stringify(fixture)};
    const ids = ${JSON.stringify(ids)};
    const all = mc.buildCatalog(fixture, ids, { contextWindow: 500000, multiAgent: false }).models;
    const agentModels = mc.buildCatalog(fixture, ids.slice(0, 1).concat(ids[3]), { contextWindow: 500000, multiAgent: true }).models;
    const a = all.find((m) => m.slug === 'gpt-6.3-astra');
    const b = all.find((m) => m.slug === 'gpt-6.2-astra');
    const agent = agentModels.find((m) => m.slug === 'gpt-6.3-astra');
    console.log(JSON.stringify({
      levels: a.supported_reasoning_levels.map((l) => l.effort),
      budgetSeconds: a.model_messages.persistent_turn_budget && a.model_messages.persistent_turn_budget.budget_seconds,
      refresh: a.model_messages.persistent_turn_budget && a.model_messages.persistent_turn_budget.refresh_interval_seconds,
      hasInstructions: Boolean(a.model_messages.persistent_instructions),
      otherBudget: Boolean(b.model_messages.persistent_turn_budget),
      aliasesMatch: all.slice(2, 4).every(m =>
        m.model_messages.instructions_template === a.model_messages.instructions_template &&
        m.model_messages.persistent_instructions === a.model_messages.persistent_instructions &&
        m.model_messages.persistent_turn_budget?.budget_seconds === 86400),
      isolated: all.every(m => !m.model_messages.instructions_template.includes('CoCode long-task continuity')) &&
        a.model_messages.persistent_instructions.includes('CoCode long-task continuity') &&
        a.model_messages.persistent_instructions.includes('persistent mode') &&
        !b.model_messages.persistent_instructions && !all[4].model_messages.persistent_instructions,
      distinctTemplates: new Set(all.map(m => m.model_messages.instructions_template)).size,
      agentEffort: agent.multi_agent_reasoning_effort,
      agentVersion: agent.multi_agent_version,
      agentAliasMatch: agentModels.length === 2 && agentModels.every((m) => m.multi_agent_reasoning_effort === 'xhigh'),
      noAgentEffort: a.multi_agent_reasoning_effort
    }));
  `;
  verifyCatalog(buildWith(script, home));
});

if (!isReleaseCheckout()) {
  console.log('  skip 真实 Codex 二进制目录校验（公开快照不包含预编译引擎，由发行验证执行）');
} else {
  check('真实 Codex 二进制生成 6.3 Astra persistent 目录', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-goal-test-'));
    fs.mkdirSync(path.join(home, 'codex_home'), { recursive: true });
    const script = `
      const mc = require(${JSON.stringify(path.join(ROOT, 'src/main/model-catalog.cjs'))});
      const ids = ['gpt-6.3-astra', 'gpt-6.2-astra', 'GPT-6.3-Astra', 'codex/GPT-6.3-Astra-2026-12-11', 'GPT-6.2-Sol'];
      const agentPath = mc.writeCatalog(${JSON.stringify(path.join(ROOT, 'bin/mac-arm64/codex'))}, ['gpt-6.3-astra', 'codex/GPT-6.3-Astra-2026-12-11'], { contextWindow: 500000, multiAgent: true });
      if (!agentPath) process.exit(2);
      const agentModels = JSON.parse(require('fs').readFileSync(agentPath, 'utf8')).models;
      const agent = agentModels.find((m) => m.slug === 'gpt-6.3-astra');
      const p = mc.writeCatalog(${JSON.stringify(path.join(ROOT, 'bin/mac-arm64/codex'))}, ids, { contextWindow: 500000, multiAgent: false });
      if (!p) process.exit(2);
      const c = JSON.parse(require('fs').readFileSync(p, 'utf8'));
      const a = c.models.find((m) => m.slug === 'gpt-6.3-astra');
      const b = c.models.find((m) => m.slug === 'gpt-6.2-astra');
      console.log(JSON.stringify({
        levels: a.supported_reasoning_levels.map((l) => l.effort),
        budgetSeconds: a.model_messages.persistent_turn_budget && a.model_messages.persistent_turn_budget.budget_seconds,
        refresh: a.model_messages.persistent_turn_budget && a.model_messages.persistent_turn_budget.refresh_interval_seconds,
        hasInstructions: Boolean(a.model_messages.persistent_instructions),
        otherBudget: Boolean(b.model_messages.persistent_turn_budget),
        aliasesMatch: c.models.slice(2, 4).every(m =>
          m.model_messages.instructions_template === a.model_messages.instructions_template &&
          m.model_messages.persistent_instructions === a.model_messages.persistent_instructions &&
          m.model_messages.persistent_turn_budget?.budget_seconds === 86400),
        isolated: c.models.every(m => !m.model_messages.instructions_template.includes('CoCode long-task continuity')) &&
          a.model_messages.persistent_instructions.includes('CoCode long-task continuity') &&
          a.model_messages.persistent_instructions.includes('persistent mode') &&
          !b.model_messages.persistent_instructions && !c.models[4].model_messages.persistent_instructions,
        distinctTemplates: new Set(c.models.map(m => m.model_messages.instructions_template)).size,
        agentEffort: agent.multi_agent_reasoning_effort,
        agentVersion: agent.multi_agent_version,
        agentAliasMatch: agentModels.length === 2 && agentModels.every((m) => m.multi_agent_reasoning_effort === 'xhigh'),
        noAgentEffort: a.multi_agent_reasoning_effort
      }));
    `;
    verifyCatalog(buildWith(script, home));
  });
}

check('Codex 配置打开 goals 特性，multi_agent v1 仍关闭', () => {
  const toml = renderCodexConfig({ authMode: 'apiKey', api: { baseUrl: 'http://x' }, model: 'gpt-6.3-astra', multiAgent: true, retry: {} }, {});
  assert.ok(/goals = true/.test(toml));
  assert.ok(/multi_agent = false/.test(toml));
});

check('主进程放行 thread/goal RPC，并转发 goal 通知', () => {
  const main = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf8');
  for (const method of ['thread/goal/set', 'thread/goal/get', 'thread/goal/clear']) {
    assert.ok(main.includes(`'${method}'`), method);
  }
  const app = appSource();
  assert.ok(/case 'thread\/goal\/updated'/.test(app));
  assert.ok(/case 'thread\/goal\/cleared'/.test(app));
});

check('/goal 命令解析：查看、pause/resume/edit/clear、设置任意目标', () => {
  const app = appSource();
  const body = fnBody(app, 'parseGoalCommand');
  assert.ok(body, 'parseGoalCommand missing');
  const parse = new Function(`${body}\n}; return parseGoalCommand;`)();
  assert.deepStrictEqual(parse('/goal'), { action: 'show' });
  assert.deepStrictEqual(parse('/GOAL'), { action: 'show' });
  assert.deepStrictEqual(parse('/goal pause'), { action: 'pause' });
  assert.deepStrictEqual(parse('/goal resume'), { action: 'resume' });
  assert.deepStrictEqual(parse('/goal edit'), { action: 'edit' });
  assert.deepStrictEqual(parse('/goal clear'), { action: 'clear' });
  assert.deepStrictEqual(parse('/goal 跑完测试并提交'), { action: 'set', objective: '跑完测试并提交' });
  assert.deepStrictEqual(parse('/goal pause the world'), { action: 'set', objective: 'pause the world' });
  assert.strictEqual(parse('/goals are fine'), null);
  assert.strictEqual(parse('hello /goal'), null);
});

check('渲染层把 persistent 显示为 ∞，Goal UI 与提交拦截已接入', () => {
  const app = appSource();
  assert.ok(/persistent: '∞'/.test(app));
  assert.ok(/function renderGoalBar\(/.test(app));
  assert.ok(/function refreshGoal\(/.test(app));
  assert.ok(/refreshGoal\(threadId\)/.test(app));
  assert.ok(app.includes('/^\\/goal(?:\\s|$)/i.test(text)'), 'submit() must intercept /goal');
  assert.ok(/renderGoalBar\(\);/.test(app));
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  assert.ok(/id="goal-bar"/.test(html));
  const css = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf8');
  assert.ok(/\.goal-bar\s*\{/.test(css));
});

check('Codex 内部 goal 上下文不渲染为用户气泡', () => {
  const vm = require('vm');
  const threadSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/thread.js'), 'utf8');
  assert.ok(/isInternalContextMessage\(userText\(item\)\)/.test(threadSrc));
  const ctx = vm.createContext({
    window: {
      I18N: { t: (s) => s, locale: () => 'zh-CN' },
      UI: { h: () => ({}), on() {}, esc: (s) => s, icon: () => '', duration: () => '', shortenPath: (p) => p, basename: (p) => p, diffStats: () => ({ add: 0, del: 0 }), renderDiff: () => '' }
    },
    document: { addEventListener() {} },
    console
  });
  vm.runInContext(threadSrc, ctx);
  const parse = ctx.window.ThreadRender.parseUserMessage;
  assert.strictEqual(parse('<codex_internal_context source="user_goal">\nUser set the goal: "x"\n</codex_internal_context>').text, '');
  assert.strictEqual(parse('<goal_context>\nContinue working toward the active thread goal.\n</goal_context>').text, '');
  assert.strictEqual(parse('<codex_internal_context source="user_goal">x</codex_internal_context>\n\n真正的问题').text, '真正的问题');
});

(async () => {
  const vm = require('vm');
  const { fnBody } = require('./renderer-source.cjs');
  const source = appSource();
  const bodyOf = (name) => { const b = fnBody(source, name); assert.ok(b, name); return `${b}\n}`; };
  const labels = /  const GOAL_STATUS_LABELS = \{[\s\S]*?\n  \};/.exec(source)[0];
  const prompt = { value: '', focused: false, focus() { this.focused = true; } };
  const current = { goal: null };
  const calls = []; const toasts = []; const created = []; let renders = 0;
  const view = { id: 't1', meta: {}, goal: null };
  const sandbox = {
    S: { activeThreadId: 't1', views: new Map([['t1', view]]) },
    api: { rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/goal/set') {
        current.goal = {
          threadId: 't1',
          objective: params.objective ?? (current.goal && current.goal.objective) ?? '',
          status: params.status || (current.goal && current.goal.status) || 'active',
          tokensUsed: 7, tokenBudget: null
        };
        return { goal: current.goal };
      }
      if (method === 'thread/goal/clear') { current.goal = null; return { cleared: true }; }
      return {};
    } },
    toast: (msg) => toasts.push(String(msg)),
    tr: (s, args = []) => String(s).replace(/\{(\d+)\}/g, (_, i) => args[i] ?? ''),
    $: (id) => id === 'prompt' ? prompt : null,
    autoresize: () => {},
    renderGoalBar: () => { renders++; },
    createGoalThread: async (objective) => { created.push(objective); }
  };
  vm.createContext(sandbox);
  vm.runInContext([
    labels, bodyOf('threadUsesCodex'), bodyOf('goalStatusLabel'), bodyOf('formatGoalUsage'),
    bodyOf('applyGoal'), bodyOf('parseGoalCommand'), 'async ' + bodyOf('runGoalCommand')
  ].join('\n'), sandbox);
  try {
    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal 完成迁移并跑测试'));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls.at(-1))), { method: 'thread/goal/set', params: { threadId: 't1', objective: '完成迁移并跑测试', status: 'active', origin: 'user' } });
    assert.equal(view.goal.objective, '完成迁移并跑测试');
    assert.ok(renders > 0);

    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal pause'));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls.at(-1))), { method: 'thread/goal/set', params: { threadId: 't1', status: 'paused', origin: 'user' } });
    assert.equal(view.goal.status, 'paused');

    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal edit'));
    assert.equal(prompt.value, '/goal 完成迁移并跑测试');
    assert.equal(prompt.focused, true);

    toasts.length = 0;
    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal'));
    assert.match(toasts.at(-1), /完成迁移并跑测试/);
    assert.match(toasts.at(-1), /已暂停/);

    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal clear'));
    assert.equal(calls.at(-1).method, 'thread/goal/clear');
    assert.equal(calls.at(-1).params.origin, 'user');
    assert.equal(view.goal, null);

    toasts.length = 0;
    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal'));
    assert.match(toasts.at(-1), /没有设置目标/);

    sandbox.S.activeThreadId = null;
    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal 新会话目标'));
    assert.deepStrictEqual(created, ['新会话目标']);

    sandbox.S.activeThreadId = 't1';
    view.meta = { engine: 'claude' };
    view.goal = { objective: 'x', status: 'active' };
    toasts.length = 0;
    const before = calls.length;
    await sandbox.runGoalCommand(sandbox.parseGoalCommand('/goal 新目标'));
    assert.equal(calls.length, before);
    assert.match(toasts.at(-1), /只支持 Codex/);
    view.meta = {};

    pass++;
    console.log('  ok  runGoalCommand 走通 set/pause/edit/show/clear 与引擎限制');
  } catch (err) {
    console.error('FAIL  runGoalCommand\n      ' + (err.stack || err.message));
    process.exitCode = 1;
  }
  console.log(`\n${pass} passed${process.exitCode ? '，有失败' : ''}`);
})();

'use strict';

/*
 * Composer command palette, persistent-mode notice, and infinity effort.
 *
 * Covers the pieces that have to stay aligned:
 *   1. GPT-6.3 Astra's persistent level renders as ∞;
 *   2. Selecting it asks once (checkbox: don't show again) before enabling;
 *   3. The composer placeholder is the unified "输入/获取命令";
 *   4. '/' opens a scrollable command list; unknown text stays a normal message;
 *   5. Channel-aware commands match Codex / Claude / Gemini capabilities.
 *
 * Run: node test/slash-commands.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { nativeLevelsFor } = require('../src/main/model-profiles.cjs');
const { appSource, fnBody } = require('./renderer-source.cjs');

const ROOT = path.join(__dirname, '..');
const APP = appSource();
const HTML = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf8');
const I18N = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n-en.js'), 'utf8');

let pass = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`FAIL  ${name}\n      ${err.stack || err.message}`); process.exitCode = 1; }
}
function fn(name, asyncFn = false) {
  const body = fnBody(APP, name);
  assert.ok(body, `${name} missing`);
  return `${asyncFn ? 'async ' : ''}${body}\n}`;
}

const pending = [];
function checkAsync(name, fn) {
  pending.push((async () => {
    try { await fn(); pass++; console.log(`  ok  ${name}`); }
    catch (err) { console.error(`FAIL  ${name}\n      ${err.stack || err.message}`); process.exitCode = 1; }
  })());
}

console.log('Slash commands & persistent notice');

check('GPT-6.3 Astra 的 persistent 档位显示为 ∞', () => {
  const levels = nativeLevelsFor('gpt-6.3-astra');
  assert.deepStrictEqual(levels.map((l) => l.effort), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.strictEqual(levels.at(-1).label, '∞');
  assert.ok(/persistent: '∞'/.test(APP));
  assert.ok(!/persistent: tr\('持续'\)/.test(APP));
});

checkAsync('选择 ∞ 时弹提示：含 Token 提醒与“不再提示”复选框', async () => {
  assert.ok(/function confirmPersistentMode\(/.test(APP));
  assert.ok(/checkbox: \{ label: tr\('不再提示'\) \}/.test(APP));
  assert.ok(/cocode:persistent-notice-dismissed/.test(APP));
  assert.ok(/if \(e === 'persistent' && effortForSend\(\) !== 'persistent'\)/.test(APP), 'requestEffortSelection must guard persistent');
  assert.ok(/confirmPersistentMode\(\)/.test(APP));
  assert.ok(/requestEffortSelection\(e\)/.test(APP), 'the effort picker must route through the notice');

  const noticeLine = /  const PERSISTENT_NOTICE_KEY = '[^']+';/.exec(APP)[0];
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); }
  };
  const answers = [{ ok: true, checked: false }, { ok: true, checked: true }, null];
  const calls = [];
  const ctx = vm.createContext({
    localStorage, tr: (s) => s,
    dialog: async (opts) => { calls.push(opts); return answers.shift(); }
  });
  vm.runInContext(`${noticeLine}\n${fn('confirmPersistentMode', true)}`, ctx);

  assert.strictEqual(await ctx.confirmPersistentMode(), true);
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].title, /∞/);
  assert.match(calls[0].body, /Token/);
  assert.strictEqual(calls[0].checkbox.label, '不再提示');
  assert.strictEqual(store.get('cocode:persistent-notice-dismissed'), undefined, 'unchecked must not persist');

  assert.strictEqual(await ctx.confirmPersistentMode(), true);
  assert.strictEqual(store.get('cocode:persistent-notice-dismissed'), '1');

  assert.strictEqual(await ctx.confirmPersistentMode(), true);
  assert.strictEqual(calls.length, 2, 'dismissed notice must not open again');

  store.delete('cocode:persistent-notice-dismissed');
  assert.strictEqual(await ctx.confirmPersistentMode(), false);
  assert.strictEqual(calls.length, 3);
});

check('输入框占位统一为“输入/获取命令”', () => {
  assert.ok(HTML.includes('placeholder="输入/获取命令"'));
  assert.ok(HTML.includes('id="slash-popup"'));
  assert.ok(!HTML.includes('描述你想完成的事，例如：帮我把这份 PDF 总结成要点'));
  assert.ok(APP.includes("tr('输入/获取命令')"));
  assert.ok(!APP.includes("tr('描述你想完成的事，例如：帮我把这份 PDF 总结成要点')"));
  assert.ok(I18N.includes('"输入/获取命令": "Type / for commands"'));
});

check('/ 命令列表：可滚动弹层 + 键盘导航接线', () => {
  assert.ok(/\.slash-popup\s*\{/.test(CSS));
  assert.ok(/max-height:[^;]+;/.test(CSS.slice(CSS.indexOf('.slash-popup {'))));
  assert.ok(/overflow-y:\s*auto/.test(CSS.slice(CSS.indexOf('.slash-popup {'))));
  for (const name of ['slashQuery', 'slashGhostFor', 'renderSlashGhost', 'acceptSlashGhost', 'validateSlashCommandSyntax', 'renderSlashMenu', 'hideSlashMenu', 'chooseSlashItem', 'updateSlashMenu', 'parseBuiltinSlash', 'builtinSlashItems', 'slashItemsFor']) {
    assert.ok(new RegExp(`function ${name}\\(`).test(APP), `${name} missing`);
  }
  const bind = fnBody(APP, 'bindComposer');
  assert.ok(/updateSlashMenu\(\);/.test(bind));
  assert.ok(/ArrowDown/.test(bind) && /ArrowUp/.test(bind));
  assert.ok(/chooseSlashItem\(slashState\.index\)/.test(bind));
  assert.ok(/hideSlashMenu\(\)/.test(bind));
  assert.ok(/acceptSlashGhost\(\)/.test(bind), 'Tab accepts the inline argument completion');
  const submit = fnBody(APP, 'submit');
  assert.ok(/parseBuiltinSlash\(text\)/.test(submit), 'submit() must dispatch builtin commands');
  assert.ok(/validateSlashCommandSyntax\(text\)/.test(submit), 'submit() must validate known command syntax');
  assert.ok(/toast\(slashSyntaxError/.test(submit), 'format errors show a small toast and stop the send');
  assert.ok(submit.indexOf('let early = null;') < submit.indexOf('await '), 'no await before the optimistic bubble');
  assert.ok(HTML.includes('id="composer-ghost"'), 'inline completion layer exists');
});

check('吐纸式弹出：仅垂直过冲与回弹，无左右形变，弹层更矮', () => {
  const start = CSS.indexOf('.slash-popup {');
  const block = CSS.slice(start, CSS.indexOf('.slash-popup[hidden]', start));
  assert.ok(/max-height:\s*min\(204px,\s*28vh\)/.test(block), 'shorter popup so it covers less of the screen');
  assert.ok(/animation:\s*slash-pop-in\s+420ms/.test(block));
  const keyframes = CSS.slice(CSS.indexOf('@keyframes slash-pop-in'), CSS.indexOf('@keyframes slash-pop-in') + 560);
  assert.ok(/translateY\(30px\)/.test(keyframes) && /translateY\(-4px\)/.test(keyframes) && /translateY\(1\.5px\)/.test(keyframes) && /translateY\(0\)/.test(keyframes));
  assert.ok(!/scale\(/.test(keyframes), 'no horizontal/overall scaling');
  const update = fnBody(APP, 'updateSlashMenu');
  assert.ok(update.indexOf('show(slashItemsFor(query))') < update.indexOf('refreshPluginSlashCommands()'), 'built-ins render before plugin IPC so the slide starts in the same frame');
  assert.ok(/\.slash-arg\s*\{/.test(CSS), 'light argument completion style');
  assert.ok(!/\.slash-tag/.test(CSS), 'channel tags removed');
  assert.ok(!/tr\('三通道'\)/.test(APP), 'no channel tag in menu data');
  assert.ok(APP.includes('<span class="slash-arg">'), 'arguments render as light completions');
  assert.ok(/@media \(prefers-reduced-motion: reduce\) \{ \.slash-popup \{ animation: none; \} \}/.test(CSS));
});

check('快捷键弹窗：文字按钮不被图标槽挤压，内容区独立滚动', () => {
  const HELP = fs.readFileSync(path.join(ROOT, 'src/renderer/shortcut-help.js'), 'utf8');
  assert.ok(HELP.includes('button.btn.small'), 'text buttons use a labeled button style');
  assert.ok(!/button\.mini-btn/.test(HELP), '24px icon slots must not wrap the close/settings labels');
  assert.ok(HELP.includes('div.help-body'), 'rows live in their own scroll area');
  const card = /\.help-card \{([\s\S]*?)\}/.exec(CSS)[1];
  assert.ok(/display:\s*flex/.test(card) && /flex-direction:\s*column/.test(card) && /overflow:\s*hidden/.test(card));
  const body = /\.help-body \{([\s\S]*?)\}/.exec(CSS)[1];
  assert.ok(/overflow-y:\s*auto/.test(body) && /min-height:\s*0/.test(body));
  const head = /\.help-head \{([\s\S]*?)\}/.exec(CSS)[1];
  const foot = /\.help-foot \{([\s\S]*?)\}/.exec(CSS)[1];
  assert.ok(/flex:\s*none/.test(head) && /flex:\s*none/.test(foot), 'header and footer stay fixed while rows scroll');
});

check('slashQuery：只在首字 / 且未进入参数时开启，否则按普通输入', () => {
  const ta = { value: '', selectionStart: 0 };
  const S = { attachments: [], quotes: [], annotations: [] };
  const ctx = vm.createContext({ $: (id) => id === 'prompt' ? ta : null, S });
  vm.runInContext(fn('slashQuery'), ctx);
  const q = (value, start = value.length, extra = {}) => {
    ta.value = value; ta.selectionStart = start;
    Object.assign(S, { attachments: [], quotes: [], annotations: [] }, extra);
    return ctx.slashQuery();
  };
  assert.strictEqual(q('/'), '');
  assert.strictEqual(q('/go'), 'go');
  assert.strictEqual(q('/GOAL'), 'goal');
  assert.strictEqual(q('/goal '), null, 'space starts arguments → menu closes');
  assert.strictEqual(q('/goal x'), null);
  assert.strictEqual(q('hello /'), null);
  assert.strictEqual(q('/etc/hosts'), null);
  assert.strictEqual(q('/go', 2), null, 'caret in the middle keeps menu closed');
  assert.strictEqual(q('/', 1, { attachments: ['a.png'] }), null, 'attachments make it a normal message');
});

check('slashGhostFor：参数浅色补全，未知 / 无参数命令不提示', () => {
  const ctx = vm.createContext({
    tr: (s) => s,
    S: { activeThreadId: 't1' },
    SLASH_GOAL_SUBS: ['pause', 'resume', 'edit', 'clear'],
    SLASH_NO_ARG_COMMANDS: new Set(['compact', 'new', 'stop', 'fork', 'undo', 'model', 'permission', 'init', 'skills', 'settings', 'plugins', 'mcp', 'theme', 'shortcuts', 'help', 'persistent']),
    pluginSlashCache: { threadId: 't1', items: [{ name: 'deploy', hint: '<env>' }] }
  });
  vm.runInContext(fn('slashGhostFor'), ctx);
  const g = (value) => JSON.parse(JSON.stringify(ctx.slashGhostFor(value)));
  assert.deepStrictEqual(g('/goal '), { prefix: '/goal ', hint: '<目标>', accept: false });
  assert.deepStrictEqual(g('/goal p'), { prefix: '/goal p', hint: 'ause', accept: true });
  assert.deepStrictEqual(g('/goal re'), { prefix: '/goal re', hint: 'sume', accept: true });
  assert.deepStrictEqual(g('/deploy '), { prefix: '/deploy ', hint: '<env>', accept: false });
  assert.strictEqual(ctx.slashGhostFor('/goal pause'), null);
  assert.strictEqual(ctx.slashGhostFor('/goal 写报告'), null);
  assert.strictEqual(ctx.slashGhostFor('/compact '), null);
  assert.strictEqual(ctx.slashGhostFor('/zzz '), null);
  assert.strictEqual(ctx.slashGhostFor('hello /'), null);
});

check('validateSlashCommandSyntax：已知命令格式错误才拦截，未知 / 文本放行', () => {
  const ctx = vm.createContext({
    tr: (s, args) => args ? s.replace('{0}', args[0]) : s,
    SLASH_NO_ARG_COMMANDS: new Set(['compact', 'new', 'stop', 'fork', 'undo', 'model', 'permission', 'init', 'skills', 'settings', 'plugins', 'mcp', 'theme', 'shortcuts', 'help', 'persistent'])
  });
  vm.runInContext(fn('validateSlashCommandSyntax'), ctx);
  const v = (t) => ctx.validateSlashCommandSyntax(t);
  assert.match(v('/compact extra'), /指令格式错误：\/compact 不接受参数/);
  assert.match(v('/persistent on'), /指令格式错误：\/persistent 不接受参数/);
  assert.match(v('/goal pause extra'), /指令格式错误/);
  assert.match(v('/goal clear now'), /指令格式错误/);
  for (const ok of ['/compact', '/goal', '/goal pause', '/goal 写报告', '/goal paus', '/etc/hosts', '/hello world', '/', '/deploy prod']) {
    assert.strictEqual(v(ok), null, `${ok} must pass through`);
  }
});

checkAsync('parseBuiltinSlash：已知命令执行，未知命令返回 null（普通消息）', async () => {
  const calls = [];
  const ta = { value: '/', selectionStart: 1 };
  const ctx = vm.createContext({
    S: { activeThreadId: 't1', attachments: [], quotes: [], annotations: [] },
    $: (id) => id === 'prompt' ? ta : { click: () => calls.push('click:' + id) },
    window: { Settings: { open: (t) => calls.push('settings:' + (t || '')) }, ShortcutHelp: { open: () => calls.push('shortcuts') } },
    tr: (s) => s,
    isRunning: () => false,
    toast: (m) => calls.push('toast:' + m),
    interrupt: () => calls.push('interrupt'),
    showNewThread: () => calls.push('new'),
    compactActiveThread: () => calls.push('compact'),
    forkActiveThread: () => calls.push('fork'),
    undoLastTurn: () => calls.push('undo'),
    initProjectInstructions: () => calls.push('init'),
    togglePersistentEffort: () => calls.push('persistent'),
    toggleColorTheme: () => calls.push('theme')
  });
  vm.runInContext(fn('parseBuiltinSlash'), ctx);
  const parse = (t) => ctx.parseBuiltinSlash(t);
  assert.strictEqual(parse('/not-a-command hello'), null);
  assert.strictEqual(parse('/etc/hosts'), null);
  assert.strictEqual(parse('/goal 新目标'), null, 'goal is handled by parseGoalCommand');
  assert.strictEqual(parse('/shortcuts'), null, 'the duplicate /shortcuts command is gone; /help remains');
  assert.strictEqual(parse('hello'), null);

  {
    for (const [line, expected] of [
      ['/compact', 'compact'], ['/new', 'new'], ['/model', 'click:btn-model'], ['/permission', 'click:btn-permission'],
      ['/skills', 'settings:skills'], ['/settings', 'settings:'], ['/plugins', 'settings:plugins'],
      ['/mcp', 'settings:connectors'], ['/help', 'shortcuts'],
      ['/theme', 'theme'], ['/persistent', 'persistent'], ['/fork', 'fork'], ['/undo', 'undo'], ['/init', 'init']
    ]) {
      calls.length = 0;
      const cmd = parse(line);
      assert.ok(cmd, `${line} should resolve`);
      await cmd.run();
      assert.ok(calls.includes(expected), `${line} → ${expected} (got ${calls.join(',')})`);
    }
    calls.length = 0;
    await parse('/stop').run();
    assert.ok(calls.includes('toast:当前没有正在运行的任务'));
  }
});

check('三通道命令目录：Codex 专属 / 通用命令按通道过滤', () => {
  const calls = [];
  const S = {
    activeThreadId: 't1',
    settings: { model: 'gpt-6.3-astra', claudeNative: true },
    views: new Map(),
    attachments: [], quotes: [], annotations: []
  };
  const view = {
    id: 't1', meta: {}, goal: { objective: 'x', status: 'active' },
    turns: [{ id: 'u1', items: [{ type: 'userMessage', text: 'hi' }] }]
  };
  S.views.set('t1', view);
  let running = false;
  const ctx = vm.createContext({
    S, api: { plugins: null }, tr: (s) => s,
    $: () => ({ click() {} }),
    window: { Settings: { open() {} }, ShortcutHelp: { open() {} } },
    isRunning: () => running,
    currentModel: () => ({ id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultEffort: 'low' }),
    toast: () => {}, interrupt: () => {}, showNewThread: () => {},
    compactActiveThread: () => {}, forkActiveThread: () => {}, undoLastTurn: () => {},
    initProjectInstructions: () => {}, togglePersistentEffort: () => {}, toggleColorTheme: () => {},
    runGoalCommand: () => {}, parseGoalCommand: () => ({}),
    pluginSlashCache: { threadId: 't1', at: Date.now(), items: [{ name: 'deploy', description: '部署插件', hint: '<env>', plugin: 'Demo' }] }
  });
  vm.runInContext([fn('activeEngineKind'), fn('currentGoalForMenu'), fn('builtinSlashItems'), fn('slashItemsFor')].join('\n'), ctx);
  const display = () => ctx.builtinSlashItems().map((i) => i.arg ? `${i.label} ${i.arg}` : i.label);

  const codex = display();
  for (const want of ['/goal <目标>', '/goal', '/goal pause', '/goal resume', '/goal edit', '/goal clear', '/persistent',
    '/compact', '/new', '/fork', '/undo', '/model', '/permission', '/init', '/skills', '/settings', '/plugins', '/mcp', '/theme', '/help']) {
    assert.ok(codex.includes(want), `Codex menu missing ${want}`);
  }
  assert.ok(!codex.includes('/shortcuts'), 'only one shortcut command (/help) is listed');
  running = true;
  assert.ok(display().includes('/stop'), '/stop appears while a turn is running');
  assert.ok(ctx.slashItemsFor('').some((i) => i.label === '/deploy'), 'plugin commands are listed');
  running = false;
  const all = ctx.slashItemsFor('');
  assert.ok(all.every((i) => !('tag' in i)), 'menu items carry no channel/source tags');
  const deploy = all.find((i) => i.label === '/deploy');
  assert.strictEqual(deploy.arg, '<env>', 'plugin hint becomes a light argument completion');
  assert.strictEqual(deploy.desc, '部署插件');

  // filtered list: prefix match; an unmatched query is empty (composer hides menu → plain message)
  const go = ctx.slashItemsFor('go').map((i) => i.arg ? `${i.label} ${i.arg}` : i.label);
  assert.ok(go.includes('/goal <目标>') && go.includes('/goal clear'));
  assert.ok(!go.includes('/compact'));
  assert.strictEqual(ctx.slashItemsFor('zzzz').length, 0);
  assert.ok(ctx.slashItemsFor('co').some((i) => i.label === '/compact'));

  // Claude engine: no Codex-only goal/persistent
  view.meta = { engine: 'claude' };
  const claude = display();
  assert.ok(!claude.some((l) => l === '/goal' || l.startsWith('/goal ') || l === '/persistent'), 'Claude must not show Codex-only commands');
  for (const want of ['/compact', '/new', '/fork', '/undo', '/model', '/permission']) assert.ok(claude.includes(want), `Claude menu missing ${want}`);

  // Gemini engine: same shared set
  view.meta = { engine: 'gemini' };
  const gemini = display();
  assert.ok(!gemini.some((l) => l === '/goal' || l.startsWith('/goal ') || l === '/persistent'));
  assert.ok(gemini.includes('/compact') && gemini.includes('/fork') && gemini.includes('/undo'));

  // 6.2 Astra: no persistent option
  view.meta = {};
  ctx.currentModel = () => ({ id: 'gpt-6.2-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' });
  assert.ok(!display().includes('/persistent'));
});

(async () => {
  await Promise.all(pending);
  console.log(`\n${pass} passed${process.exitCode ? '，有失败' : ''}`);
})();

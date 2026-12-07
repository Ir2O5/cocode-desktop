'use strict';

/*
 * DSH services added for plugin back-ends: credentials (both key spaces,
 * encrypted, per plugin), userQuestions (the conversation's question card or a
 * dialog, DSH-shaped answers), agentPresets, read-only sessionPersistence and
 * slash commands — the app's halves directly, and the runner's halves through a
 * real runner process whose calls are answered by those app halves.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-dshsvc-'));
process.env.CODEX_AGENT_HOME = HOME;

const caps = require('../src/main/plugin-capabilities.cjs');
const compat = require('../src/main/plugin-compat.cjs');
const { PluginCredentials } = require('../src/main/plugin-credentials.cjs');
const { PluginQuestions, toDshAnswer, cleanQuestions } = require('../src/main/plugin-questions.cjs');
const { PluginBridge } = require('../src/main/plugin-bridge.cjs');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

// A reversible stand-in for the OS keychain, so the file never holds the plain value.
const fakeCipher = { available: () => true, encrypt: (s) => Buffer.from(s).reverse().toString('base64'), decrypt: (b) => Buffer.from(b, 'base64').reverse().toString() };

// ---- credentials (app side) ---------------------------------------------------------

test('credentials: references and records per plugin, encrypted at rest, forgotten with the plugin', () => {
  const file = path.join(HOME, 'creds-a.json');
  const c = new PluginCredentials({ file, cipher: fakeCipher });
  try {
    assert.strictEqual(c.handle('a', 'resolve', ['QQ_TOKEN']), null);
    assert.deepStrictEqual(c.handle('a', 'describe', ['QQ_TOKEN']), { configured: false, writable: true });
    c.handle('a', 'set', ['QQ_TOKEN', 's3cret-value']);
    assert.deepStrictEqual(c.handle('a', 'resolve', ['QQ_TOKEN']), { value: 's3cret-value', source: 'cocode' });
    assert.deepStrictEqual(c.handle('a', 'describe', ['QQ_TOKEN']), { configured: true, source: 'cocode', writable: true });
    // Another plugin does not see it.
    assert.strictEqual(c.handle('b', 'resolve', ['QQ_TOKEN']), null);
    assert.ok(!fs.readFileSync(file, 'utf-8').includes('s3cret-value'), 'value stored in plain text');
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

    c.handle('a', 'writeRecord', ['dsh-im/weixin', { kind: 'grant', payload: { token: 't', exp: 1 } }]);
    assert.deepStrictEqual(c.handle('a', 'readRecord', ['dsh-im/weixin']), { kind: 'grant', payload: { token: 't', exp: 1 } });
    assert.deepStrictEqual(c.handle('a', 'describeRecord', ['dsh-im/weixin']), { configured: true, kind: 'grant', writable: true });
    assert.deepStrictEqual(c.handle('a', 'listRecords', []), [{ key: 'dsh-im/weixin', kind: 'grant' }]);

    // Reloaded from disk.
    const again = new PluginCredentials({ file, cipher: fakeCipher });
    again.off();
    assert.deepStrictEqual(again.handle('a', 'resolve', ['QQ_TOKEN']), { value: 's3cret-value', source: 'cocode' });

    // DSH's grammar and rules.
    assert.throws(() => c.handle('a', 'set', ['QQ_TOKEN', '']), /non-empty/);
    assert.throws(() => c.handle('a', 'resolve', ['bad-name']), (e) => e.code === 'BAD_REF');
    assert.throws(() => c.handle('a', 'readRecord', ['NoSlash']), (e) => e.code === 'BAD_KEY');
    assert.throws(() => c.handle('a', 'writeRecord', ['x/y', { kind: 'other' }]), /unknown credential record kind/);

    c.handle('a', 'unset', ['QQ_TOKEN']);
    assert.strictEqual(c.handle('a', 'resolve', ['QQ_TOKEN']), null);
    c.handle('a', 'deleteRecord', ['dsh-im/weixin']);
    assert.deepStrictEqual(c.handle('a', 'listRecords', []), []);

    c.handle('a', 'set', ['K', 'v']);
    assert.strictEqual(c.countOf('a'), 1);
    c.forget('a');
    assert.strictEqual(c.countOf('a'), 0);
    assert.ok(!JSON.parse(fs.readFileSync(file, 'utf-8')).plugins.a);
  } finally {
    c.off();
  }
});

// ---- questions (app side) -------------------------------------------------------------

test('questions: a conversation\'s question is a card; the answer comes back DSH-shaped', async () => {
  const shown = [];
  const notes = [];
  const q = new PluginQuestions({ serverRequest: (id, method, params) => shown.push({ id, method, params }), notify: (m, p) => notes.push([m, p]), threadKnown: () => true, nameOf: () => '鲸娘' });
  try {
    const p = q.handle('a', 'ask', [{ id: 'pq_1_1', sessionId: 'thread-1', questions: [
      { id: 'mode', question: '用哪个模式？', options: [{ label: '快速' }, { label: '仔细', description: '慢一点' }] },
      { id: 'tags', question: '标签', options: [{ label: 'a' }, { label: 'b' }], multiSelect: true },
      { id: 'name', question: '叫什么？' }
    ] }]);
    assert.strictEqual(shown.length, 1);
    const card = shown[0];
    assert.strictEqual(card.method, 'item/tool/requestUserInput');
    assert.strictEqual(card.params.threadId, 'thread-1');
    assert.strictEqual(card.params.questions[0].header, '鲸娘');
    assert.strictEqual(card.params.questions[0].isOther, true);
    assert.strictEqual(card.params.questions[1].multiSelect, true);
    assert.ok(!card.params.questions[2].options);
    assert.ok(q.owns('pq_1_1'));
    q.respond('pq_1_1', { answers: { mode: { answers: ['我自己写的'] }, tags: { answers: ['a', 'b', '还有c'] }, name: { answers: ['小鲸'] } } });
    assert.deepStrictEqual(await p, { answers: [
      { id: 'mode', selected: [], custom: '我自己写的' },
      { id: 'tags', selected: ['a', 'b'], custom: '还有c' },
      { id: 'name', selected: [], custom: '小鲸' }
    ] });
    assert.ok(!q.owns('pq_1_1'));

    // Cancelled by the plugin: the card goes away and ask() rejects ASK_ABORTED.
    const p2 = q.handle('a', 'ask', [{ id: 'pq_1_2', sessionId: 'thread-1', questions: [{ id: 'x', question: '?', options: [{ label: '好' }] }] }]);
    assert.strictEqual(q.handle('b', 'cancel', ['pq_1_2']), false, 'another plugin cannot cancel it');
    q.handle('a', 'cancel', ['pq_1_2']);
    await assert.rejects(p2, (e) => e.code === 'ASK_ABORTED');
    assert.deepStrictEqual(notes.pop(), ['serverRequest/resolved', { threadId: 'thread-1', requestId: 'pq_1_2' }]);

    // Declined in the window, or the plugin stopped.
    const p3 = q.handle('a', 'ask', [{ id: 'pq_1_3', sessionId: 'thread-1', questions: [{ id: 'x', question: '?' }] }]);
    q.decline('pq_1_3');
    await assert.rejects(p3, (e) => e.code === 'ASK_ABORTED');
    const p4 = q.handle('a', 'ask', [{ id: 'pq_1_4', sessionId: 'thread-1', questions: [{ id: 'x', question: '?' }] }]);
    q.forget('a');
    await assert.rejects(p4, (e) => e.code === 'ASK_ABORTED');

    // Without a conversation: free text has no one to answer it.
    assert.throws(() => q.handle('a', 'ask', [{ id: 'pq_1_5', questions: [{ id: 'x', question: '?' }] }]), (e) => e.code === 'NO_PROVIDER');
    assert.throws(() => q.handle('a', 'ask', [{ id: 'pq_1_6', sessionId: 't', questions: [] }]), (e) => e.code === 'EMPTY_QUESTIONS');
  } finally {
    q.close();
  }
});

test('questions: without a conversation, options are a dialog', async () => {
  const asked = [];
  const q = new PluginQuestions({ serverRequest: () => { throw new Error('no card expected'); }, notify: () => {}, threadKnown: () => true, nameOf: () => 'P', dialog: async (o) => { asked.push(o); return { response: 1 }; } });
  try {
    const r = await q.handle('a', 'ask', [{ id: 'pq_2_1', questions: [{ id: 'go', question: '继续吗？', options: [{ label: '继续' }, { label: '停下' }] }] }]);
    assert.deepStrictEqual(r, { answers: [{ id: 'go', selected: ['停下'] }] });
    assert.deepStrictEqual(asked[0].buttons, ['继续', '停下', '跳过']);
    assert.match(asked[0].message, /插件「P」想问你：继续吗？/);
  } finally {
    q.close();
  }
  // Skipped → an empty selection, as DSH keeps a skipped item.
  assert.deepStrictEqual(toDshAnswer(cleanQuestions([{ id: 'a', question: 'q', options: [{ label: 'x' }] }]), { answers: {} }), { answers: [{ id: 'a', selected: [] }] });
});

// ---- bridge: slash commands ------------------------------------------------------------

test('bridge: slash commands of running plugins, conversation-scoped ones first', async () => {
  const invoked = [];
  const host = new (require('events').EventEmitter)();
  host.isRunning = (dir) => dir !== 'stopped';
  host.invoke = async (dir, cap, method, args) => { invoked.push([dir, cap, method, args]); return { commandId: 'c1', result: { kind: 'success', text: 'done' } }; };
  const b = new PluginBridge({ host, installed: () => [{ dir: 'a', name: 'Alpha' }, { dir: 'b', name: 'Beta' }] });
  try {
    await caps.call({ dir: 'a' }, { id: 1, cap: 'slashCommands', method: 'register', args: [{ name: 'memory', description: '记忆', hint: '<q>' }] });
    await caps.call({ dir: 'b' }, { id: 2, cap: 'slashCommands', method: 'register', args: [{ name: 'memory', description: 'B 的', sessionId: 't1' }] });
    await caps.call({ dir: 'stopped' }, { id: 3, cap: 'slashCommands', method: 'register', args: [{ name: 'ghost', description: 'x' }] });
    const bad = await caps.call({ dir: 'a' }, { id: 4, cap: 'slashCommands', method: 'register', args: [{ name: 'Bad Name' }] });
    assert.strictEqual(bad.ok, false);
    assert.deepStrictEqual(b.commandList('').map((c) => [c.dir, c.name]), [['a', 'memory']]);
    assert.deepStrictEqual(b.commandList('t1').map((c) => [c.dir, c.plugin]), [['b', 'Beta']]);
    assert.strictEqual(await b.runCommand('', 'hello'), null, 'not a command line');
    assert.strictEqual(await b.runCommand('', '/unknown x'), null, 'unclaimed names go to the model');
    const r = await b.runCommand('t2', '/memory 找一下', { cwd: '/w' });
    assert.deepStrictEqual(r, { plugin: 'Alpha', name: 'memory', kind: 'success', text: 'done' });
    assert.deepStrictEqual(invoked[0], ['a', 'commands', 'execute', ['/memory 找一下', { sessionId: 't2', cwd: '/w', model: '' }]]);
    b.forget('a');
    assert.deepStrictEqual(b.commandList(''), []);
  } finally {
    for (const off of b.offs) off();
  }
});

// ---- compat --------------------------------------------------------------------------------

test('compat: plugins built on these services now scan as full', () => {
  const scan = (src) => compat.evaluate(compat.scanSource(src));
  assert.strictEqual(scan(`export const inject = ['credentials', 'webServer']\nctx.credentials.resolve('X')`).level, 'full');
  assert.strictEqual(scan(`ctx.get('userQuestions'); ctx.get('agentPresets'); ctx.get('sessionPersistence')`).level, 'full');
  assert.strictEqual(scan(`ctx.inject(['commands'], (c) => c.commands.register({}))`).level, 'full');
  // Session projections are read-only and ready; they are not part of `commands`.
  assert.strictEqual(scan(`ctx.get('sessionProjections').stateOf('s', 'modelSelection')`).level, 'full');
  assert.strictEqual(scan(`export const inject = ['commands']\nctx.get('jobs')`).level, 'partial');
  assert.deepStrictEqual(scan(`export const inject = ['connection', 'credentials', 'typertGateway']`).missingRequired, []);
  // The package root and its fork subpath each have a stand-in (tencent qqbot).
  assert.strictEqual(scan(`import { SessionId } from '@deepseek-ai/dsh-session'`).level, 'full');
  const fork = scan(`import { SessionId } from '@deepseek-ai/dsh-session'\nawait import('@deepseek-ai/dsh-session/fork')`);
  assert.deepStrictEqual(fork.missingOptional, []);
  assert.strictEqual(fork.level, 'full');
});

// ---- runner, answered by the app halves ------------------------------------------------------

const RUNNER = path.join(__dirname, '..', 'src', 'plugin-host', 'runner.mjs');

function runPlugin(source, { onMsg, until, ms = 10000, models = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-dshsvc-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-dshsvc-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), source);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const msgs = [];
  const write = (m) => child.stdin.writable && child.stdin.write(JSON.stringify(m) + '\n');
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout; got ${JSON.stringify(msgs).slice(0, 3000)}`)); }, ms);
    const finish = () => { if (done) return; done = true; clearTimeout(timer); write({ t: 'stop' }); resolve(msgs); };
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        msgs.push(m);
        if (m.t === 'call') caps.call({ dir: 'p' }, m).then((res) => write({ ...res, id: m.id }));
        if (onMsg) onMsg(m, write);
        if (until(m, msgs)) finish();
      }
    });
    child.on('exit', () => { clearTimeout(timer); if (!done) resolve(msgs); });
    write({ t: 'init', name: 'p', config: {}, services: caps.readyServices(), known: caps.knownServices(), ...(models ? { models } : {}) });
  });
}

const logs = (msgs) => msgs.filter((m) => m.t === 'log').map((m) => m.msg);

test('runner: credentials round-trip through the app; modifyRecord is serialised; events fire', async () => {
  const store = new PluginCredentials({ file: path.join(HOME, 'creds-runner.json'), cipher: fakeCipher });
  try {
    const msgs = await runPlugin(`
      import { credentialRef, credentialKey, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
      export const inject = ['credentials']
      export async function apply(ctx) {
        const seen = []
        ctx.on('credentials/reference-updated', (r) => seen.push('ref:' + r))
        ctx.on('credentials/record-updated', (k) => seen.push('rec:' + k))
        const ref = credentialRef('BOT_TOKEN')
        ctx.logger.info('before ' + JSON.stringify(await ctx.credentials.resolve(ref)))
        await ctx.credentials.set(ref, 'abc')
        ctx.logger.info('after ' + JSON.stringify(await ctx.credentials.resolve(ref)))
        const key = credentialKey('my-plugin', 'qq')
        const bump = (cur) => Promise.resolve({ kind: 'grant', payload: { n: ((cur && cur.payload.n) || 0) + 1 } })
        await Promise.all([ctx.credentials.modifyRecord(key, bump), ctx.credentials.modifyRecord(key, bump), ctx.credentials.modifyRecord(key, bump)])
        const kept = await ctx.credentials.modifyRecord(key, async () => undefined)
        ctx.logger.info('record ' + JSON.stringify(kept) + ' ' + isCredentialRefName('a-b'))
        ctx.logger.info('seen ' + seen.join(','))
      }`, { until: (_m, all) => logs(all).some((l) => l.startsWith('seen ')) && all.some((m) => m.t === 'ready') });
    const l = logs(msgs);
    assert.ok(l.includes('before undefined'), l.join('\n'));
    assert.ok(l.includes('after {"value":"abc","source":"cocode"}'));
    assert.ok(l.includes('record {"kind":"grant","payload":{"n":3}} false'), l.join('\n'));
    assert.ok(l.includes('seen ref:BOT_TOKEN,rec:my-plugin/qq,rec:my-plugin/qq,rec:my-plugin/qq'), l.join('\n'));
    assert.ok(msgs.some((m) => m.t === 'ready'));
  } finally {
    store.off();
  }
});

test('runner: userQuestions.ask reaches the app with the conversation; askTimed returns pending', async () => {
  const q = new PluginQuestions({ serverRequest: (id) => setTimeout(() => q.respond(id, { answers: { go: { answers: ['好'] } } }), 20), notify: () => {}, threadKnown: () => true });
  try {
    const msgs = await runPlugin(`
      export function apply(ctx) {
        const uq = ctx.get('userQuestions')
        const agent = { id: 'thread-9' }
        uq.ask({ agent, questions: [{ id: 'go', question: '去吗？', options: [{ label: '好' }, { label: '不' }] }] })
          .then((a) => ctx.logger.info('answer ' + JSON.stringify(a)))
        uq.ask({ questions: [] }).catch((e) => ctx.logger.info('empty ' + e.code))
        uq.ask({ agent, questions: [{ id: 'p', question: 'plan', options: [{ label: 'ok' }], intent: { kind: 'plan-review', approve: 'nope' } }] }).catch((e) => ctx.logger.info('intent ' + e.code))
      }`, { until: (_m, all) => ['answer', 'empty', 'intent'].every((p) => logs(all).some((l) => l.startsWith(p))) });
    const l = logs(msgs);
    assert.ok(l.includes('answer {"answers":[{"id":"go","selected":["好"]}]}'), l.join('\n'));
    assert.ok(l.includes('empty EMPTY_QUESTIONS'));
    assert.ok(l.includes('intent BAD_INTENT'));
    const ask = msgs.find((m) => m.t === 'call' && m.cap === 'questions');
    assert.strictEqual(ask.args[0].sessionId, 'thread-9');
  } finally {
    q.close();
  }

  // Nobody answers: the timed wait releases with { pending: true } and the card is withdrawn.
  const cancelled = [];
  const q2 = new PluginQuestions({ serverRequest: () => {}, notify: (m, p) => cancelled.push(p.requestId), threadKnown: () => true });
  try {
    const msgs = await runPlugin(`
      export function apply(ctx) {
        ctx.userQuestions.askTimed({ agent: { id: 'thread-9' }, questions: [{ id: 'x', question: '?' }] }, 'call-1', 150)
          .then((r) => ctx.logger.info('timed ' + JSON.stringify(r)))
      }`, { until: (_m, all) => logs(all).some((l) => l.startsWith('timed')) && cancelled.length > 0 });
    assert.ok(logs(msgs).includes('timed {"pending":true,"callId":"call-1"}'));
  } finally {
    q2.close();
  }
});

test('runner: agentPresets, read-only sessionPersistence and slash commands', async () => {
  let invokeSent = false;
  const msgs = await runPlugin(`
    export function apply(ctx) {
      const presets = ctx.get('agentPresets')
      ctx.commands.register({ name: 'hello', description: '打招呼', input: { hint: '<名字>' }, handler: ({ rawInput, agent }) => ({ kind: 'success', text: 'hi' + rawInput + ' @' + agent.id }) })
      ctx.commands.register({ name: 'oops', description: '坏掉的', handler: () => ({ kind: 'error', text: '不行' }) })
      try { ctx.commands.register({ name: 'hello', description: 'again', handler: () => {} }) } catch (e) { ctx.logger.info('dup ' + e.message) }
      ;(async () => {
        ctx.logger.info('presets ' + presets.defaultId + ' ' + JSON.stringify((await presets.list()).map((p) => p.id)))
        try { await presets.resolve('nope') } catch (e) { ctx.logger.info('preset-miss ' + e.code) }
        ctx.on('session/event', async (s) => {
          const sp = ctx.sessionPersistence
          const st = await sp.stat(s.id)
          const h = await sp.open(s.id, 'read')
          const { events, eventState } = await h.read(0)
          await h.close()
          let ro = ''
          try { await sp.open(s.id, 'write') } catch (e) { ro = e.code }
          const sys = presets.serviceFor({ ctx: ctx.agents.get(s.id).ctx }, 'systemPrompt')
          ctx.logger.info('persist ' + st.eventCount + ' ' + events.length + ' ' + eventState + ' ' + ro + ' ' + (sys !== ctx.systemPrompt) + ' ' + String(await sp.stat('missing')))
        })
        ctx.logger.info('listed ' + JSON.stringify(ctx.commands.list().map((c) => c.name)))
      })()
    }`, {
    onMsg: (m, write) => {
      if (m.t === 'log' && m.msg.startsWith('listed') && !invokeSent) {
        invokeSent = true
        write({ t: 'event', session: { id: 'th-1', header: { cwd: '/w' } }, event: { type: 'turn/start', data: {} } })
        write({ t: 'invoke', id: 1, cap: 'commands', method: 'execute', args: ['/hello 小鲸', { sessionId: 'th-1' }] })
        write({ t: 'invoke', id: 2, cap: 'commands', method: 'execute', args: ['/oops', {}] })
        write({ t: 'invoke', id: 3, cap: 'commands', method: 'execute', args: ['/nothing', {}] })
      }
    },
    until: (_m, all) => all.filter((x) => x.t === 'invoked').length === 3 && logs(all).some((l) => l.startsWith('persist'))
  });
  const l = logs(msgs);
  assert.ok(l.includes('presets default ["default"]'), l.join('\n'));
  assert.ok(l.includes('preset-miss agent-preset/not-found'));
  assert.ok(l.some((x) => /^dup command "hello" is already registered/.test(x)));
  assert.ok(l.includes('listed ["hello","oops"]'));
  assert.ok(l.includes('persist 1 1 detached SESSION_READ_ONLY true undefined'), l.join('\n'));
  const reg = msgs.filter((m) => m.t === 'call' && m.cap === 'slashCommands').map((m) => m.args[0]);
  assert.deepStrictEqual(reg[0], { name: 'hello', description: '打招呼', hint: '<名字>' });
  const inv = Object.fromEntries(msgs.filter((m) => m.t === 'invoked').map((m) => [m.id, m]));
  assert.deepStrictEqual(inv[1].value.result, { kind: 'success', text: 'hi 小鲸 @th-1' });
  assert.deepStrictEqual(inv[2].value.result, { kind: 'error', text: '不行' });
  assert.strictEqual(inv[3].value, null);
});

test('runner: session projections carry the model a conversation uses and its title', async () => {
  const msgs = await runPlugin(`
    export async function apply(ctx) {
      const p = ctx.get('sessionProjections')
      ctx.logger.info('empty ' + JSON.stringify(await p.snapshot('missing')))
      ctx.logger.info('unknown ' + JSON.stringify(await p.stateOf('missing', 'nope')))
      await ctx.sessionController.resolveAgent('s1')
      ctx.logger.info('model ' + JSON.stringify(await p.stateOf('s1', 'modelSelection')))
      const snap = await p.snapshot('s1')
      ctx.logger.info('values ' + JSON.stringify(snap.values))
      ctx.logger.info('flat ' + JSON.stringify(snap.modelSelection))
      ctx.on('session/event', () => {})
      setTimeout(async () => ctx.logger.info('title ' + JSON.stringify(await p.stateOf('s1', 'title'))), 300)
    }`, {
    models: { provider: 'cocode', model: 'Deepseek-v4.1-flash', providers: [{ id: 'cocode', name: 'CoCode' }] },
    onMsg: (m, write) => {
      if (m.t === 'ready') write({ t: 'event', session: { id: 's1', header: { id: 's1' } }, event: { seq: 1, type: 'session/title', data: { title: '自动标题' } } })
    },
    until: (_m, all) => logs(all).some((l) => l.startsWith('title '))
  });
  const l = logs(msgs);
  assert.ok(l.includes('empty {"values":{}}'), l.join('\n'));
  assert.ok(l.includes('unknown undefined'), l.join('\n'));
  const pick = '{"provider":"cocode","model":"Deepseek-v4.1-flash"}';
  assert.ok(l.includes(`model {"next":${pick},"lastUsed":${pick}}`), l.join('\n'));
  assert.ok(l.includes(`values {"modelSelection":{"next":${pick},"lastUsed":${pick}}}`), l.join('\n'));
  assert.ok(l.includes(`flat {"next":${pick},"lastUsed":${pick}}`), l.join('\n'));
  assert.ok(l.includes('title "自动标题"'), l.join('\n'));
});

test('runner: llm.resolveModelInfo asks the app and returns what it knows', async () => {
  const off = caps.register('llm', async (_ctx, method, args) => {
    assert.strictEqual(method, 'modelInfo');
    return { provider: args[0], model: args[1], inputModalities: ['text', 'image'], reasoning: { efforts: ['low', 'high'], defaultEffort: 'high' } };
  });
  try {
    const msgs = await runPlugin(`
      export async function apply(ctx) {
        ctx.logger.info('info ' + JSON.stringify(await ctx.llm.resolveModelInfo('cocode', 'Claude-Sonnet-5.5')))
      }`, { until: (_m, all) => all.some((m) => m.t === 'ready') && logs(all).some((l) => l.startsWith('info ')) });
    assert.ok(logs(msgs).includes('info {"provider":"cocode","model":"Claude-Sonnet-5.5","inputModalities":["text","image"],"reasoning":{"efforts":["low","high"],"defaultEffort":"high"}}'), logs(msgs).join('\n'));
  } finally {
    off();
  }
});

test('runner: scoped tools.restrict and tools.guard decide what one conversation may call', async () => {
  let sent = false;
  const msgs = await runPlugin(`
    export async function apply(ctx) {
      ctx.tools.register({ name: 'alpha', execute: () => 'A' })
      ctx.tools.register({ name: 'beta', execute: () => 'B' })
      const { agent } = await ctx.sessionController.resolveAgent('s1')
      // DSH: restrict/guard only exist on an agent's own context.
      let globalThrew = ''
      try { ctx.tools.restrict({ allow: ['alpha'] }) } catch (e) { globalThrew = e.message }
      const off = agent.ctx.tools.restrict({ allow: ['alpha'] })
      const stop = agent.ctx.tools.guard((exec) => (exec.arguments && exec.arguments.block ? '不行' : undefined))
      ctx.logger.info('ready ' + globalThrew + ' ' + typeof off + ' ' + typeof stop)
    }`, {
    onMsg: (m, write) => {
      if (m.t === 'log' && m.msg.startsWith('ready') && !sent) {
        sent = true;
        write({ t: 'invoke', id: 1, cap: 'tools', method: 'execute', args: ['alpha', {}, { sessionId: 's1' }] })
        write({ t: 'invoke', id: 2, cap: 'tools', method: 'execute', args: ['beta', {}, { sessionId: 's1' }] })
        write({ t: 'invoke', id: 3, cap: 'tools', method: 'execute', args: ['alpha', { block: true }, { sessionId: 's1' }] })
        write({ t: 'invoke', id: 4, cap: 'tools', method: 'execute', args: ['beta', {}, { sessionId: 'other' }] })
      }
    },
    until: (_m, all) => all.filter((x) => x.t === 'invoked').length === 4
  });
  const l = logs(msgs);
  assert.ok(l.some((x) => /^ready tools\.restrict\(\) requires a scoped context/.test(x)), l.join('\n'));
  const inv = Object.fromEntries(msgs.filter((m) => m.t === 'invoked').map((m) => [m.id, m]));
  assert.strictEqual(inv[1].value, 'A');
  assert.strictEqual(inv[2].value, '没有这个工具：beta');
  assert.strictEqual(inv[3].value, '不行');
  // Another conversation has no restriction: the same tool still runs there.
  assert.strictEqual(inv[4].value, 'B');
});

(async () => {
  for (const [name, fn] of pending) {
    try {
      await fn();
      passed++;
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 6).join('\n       ')}`);
    }
  }
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

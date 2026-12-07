'use strict';

/*
 * Capability layer for DSH plugin back-ends: the install-time compatibility
 * scan (inject forms, direct service use, network hints, node:sqlite), the
 * capability table and call protocol, and the runner's side of it — required
 * services gate apply(), optional ones and run-time lookups are reported, the
 * Cordis timer works, and call() round-trips through the app.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-caps-'));
process.env.CODEX_AGENT_HOME = HOME;

const caps = require('../src/main/plugin-capabilities.cjs');
const compat = require('../src/main/plugin-compat.cjs');
const I = require('../src/main/plugin-installer.cjs');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

const scanOf = (src, deps) => compat.evaluate(compat.scanSource(src), { dependencies: deps || {} });

// ---- static scan ----------------------------------------------------------------

test('inject: array is required, {required, optional} and map forms are read', () => {
  assert.deepStrictEqual(compat.parseInject('[', `'tools', "systemPrompt"`), { required: ['tools', 'systemPrompt'], optional: [] });
  assert.deepStrictEqual(compat.parseInject('{', `required: ['llm'], optional: ['timer']`), { required: ['llm'], optional: ['timer'] });
  assert.deepStrictEqual(compat.parseInject('{', ` llm: { required: false }, tools: { required: true }, timer: true`), { required: ['tools', 'timer'], optional: ['llm'] });
});

test('memory and fish plugins run fully; an IM bridge is blocked on DSH\'s gateway only', () => {
  const r = scanOf(`
    export const inject = ['systemPrompt', 'agents', 'timer', 'tools', 'webServer', 'sessions', 'llm', 'sessionTitle']
    export function apply(ctx) { ctx.tools.register(x); agent.ctx.systemPrompt.section({}) }`);
  assert.strictEqual(r.level, 'full');
  const fish = scanOf(`
    export const inject = ['sessionController', 'tools', 'webServer', 'connection']
    export function apply(ctx) { ctx.sessionController.create({ cwd }); ctx.get('workspaceRegistry') }`);
  assert.strictEqual(fish.level, 'full');
  const im = scanOf(`
    export const inject = ['connection', 'credentials', 'typertGateway']
    export function apply(ctx) { ctx.sessions.create({}) }`);
  assert.strictEqual(im.level, 'full');
  assert.deepStrictEqual(im.missingRequired, []);
  // Speech recognition is the IM-adjacent service CoCode still lacks.
  const speech = scanOf(`export const inject = ['typertGateway', 'speechToText']`);
  assert.strictEqual(speech.level, 'blocked');
  assert.deepStrictEqual(speech.missingRequired, ['speechToText']);
  const lines = compat.explain(speech).lines;
  assert.match(lines[0], /语音识别/);
  assert.doesNotMatch(lines[0], /保存账号凭据/);
  assert.doesNotMatch(lines[0], /给智能体添加工具|写入系统提示词|自己调用模型|自己开会话/);
  // A persona plugin (whale-persona shape) now runs fully.
  assert.strictEqual(scanOf(`export const inject = ['systemPrompt', 'webServer']\nctx.systemPrompt.section({ name: 'p', text: () => '' })`).level, 'full');
});

test('client-side inject lists and ctx.inject feature blocks are not required services', () => {
  const r = scanOf(`
    const inject = ["@deepseek-ai/dsh-client-ui-settings", "@deepseek-ai/dsh-client-ui-slots"]
    export const inject2 = 0
    export function apply(ctx) { ctx.webServer.register({}); ctx.inject(['jobs'], (c) => c.jobs.list()) }`);
  assert.strictEqual(r.level, 'partial');
  assert.deepStrictEqual(r.missingRequired, []);
  assert.deepStrictEqual(r.missingOptional, ['jobs']);
});

test('only provided services → full; ctx.get of an unknown name is an optional miss', () => {
  assert.strictEqual(scanOf(`export const inject = ['webServer', 'timer', 'logger']\nctx.settings.register('x')`).level, 'full');
  // A desktop pet (dsh-dafeiyu) injects `sessions` for the event stream only.
  assert.strictEqual(scanOf(`export const inject = ['sessions', 'settings']\nctx.on('session/event', f)`).level, 'full');
  assert.deepStrictEqual(scanOf(`export const inject = ['sessions']\nctx.sessions.create({ cwd })`).missingRequired, []);
  const r = scanOf(`ctx.get('somethingNew')`);
  assert.strictEqual(r.level, 'partial');
  assert.deepStrictEqual(r.missingOptional, ['somethingNew']);
  assert.match(compat.explain(r).lines[0], /暂时用不了：其他 DSH 服务（somethingNew）/);
  // Declared in inject, the same name is required.
  assert.deepStrictEqual(scanOf(`export const inject = ['somethingNew']\nctx.get('somethingNew')`).missingRequired, ['somethingNew']);
});

test('a service the plug-in publishes itself is not a missing host service', () => {
  // aureth-labs/dsh-aurabot-qq: ctx.provide('aurabot', …), read back by other plugins' docs.
  const r = scanOf(`
    export const inject = ['agents', 'webServer']
    export function apply(ctx) {
      ctx.provide('aurabot', { send() {} })
      ctx.get('aurabot')?.send({ text: 'done' })
    }`);
  assert.strictEqual(r.level, 'full');
  assert.deepStrictEqual(r.missingOptional, []);
  assert.ok(r.services.includes('agents'));
  assert.ok(!r.services.includes('aurabot'));
  // ctx.set is the same Cordis call; a host service provided by the plug-in is internal too.
  const s = scanOf(`ctx.set('timer', fakeTimer)\nctx.timer.setTimeout(f, 1)`);
  assert.strictEqual(s.level, 'full');
  assert.deepStrictEqual(s.services, []);
});

test('network: real hosts and IM SDKs count; licence / schema / repo links do not', () => {
  const r = scanOf(`
    // https://github.com/owner/repo  http://www.w3.org/2000/svg  https://json-schema.org/x
    fetch('https://api.bilibili.com/x/web-interface/nav')
    const ws = 'wss://api.sgroup.qq.com/websocket'`);
  assert.deepStrictEqual(r.domains, ['api.bilibili.com', 'api.sgroup.qq.com']);
  assert.strictEqual(r.network, true);
  // Network is a per-plugin grant, not a missing capability.
  assert.strictEqual(r.level, 'full');
  assert.match(compat.explain(r).lines.join('\n'), /需要在「设置 → 插件」里允许它联网/);
  assert.strictEqual(scanOf(`// see https://github.com/a/b`).network, false);
  assert.strictEqual(scanOf('', { '@tencent-connect/qqbot-nodejs': '^1' }).network, true);
  assert.strictEqual(scanOf(`import WebSocket from 'ws'`).network, true);
});

test('node:sqlite asks for Node 22; a DSH module CoCode lacks is named by its capability', () => {
  const r = scanOf(`import { DatabaseSync } from 'node:sqlite'\nimport { defineTool } from '@deepseek-ai/dsh-tools'\nimport SystemPrompt from '@deepseek-ai/dsh-system-prompt'`);
  assert.strictEqual(r.node22, true);
  assert.deepStrictEqual(r.missingOptional, ['@deepseek-ai/dsh-system-prompt']);
  assert.strictEqual(scanOf(`import { zstdDecompressSync } from 'node:zlib'`).node22, true, 'zstd needs Node 22.15+');
  assert.strictEqual(scanOf(`import { gunzipSync } from 'node:zlib'`).node22, false);
  assert.ok(compat.explain(r).lines.some((l) => /Node 22/.test(l)));
  assert.ok(compat.explain(r).lines.some((l) => /DSH 提示词模板模块/.test(l)));
});

test('installer: analyze() records compat for the back-end, summary() explains it', () => {
  const files = new Map([
    ['package.json', Buffer.from(JSON.stringify({ name: 'fish', version: '1.0.0', main: 'lib/index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }))],
    ['lib/index.js', Buffer.from(`import { x } from './more.js'\nexport const inject = ['webServer']\nexport function apply(ctx) {}`)],
    ['lib/more.js', Buffer.from(`export const x = () => ctx.typertGateway.invoke({}); fetch('https://api.bilibili.com/x')`)],
    ['test/ignored.js', Buffer.from(`ctx.tools.register()`)]
  ]);
  const info = I.analyze(files);
  assert.strictEqual(info.compat.level, 'full');
  assert.deepStrictEqual(info.compat.missingRequired, []);
  assert.deepStrictEqual(info.compat.domains, ['api.bilibili.com']);
  if (process.platform !== 'win32') {
    const s = I.summary(info);
    assert.ok(!s.notRun.length, s.notRun.join('\n'));
    assert.ok(s.later.some((x) => /后台代码：默认关闭/.test(x)), s.later.join('\n'));
    assert.ok(s.warnings.some((x) => /联网/.test(x)));
  }
});

// ---- capability table and call protocol -------------------------------------------

test('ready services are what the runner implements; every service maps to one capability', () => {
  assert.deepStrictEqual(caps.readyServices().sort(), ['agentDefaultModel', 'agentPresets', 'agents', 'attachments', 'commands', 'connection', 'credentials', 'fs', 'llm', 'logger', 'sessionController', 'sessionPersistence', 'sessionProjections', 'sessionTitle', 'sessions', 'settings', 'systemPrompt', 'timer', 'tools', 'typertGateway', 'userQuestions', 'webServer', 'workspaceController', 'workspaceRegistry']);
  const seen = new Set();
  for (const c of caps.CAPABILITIES) for (const s of c.services) { assert.ok(!seen.has(s), `${s} listed twice`); seen.add(s); }
  assert.deepStrictEqual(caps.describe(['tools', 'systemPrompt', 'tools', 'zzz']), ['给智能体添加工具', '写入系统提示词（人设、记忆）', '其他 DSH 服务（zzz）']);
});

test('call: a capability without a handler answers ENOCAP; a handler gets the caller and its args', async () => {
  const none = await caps.call({ dir: 'p' }, { t: 'call', id: 7, cap: 'credentials', method: 'resolve', args: [] });
  assert.deepStrictEqual(none, { t: 'result', id: 7, ok: false, error: { code: 'ENOCAP', message: 'CoCode 还没有提供「保存账号凭据」' } });
  const off = caps.register('llm', async (ctx, method, args) => {
    if (method === 'boom') throw Object.assign(new Error('nope'), { code: 'EBUDGET' });
    return { who: ctx.dir, method, args };
  });
  try {
    assert.deepStrictEqual(await caps.call({ dir: 'p' }, { id: 1, cap: 'llm', method: 'stream', args: [1, 'a'] }), { t: 'result', id: 1, ok: true, value: { who: 'p', method: 'stream', args: [1, 'a'] } });
    assert.deepStrictEqual(await caps.call({ dir: 'p' }, { id: 2, cap: 'llm', method: 'boom' }), { t: 'result', id: 2, ok: false, error: { code: 'EBUDGET', message: 'nope' } });
  } finally {
    off();
  }
  assert.throws(() => caps.register('nope', () => {}), /unknown capability/);
});

// ---- runner (no sandbox: protocol only) ---------------------------------------------

const RUNNER = path.join(__dirname, '..', 'src', 'plugin-host', 'runner.mjs');

/** Start the runner on `source` and collect its protocol messages; `onMsg` may answer. */
function runPlugin(source, { onMsg, until, ms = 8000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-caps-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-caps-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), source);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const msgs = [];
  const write = (m) => child.stdin.writable && child.stdin.write(JSON.stringify(m) + '\n');
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout; got ${JSON.stringify(msgs)}`)); }, ms);
    const finish = () => { clearTimeout(timer); write({ t: 'stop' }); resolve(msgs); };
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        msgs.push(m);
        if (onMsg) onMsg(m, write);
        if (until(m, msgs)) finish();
      }
    });
    child.on('exit', () => { clearTimeout(timer); resolve(msgs); });
    write({ t: 'init', name: 'p', config: {}, services: caps.readyServices(), known: caps.knownServices() });
  });
}

test('runner: a required service CoCode lacks stops apply() and is reported', async () => {
  const msgs = await runPlugin(`
    export const inject = { required: ['webServer', 'speechToText'], optional: ['jobs', 'credentials'] }
    export function apply() { throw new Error('should not run') }`, { until: (m) => m.t === 'missing' });
  const missing = msgs.find((m) => m.t === 'missing');
  assert.deepStrictEqual(missing, { t: 'missing', required: ['speechToText'], optional: ['jobs'] });
  assert.ok(!msgs.some((m) => m.t === 'ready' || m.t === 'fatal'));
});

test('runner: optional / run-time lookups are reported once; timer and call() work', async () => {
  const msgs = await runPlugin(`
    export const inject = { required: ['timer'], optional: ['speechToText'] }
    export function apply(ctx) {
      ctx.get('speechToText'); ctx.get('speechToText'); void ctx.jobs
      ctx.timer.setTimeout(() => ctx.logger.info('tick'), 10)
      globalThis.__cocodeHost.call('session', 'create', ['p'])
        .then((v) => ctx.logger.info('got ' + JSON.stringify(v)))
      globalThis.__cocodeHost.call('credentials', 'resolve', [])
        .catch((e) => ctx.logger.info('err ' + e.code))
    }`, {
    onMsg: (m, write) => {
      if (m.t !== 'call') return;
      write(m.cap === 'session' ? { t: 'result', id: m.id, ok: true, value: ['m1'] } : { t: 'result', id: m.id, ok: false, error: { code: 'ENOCAP', message: 'x' } });
    },
    until: (_m, all) => ['tick', 'got ["m1"]', 'err ENOCAP'].every((s) => all.some((x) => x.t === 'log' && x.msg === s))
  });
  assert.ok(msgs.some((m) => m.t === 'ready'));
  const wants = msgs.filter((m) => m.t === 'want').map((m) => m.service);
  assert.deepStrictEqual(wants, ['speechToText', 'jobs']);
  assert.deepStrictEqual(msgs.filter((m) => m.t === 'call').map((m) => [m.cap, m.method]), [['session', 'create'], ['credentials', 'resolve']]);
});

(async () => {
  for (const [name, fn] of pending) {
    try {
      await fn();
      passed++;
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 4).join('\n       ')}`);
    }
  }
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

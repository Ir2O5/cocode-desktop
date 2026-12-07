'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { test, after } = require('node:test');
const { normalizeConcurrency, childLimit, codexThreadLimit, limitPrompt } = require('../src/main/subagent-limits.cjs');
const { patchSubagentLimit } = require('../src/main/gemini-engine/subagent-limit.cjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-subagent-limits-'));
process.env.CODEX_AGENT_HOME = home;
const runtime = require('../src/main/claude-engine/runtime.cjs');
after(() => fs.rmSync(home, { recursive: true, force: true }));

test('unlimited is the default, saved limits do not opt users in, custom limits exceed 8', () => {
  assert.equal(childLimit({ subagentConcurrency: 4 }), 0);
  assert.equal(codexThreadLimit({ subagentConcurrency: 4 }), Number.MAX_SAFE_INTEGER);
  assert.equal(childLimit({ subagentLimitEnabled: true, subagentConcurrency: 57 }), 56);
  assert.equal(codexThreadLimit({ subagentLimitEnabled: true, subagentConcurrency: 57 }), 56);
  for (const value of [NaN, Infinity, -Infinity, undefined, null, '', 0, -3, 'bad']) {
    assert.equal(normalizeConcurrency(value), 4, String(value));
  }
  assert.equal(normalizeConcurrency(1), 2);
  assert.equal(normalizeConcurrency('10.9'), 10);
  assert.equal(normalizeConcurrency(Number.MAX_VALUE), Number.MAX_SAFE_INTEGER);
  assert.match(limitPrompt({}), /without a configured concurrency limit/);
});

test('Claude copies its helper outside the auto-discovered plugin directory and passes the limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-claude-limit-'));
  try {
    runtime.installCompatPlugin(dir, false);
    const configDir = path.join(dir, 'home/config/opencode');
    assert.ok(fs.existsSync(path.join(configDir, 'cocode-subagent-limit.mjs')));
    assert.match(fs.readFileSync(path.join(configDir, 'plugins/cocode-compat.js'), 'utf8'), /\.\.\/cocode-subagent-limit\.mjs/);
    const config = runtime.buildConfig({ mode: 'default', models: [], baseURL: 'http://x', apiKey: 'test', prompt: '' });
    assert.equal(runtime.processEnv(config, { COCODE_SUBAGENT_LIMIT: '7' }, dir).COCODE_SUBAGENT_LIMIT, '0');
    assert.equal(runtime.processEnv(config, {}, dir, { subagentLimitEnabled: true, subagentConcurrency: 20 }).COCODE_SUBAGENT_LIMIT, '19');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function claudeGuard(limit) {
  const { subagentGuard } = await import(pathToFileURL(path.join(__dirname, '../src/main/claude-engine/cocode-subagent-limit.mjs')));
  const parents = { child: 'root', grandchild: 'child' };
  const client = { session: { get: async ({ path: p }) => ({ data: { id: p.id, parentID: parents[p.id] } }) } };
  return subagentGuard(client, limit);
}
const task = (callID, sessionID = 'root') => ({ tool: 'task', callID, sessionID });

test('Claude atomically reserves slots across parallel hooks and nested agents, isolated per root', async () => {
  const guard = await claudeGuard(2);
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => guard.before(task(String(i)))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 18);
  await assert.rejects(guard.before(task('nested', 'child')), /limit reached/);
  await guard.before(task('separate', 'other-conversation'));
  guard.release(task('0'));
  await guard.before(task('nested', 'child'));
  await assert.rejects(guard.before(task('grandchild', 'grandchild')), /limit reached/);
  guard.release(task('nested', 'child'));
  await guard.before(task('grandchild', 'grandchild'));
});

test('Claude releases completed, failed, cancelled and deleted tasks without leaking slots', async () => {
  for (const event of [
    { type: 'message.part.updated', properties: { part: { type: 'tool', sessionID: 'root', callID: 'a', state: { status: 'error' } } } },
    { type: 'message.part.updated', properties: { part: { type: 'tool', sessionID: 'root', callID: 'a', state: { status: 'completed' } } } },
    { type: 'session.status', properties: { sessionID: 'root', status: { type: 'idle' } } },
    { type: 'session.error', properties: { sessionID: 'root' } },
    { type: 'session.deleted', properties: { info: { id: 'root' } } }
  ]) {
    const guard = await claudeGuard(1);
    await guard.before(task('a'));
    await assert.rejects(guard.before(task('b')), /limit reached/);
    guard.event(event);
    await guard.before(task('b'));
    guard.release(task('b'));
    guard.release(task('b'));
    await guard.before(task('c'));
  }
});

test('Claude unlimited bypasses accounting; normal tools do not occupy slots', async () => {
  const guard = await claudeGuard(0);
  await Promise.all(Array.from({ length: 100 }, (_, i) => guard.before(task(String(i)))));
  const limited = await claudeGuard(1);
  await limited.before({ ...task('shell'), tool: 'bash' });
  await limited.before(task('child'));
});

function geminiFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-limit-'));
  const file = path.join(dir, 'chunk-fixture.js');
  fs.writeFileSync(file, `var DelegateInvocation = class extends BaseToolInvocation {
  async execute(options) {
    return await options.run();
  }
};
globalThis.Invocation = DelegateInvocation;
`);
  assert.equal(patchSubagentLimit(dir), 1);
  const source = fs.readFileSync(file, 'utf8');
  assert.equal(patchSubagentLimit(dir), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
  const env = { COCODE_SUBAGENT_LIMIT: '2' };
  const context = { BaseToolInvocation: class {}, process: { env } };
  vm.runInNewContext(source, context);
  fs.rmSync(dir, { recursive: true, force: true });
  const config = {};
  return {
    env,
    invocation(root = config) {
      const i = new context.Invocation();
      i.context = { config: root };
      return i;
    }
  };
}

test('Gemini executes only the configured number concurrently, per conversation', async () => {
  const { invocation } = geminiFixture();
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const a = invocation().execute({ run: () => waiting });
  const b = invocation().execute({ run: () => waiting });
  await assert.rejects(invocation().execute({ run: () => 'overflow' }), /limit reached/);
  assert.equal(await invocation({}).execute({ run: () => 'other root' }), 'other root');
  release('done');
  assert.deepEqual(await Promise.all([a, b]), ['done', 'done']);
  assert.equal(await invocation().execute({ run: () => 'new child' }), 'new child');
});

test('Gemini releases on native failure/cancellation and unlimited permits fan-out above 8', async () => {
  const { invocation, env } = geminiFixture();
  for (let i = 0; i < 5; i++) {
    await assert.rejects(invocation().execute({ run: () => { throw new Error('native failure'); } }), /native failure/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(invocation().execute({ abortSignal: controller.signal, run: () => 'must not run' }));
  }
  env.COCODE_SUBAGENT_LIMIT = '0';
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const children = Array.from({ length: 100 }, () => invocation().execute({ run: () => waiting }));
  release('done');
  assert.equal((await Promise.all(children)).length, 100);
});

test('Gemini fails closed when an enabled limit cannot be patched into the engine', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-limit-missing-'));
  try {
    assert.throws(() => patchSubagentLimit(dir), /未找到兼容/);
    fs.writeFileSync(path.join(dir, 'chunk-new.js'), 'var DelegateInvocation = class extends BaseToolInvocation {\n};');
    assert.throws(() => patchSubagentLimit(dir), /anchor not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('all three channels invalidate their configuration when the limiter changes; UI accepts arbitrary integers', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');
  assert.match(main, /const routingChanged = \[[^\n]*'subagentConcurrency'[^\n]*'subagentLimitEnabled'/);
  const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer/settings.js'), 'utf8');
  assert.match(renderer, /type: 'number', title: tr\('并发上限'\), min: '2'/);
  assert.match(renderer, /toggle\(settings.subagentLimitEnabled === true/);
  assert.doesNotMatch(renderer, /for \(const n of \[2, 3, 4, 6, 8\]\)/);
  const gemini = fs.readFileSync(path.join(__dirname, '../src/main/gemini-engine/index.cjs'), 'utf8');
  assert.match(gemini, /patchSubagentLimit\(path.dirname\(bin\)\)/);
  assert.match(gemini, /COCODE_SUBAGENT_LIMIT: String/);
});

test('settings UI starts disabled, persists the toggle and custom values, and retains the number when switched off', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings.js'), 'utf8');
  const start = source.indexOf("    const concInput = h('input.text-input.compact-select'");
  const end = source.indexOf('    root.appendChild(agents);', start);
  const settings = { subagentConcurrency: 4, subagentLimitEnabled: false };
  const rows = [];
  const writes = [];
  vm.runInNewContext(source.slice(start, end), {
    settings, Number, String,
    tr: (value) => value,
    h: (_tag, props) => ({ ...props, events: {}, addEventListener(name, fn) { this.events[name] = fn; } }),
    settingRow: (label, help, control) => ({ label, help, control }),
    toggle: (on, change) => ({ on, change }),
    agents: { appendChild: (row) => rows.push(row) },
    save: async (patch) => { writes.push(patch); return { ...settings, ...patch }; }
  });
  const toggle = rows.find((r) => r.label === '子智能体上限').control;
  const input = rows.find((r) => r.label === '并发上限').control;
  assert.equal(toggle.on, false);
  assert.equal(input.disabled, true);
  assert.equal(writes.length, 0);
  await toggle.change(true);
  assert.equal(input.disabled, false);
  assert.equal(settings.subagentLimitEnabled, true);
  input.value = '57';
  await input.events.change();
  assert.equal(settings.subagentConcurrency, 57);
  assert.equal(input.value, '57');
  for (const invalid of ['', '1', '1.5', 'bad', String(Number.MAX_SAFE_INTEGER + 1)]) {
    input.value = invalid;
    await input.events.change();
    assert.equal(input.value, '57');
  }
  await toggle.change(false);
  assert.equal(input.disabled, true);
  assert.equal(settings.subagentConcurrency, 57);
  assert.equal(writes.length, 3);
});

'use strict';

/*
 * Gemini's native toolset is offered once before the first Gemini message and
 * only ever runs Gemini models. These checks keep the scope, the "do not send
 * yet" gate, and the engine wiring from drifting.
 *
 * Run: node test/gemini-toolset.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

let passed = 0;
const failures = [];
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const APP = read('src/renderer/app.js');
const MAIN = read('src/main.cjs');
const ENGINE = read('src/main/gemini-engine/index.cjs');

test('Gemini is built in: no install offer, no switch, every Gemini send goes native', () => {
  assert.ok(/GEMINI_MODEL_RE = \/gemini\|gemma\|双子\/i/.test(APP));
  assert.ok(!/offerGeminiToolset|GEMINI_TOOLSET_TIP_KEY|去设置安装/.test(APP), 'the install dialog is gone');
  assert.ok(!/geminiNative/.test(APP.replace(/geminiNativeModel/g, '')), 'the old switch no longer gates sends');
  assert.ok(!/geminiEngineSwitch|geminiNative/.test(read('src/renderer/native-tools.js')));
  assert.ok(/'Gemini CLI（内置）'/.test(read('src/renderer/native-tools.js')));
});

test('only Gemini models reach the native engine, after the built-in copy is prepared', () => {
  const fn = MAIN.slice(MAIN.indexOf('function wantsGemini'), MAIN.indexOf('function geminiNeedsEngine') > 0 ? MAIN.indexOf('function geminiNeedsEngine') : MAIN.indexOf('function claudeNeedsEngine'));
  assert.ok(/\.id !== 'gemini'\) return false;/.test(fn));
  assert.ok(/Boolean\(binary\) && geminiRuntime\.supports/.test(fn));
  assert.ok(/await ensureGeminiEngine\(\)/.test(MAIN));
  assert.ok(/nativeTools\.ensureEngine\('gemini-cli'\)/.test(MAIN));
  assert.ok(!/'geminiNative'/.test(MAIN), 'the setting can no longer switch it off');
  assert.ok(/const mcpServers = require\('\.\/main\/mcp\/servers\.cjs'\)/.test(MAIN), 'geminiDeps must import mcpServers');
  assert.ok(/engines\/gemini-cli/.test(read('package.json')), 'the installer ships the bundle');
});

test('ensureEngine unpacks the bundled archive once and keeps a current install', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-engine-'));
  const bundle = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-bundle-'));
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-src-'));
  fs.writeFileSync(path.join(src, 'cocode-launch.mjs'), 'console.log(1)\n');
  fs.mkdirSync(path.join(bundle, 'gemini-cli', 'v1'), { recursive: true });
  const zip = path.join(bundle, 'gemini-cli', 'v1', 'g.zip');
  require('child_process').execFileSync('zip', ['-q', '-j', zip, path.join(src, 'cocode-launch.mjs')]);
  const sha = require('crypto').createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ tools: [{ id: 'gemini-cli', version: 'v1', revision: 'r1', runtime: 'electron-node', files: { any: { url: 'gemini-cli/v1/g.zip', size: fs.statSync(zip).size, sha256: sha, format: 'zip', entry: 'cocode-launch.mjs' } } }] }));
  const Module = require('module');
  const load = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? { shell: {}, net: null } : load.call(this, req, ...rest); };
  process.env.CODEX_AGENT_HOME = home;
  const { NativeTools, BUILT_IN } = require('../src/main/native-tools.cjs');
  Module._load = load;
  assert.ok(BUILT_IN.has('gemini-cli'));
  const nt = new NativeTools({ app: {}, auth: {}, gatewayProxy: {}, bundledDir: bundle });
  nt.install = async () => { throw new Error('must not hit the network'); };
  const [a, b] = await Promise.all([nt.ensureEngine('gemini-cli'), nt.ensureEngine('gemini-cli')]);
  assert.strictEqual(a, b);
  assert.ok(a && fs.existsSync(a) && a.startsWith(home));
  const stamp = fs.statSync(a).mtimeMs;
  assert.strictEqual(await nt.ensureEngine('gemini-cli'), a);
  assert.strictEqual(fs.statSync(a).mtimeMs, stamp, 'a current install is not unpacked again');
});

test('the engine is Gemini-only and advertises itself as such', () => {
  assert.ok(/modelProvider: 'cocode-gemini'/.test(ENGINE));
  assert.ok(/engine: 'gemini'/.test(ENGINE));
  assert.ok(/内置的 Gemini 原生工具集还没有准备好/.test(ENGINE));
});

test('Gemini CLI authenticates through the loopback gateway, not Google', () => {
  const RUNTIME = read('src/main/gemini-engine/runtime.cjs');
  assert.ok(/methodId: 'gateway'/.test(ENGINE), 'ACP authenticate must select the gateway method');
  assert.ok(/'api-key': ep\.apiKey/.test(ENGINE), 'the loopback key travels in authenticate meta');
  assert.ok(/gateway: \{ baseUrl: ep\.origin \}/.test(ENGINE), 'the loopback base URL travels in authenticate meta');
  assert.ok(/GEMINI_DEFAULT_AUTH_TYPE: 'gateway'/.test(ENGINE));
  assert.ok(/selectedType: 'gateway'/.test(RUNTIME));
  assert.ok(!/selectedType: 'gemini-api-key'/.test(RUNTIME), 'the Google-direct auth branch must not come back');
});

test('running inserts go into the live turn first, with a queued fallback', () => {
  assert.ok(/case 'turn\/steer'/.test(ENGINE));
  assert.ok(/request\('session\/inject'/.test(ENGINE));
  assert.ok(/return \{ injected: true \}/.test(ENGINE));
  assert.ok(/st\.steer = \(st\.steer \|\| \[\]\)\.concat\(input\)/.test(ENGINE));
  assert.ok(/const queued = status === 'completed' && st\.steer/.test(ENGINE));
  assert.ok(/_noUserItem: true, model: st\.model/.test(ENGINE));
});

test('the Gemini bundle build requires the ACP patches and ships only its current revision', () => {
  const patch = read('native-tools/patch-gemini-acp.cjs');
  assert.ok(/session\/inject/.test(patch));
  assert.ok(/pendingHints/.test(patch));
  assert.ok(/async extMethod\(method, params\)/.test(patch));
  assert.ok(/patchGeminiAcp\(work, \{ requireCostSession: true, requireStreamRetry: true \}\)/.test(read('native-tools/build.cjs')));
  const gemini = JSON.parse(read('native-tools/tools.json')).tools.find((tool) => tool.id === 'gemini-cli');
  assert.match(gemini.revision, /^cocode-acp-inject-\d+$/);
  assert.ok(Number(gemini.revision.split('-').at(-1)) >= 12, 'session/fork requires a new revision');
  const zip = `${gemini.id}/${gemini.version}/${gemini.id}-${gemini.version}-${gemini.revision}.zip`;
  const resources = JSON.parse(read('package.json')).build.extraResources;
  assert.deepStrictEqual(resources.filter((r) => r.to.startsWith('engines/gemini-cli')), [
    { from: `native-tools/out/${zip}`, to: `engines/${zip}` }
  ]);
});

test('the bundle patch gives CoCode model ids the Gemini 3 tool definitions', () => {
  const { apply } = require('../native-tools/patch-gemini-acp.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-family-'));
  const family = `function getToolFamily(modelId) {
  if (!modelId) {
    return "default-legacy";
  }
  if (isGemini3Model(modelId)) {
    return "gemini-3";
  }
  return "default-legacy";
}
`;
  fs.writeFileSync(path.join(dir, 'chunk-A.js'), `${family}let { executable, argsPrefix, shell } = getShellConfiguration();\n    const resolvedExecutable = resolveExecutable(executable) ?? executable;\n    const guardedCommand = ensurePromptvarsDisabled(commandToExecute, shell);\n    baseEnv["GIT_CONFIG_COUNT"] = gitConfigCount.toString();\n    const remainingTokenCount = tokenLimit(modelForLimitCheck) - this.getChat().getLastPromptTokenCount();\n`);
  fs.writeFileSync(path.join(dir, 'gemini-A.js'), 'session/inject\n');
  apply(dir);
  const src = fs.readFileSync(path.join(dir, 'chunk-A.js'), 'utf-8');
  const getToolFamily = new Function('isGemini3Model', `${src.slice(0, src.indexOf('let {'))}; return getToolFamily;`)((m) => /^gemini-3(\.|-|$)/.test(m));
  assert.strictEqual(getToolFamily('Gemini-3.8-flash'), 'gemini-3');
  assert.strictEqual(getToolFamily('gemini-3.8-flash'), 'gemini-3');
  assert.strictEqual(getToolFamily('Gemini-2.5-pro'), 'default-legacy');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cocode-patches.json'), 'utf-8')).toolFamily, 1);
  apply(dir);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'chunk-A.js'), 'utf-8'), src, 'patching twice changes nothing');
});

test('Gemini CLI helpers run on the conversation model, never on ids the gateway rejects', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  const cfg = runtime.modelConfigsFor('Gemini-3.8-flash');
  const swapped = new Map(cfg.customOverrides.map((o) => [o.match.model, o.modelConfig.model]));
  for (const m of ['gemini-3-flash-preview', 'gemini-3-pro-preview', 'gemini-2.5-flash-lite', 'flash-lite']) {
    assert.strictEqual(swapped.get(m), 'Gemini-3.8-flash', `${m} is redirected`);
  }
  assert.ok(!cfg.aliases.base, 'helpers extending base keep their own thinking budget');
  assert.strictEqual(cfg.aliases['chat-base'].modelConfig.generateContentConfig.thinkingConfig.thinkingLevel, 'HIGH');
  assert.strictEqual(cfg.aliases['gemini-3.8-flash'].modelConfig.model, 'Gemini-3.8-flash');
  assert.ok(!runtime.modelConfigsFor('gemini-3.5-flash').customOverrides.some((o) => o.match.model === 'gemini-3.5-flash'), 'the model is not redirected to itself');
});

test('a different provider selected in the global picker never becomes the Gemini helper model', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  for (const id of ['GPT-6.2-Sol', 'Deepseek-v4.1-flash']) {
    const cfg = runtime.modelConfigsFor(id);
    assert.ok(!cfg.customOverrides?.length);
    assert.equal(cfg.aliases[id], undefined);
  }
});

test('revert and compact reset the ACP session but keep the public thread id', () => {
  assert.ok(/canRevert: true/.test(ENGINE));
  assert.ok(/case 'thread\/revert': return this\._revert\(params\)/.test(ENGINE));
  assert.ok(/case 'thread\/compact\/start': return this\._compact\(params\)/.test(ENGINE));
  assert.ok(/id: rid\('gth'\)/.test(ENGINE));
  assert.ok(/acpId: res\.sessionId/.test(ENGINE));
  assert.ok(/t\.pendingContext = digest \|\| ''/.test(ENGINE));
  assert.ok(/<previous_conversation>/.test(ENGINE));
});

test('project-level Gemini settings with executables are refused', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-settings-'));
  fs.mkdirSync(path.join(dir, '.gemini'), { recursive: true });
  const file = path.join(dir, '.gemini', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark' }));
  assert.strictEqual(runtime.unsafeProjectSettings(dir), '');
  assert.strictEqual(runtime.blockingProjectSettings(dir), '');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { x: { command: 'echo' } } }));
  assert.strictEqual(runtime.unsafeProjectSettings(dir), 'MCP 服务器');
  assert.strictEqual(runtime.blockingProjectSettings(dir), 'MCP 服务器');
  fs.writeFileSync(file, JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
  assert.strictEqual(runtime.unsafeProjectSettings(dir), '认证方式');
  assert.strictEqual(runtime.blockingProjectSettings(dir), '');
  fs.writeFileSync(file, JSON.stringify({ hooks: { BeforeTool: [] } }));
  assert.strictEqual(runtime.unsafeProjectSettings(dir), '', 'empty hook arrays are not executable');
  assert.strictEqual(runtime.blockingProjectSettings(dir), '');
  fs.writeFileSync(file, JSON.stringify({
    hooks: { BeforeTool: [{ matcher: 'write_file', hooks: [{ type: 'command', command: 'echo' }] }] }
  }));
  assert.strictEqual(runtime.unsafeProjectSettings(dir), '钩子');
  assert.strictEqual(runtime.blockingProjectSettings(dir), '', 'hooks are suppressed, not blocked');
  fs.writeFileSync(path.join(dir, '.gemini', '.env'), 'GEMINI_API_KEY=secret\n');
  assert.strictEqual(runtime.inspectProjectSettings(dir).blocking, '环境变量文件');
});

test('native engine suppresses project hooks instead of refusing the conversation', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  assert.strictEqual(runtime.systemSettings().hooksConfig.enabled, false);
  assert.strictEqual(runtime.systemSettings().admin.extensions.enabled, false);
  assert.strictEqual(runtime.systemSettings().security.auth.selectedType, 'gateway');
  assert.ok(ENGINE.includes('GEMINI_CLI_SYSTEM_SETTINGS_PATH: runtime.writeSystemSettings()'));
  assert.ok(ENGINE.includes('_assertProjectSettings'));
  assert.ok(ENGINE.includes('_noticeProjectSettings'));
  assert.ok(ENGINE.includes('blockingProjectSettings'));
  assert.ok(!/unsafeProjectSettings\([^)]+\);\s*if \(unsafe\) throw/.test(ENGINE), 'hooks no longer hard-fail the turn');
  assert.ok(ENGINE.includes('为安全起见，原生引擎不会加载这些配置，对话将继续。'));
  assert.ok(MAIN.includes("这条消息改用通用工具发送"), 'MCP/.env start failures still fall back to codex');
});

test('Gemini CLI compresses at the app\'s compaction point, not its own 50%', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  assert.strictEqual(runtime.compressionThreshold({ contextWindow: 1000000, autoCompactPercent: 80, model: 'gemini-3.8-flash' }), Number((760000 / 1048576).toFixed(4)));
  assert.ok(/compressionThreshold: compressionThreshold\(s\)/.test(read('src/main/gemini-engine/runtime.cjs')));
  assert.ok(/'autoCompactPercent' in clean\) && gemini/.test(MAIN), 'a new threshold restarts the Gemini process');
});

test('Gemini conversations are searchable', () => {
  assert.ok(/engines', 'gemini', 'turns'/.test(read('src/main/thread-search.cjs')));
});

test('Gemini CLI no longer injects its Git workflow or opens checkpoint repos', () => {
  const runtime = read('src/main/gemini-engine/runtime.cjs');
  assert.ok(/GEMINI_PROMPT_GIT: '0'/.test(ENGINE), "the CLI's # Git Repository prompt section is switched off");
  assert.ok(/checkpointing: \{ \.\.\.\(\(settings\.general \|\| \{\}\)\.checkpointing \|\| \{\}\), enabled: false \}/.test(runtime));
  assert.ok(/general: \{\s*\.\.\.\(settings\.general \|\| \{\}\),\s*checkpointing:/.test(runtime), 'checkpointing is pinned under general');
});

test('the native engine tells Gemini on Windows that its shell is PowerShell', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  assert.strictEqual(runtime.windowsShellNotes('darwin'), '');
  const notes = runtime.windowsShellNotes('win32');
  assert.ok(/PowerShell/.test(notes) && /no `&&`/.test(notes));
  assert.ok(/office ppt from-md/.test(read('src/main/prompts/models/gemini.core.md')), 'Office decks go through from-md by default');
});

test('google_web_search is excluded and the context points at the shell search', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  const text = fs.readFileSync(path.join(__dirname, '..', 'src/main/gemini-engine/runtime.cjs'), 'utf-8');
  assert.ok(/exclude: .*google_web_search/.test(text), 'the tool the gateway cannot serve is excluded');
  assert.ok(/exclude: .*read_many_files/.test(text), 'folder-wide reads are disabled at the tool layer');
  assert.ok(text.includes('Use the shell command `websearch`'));
  assert.ok(typeof runtime.writeContext === 'function');
});

test('Gemini global context stays byte-identical across local midnight', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-context-'));
  const script = `
    const assert = require('assert/strict');
    const fs = require('fs');
    const runtime = require(process.argv[1]);
    const RealDate = Date;
    let clock = new RealDate(2026, 10, 24, 23, 59).getTime();
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [clock])); }
      static now() { return clock; }
    };
    const settings = { developerInstructions: 'Preserve my standing instructions.' };
    runtime.writeContext(settings);
    const before = fs.readFileSync(runtime.PROMPT_FILE);
    clock = new RealDate(2026, 10, 25, 0, 1).getTime();
    runtime.writeContext(settings);
    const after = fs.readFileSync(runtime.PROMPT_FILE);
    assert.ok(after.equals(before), 'global context changed across local midnight');
    const text = after.toString('utf-8');
    assert.ok(text.includes('Preserve my standing instructions.'));
    assert.ok(text.includes('\`date\` on macOS/Linux'));
    assert.ok(text.includes('\`Get-Date\` in PowerShell on Windows'));
  `;
  try {
    require('child_process').execFileSync(process.execPath,
      ['-e', script, path.join(ROOT, 'src/main/gemini-engine/runtime.cjs')],
      { env: { ...process.env, CODEX_AGENT_HOME: home } });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

(async () => {
  for (const { name, fn } of tests) {
    try { await fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
    catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
  }
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

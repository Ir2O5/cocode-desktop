'use strict';

/*
 * Windows 只读 / 默认权限 for the Gemini and Claude native engines.
 * The behaviour of `codex sandbox` itself was checked on a real Windows 11 ARM64
 * machine; these tests guard the wiring that depends on it.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { isReleaseCheckout } = require('./artifact-policy.cjs');

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

function withPlatform(value, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value });
  const restore = () => Object.defineProperty(process, 'platform', original);
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

test('Gemini: Windows restricted modes need the shell-patched CLI', () => {
  const runtime = require('../src/main/gemini-engine/runtime.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-bundle-'));
  const bin = path.join(dir, 'cocode-launch.mjs');
  withPlatform('win32', () => {
    assert.strictEqual(runtime.supports('fullAccess', bin), true);
    assert.strictEqual(runtime.supports('default', bin), false, 'no marker: stay on codex');
    fs.writeFileSync(path.join(dir, 'cocode-patches.json'), JSON.stringify({ inject: true, winSandbox: 1 }));
    assert.strictEqual(runtime.supports('default', bin), true);
    assert.strictEqual(runtime.supports('readOnly', bin), true);
    assert.strictEqual(runtime.supports('readOnly', null), false);
    assert.strictEqual(runtime.shellFor({}, 'default'), null, 'Windows has no PATH shim');
  });
  withPlatform('darwin', () => assert.strictEqual(runtime.supports('readOnly'), true));
});

test('Gemini: the shell patch wraps the spawn in codex sandbox and fails closed', () => {
  const { apply } = require('../native-tools/patch-gemini-acp.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-gemini-patch-'));
  fs.writeFileSync(path.join(dir, 'chunk-TEST.js'), [
    '    let { executable, argsPrefix, shell } = getShellConfiguration();',
    '    const resolvedExecutable = resolveExecutable(executable) ?? executable;',
    '    const guardedCommand = ensurePromptvarsDisabled(commandToExecute, shell);',
    '    baseEnv["GIT_CONFIG_COUNT"] = gitConfigCount.toString();',
    '    const remainingTokenCount = tokenLimit(modelForLimitCheck) - this.getChat().getLastPromptTokenCount();',
    'async function createContentGenerator(config2, gcConfig, sessionId) {',
    '      const httpOptions = { headers };',
    '      if (baseUrl) {',
    '        httpOptions.baseUrl = baseUrl;',
    '      }',
    '}',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'gemini-TEST.js'), [
    'var GeminiAgent = class {',
    '  async setSessionMode(params) {}',
    '};',
    'var Session = class {',
    '  pendingPrompt = null;',
    '  commandHandler = new CommandHandler();',
    '  async prompt(params) {',
    '    this.pendingPrompt?.abort();',
    '    while (true) {',
    '      turnCount++;',
    '      if (maxTurns >= 0 && turnCount > maxTurns) {',
    '      }',
    '    }',
    '  }',
    '};',
    ''
  ].join('\n'));
  apply(dir, { requireCostSession: true });
  const chunk = fs.readFileSync(path.join(dir, 'chunk-TEST.js'), 'utf-8');
  assert.ok(/argsPrefix = \[\.\.\.cocodeWin\.args, "--", executable, \.\.\.argsPrefix\]/.test(chunk));
  assert.ok(/executable = cocodeWin\.executable/.test(chunk));
  assert.ok(/JSON\.parse\(process\.env\.COCODE_WIN_SANDBOX\)/.test(chunk), 'a bad value throws instead of running unsandboxed');
  assert.ok(chunk.indexOf('cocodeWin') < chunk.indexOf('resolveExecutable'), 'wrapped before the executable is resolved');
  assert.match(chunk, /baseUrl === process\.env\.COCODE_GEMINI_COST_ORIGIN.*\n.*headers\["x-cocode-cost-session"\] = sessionId/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cocode-patches.json'), 'utf-8')), { inject: true, winSandbox: 1, contextOverflowFix: 1, thoughtFormat: 1 });
  apply(dir, { requireCostSession: true });
  assert.strictEqual((fs.readFileSync(path.join(dir, 'chunk-TEST.js'), 'utf-8').match(/const cocodeWin/g) || []).length, 1, 'idempotent');
  assert.strictEqual((fs.readFileSync(path.join(dir, 'chunk-TEST.js'), 'utf-8').match(/x-cocode-cost-session/g) || []).length, 1);
});

test('win-sandbox builds a codex sandbox call with unelevated mode and writable roots', () => {
  const { sandboxArgs } = require('../src/main/win-sandbox.cjs');
  const args = sandboxArgs(['-c', 'sandbox_mode="workspace-write"'], ['C:\\work\\out']);
  assert.strictEqual(args[0], 'sandbox');
  assert.deepStrictEqual(args.slice(1, 3), ['-c', 'sandbox_mode="workspace-write"']);
  assert.ok(args.includes('windows.sandbox="unelevated"'));
  assert.ok(args.includes('sandbox_workspace_write.writable_roots=["C:\\\\work\\\\out"]'));
  assert.ok(!args.includes('--ask-for-approval'));
});

if (!isReleaseCheckout()) {
  console.log('  skip win-sandbox executable lookup (public snapshots do not ship the Codex binary; release checks cover it)');
} else {
  test('win-sandbox locates the bundled Codex executable for wrapperFor', () => {
    const { wrapperFor } = require('../src/main/win-sandbox.cjs');
    const w = wrapperFor({ isPackaged: false }, ['-c', 'sandbox_mode="workspace-write"'], ['C:\\work\\out']);
    assert.ok(path.basename(w.executable).startsWith('codex'));
    assert.strictEqual(w.args[0], 'sandbox');
    assert.ok(w.args.includes('windows.sandbox="unelevated"'));
    assert.ok(w.args.includes('sandbox_workspace_write.writable_roots=["C:\\\\work\\\\out"]'));
  });
}

test('Claude: Windows runs bash through PowerShell with the sandbox env', () => {
  const runtime = require('../src/main/claude-engine/runtime.cjs');
  withPlatform('win32', () => {
    assert.strictEqual(runtime.supports('readOnly'), true);
    assert.ok(/powershell\.exe$/i.test(runtime.shellFor({}, 'default')));
    assert.strictEqual(runtime.shellFor({}, 'fullAccess'), undefined);
  });
});

test('Claude: the plugin rewrites bash into a codex sandbox call and restores the title', async () => {
  const scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-win-scripts-'));
  process.env.COCODE_WIN_SANDBOX = JSON.stringify({
    executable: 'C:\\Program Files\\CoCode\\codex.exe',
    args: ['sandbox', '-c', 'sandbox_mode="read-only"', '-c', 'windows.sandbox="unelevated"'],
    codexHome: 'C:\\Users\\a b\\.codex'
  });
  process.env.COCODE_WIN_SCRIPTS = scripts;
  await withPlatform('win32', async () => {
    try {
      const file = path.join(__dirname, '..', 'src/main/claude-engine/compat/plugin.mjs');
      const mod = await import(`${pathToFileURL(file).href}?win=1`);
      const hooks = await mod.ClaudeCompat();
      const original = "Write-Output 'it''s 你好'";
      const out = { args: { command: original } };
      await hooks['tool.execute.before']({ tool: 'bash', callID: 'w1' }, out);
      const wrapped = out.args.command;
      assert.ok(wrapped.includes("& 'C:\\Program Files\\CoCode\\codex.exe' --% sandbox -c \"sandbox_mode=\\\"read-only\\\"\""), wrapped);
      assert.ok(wrapped.includes('-File'));
      assert.ok(!wrapped.includes('Remove-Item'), 'wrapper command must not embed Remove-Item on win-scripts');
      const files = fs.readdirSync(scripts);
      assert.strictEqual(files.length, 1);
      const scriptFile = path.join(scripts, files[0]);
      const body = fs.readFileSync(scriptFile, 'utf-8');
      assert.ok(body.startsWith('\ufeff'), 'BOM keeps non-ASCII intact in Windows PowerShell 5.1');
      assert.ok(body.includes(original));

      // ClaudeEngine unwraps the sandbox wrapper before sending tool items or approval requests to the UI.
      const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
      const engine = Object.create(ClaudeEngine.prototype);
      const item = engine._toolItem('tool:1', { kind: 'execute', rawInput: { command: wrapped, cwd: 'C:\\proj' } });
      assert.strictEqual(item.command, original);
      // Even after the script is removed, updates and permission checks keep the original command.
      fs.rmSync(scriptFile, { force: true });
      assert.strictEqual(engine._unwrapWinCommand(wrapped, item.command), original);
      const emitted = [];
      engine.emit = (ev, id, method, payload) => emitted.push({ ev, id, method, payload });
      engine.conns = new Map();
      engine.requests = new Map();
      engine.state = new Map([['t1', { turnId: 'turn1', items: [item] }]]);
      engine.thread = () => ({ id: 't1' });
      engine._onRequest({ mode: 'default' }, 99, 'session/request_permission', {
        sessionId: 't1',
        toolCall: { toolCallId: '1', kind: 'execute', rawInput: { command: wrapped, cwd: 'C:\\proj' } },
        options: []
      });
      const req = emitted.find((e) => e.ev === 'serverRequest');
      assert.strictEqual(req.payload.command, original);

      // Re-create script to test plugin tool.execute.after restoration & replay rejection.
      const out2 = { args: { command: original } };
      await hooks['tool.execute.before']({ tool: 'bash', callID: 'w1' }, out2);
      const wrapped2 = out2.args.command;
      const args = { command: wrapped2 };
      const after = { title: wrapped2, output: 'windows sandbox: CreateRestrictedToken failed: 87' };
      await hooks['tool.execute.after']({ tool: 'bash', callID: 'w1', args }, after);
      assert.strictEqual(after.title, original);
      assert.strictEqual(args.command, original);
      assert.match(after.output, /Do not rerun the generated sandbox wrapper/);
      await assert.rejects(hooks['tool.execute.before']({ tool: 'bash', callID: 'replay' }, { args: { command: wrapped2 } }), /not the original command/);
      await assert.rejects(hooks['tool.execute.before']({ tool: 'bash', callID: 'replay-legacy' }, { args: { command: `${wrapped2}\nRemove-Item -LiteralPath 'C:\\x.ps1'` } }), /not the original command/);
      const backgroundFile = path.join(__dirname, '..', 'src/main/claude-engine/compat/background.mjs');
      const schema = require('node:url').pathToFileURL(path.join(path.dirname(require.resolve('zod/package.json')), 'index.js')).href;
      const backgroundSource = fs.readFileSync(backgroundFile, 'utf8').replace("'zod'", JSON.stringify(schema))
        .replace('../../../../tools/lib/job-store.cjs', require('node:url').pathToFileURL(require.resolve('../tools/lib/job-store.cjs')).href);
      const background = await import(`data:text/javascript;base64,${Buffer.from(backgroundSource).toString('base64')}`);
      const backgroundPlugin = await background.CocodeBackground();
      await assert.rejects(backgroundPlugin.tool.bash_background.execute({ command: wrapped2 }, {}), /not the original command/);
      const ordinary = { args: { command: "Write-Output 'CreateRestrictedToken failed: 87'" } };
      await hooks['tool.execute.before']({ tool: 'bash', callID: 'ordinary' }, ordinary);
      const success = { output: 'ok' };
      await hooks['tool.execute.after']({ tool: 'bash', callID: 'ordinary', args: ordinary.args }, success);
      assert.strictEqual(success.output, 'ok');
      const blocked = ['git', 'reset', '--hard'].join(' ');
      await assert.rejects(hooks['tool.execute.before']({ tool: 'bash', callID: 'w2' }, { args: { command: blocked } }), /Blocked/);
    } finally {
      delete process.env.COCODE_WIN_SANDBOX;
      delete process.env.COCODE_WIN_SCRIPTS;
    }
  });
});

(async () => {
  let failed = 0;
  for (const { name, fn } of cases) {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n${err && err.stack}`);
    }
  }
  console.log(`\n${cases.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

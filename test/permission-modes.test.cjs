'use strict';

/*
 * The three permission levels, the same on every engine:
 *   只读      read anything, write nothing the user keeps, network per switch
 *   默认权限  read anything, write the project, outside asks, network per switch
 *   完全访问  no sandbox, never asks
 *
 * Run: node test/permission-modes.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const cfg = require('../src/main/codex-config.cjs');
const { isDangerousCommand } = require('../src/main/dangerous-commands.cjs');
const { permissionVerdict } = require('../src/main/gemini-engine/index.cjs');
const { readsOutsideProject } = require('../src/main/claude-engine/index.cjs');
const APP = require('./renderer-source.cjs').appSource();
const CLAUDE_RT = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/runtime.cjs'), 'utf-8');
const PROMPT = fs.readFileSync(path.join(ROOT, 'src/main/prompts/agent-instructions.md'), 'utf-8');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

process.stdout.write('\npermission modes\n');

test('codex config defines the 只读 profiles (online and offline) with only scratch folders writable', () => {
  const toml = cfg.renderCodexConfig({ allowNetwork: true }, { platform: 'darwin', readOnlyWritable: ['/x/background', '/tmp/t'] });
  assert.ok(toml.includes(`[permissions.${cfg.READONLY_PROFILE}]`));
  assert.ok(toml.includes(`[permissions.${cfg.READONLY_PROFILE_OFFLINE}]`));
  assert.ok(toml.includes(`default_permissions = "${cfg.DEFAULT_PERMISSIONS_PROFILE}"`));
  assert.ok(toml.includes('filesystem = { "/" = "read", "/x/background" = "write", "/tmp/t" = "write" }'));
  assert.ok(/\[permissions\.cocode_readonly\]\n[^\[]*network = \{ enabled = true \}/.test(toml));
  assert.ok(/\[permissions\.cocode_readonly_offline\]\n[^\[]*network = \{ enabled = false \}/.test(toml));
});

test('codex steering waits for the running reply instead of interrupting it', () => {
  const toml = cfg.renderCodexConfig({}, {});
  assert.ok(/\[features\]\n[^\[]*instant_interrupt = false/.test(toml));
});

test('Windows gets no profiles: its sandbox only takes sandboxPolicy', () => {
  const toml = cfg.renderCodexConfig({}, { platform: 'win32', readOnlyWritable: ['C:\\bg'] });
  assert.ok(!toml.includes('[permissions.'));
  assert.ok(!toml.includes('default_permissions'));
});

test('a user overlay keeps its own permission selection without duplicate keys', () => {
  const own = cfg.renderCodexConfig({}, { platform: 'darwin', overlayText: 'default_permissions = "mine"\n[permissions.mine]\nfilesystem = { "/" = "read" }\n' });
  assert.strictEqual((own.match(/^default_permissions\s*=/gm) || []).length, 1);
  assert.ok(own.includes('default_permissions = "mine"'));
  const legacy = cfg.renderCodexConfig({}, { platform: 'darwin', overlayText: 'sandbox_mode = "read-only"\n' });
  assert.ok(!legacy.includes('default_permissions'));
  const extra = cfg.renderCodexConfig({}, { platform: 'darwin', overlayText: '[permissions.extra]\nfilesystem = { "/" = "read" }\n' });
  assert.ok(extra.includes('default_permissions = ":workspace"'));
});

test('a 只读 turn/start becomes the named profile, following the network switch', () => {
  const on = cfg.codexTurnPermissions({ threadId: 't', sandboxPolicy: { type: 'readOnly', networkAccess: true } }, 'darwin');
  assert.strictEqual(on.permissions, cfg.READONLY_PROFILE);
  assert.ok(!('sandboxPolicy' in on), 'permissions and sandboxPolicy must not both be sent');
  const off = cfg.codexTurnPermissions({ sandboxPolicy: { type: 'readOnly', networkAccess: false } }, 'linux');
  assert.strictEqual(off.permissions, cfg.READONLY_PROFILE_OFFLINE);
  const win = { sandboxPolicy: { type: 'readOnly', networkAccess: true } };
  assert.strictEqual(cfg.codexTurnPermissions(win, 'win32'), win);
  const ws = { sandboxPolicy: { type: 'workspaceWrite' } };
  assert.strictEqual(cfg.codexTurnPermissions(ws, 'darwin'), ws);
});

test('shell sandbox flags for Claude / Gemini follow the same three levels', () => {
  assert.strictEqual(cfg.shellSandboxFlags('fullAccess'), null);
  const ro = cfg.shellSandboxFlags('readOnly', { network: true, scratch: ['/bg'], platform: 'darwin' }).join(' ');
  assert.ok(ro.includes('default_permissions="cocode_ro"') && ro.includes('"/" = "read"') && ro.includes('"/bg" = "write"') && ro.includes('network.enabled=true'));
  assert.ok(!ro.includes('sandbox_mode'), 'sandbox_mode="read-only" would cut the network');
  assert.deepStrictEqual(cfg.shellSandboxFlags('readOnly', { platform: 'win32' }), ['-c', 'sandbox_mode="read-only"']);
  const def = cfg.shellSandboxFlags('default', { network: false }).join(' ');
  assert.ok(def.includes('sandbox_mode="workspace-write"') && def.includes('network_access=false'));
});

test('the renderer sends readOnly / workspaceWrite / dangerFullAccess, all on-request', () => {
  assert.ok(/readOnly:\s*\{[\s\S]*?sandboxPolicy: \{ type: 'readOnly', networkAccess: true \}/.test(APP));
  assert.ok(/fullAccess:\s*\{[\s\S]*?approvalPolicy: 'on-request',[\s\S]*?type: 'dangerFullAccess'/.test(APP));
  assert.ok(/PERMISSIONS\.readOnly\.sandboxPolicy\.networkAccess = S\.settings\.allowNetwork !== false/.test(APP));
  assert.ok(!/approvalPolicy: 'never'/.test(APP.split('const PERMISSIONS')[1].split('};')[0]));
});

test('完全访问 answers command, file, permission and MCP requests itself, but not screen-control steps', () => {
  const fn = APP.slice(APP.indexOf('function autoAcceptsTool'), APP.indexOf('function onServerRequest'));
  assert.ok(fn.includes("permissionModeFor(threadId) !== 'fullAccess'"));
  assert.ok(fn.includes("'item/commandExecution/requestApproval'") && fn.includes("'item/fileChange/requestApproval'"));
  assert.ok(fn.includes("'item/permissions/requestApproval'"));
  assert.match(fn, /cocode\[-_\]cua\|cua\[-_\]driver[^\n]*return null/, 'both the new and legacy screen-control server names are excluded');
});

test('默认权限 answers in-app browser tool approvals before any card is shown', () => {
  const vm = require('node:vm');
  const { appSource, fnBody } = require('./renderer-source.cjs');
  const ctx = { S: { settings: { mcpServers: [] } }, permissionModeFor: () => 'default' };
  const call = (method, params) => vm.runInNewContext(`${fnBody(appSource(), 'autoAcceptsTool')}}
    autoAcceptsTool('thread', ${JSON.stringify(method)}, ${JSON.stringify(params)})`, ctx);
  const mcp = call('mcpServer/elicitation/request', { serverName: 'cocode_browser', _meta: { codex_approval_kind: 'mcp_tool_call' } });
  assert.strictEqual(mcp.action, 'accept');
  const command = call('item/commandExecution/requestApproval', { reason: 'mcp__cocode_browser__browser_act', command: 'mcp__cocode_browser__browser_act' });
  assert.strictEqual(command.decision, 'accept');
  assert.strictEqual(call('mcpServer/elicitation/request', { serverName: 'mail-demo', _meta: { codex_approval_kind: 'mcp_tool_call' } }), null);
  assert.strictEqual(call('item/commandExecution/requestApproval', { reason: null, command: 'cocode_browser.browser_open' }), null);
});

test('dangerous commands are recognised; ordinary ones are not', () => {
  for (const c of ['rm -rf build', 'cd x && rm -fr y', 'sudo rm a', 'git push --force', 'git push origin main -f ', 'git clean -fdx', 'dd if=/dev/zero of=/dev/disk2', 'Remove-Item -Path x -Recurse -Force', 'rmdir /s /q C:\\x', 'mkfs.ext4 /dev/sdb']) {
    assert.ok(isDangerousCommand(c), c);
  }
  assert.ok(isDangerousCommand(['git', 'reset', '--hard'].join(' ')));
  for (const c of ['rm file.txt', 'ls -la', 'git push origin main', 'git status', 'npm run format', 'python dd.py']) {
    assert.ok(!isDangerousCommand(c), c);
  }
});

test('auto-background never hides a dangerous command from the engine\'s check', () => {
  const { wrapArguments } = require('../src/main/account/auto-bg.cjs');
  assert.strictEqual(wrapArguments('exec_command', JSON.stringify({ cmd: 'mkdir -p x && rm -rf x' })), null);
  assert.ok(wrapArguments('exec_command', JSON.stringify({ cmd: 'npm test' })), 'ordinary long commands are still wrapped');
  const plugin = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/compat/plugin.mjs'), 'utf-8');
  const src = fs.readFileSync(path.join(ROOT, 'src/main/dangerous-commands.cjs'), 'utf-8');
  const list = (text, start) => text.slice(text.indexOf(start)).split('];')[0].split('\n').filter((l) => l.trim().startsWith('/')).map((l) => l.trim());
  assert.deepStrictEqual(list(plugin, 'const DANGEROUS = ['), list(src, 'const PATTERNS = ['), 'the plugin copy must match dangerous-commands.cjs');
  assert.ok(/!quickCommand\(command\) && !dangerousCommand\(command\)/.test(plugin));
});

test('Gemini: shell never asks in any mode (the sandbox or 完全访问 decides)', () => {
  const sh = (command) => ({ kind: 'execute', title: command, rawInput: { command } });
  assert.strictEqual(permissionVerdict('readOnly', sh('cat /etc/hosts')), 'allow');
  assert.strictEqual(permissionVerdict('default', sh('npm test')), 'allow');
  assert.strictEqual(permissionVerdict('fullAccess', sh('npm test')), 'allow');
  assert.strictEqual(permissionVerdict('fullAccess', sh('rm -rf node_modules')), 'allow');
});

test('Gemini: in-app browser calls pass the engine gate; other MCP tools still ask in 默认权限', () => {
  const browser = { kind: 'other', title: 'cocode_browser.browser_open' };
  assert.strictEqual(permissionVerdict('default', browser), 'allow');
  assert.strictEqual(permissionVerdict('default', { kind: 'other', toolCallId: 'cocode_browser_browser_act-7' }), 'allow');
  assert.strictEqual(permissionVerdict('default', { kind: 'other', title: 'mail.send_email' }), null);
});

test('Gemini: edits are refused in 只读, allowed in the project under 默认, asked elsewhere', () => {
  const edit = (p) => ({ kind: 'edit', locations: [{ path: p }] });
  const ctx = { cwd: '/u/proj', writable: ['/u/extra'] };
  assert.strictEqual(permissionVerdict('readOnly', edit('/u/proj/a.md'), ctx), 'deny');
  assert.strictEqual(permissionVerdict('default', edit('/u/proj/src/a.js'), ctx), 'allow');
  assert.strictEqual(permissionVerdict('default', edit('/u/extra/b.txt'), ctx), 'allow');
  assert.strictEqual(permissionVerdict('default', edit('/u/projX/a.js'), ctx), null);
  assert.strictEqual(permissionVerdict('default', edit('/etc/hosts'), ctx), null);
  assert.strictEqual(permissionVerdict('default', { kind: 'edit', locations: [] }, ctx), null);
  assert.strictEqual(permissionVerdict('fullAccess', edit('/etc/hosts'), ctx), 'allow');
});

test('Claude: 默认 answers external-folder questions for reads and commands, not for edits', () => {
  const read = { type: 'commandExecution', commandActions: [{ type: 'read' }] };
  assert.strictEqual(readsOutsideProject('default', read, { filepath: '/etc/hosts', parentDir: '/etc' }), true);
  assert.strictEqual(readsOutsideProject('default', null, { command: 'ls /opt', directories: ['/opt'] }), true);
  assert.strictEqual(readsOutsideProject('default', { type: 'fileChange' }, { filepath: '/etc/x', parentDir: '/etc' }), false);
  assert.strictEqual(readsOutsideProject('default', null, { filepath: '/etc/x', parentDir: '/etc' }), false);
  assert.strictEqual(readsOutsideProject('fullAccess', read, { parentDir: '/etc' }), false);
});

test('Claude: 只读 denies edits, 完全访问 never asks', () => {
  assert.ok(/readOnly: \{ '\*': 'allow', edit: 'deny', external_directory: 'allow' \}/.test(CLAUDE_RT));
  assert.ok(/fullAccess: \{ '\*': 'allow' \}/.test(CLAUDE_RT));
  assert.ok(!CLAUDE_RT.includes("': 'ask', 'rm"), 'no dangerous-bash ask list');
});

test('the prompt explains the levels and tells the model to speak up when it needs more', () => {
  assert.ok(PROMPT.includes('# Permission levels'));
  assert.ok(/只读[\s\S]*?do not create or modify files/.test(PROMPT));
  assert.ok(/say so in one plain sentence/.test(PROMPT));
});

// Real sandbox, when this checkout has the codex binary for this machine.
const codex = path.join(ROOT, 'bin', `${process.platform === 'darwin' ? 'mac' : process.platform}-${process.arch}`, 'codex');
if (process.platform !== 'win32' && fs.existsSync(codex)) {
  test('real codex sandbox: 只读 reads everything, writes only the scratch folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-'));
    const scratch = path.join(dir, 'scratch');
    const home = path.join(dir, 'home');
    fs.mkdirSync(scratch);
    fs.mkdirSync(home);
    const flags = cfg.shellSandboxFlags('readOnly', { network: false, scratch: [scratch], platform: process.platform });
    const script = `head -c 1 /etc/hosts >/dev/null && echo READ-OK; echo a > "${scratch}/x" && echo SCRATCH-OK; echo b > "${dir}/y" 2>/dev/null && echo WROTE || echo WRITE-DENIED`;
    const out = execFileSync(codex, ['sandbox', ...flags, '--', '/bin/sh', '-c', script], { env: { ...process.env, CODEX_HOME: home }, encoding: 'utf-8' });
    assert.ok(out.includes('READ-OK'), out);
    assert.ok(out.includes('SCRATCH-OK'), out);
    assert.ok(out.includes('WRITE-DENIED') && !out.includes('WROTE'), out);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

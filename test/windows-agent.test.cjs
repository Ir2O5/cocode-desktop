'use strict';

// Windows parity: the loop guard sees PowerShell probes as exploration, the
// Claude engine tells the model which shell it has, finds Git Bash, and the
// codex sandbox runs unelevated.

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-win-agent-'));

const { readOnlyCommand, classify, ToolBudget } = require('../src/main/tool-budget.cjs');
const runtime = require('../src/main/claude-engine/runtime.cjs');
const { renderCodexConfig } = require('../src/main/codex-config.cjs');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok   ${name}`);
}

test('PowerShell and cmd probes count as exploration', () => {
  for (const cmd of [
    "$ErrorActionPreference='Continue'; Write-Output '--- office'; Get-Command office -ErrorAction SilentlyContinue",
    'Get-ChildItem -Force C:\\Users | Select-Object -First 20',
    'Get-Content a.txt 2>$null',
    'dir /s',
    'where.exe python',
    'Test-Path "C:\\x"; if ($?) { Get-Item "C:\\x" }'
  ]) assert.strictEqual(readOnlyCommand(cmd), true, cmd);
  assert.strictEqual(classify({ kind: 'execute', input: { command: 'Get-Command office' } }), 'explore');
});

test('real work and redirects still count as output', () => {
  for (const cmd of ['npm test', 'python build.py', 'echo hi > out.txt', 'cat a > b', 'Set-Content a.txt x', 'Remove-Item x', 'git commit -m x', 'office word html in.docx out.html']) {
    assert.strictEqual(readOnlyCommand(cmd), false, cmd);
  }
});

test('a Windows probing loop is nudged, then stopped', () => {
  const b = new ToolBudget();
  let verdict;
  for (let i = 0; i < 40; i++) {
    verdict = b.note({ kind: i % 2 ? 'search' : 'execute', title: i % 2 ? 'websearch' : 'bash', input: i % 2 ? { query: `apa ${i}` } : { command: `Get-Command office${i}` } });
    if (verdict.action === 'stop') break;
  }
  assert.strictEqual(verdict.action, 'stop');
});

test('Windows shell note names the real shell', () => {
  assert.strictEqual(runtime.windowsShellNote('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', 'darwin'), '');
  assert.match(runtime.windowsShellNote('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', 'win32'), /PowerShell 5\.1/);
  assert.match(runtime.windowsShellNote('C:\\Program Files\\Git\\bin\\bash.exe', 'win32'), /Git Bash/);
});

test('Git Bash is found in Program Files or next to git on PATH', () => {
  const want = 'C:\\Program Files\\Git\\bin\\bash.exe';
  assert.strictEqual(runtime.gitBash({ ProgramFiles: 'C:\\Program Files' }, (f) => f === want), want);
  assert.strictEqual(runtime.gitBash({ Path: 'C:\\Tools\\Git\\cmd;C:\\x' }, (f) => f === 'C:\\Tools\\Git\\bin\\bash.exe'), 'C:\\Tools\\Git\\bin\\bash.exe');
  assert.strictEqual(runtime.gitBash({ ProgramFiles: 'C:\\Program Files' }, () => false), null);
});

test('codex runs the unelevated sandbox on Windows only', () => {
  assert.ok(renderCodexConfig({ model: 'gpt-6', api: {} }, { platform: 'win32' }).includes('[windows]\nsandbox = "unelevated"'));
  assert.ok(!renderCodexConfig({ model: 'gpt-6', api: {} }, { platform: 'darwin' }).includes('[windows]'));
});

test('project instructions are read from the conversation folder, not home', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-proj-'));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'Run npm test before committing.');
  const block = runtime.projectInstructions(dir);
  assert.match(block, /<project_instructions>[\s\S]*npm test[\s\S]*<\/project_instructions>/);
  assert.strictEqual(runtime.projectInstructions(dir, dir), '');
  assert.strictEqual(runtime.projectInstructions(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-empty-'))), '');
});

console.log(`\n${passed} passed, 0 failed`);

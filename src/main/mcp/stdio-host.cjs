'use strict';

/*
 * Windows MCP stdio host.
 *
 * Codex and the ACP engines start configured MCP servers themselves. On Windows
 * a console-subsystem command (node.exe, npx.cmd, a user's CLI) started by a
 * windowless host gets a fresh Windows Terminal when the launcher does not pass
 * CREATE_NO_WINDOW. Codex runs npx connectors through `cmd.exe /c npx.cmd`,
 * which is what put a terminal on screen when a conversation was initialized.
 *
 * For Windows, config.toml and the ACP/SDK maps point at CoCode.exe (a GUI
 * executable) running this file with ELECTRON_RUN_AS_NODE=1. This host starts
 * the real server with windowsHide and pipes, so no console can appear and the
 * MCP JSON-RPC bytes are passed through unchanged.
 *
 * usage: ELECTRON_RUN_AS_NODE=1 CoCode.exe stdio-host.cjs <command> [args...]
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function which(name, env = process.env) {
  if (!name) return '';
  if (/[\\/]/.test(name)) {
    try { return fs.statSync(name).isFile() ? name : ''; } catch (_) { return ''; }
  }
  const dirs = String(env.PATH || env.Path || env.path || '').split(path.delimiter).filter(Boolean);
  const exts = String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const names = [name];
  if (!path.extname(name)) for (const ext of exts) names.push(name + ext.toLowerCase());
  for (const dir of dirs) {
    for (const candidate of names) {
      const p = path.join(dir, candidate);
      try { if (fs.statSync(p).isFile()) return p; } catch (_) {}
    }
  }
  return '';
}

/** npm ships npx/npm as a .cmd wrapper; run its JS entry on the sibling node.exe. */
function npmCli(file, name) {
  const dir = path.dirname(file);
  const js = path.join(dir, 'node_modules', 'npm', 'bin', `${name}-cli.js`);
  const node = path.join(dir, 'node.exe');
  try {
    if (fs.statSync(js).isFile() && fs.statSync(node).isFile()) return { command: node, args: [js] };
  } catch (_) {}
  return null;
}

/** Quote one argument for cmd.exe, including the trailing-backslash rule. */
function quoteCmd(value) {
  const s = String(value);
  if (!s) return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** One cmd.exe /s /c body: the outer pair of quotes belongs to /s. */
function commandLine(command, args) {
  return `"${quoteCmd(command)}${args.length ? ` ${args.map(quoteCmd).join(' ')}` : ''}"`;
}

function childSpec(command, args, env = process.env) {
  const file = which(command, env) || command;
  const base = path.basename(file).toLowerCase();
  const cli = /^(npx|npm)(\.cmd|\.exe)?$/.test(base)
    ? npmCli(file, base.startsWith('npm') ? 'npm' : 'npx')
    : null;
  if (cli) return { file: cli.command, args: [...cli.args, ...args] };
  if (/\.(cmd|bat)$/i.test(file)) {
    const comspec = env.ComSpec || env.COMSPEC || path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    return { file: comspec, args: ['/d', '/s', '/c', commandLine(file, args)], verbatim: true };
  }
  return { file, args };
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    process.stderr.write('stdio-host: missing command\n');
    process.exit(2);
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const spec = childSpec(command, args, env);
  let child;
  try {
    child = spawn(spec.file, spec.args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim === true
    });
  } catch (err) {
    process.stderr.write(`stdio-host: ${err.message}\n`);
    process.exit(1);
  }
  process.stdin.on('error', () => {});
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  child.on('error', (err) => {
    process.stderr.write(`stdio-host: ${err.message}\n`);
    process.exitCode = 1;
    try { process.stdin.destroy(); } catch (_) {}
  });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => { try { child.kill(signal); } catch (_) {} });
  }
  // codex may close the request side while a long tool call is still yielding.
  // Closing the child's stdin is what makes it finish naturally.
  process.stdin.on('end', () => { try { child.stdin.end(); } catch (_) {} });
  child.on('close', (code, signal) => {
    process.exitCode = signal ? 1 : (code == null ? 1 : code);
    try { process.stdin.destroy(); } catch (_) {}
    // pipe() ends stdout/stderr after the child's streams drain; leaving the
    // process to exit by itself flushes the last (possibly large) MCP result.
    if (!process.stdout.writableEnded) process.stdout.end();
    if (!process.stderr.writableEnded) process.stderr.end();
  });
}

if (require.main === module) main();
module.exports = { which, npmCli, quoteCmd, commandLine, childSpec };

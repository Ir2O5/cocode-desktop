/**
 * CoCode background shells for the Claude channel.
 *
 * Claude Code's Bash tool can run a command in the background and read its
 * output later (`run_in_background`, BashOutput, KillShell). opencode 1.19.3's
 * `bash` has no such mode, so a long build, a server or a VM test could only be
 * waited for with a fixed `sleep`, and anything past the tool timeout was cut
 * off. Measured on 2026-10-27: 25 fixed sleeps (36 min) and 9 timeouts in one
 * Windows test session, 67 of its 74 tool minutes spent waiting.
 *
 * Three tools close that gap with the same shape Claude was trained on:
 *   bash_background  start a command, return an id at once
 *   bash_output      read new output; optionally wait (bounded) for a pattern
 *                    or for the command to exit — never a fixed sleep
 *   bash_kill        stop a background command
 *
 * Commands run through the same shell opencode uses (`COCODE_SHELL`, the codex
 * sandbox wrapper in 只读 / 默认 modes), so the sandbox guarantees do not
 * change. The fatal-command and secret-path guards are applied here too.
 *
 * Original work; no vendor prompt or schema is copied.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import jobStore from '../../../../tools/lib/job-store.cjs';

/* Windows 只读 / 默认权限：CoCode sets COCODE_WIN_SANDBOX = {executable,args,codexHome}.
 * opencode runs bash through Windows PowerShell, so the command is rewritten into a
 * `codex sandbox ... -- powershell -File <script>` call. The user's command goes
 * into a script file, which avoids every layer of quoting and the command-line
 * length limit. Keep this block identical to the one in plugin.mjs. */
const WIN_SANDBOX = process.platform === 'win32' && process.env.COCODE_WIN_SANDBOX ? JSON.parse(process.env.COCODE_WIN_SANDBOX) : null;
const WIN_SCRIPT_DIR = process.env.COCODE_WIN_SCRIPTS || path.join(os.tmpdir(), 'cocode-win');

function argvQuote(a) {
  if (a !== '' && !/[\s"]/.test(a)) return a;
  let out = '"';
  let slashes = 0;
  for (const ch of a) {
    if (ch === '\\') { slashes++; continue; }
    if (ch === '"') { out += `${'\\'.repeat(slashes * 2 + 1)}"`; slashes = 0; continue; }
    out += '\\'.repeat(slashes) + ch;
    slashes = 0;
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`;
}

function winSandboxed(command) {
  if (!WIN_SANDBOX) return { file: null, wrapped: command };
  fs.mkdirSync(WIN_SCRIPT_DIR, { recursive: true });
  const file = path.join(WIN_SCRIPT_DIR, `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.ps1`);
  const body = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\r\n$OutputEncoding=[Console]::OutputEncoding\r\n${command}\r\n$cocodeOk=$?\r\nif ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\r\nif (-not $cocodeOk) { exit 1 }\r\n`;
  fs.writeFileSync(file, `\ufeff${body}`, 'utf8');
  const line = [...WIN_SANDBOX.args, '--', 'powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file].map(argvQuote).join(' ');
  const q = (s) => String(s).replace(/'/g, "''");
  return {
    file,
    wrapped: [
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
      `$env:CODEX_HOME='${q(WIN_SANDBOX.codexHome)}'`,
      `& '${q(WIN_SANDBOX.executable)}' --% ${line}`,
      'exit $LASTEXITCODE'
    ].join('\n')
  };
}

function isReplayedWinWrapper(command) {
  const text = String(command || '');
  return /\$env:CODEX_HOME\s*=/i.test(text)
    && /--%\s+sandbox\b/i.test(text)
    && /windows\.sandbox/i.test(text)
    && (/Remove-Item\s+-LiteralPath/i.test(text) || /exit\s+\$LASTEXITCODE\b/i.test(text));
}

/* Scripts of killed commands are removed on startup once older than 10 minutes. */
if (WIN_SANDBOX) {
  try {
    for (const f of fs.readdirSync(WIN_SCRIPT_DIR)) {
      const p = path.join(WIN_SCRIPT_DIR, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 10 * 60 * 1000) fs.rmSync(p, { force: true });
    }
  } catch {
    /* directory not created yet */
  }
}

const SHELL = process.env.COCODE_SHELL || (process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/bash');
const LOG_DIR = process.env.COCODE_BG_DIR || path.join(os.tmpdir(), 'cocode-bg');
const MAX_WAIT_MS = 10 * 60 * 1000; // one bash_output call never blocks longer than this
const MAX_CHUNK = 30000; // characters of output returned per call
const MAX_JOBS = 16;

const FATAL = [
  /\brm\s+(-[A-Za-z]*[rf][A-Za-z]*\s+)+(\/\*|\/|~\/\*|~\/?|\$HOME\/?)\s*($|[;&|])/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\s+-[A-Za-z]*[fd][A-Za-z]*[fd]/,
  /\bgit\s+push\b[^|;&]*\s(--force\b|-f\b)/,
  /\bmkfs(\.[a-z0-9]+)?\s+\/dev\//,
  /\bdd\b[^|;&]*\bof=\/dev\/(sd|nvme|disk|hd)/,
  /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/
];
const SECRET = [
  /(^|[\/\\\s])\.ssh[\/\\](id_[a-z0-9]+|[^\s]*_key)(\s|$)/i,
  /(^|[\/\\\s])\.aws[\/\\]credentials/i,
  /(^|[\/\\\s])\.gnupg[\/\\]/i
];

/** id -> { proc, log, offset, started, exitCode, command, cwd } */
const jobs = new Map();
const STATE = path.join(LOG_DIR, 'jobs.json');
let seq = 0;

/** Persist the live-adoptable record of every shell, so the UI and a later engine can see it. */
function persist() {
  try {
    jobStore.updateJobs(STATE, (existing) => {
      for (const job of jobs.values()) {
        const index = existing.findIndex((j) => String(j.id) === job.id);
        // Don't replay an adopted snapshot over the supervisor's exit code.
        if (job.owner === 'bg') {
          if (job.status === 'killed' && existing[index]?.pid === job.pid) existing[index].status = 'killed';
          continue;
        }
        const next = {
          ...existing[index], id: job.id, pid: job.pid, command: job.command,
          description: job.description || '', cwd: job.cwd, sessionID: job.sessionID || null,
          log: job.log, started: job.started, ended: job.ended || null, exitCode: job.exitCode,
          status: job.status || (job.exitCode === null ? 'running' : 'exited')
        };
        if (index < 0) existing.push(next); else existing[index] = next;
      }
    });
  } catch (_) {}
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}

/**
 * `bgN`, skipping numbers already in jobs.json. Every engine process counts
 * from 1, so a plain counter gave two processes the same id and the later
 * record replaced the earlier one.
 */
function nextId() {
  let taken = new Set();
  try {
    const data = JSON.parse(fs.readFileSync(STATE, 'utf-8'));
    taken = new Set((data.jobs || []).map((j) => String(j.id)));
  } catch (_) {}
  for (const id of jobs.keys()) taken.add(id);
  let id;
  do id = `bg${++seq}`; while (taken.has(id));
  return id;
}

/** A shell started by this or a previous engine process. */
function jobFor(id) {
  const known = jobs.get(id);
  if (known && known.proc) return known;
  try {
    const data = JSON.parse(fs.readFileSync(STATE, 'utf-8'));
    const rec = (data.jobs || []).find((j) => String(j.id) === String(id));
    if (!rec) return known || null;
    // Jobs owned by another process (`bg run` / `bg start`) are re-read every
    // time: their supervisor writes the real exit code when the command ends.
    let offset = known ? known.offset : 0;
    if (!known && rec.owner === 'bg') {
      try { offset = Number(fs.readFileSync(path.join(LOG_DIR, `${rec.id}.offset`), 'utf8')) || 0; } catch (_) {}
    }
    const job = { ...rec, proc: null, offset };
    if (job.exitCode === null && job.pid && !pidAlive(job.pid) && !pidAlive(job.supervisor)) {
      job.exitCode = 1;
      job.ended = job.ended || Date.now();
      job.status = 'stopped';
    }
    jobs.set(job.id, job);
    return job;
  } catch (_) {
    return null;
  }
}

function shellArgs(command) {
  if (process.platform === 'win32' && /cmd(\.exe)?$/i.test(SHELL)) return { args: ['/d', '/s', '/c', command], scriptFile: null };
  if (process.platform === 'win32' && /(powershell|pwsh)(\.exe)?$/i.test(SHELL)) {
    const boxed = winSandboxed(command);
    return { args: ['-NoProfile', '-NonInteractive', '-Command', boxed.wrapped], scriptFile: boxed.file };
  }
  return { args: ['-lc', command], scriptFile: null };
}

function readNew(job) {
  let size = 0;
  try { size = fs.statSync(job.log).size; } catch { return ''; }
  if (size <= job.offset) return '';
  const len = Math.min(size - job.offset, MAX_CHUNK * 4);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(job.log, 'r');
  try { fs.readSync(fd, buf, 0, len, job.offset); } finally { fs.closeSync(fd); }
  job.offset += len;
  let text = buf.toString('utf8');
  if (text.length > MAX_CHUNK) text = `…[${text.length - MAX_CHUNK} earlier characters omitted]\n${text.slice(-MAX_CHUNK)}`;
  return text;
}

function tailHas(job, re) {
  try {
    const size = fs.statSync(job.log).size;
    const from = Math.max(0, size - 256 * 1024);
    const buf = Buffer.alloc(size - from);
    const fd = fs.openSync(job.log, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
    return re.test(buf.toString('utf8'));
  } catch { return false; }
}

function status(job) {
  if (job.exitCode === null) {
    if (job.pid && !pidAlive(job.pid)) {
      job.exitCode = 1;
      job.ended = job.ended || Date.now();
      job.status = 'stopped';
      persist();
      return `stopped after ${Math.round((job.ended - job.started) / 1000)}s (process is gone)`;
    }
    return `running for ${Math.round((Date.now() - job.started) / 1000)}s`;
  }
  if (job.status === 'killed') return `stopped after ${Math.round(((job.ended || Date.now()) - job.started) / 1000)}s`;
  return `exited with code ${job.exitCode} after ${Math.round(((job.ended || Date.now()) - job.started) / 1000)}s`;
}

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export const CocodeBackground = async () => ({
  tool: {
    bash_background: {
      description: [
        'Start a shell command in the background and return immediately with a shell id.',
        'Use it for anything that runs longer than about a minute or keeps running: builds, packaging, servers, test suites, VM or remote jobs.',
        'Read its output with bash_output (which can wait for a pattern or for the exit — no `sleep` needed) and stop it with bash_kill.',
        'Output (stdout and stderr) goes to a log file; the command runs in the same sandbox as `bash`.'
      ].join(' '),
      args: {
        command: z.string().describe('The command to run'),
        description: z.string().optional().describe('Five-to-ten word summary of what it does'),
        workdir: z.string().optional().describe('Working directory; defaults to the project directory')
      },
      async execute(args, ctx) {
        const command = String(args.command || '');
        if (WIN_SANDBOX && isReplayedWinWrapper(command)) {
          throw new Error('This is a CoCode-generated sandbox wrapper, not the original command. Do not run it again or nest the sandbox; use the original plain PowerShell command instead.');
        }
        if (FATAL.some((re) => re.test(command))) throw new Error('Blocked: this command cannot be undone. Tell the user what you were about to run and let them run it.');
        if (SECRET.some((re) => re.test(command))) throw new Error('Blocked: this command touches private key material.');
        const running = [...jobs.values()].filter((j) => j.exitCode === null).length;
        if (running >= MAX_JOBS) throw new Error(`Too many background shells (${running}). Stop finished ones with bash_kill first.`);
        fs.mkdirSync(LOG_DIR, { recursive: true });
        const id = nextId();
        const log = path.join(LOG_DIR, `${process.pid}-${id}.log`);
        const fd = fs.openSync(log, 'a');
        const cwd = args.workdir ? path.resolve(ctx.directory || process.cwd(), args.workdir) : (ctx.directory || process.cwd());
        const { args: spawnArgs, scriptFile } = shellArgs(command);
        const cleanupScript = () => { if (scriptFile) try { fs.rmSync(scriptFile, { force: true }); } catch {} };
        let proc;
        try {
          proc = spawn(SHELL, spawnArgs, {
            cwd,
            env: process.env,
            stdio: ['ignore', fd, fd],
            detached: process.platform !== 'win32',
            windowsHide: true
          });
        } catch (err) {
          cleanupScript();
          throw err;
        } finally {
          fs.closeSync(fd);
        }
        const job = { id, pid: proc.pid, proc, log, offset: 0, started: Date.now(), ended: null, exitCode: null, command, cwd, description: args.description || '', sessionID: ctx.sessionID || null, status: 'running' };
        proc.on('exit', (code, signal) => { cleanupScript(); job.exitCode = code ?? (signal ? 128 : 1); job.ended = Date.now(); if (job.status !== 'killed') job.status = 'exited'; persist(); });
        proc.on('error', (err) => {
          cleanupScript();
          try { fs.appendFileSync(log, `\n[failed to start: ${err.message}]\n`); } catch (_) {}
          job.exitCode = 127;
          job.ended = Date.now();
          job.status = 'exited';
          persist();
        });
        jobs.set(id, job);
        persist();
        return {
          title: args.description || command.slice(0, 60),
          output: `Started background shell ${id} (pid ${proc.pid}).\nRead output with bash_output {"shellId":"${id}"}; to wait, add "waitFor" (a regex) or "untilExit": true with a "timeoutSec".`,
          metadata: { shellId: id, pid: proc.pid, log }
        };
      }
    },

    bash_output: {
      description: [
        'Read new output from a background shell started with bash_background.',
        'Without waiting it returns what was printed since the last call.',
        'To wait, pass waitFor (a regular expression matched against recent output) and/or untilExit=true, with timeoutSec as the upper bound (max 600).',
        'Returns as soon as the condition is met. This replaces fixed sleeps.'
      ].join(' '),
      args: {
        shellId: z.string().describe('Id returned by bash_background'),
        waitFor: z.string().optional().describe('Regular expression to wait for in the output'),
        untilExit: z.boolean().optional().describe('Wait until the command exits'),
        timeoutSec: z.number().optional().describe('Upper bound for waiting, in seconds (default 120, max 600)')
      },
      async execute(args, ctx) {
        const job = jobFor(args.shellId);
        if (!job) throw new Error(`No background shell "${args.shellId}". Known: ${[...jobs.keys()].join(', ') || 'none'}`);
        const re = args.waitFor ? new RegExp(args.waitFor, 'm') : null;
        const waiting = Boolean(re || args.untilExit);
        const limit = Math.min(MAX_WAIT_MS, Math.max(1, Number(args.timeoutSec) || 120) * 1000);
        const began = Date.now();
        let reason = 'not waiting';
        if (waiting) {
          reason = 'timed out';
          while (Date.now() - began < limit && !ctx.abort?.aborted) {
            if (re && tailHas(job, re)) { reason = 'pattern matched'; break; }
            if (job.exitCode !== null) { reason = 'command exited'; break; }
            await sleep(500, ctx.abort);
          }
        }
        const text = readNew(job);
        const head = `[${job.id}] ${status(job)}${waiting ? ` — ${reason} after ${Math.round((Date.now() - began) / 1000)}s` : ''}`;
        return { title: head, output: `${head}\n${text || '(no new output)'}`, metadata: { shellId: job.id, exitCode: job.exitCode, reason } };
      }
    },

    bash_kill: {
      description: 'Stop a background shell started with bash_background (and its child processes).',
      args: { shellId: z.string().describe('Id returned by bash_background') },
      async execute(args) {
        const job = jobFor(args.shellId);
        if (!job) throw new Error(`No background shell "${args.shellId}"`);
        const pid = job.proc ? job.proc.pid : job.pid;
        if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid || pid === process.ppid) {
          throw new Error('Invalid background process pid; refusing to signal');
        }
        if (job.exitCode === null) {
          if (process.platform === 'win32') {
            await new Promise((resolve, reject) => {
              const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
              killer.once('error', reject);
              killer.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`taskkill exited with code ${code}`)));
            });
          } else {
            try { process.kill(-pid, 'SIGTERM'); } catch (err) {
              if (err.code !== 'ESRCH') throw err;
              try { process.kill(pid, 'SIGTERM'); } catch (single) { if (single.code !== 'ESRCH') throw single; }
            }
          }
          job.exitCode = 0;
          job.ended = Date.now();
          job.status = 'killed';
          persist();
        }
        const tail = readNew(job);
        return { title: `Stopped ${job.id}`, output: `Stopped ${job.id}.${tail ? `\nLast output:\n${tail}` : ''}` };
      }
    }
  }
});

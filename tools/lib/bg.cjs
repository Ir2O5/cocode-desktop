#!/usr/bin/env node
'use strict';

/*
 * `bg` — background commands for every channel, with the same shape as the
 * Claude channel's bash_background / bash_output / bash_kill tools
 * (src/main/claude-engine/compat/background.mjs).
 *
 * codex and Gemini CLI only have a shell tool. Before this, `bg start` returned
 * a PID and `bg wait` could poll a log for a marker, but a model could not read
 * new output, learn the exit code, stop the job, or see it in the app. A long
 * build therefore stayed in the foreground, and a stuck command held the turn.
 *
 * Every job is recorded in the shared jobs.json (COCODE_BG_DIR) that the app's
 * background panel already reads, so jobs from all three engines show up in one
 * place. A tiny supervisor process owns each job: it starts the command, keeps
 * the log, and writes the exit code when the command ends — the shell tool call
 * that ran `bg start` returns at once.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { updateJobs } = require('./job-store.cjs');

const HELP = `Usage:
  bg start [--desc TEXT] [--log FILE] [--cwd DIR] -- PROGRAM [ARGS...]
  bg start [--desc TEXT] [--log FILE] [--cwd DIR] --node SCRIPT [ARGS...]
  bg start [--desc TEXT] [--log FILE] [--cwd DIR] --shell "COMMAND LINE"
  bg output ID [--wait-for REGEX] [--until-exit] [--timeout SECONDS]
  bg kill ID
  bg list
  bg run [--after SECONDS] [--desc TEXT] [--cwd DIR] (--shell "COMMAND LINE" | --b64 BASE64 | -- PROGRAM [ARGS...])
  bg wait --file FILE --contains TEXT [--timeout SECONDS]

start returns at once with a job id; the command keeps running and its output
goes to a log (in CoCode's background folder unless --log is given).
output prints what the job wrote since the last call. With --wait-for (a
regular expression) or --until-exit it waits until that happens or --timeout
(default 120, max 600) passes — use it instead of sleep.
--node runs a script on CoCode's bundled Node runtime; --shell runs one command
line through the shell (bash, or PowerShell on Windows).
run behaves like running the command directly: output streams through and the
exit code is passed on. If it is still running after --after seconds (default
120), run returns with a job id and the command keeps going as a background job.
wait (older form) polls the last 64 KiB of FILE for TEXT; exit 3 on timeout.
`;

const MAX_WAIT_S = 600;
const MAX_CHUNK = 30000;
const MAX_RUNNING = 16;

const bgDir = () => process.env.COCODE_BG_DIR
  || path.join(process.env.CODEX_AGENT_HOME || path.join(os.homedir(), '.codex-agent'), 'engines', 'opencode', 'background');
const stateFile = () => path.join(bgDir(), 'jobs.json');

// ---- shared job store ----------------------------------------------------------

function readJobs() {
  try {
    const data = JSON.parse(fs.readFileSync(stateFile(), 'utf-8'));
    return Array.isArray(data.jobs) ? data.jobs : [];
  } catch (_) {
    return [];
  }
}

/** The conversation a job belongs to: codex sets CODEX_THREAD_ID, the Claude channel COCODE_THREAD_ID. */
const currentThread = () => process.env.COCODE_THREAD_ID || process.env.CODEX_THREAD_ID || null;

/**
 * Merge `patch` into job `id`. Only `create` may add a missing record: a
 * finished `bg run` removes its own record, and an exit update that raced the
 * removal used to bring it back as a bare {id, exitCode} entry.
 */
function writeJob(id, patch, { create = false } = {}) {
  return updateJobs(stateFile(), (jobs) => {
    const i = jobs.findIndex((j) => String(j.id) === id);
    if (i < 0 && !create) return null;
    const next = { ...(i >= 0 ? jobs[i] : { id }), ...patch };
    if (i >= 0) jobs[i] = next; else jobs.push(next);
    return next;
  });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return Boolean(err && err.code === 'EPERM'); }
}

function withStatus(job) {
  if (!job) return null;
  if ((job.exitCode === null || job.exitCode === undefined) && job.pid && !pidAlive(job.pid) && !pidAlive(job.supervisor)) {
    // Neither the command nor its supervisor is alive and nobody wrote an exit code.
    return { ...job, exitCode: 1, status: 'stopped', ended: job.ended || Date.now() };
  }
  return job;
}

function findJob(id) {
  return withStatus(readJobs().find((j) => String(j.id) === String(id)));
}

// A foreground run checks every 100 ms. The registry is replaced atomically
// and can contain years of history. Keep just this waiter's record, and
// always check the processes even when the registry hasn't changed.
function jobPoller(id) {
  const file = stateFile();
  let stamp, row;
  return () => {
    let current;
    try {
      const s = fs.statSync(file, { bigint: true });
      current = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
    } catch (_) {}
    if (!row || !current || current !== stamp) {
      row = readJobs().find(j => String(j.id) === String(id));
      stamp = current;
    }
    const job = withStatus(row);
    // The supervisor may have committed its exit code between stat and
    // the liveness probes. Confirm a missing process before guessing failure.
    return job && job !== row ? findJob(id) : job;
  };
}

const newId = (jobs) => {
  const taken = new Set(jobs.map((j) => String(j.id)));
  for (;;) {
    const id = `bg-${Math.random().toString(36).slice(2, 7)}`;
    if (!taken.has(id)) return id;
  }
};

// ---- start ------------------------------------------------------------------------

function parseStart(args) {
  const out = { log: '', cwd: process.cwd(), command: [], node: false, shell: '', desc: '' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--' || arg === '--node') {
      out.node = arg === '--node';
      out.command = args.slice(i + 1);
      break;
    }
    if (['--log', '--cwd', '--desc', '--shell'].includes(arg) && args[i + 1] !== undefined && !(arg !== '--shell' && arg !== '--desc' && args[i + 1].startsWith('--'))) {
      out[arg.slice(2)] = args[++i];
    } else {
      throw new Error(`Invalid start option: ${arg}`);
    }
  }
  if (out.shell) {
    if (out.command.length) throw new Error('start takes either --shell "COMMAND" or -- PROGRAM ARGS, not both');
  } else if (!out.command.length) {
    throw new Error('start requires a program (-- PROGRAM ARGS, --node SCRIPT or --shell "COMMAND")');
  }
  out.cwd = path.resolve(out.cwd);
  if (out.log) out.log = path.resolve(out.cwd, out.log);
  return out;
}

/** `name` resolved through PATH and PATHEXT on Windows, or null. */
function resolveWindowsCommand(name, env) {
  if (!name) return null;
  const exts = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExt = /\.[a-z0-9]+$/i.test(name);
  const candidates = (dir) => (hasExt ? [path.join(dir, name)] : exts.map((e) => path.join(dir, name + e.toLowerCase())));
  if (/[\\/]/.test(name)) {
    for (const file of candidates('')) if (fs.existsSync(file)) return file;
    return null;
  }
  for (const dir of String(env.PATH || env.Path || '').split(';').filter(Boolean)) {
    for (const file of candidates(dir)) if (fs.existsSync(file)) return file;
  }
  return null;
}

/** Quote one argument for a `cmd /s /c "..."` line. */
function cmdQuote(arg) {
  const s = String(arg);
  return /[\s"&|<>^()%!]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The program and arguments the supervisor spawns, and whether it runs on the
 * bundled Node. The environment is not part of the spec: the supervisor
 * inherits it, so no variable (some hold keys) is ever written to disk.
 */
function commandSpec(options) {
  const env = process.env;
  let node = false;
  let command = options.command[0];
  let args = options.command.slice(1);
  if (options.shell) {
    if (process.platform === 'win32') {
      command = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ${options.shell}`];
    } else {
      command = process.env.SHELL && /bash|zsh$/.test(process.env.SHELL) ? process.env.SHELL : '/bin/bash';
      args = ['-c', options.shell];
    }
  } else if (options.node) {
    command = process.execPath;
    args = options.command;
    node = true;
  } else if (process.platform === 'win32') {
    // CreateProcess runs only .exe files: `npm`, `npx`, `pnpm` and the CoCode
    // commands are .cmd/.bat shims and failed with ENOENT. Resolve the name
    // through PATHEXT and hand batch files to cmd.exe.
    const resolved = resolveWindowsCommand(command, env);
    if (resolved && /\.(cmd|bat)$/i.test(resolved)) {
      args = ['/d', '/s', '/c', [resolved, ...args].map(cmdQuote).join(' ')];
      command = env.ComSpec || env.COMSPEC || 'cmd.exe';
    } else if (resolved) {
      command = resolved;
    }
  }
  return { command, args, node };
}

const errFile = (id) => path.join(bgDir(), `${id}.err`);
const stopFile = (id, supervisor) => path.join(bgDir(), `${id}.${supervisor}.stop`);

/**
 * Start a job and resolve once the command is running (or reject if it could
 * not start). The supervisor is detached, so it outlives this process and the
 * shell tool call that ran it.
 *
 * No IPC: the Windows sandbox refuses to create the pipe (spawn EPERM,
 * measured 2026-11-07), and it kills non-detached children when the tool call
 * returns. The supervisor reports through the job store instead — a running
 * record, or an `.err` file when the command could not start.
 */
async function start(options) {
  if (!fs.statSync(options.cwd).isDirectory()) throw new Error('Working directory is not a directory');
  const jobs = readJobs();
  const running = jobs.filter((j) => (j.exitCode === null || j.exitCode === undefined) && pidAlive(j.pid)).length;
  if (running >= MAX_RUNNING) throw new Error(`Too many background jobs are running (${running}). Stop finished ones with bg kill first.`);
  const id = newId(jobs);
  const log = options.log || path.join(bgDir(), `${id}.log`);
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  fs.mkdirSync(bgDir(), { recursive: true });
  const spec = {
    id,
    log,
    cwd: options.cwd,
    ...commandSpec(options),
    display: options.shell || options.command.join(' '),
    desc: options.desc || '',
    thread: currentThread(),
    // `bg run`: the caller is still in the foreground and owns the command.
    attachedTo: options.attachedTo || null
  };
  const encoded = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64');
  const supervisorPid = await launchSupervisor(encoded, options.cwd);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const job = readJobs().find((j) => String(j.id) === id);
    if (job && job.pid) return { status: 'started', id, pid: job.pid, log, next: `bgjob output ${id} --until-exit --timeout 600` };
    let err = '';
    try { err = fs.readFileSync(errFile(id), 'utf8'); } catch (_) {}
    if (err) {
      try { fs.rmSync(errFile(id), { force: true }); } catch (_) {}
      throw new Error(err.trim());
    }
    if (supervisorPid && !pidAlive(supervisorPid)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Object.assign(new Error(`could not confirm startup of ${id}; the command may already have run and was not retried`), { mayHaveStarted: true });
}

/**
 * Start the supervisor outside this process's handle set; resolves to its pid.
 *
 * Windows: Node's spawn lets the child inherit every inheritable handle,
 * including the pipe the shell tool reads `bg start`'s output from, so the
 * codex sandbox held the tool call open until the job ended (14.7 s for a 15 s
 * job, measured 2026-11-07). Start-Process goes through ShellExecute, which
 * inherits no handles, and keeps the same restricted token.
 */
function launchSupervisor(encoded, cwd) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  if (process.platform !== 'win32') {
    const child = spawn(process.execPath, [__filename, '__supervise', encoded], { cwd, env, detached: true, stdio: 'ignore' });
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(child.pid); });
    });
  }
  // The sandbox also refuses to create pipes (spawn EPERM), so PowerShell's
  // output cannot be read: only its exit code. The supervisor reports itself
  // through the job store, so its pid is not needed here.
  const q = (s) => String(s).replace(/'/g, "''");
  const script = `Start-Process -WindowStyle Hidden -WorkingDirectory '${q(cwd)}' -FilePath '${q(process.execPath)}' -ArgumentList '"${q(__filename)}" __supervise ${encoded}'; if (-not $?) { exit 1 }`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { cwd, env, windowsHide: true, stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve(null) : reject(Object.assign(
      new Error(`could not confirm the background supervisor started (PowerShell exit ${code}); command not retried`), { mayHaveStarted: true }
    ))));
  });
}

/** Stop a command and its children. Resolves once taskkill has run on Windows. */
function stopTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid || pid === process.ppid) {
    return Promise.reject(new Error('Invalid background process pid; refusing to signal'));
  }
  if (process.platform === 'win32') {
    // Ignored stdio: the sandbox refuses the pipes execFile would create.
    return new Promise((resolve, reject) => {
      const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tk.once('error', reject);
      tk.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`taskkill exited with code ${code}`)));
    });
  }
  try { process.kill(-pid, 'SIGTERM'); } catch (err) {
    if (err.code !== 'ESRCH') return Promise.reject(err);
    try { process.kill(pid, 'SIGTERM'); } catch (single) {
      if (single.code !== 'ESRCH') return Promise.reject(single);
    }
  }
  return Promise.resolve();
}

/** Runs in the detached supervisor: own the command, record its pid and exit code. */
function supervise(encoded) {
  const spec = JSON.parse(Buffer.from(String(encoded || ''), 'base64').toString('utf8'));
  const fail = (message) => {
    try { fs.writeFileSync(errFile(spec.id), `spawn ${spec.command}: ${message}`); } catch (_) {}
    process.exit(1);
  };
  const env = { ...process.env };
  // The supervisor needs this switch; an arbitrary program (or Electron app) must not inherit it.
  if (!spec.node) delete env.ELECTRON_RUN_AS_NODE;
  const fd = fs.openSync(spec.log, 'a', 0o600);
  let child;
  try {
    child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env,
      // Unix: own process group, so `bg kill` stops the whole tree. Windows:
      // keep a (hidden) console — PowerShell started without one exits at once.
      detached: process.platform !== 'win32',
      windowsHide: true,
      // A file, not a pipe: a surviving descendant cannot keep a tool call open.
      stdio: ['ignore', fd, fd]
    });
  } catch (err) {
    fs.closeSync(fd);
    fail(err.code || err.message);
    return;
  }
  fs.closeSync(fd);
  const started = Date.now();
  let spawned = false;
  child.once('error', (err) => {
    // A command that never started is reported to `bg start`, not listed as a job.
    if (!spawned) return fail(err.code || err.message);
    writeJob(spec.id, { exitCode: 127, ended: Date.now(), status: 'exited' });
    process.exit(1);
  });
  child.once('spawn', () => {
    spawned = true;
    try {
      writeJob(spec.id, {
        id: spec.id, pid: child.pid, supervisor: process.pid, owner: 'bg', command: spec.display,
        description: spec.desc, cwd: spec.cwd, sessionID: spec.thread, log: spec.log,
        started, ended: null, exitCode: null, status: 'running',
        foreground: Boolean(spec.attachedTo), acceptsStopRequest: true
      }, { create: true });
    } catch (_) {
      // The payload already started. Don't leave it running without a job,
      // or report a pre-spawn error that would allow `run` to replay it.
      stopTree(child.pid).catch(() => {});
    }
  });
  // A `bg run` caller that disappears while the command is still in the
  // foreground was cancelled (stop button, turn aborted, tool timeout), often
  // with SIGKILL that it cannot pass on. Its command goes with it. Once the
  // command has been moved to the background it no longer depends on the caller.
  let attached = spec.attachedTo;
  let stopping = false;
  const request = stopFile(spec.id, process.pid);
  const watch = setInterval(() => {
    if (!spawned || stopping) return;
    if (!fs.existsSync(request)) {
      if (!attached || pidAlive(attached)) return;
      const rec = readJobs().find((j) => String(j.id) === spec.id);
      if (rec?.foreground === false) { attached = null; return; }
    }
    // A restricted caller cannot signal a different sandbox instance. Signal
    // only the child we actually spawned, never a pid supplied by a requester.
    stopping = true;
    stopTree(child.pid).catch(() => { stopping = false; });
  }, 250);
  child.once('exit', (code, signal) => {
    clearInterval(watch);
    try { fs.unlinkSync(request); } catch (_) {}
    const prev = readJobs().find((j) => String(j.id) === spec.id) || {};
    writeJob(spec.id, {
      exitCode: code ?? (signal ? 128 : 1),
      ended: Date.now(),
      status: stopping || prev.status === 'killed' ? 'killed' : 'exited',
      ...(stopping ? { foreground: false } : {})
    });
    process.exit(0);
  });
}

// ---- output / kill / list -------------------------------------------------------

function parseOutput(args) {
  const out = { id: '', waitFor: '', untilExit: false, timeout: 120 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--wait-for' && args[i + 1] !== undefined) out.waitFor = args[++i];
    else if (a === '--until-exit') out.untilExit = true;
    else if (a === '--timeout' && args[i + 1] !== undefined) out.timeout = Number(args[++i]);
    else if (!a.startsWith('--') && !out.id) out.id = a;
    else throw new Error(`Invalid output option: ${a}`);
  }
  if (!out.id) throw new Error('output requires a job id (see bg list)');
  if (!Number.isFinite(out.timeout) || out.timeout <= 0) throw new Error('--timeout must be a positive number of seconds');
  out.timeout = Math.min(MAX_WAIT_S, out.timeout);
  if (out.waitFor) new RegExp(out.waitFor, 'm'); // fail early on a bad pattern
  return out;
}

const offsetFile = (id) => path.join(bgDir(), `${id}.offset`);

function readNew(job) {
  let offset = 0;
  try { offset = Number(fs.readFileSync(offsetFile(job.id), 'utf8')) || 0; } catch (_) {}
  let size = 0;
  try { size = fs.statSync(job.log).size; } catch (_) { return ''; }
  if (size <= offset) return '';
  const len = Math.min(size - offset, MAX_CHUNK * 4);
  const from = size - offset > len ? size - len : offset;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(job.log, 'r');
  try { fs.readSync(fd, buf, 0, len, from); } finally { fs.closeSync(fd); }
  try { fs.writeFileSync(offsetFile(job.id), String(size)); } catch (_) {}
  let text = buf.toString('utf8');
  const skipped = from - offset;
  if (text.length > MAX_CHUNK) text = text.slice(-MAX_CHUNK);
  if (skipped > 0 || text.length < buf.length / 4) text = `…[earlier output omitted; full log: ${job.log}]\n${text}`;
  return text;
}

function tailMatches(job, re) {
  try {
    const size = fs.statSync(job.log).size;
    const from = Math.max(0, size - 256 * 1024);
    const buf = Buffer.alloc(size - from);
    const fd = fs.openSync(job.log, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
    return re.test(buf.toString('utf8'));
  } catch (_) {
    return false;
  }
}

const secs = (ms) => `${Math.round(ms / 1000)}s`;
const done = (job) => job.exitCode !== null && job.exitCode !== undefined;

function describe(job) {
  if (!done(job)) return `running for ${secs(Date.now() - job.started)}`;
  const took = secs((job.ended || Date.now()) - job.started);
  if (job.status === 'killed') return `stopped by bg kill after ${took}`;
  if (job.status === 'stopped') return `ended without an exit code after ${took} (its process is gone)`;
  return `exited with code ${job.exitCode} after ${took}`;
}

async function output(options) {
  const poll = jobPoller(options.id);
  let job = poll();
  const missing = () => new Error(`No background job "${options.id}" (see bg list)`);
  if (!job) throw missing();
  const re = options.waitFor ? new RegExp(options.waitFor, 'm') : null;
  const waiting = Boolean(re || options.untilExit);
  const began = Date.now();
  let reason = '';
  if (waiting) {
    reason = 'timed out';
    while (Date.now() - began < options.timeout * 1000) {
      if (re && tailMatches(job, re)) { reason = 'pattern matched'; break; }
      if (done(job)) { reason = 'job ended'; break; }
      await new Promise((r) => setTimeout(r, 500));
      job = poll();
      if (!job) throw missing();
    }
  }
  const text = readNew(job);
  const head = `[${job.id}] ${describe(job)}${waiting ? ` — ${reason} after ${secs(Date.now() - began)}` : ''}`;
  return `${head}\n${text || '(no new output)'}`;
}

async function kill(id) {
  const job = findJob(id);
  if (!job) throw new Error(`No background job "${id}" (see bg list)`);
  if (!Number.isSafeInteger(job.pid) || job.pid <= 1 || job.pid > 0x7fffffff || job.pid === process.pid || job.pid === process.ppid) {
    throw new Error('Invalid background process pid; refusing to signal');
  }
  if (done(job)) return `[${job.id}] already ${describe(job)}`;
  if (job.acceptsStopRequest && job.owner === 'bg' && /^bg-[a-z0-9]+$/.test(id) && Number.isSafeInteger(job.supervisor) && pidAlive(job.supervisor)) {
    const request = stopFile(id, job.supervisor);
    try {
      fs.writeFileSync(request, '', { flag: 'wx', mode: 0o600 });
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
    const poll = jobPoller(id);
    for (let i = 0; i < 30; i++) {
      const rec = poll();
      if (rec && done(rec)) {
        try { fs.unlinkSync(request); } catch (_) {}
        return `[${id}] stopped (${job.description || job.command})`;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return `[${id}] stop requested; process has not exited yet`;
  }
  // Wait for taskkill: the sandbox ends a tool call's remaining children when
  // it returns, which stopped taskkill before it ran.
  await stopTree(job.pid);
  writeJob(job.id, { status: 'killed', foreground: false });
  if (process.platform === 'win32' && pidAlive(job.pid)) { try { process.kill(job.pid); } catch (_) {} }
  for (let i = 0; i < 20 && pidAlive(job.pid); i++) await new Promise((r) => setTimeout(r, 100));
  return pidAlive(job.pid)
    ? `[${job.id}] asked to stop, but pid ${job.pid} is still running`
    : `[${job.id}] stopped (${job.command})`;
}

function list() {
  const thread = currentThread();
  const jobs = readJobs()
    .filter((j) => j.foreground !== true && (!thread || j.sessionID === thread))
    .sort((a, b) => (b.started || 0) - (a.started || 0))
    .slice(0, 20)
    .map(withStatus);
  if (!jobs.length) return 'No background jobs.';
  return jobs.map((j) => `${j.id}  ${describe(j)}  ${(j.description || j.command || '').slice(0, 80)}`).join('\n');
}

// ---- run: foreground first, background once it runs long ------------------------

const DEFAULT_AFTER_S = 120;

function parseRun(args) {
  const out = { after: DEFAULT_AFTER_S, rest: [] };
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--after' && args[i + 1] !== undefined) {
      out.after = Number(args[++i]);
    } else if (a === '--b64' && args[i + 1] !== undefined) {
      out.rest.push('--shell', Buffer.from(args[++i], 'base64').toString('utf8'));
    } else if (a === '--' || a === '--node') {
      out.rest.push(...args.slice(i));
      break;
    } else {
      out.rest.push(a);
    }
  }
  if (!Number.isFinite(out.after) || out.after <= 0) throw new Error('--after must be a positive number of seconds');
  const start = parseStart(out.rest);
  return { ...start, after: Math.min(out.after, 24 * 3600) };
}

/** Where `bg run` reports to: the tools the current engine gives the model. */
function followUpHint(id) {
  if (process.env.COCODE_BG_STYLE === 'claude') {
    return [
      `- Check on it or wait: bash_output {"shellId":"${id}"} (add "untilExit": true or "waitFor": "REGEX", with "timeoutSec" up to 600)`,
      `- Stop it: bash_kill {"shellId":"${id}"}`
    ];
  }
  return [
    `- Check on it or wait: bgjob output ${id} (add --until-exit --timeout 600, or --wait-for REGEX)`,
    `- Stop it: bgjob kill ${id}`
  ];
}

/** Run the command in the foreground; it was not possible to supervise it. */
function runDirect(options) {
  const spec = commandSpec(options);
  const env = { ...process.env };
  if (!spec.node) delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, { cwd: options.cwd, env, stdio: 'inherit', windowsHide: true });
    child.once('error', (err) => { process.stderr.write(`bg: ${err.message}\n`); resolve(127); });
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

/**
 * Behave like the command itself until it has run for `after` seconds, then
 * hand it over to the background and return. Resolves to the exit code.
 */
async function run(options, out = process.stdout) {
  let started;
  try {
    started = await start({ ...options, attachedTo: process.pid });
  } catch (err) {
    // No job store (read-only sandbox, too many jobs): still run the command.
    if (err.mayHaveStarted) throw err;
    return runDirect(options);
  }
  const { id, log } = started;
  const poll = jobPoller(id);
  let offset = 0;
  const pump = () => {
    let size = 0;
    try { size = fs.statSync(log).size; } catch (_) { return; }
    if (size <= offset) return;
    const buf = Buffer.alloc(size - offset);
    const fd = fs.openSync(log, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, offset); } finally { fs.closeSync(fd); }
    offset = size;
    out.write(buf);
  };

  // The supervisor observes the caller disappearing (including SIGKILL) and
  // stops its own child while attached. Never signal a PID read from the store.
  const onSignal = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  for (const [sig, code] of Object.entries(onSignal)) {
    try { process.once(sig, () => process.exit(code)); } catch (_) {}
  }

  const deadline = Date.now() + options.after * 1000;
  for (;;) {
    pump();
    const job = poll();
    if (job && done(job)) {
      pump();
      // A foreground command leaves nothing behind.
      updateJobs(stateFile(), (jobs) => {
        const index = jobs.findIndex((j) => String(j.id) === id);
        return index < 0 ? null : jobs.splice(index, 1);
      });
      if (!options.log) { try { fs.rmSync(log, { force: true }); } catch (_) {} }
      try { fs.rmSync(offsetFile(id), { force: true }); } catch (_) {}
      return job.status === 'killed' ? 143 : job.exitCode;
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  // Still running: hand it over. Later `bg output` calls start after what was shown here.
  if (!writeJob(id, { foreground: false, movedToBackground: Date.now() })) {
    throw new Error(`Background job ${id} disappeared before handoff; the command was not retried`);
  }
  try { fs.writeFileSync(offsetFile(id), String(offset)); } catch (_) {}
  const lines = [
    '',
    `[CoCode] Still running after ${secs(options.after * 1000)}, so it was moved to the background as job ${id}. It keeps running; nothing was lost.`,
    ...followUpHint(id),
    'Meanwhile you can work on something else, try another approach (stop it first if it is no longer needed), or finish your reply and leave it running.'
  ];
  out.write(`${lines.join('\n')}\n`);
  return 0;
}

// ---- legacy wait -----------------------------------------------------------------

function parseWait(args) {
  const out = { file: '', contains: '', timeout: 30 };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!['--file', '--contains', '--timeout'].includes(key) || args[i + 1] === undefined) {
      throw new Error(`Invalid wait option: ${key}`);
    }
    out[key.slice(2)] = args[++i];
  }
  out.timeout = Number(out.timeout);
  if (!out.file || !out.contains || !Number.isFinite(out.timeout) || out.timeout <= 0 || out.timeout > 3600) {
    throw new Error('wait requires --file, nonempty --contains, and --timeout in (0, 3600]');
  }
  if (Buffer.byteLength(out.contains) > 65536) throw new Error('Completion marker exceeds 64 KiB');
  out.file = path.resolve(out.file);
  return out;
}

function hasMarker(file, marker) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Completion log must be a regular file');
    const size = Math.min(stat.size, 65536);
    const tail = Buffer.alloc(size);
    const read = fs.readSync(fd, tail, 0, size, Math.max(0, stat.size - size));
    return tail.subarray(0, read).includes(Buffer.from(marker));
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

async function waitFor(options) {
  const began = performance.now();
  const timeoutMs = options.timeout * 1000;
  while (true) {
    if (hasMarker(options.file, options.contains)) {
      return { status: 'ready', file: options.file, elapsedMs: Math.round(performance.now() - began) };
    }
    const remaining = timeoutMs - (performance.now() - began);
    if (remaining <= 0) {
      const error = new Error(`Completion marker not found within ${options.timeout}s: ${options.file}`);
      error.exitCode = 3;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, remaining)));
  }
}

async function main(argv = process.argv.slice(2)) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(HELP);
    return;
  }
  const [action, ...args] = argv;
  if (action === '__supervise') return supervise(args[0]);
  if (action === 'start') process.stdout.write(`${JSON.stringify(await start(parseStart(args)))}\n`);
  else if (action === 'wait') process.stdout.write(`${JSON.stringify(await waitFor(parseWait(args)))}\n`);
  else if (action === 'output') process.stdout.write(`${await output(parseOutput(args))}\n`);
  else if (action === 'kill') process.stdout.write(`${await kill(args[0])}\n`);
  else if (action === 'list') process.stdout.write(`${list()}\n`);
  else if (action === 'run') process.exitCode = await run(parseRun(args));
  else throw new Error(`Unknown action: ${action} (run bg --help)`);
}

module.exports = { parseStart, parseWait, parseOutput, parseRun, start, run, output, kill, list, hasMarker, waitFor, readJobs, findJob };
if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`bg: ${err.message}\n`);
    process.exitCode = err.exitCode || 2;
  });
}

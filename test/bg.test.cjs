'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const bg = require('../tools/lib/bg.cjs');

const ROOT = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-bg-'));
const cli = path.join(ROOT, 'tools/lib/bg.cjs');
const bgDir = path.join(temp, 'jobs');
process.env.COCODE_BG_DIR = bgDir;
process.env.CODEX_THREAD_ID = 'thread-test';
// Set by the Claude channel for every shell call; it would outrank the codex id above.
delete process.env.COCODE_THREAD_ID;
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
const children = [];
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}: ${err.stack}`);
  }
}

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 5000 });
}

(async () => {
  await test('start rejects a missing program, mixed forms and unknown options; --log is optional', () => {
    assert.throws(() => bg.parseStart(['--log', 'x']), /requires/);
    assert.throws(() => bg.parseStart(['--wat', 'x']), /Invalid/);
    assert.throws(() => bg.parseStart(['--shell', 'echo a', '--', 'echo']), /either/);
    assert.deepStrictEqual(bg.parseStart(['--', 'echo']).command, ['echo']);
    assert.strictEqual(bg.parseStart(['--desc', 'x', '--shell', 'echo a && echo b']).shell, 'echo a && echo b');
  });
  await test('arguments and paths with spaces are not shell-split', () => {
    const parsed = bg.parseStart(['--log', 'a log', '--cwd', temp, '--', 'program', 'one argument', '&& echo no']);
    assert.deepStrictEqual(parsed.command, ['program', 'one argument', '&& echo no']);
    assert.strictEqual(parsed.log, path.join(temp, 'a log'));
  });
  await test('wait rejects invalid deadlines and empty markers', () => {
    for (const timeout of ['NaN', '0', '-1', '3601']) {
      assert.throws(() => bg.parseWait(['--file', 'x', '--contains', 'done', '--timeout', timeout]));
    }
    assert.throws(() => bg.parseWait(['--file', 'x', '--contains', '']));
  });
  await test('start reports spawn failures rather than a fake PID', async () => {
    await assert.rejects(bg.start(bg.parseStart(['--log', path.join(temp, 'bad.log'), '--', path.join(temp, 'missing-program')])));
  });
  await test('missing completion file has a bounded timeout', async () => {
    const began = performance.now();
    await assert.rejects(bg.waitFor({ file: path.join(temp, 'missing'), contains: 'done', timeout: 0.05 }), (err) => err.exitCode === 3);
    assert.ok(performance.now() - began < 1500);
  });
  await test('polling notices a marker written after the call starts', async () => {
    const file = path.join(temp, 'later.log');
    const timer = setTimeout(() => fs.writeFileSync(file, 'WATCH-DONE'), 30);
    try {
      const result = await bg.waitFor({ file, contains: 'WATCH-DONE', timeout: 2 });
      assert.strictEqual(result.status, 'ready');
    } finally {
      clearTimeout(timer);
    }
  });
  await test('marker reading is bounded and supports UTF-8', () => {
    const file = path.join(temp, 'large.log');
    fs.writeFileSync(file, 'old marker' + 'x'.repeat(100000) + '测试完成');
    assert.strictEqual(bg.hasMarker(file, 'old marker'), false);
    assert.strictEqual(bg.hasMarker(file, '测试完成'), true);
  });
  await test('listing and waiting read one snapshot, while log growth and registry replacements stay visible', async () => {
    const dir = fs.mkdtempSync(path.join(temp, 'history-'));
    const store = path.join(dir, 'jobs.json');
    const log = path.join(dir, 'job.log');
    const jobs = Array.from({ length: 100 }, (_, i) => ({
      id: 'job-' + i, pid: process.pid, started: i + 1, sessionID: 'thread-test', log, command: 'fixture'
    }));
    const write = () => {
      fs.writeFileSync(store + '.tmp', JSON.stringify({ jobs }));
      fs.renameSync(store + '.tmp', store);
    };
    write();
    fs.writeFileSync(log, '');
    const read = fs.readFileSync;
    let reads = 0;
    process.env.COCODE_BG_DIR = dir;
    fs.readFileSync = function (file, ...args) {
      if (file === store) reads++;
      return read.call(this, file, ...args);
    };
    try {
      const rows = bg.list().split('\n');
      assert.equal(reads, 1);
      assert.equal(rows.length, 20);
      assert.match(rows[0], /^job-99  running/);
      assert.match(rows.at(-1), /^job-80  running/);
      const waiting = bg.output({ id: 'job-99', waitFor: 'ready', timeout: 3 });
      fs.appendFileSync(log, 'ready');
      assert.match(await waiting, /pattern matched/);
      assert.equal(reads, 2, 'log changes do not require reparsing the registry');
      const ending = bg.output({ id: 'job-99', untilExit: true, timeout: 3 });
      jobs.at(-1).exitCode = 7;
      write();
      assert.match(await ending, /exited with code 7/);
      assert.equal(reads, 4, 'a replace must invalidate the held record');
    } finally {
      process.env.COCODE_BG_DIR = bgDir;
      fs.readFileSync = read;
    }
  });
  await test('a supervisor exiting during the PID check keeps its actual exit code', async () => {
    const dir = fs.mkdtempSync(path.join(temp, 'exit-race-'));
    const store = path.join(dir, 'jobs.json');
    const job = { id: 'racing', pid: 10001, supervisor: 10002, log: path.join(dir, 'empty.log'), started: 1 };
    fs.writeFileSync(store, JSON.stringify({ jobs: [job] }));
    const kill = process.kill;
    process.env.COCODE_BG_DIR = dir;
    process.kill = (pid, signal) => {
      assert.equal(signal, 0);
      if (pid === job.pid) {
        fs.writeFileSync(store + '.tmp', JSON.stringify({ jobs: [{ ...job, exitCode: 7, ended: 2 }] }));
        fs.renameSync(store + '.tmp', store);
      }
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    };
    try {
      assert.match(await bg.output({ id: job.id, untilExit: true, timeout: 2 }), /exited with code 7/);
    } finally {
      process.kill = kill;
      process.env.COCODE_BG_DIR = bgDir;
    }
  });
  await test('background service returns before exit and keeps writing to its log', async () => {
    const fixture = path.join(temp, 'child with spaces.cjs');
    const log = path.join(temp, 'service log.txt');
    fs.writeFileSync(log, 'PREEXISTING\n');
    fs.writeFileSync(fixture, [
      'console.log("STDOUT", process.argv[2]);',
      'console.error("STDERR");',
      'setTimeout(() => console.log("WATCH-DONE"), 100);',
      'setTimeout(() => {}, 3000);'
    ].join('\n'));
    const began = performance.now();
    const result = run(['start', '--log', log, '--node', fixture, 'one argument; not a shell']);
    assert.strictEqual(result.status, 0, result.stderr);
    const job = JSON.parse(result.stdout);
    children.push(job.pid);
    assert.strictEqual(job.status, 'started');
    assert.ok(/^bg-/.test(job.id) && job.next.includes(`bgjob output ${job.id}`));
    assert.ok(performance.now() - began < 2000, 'must not wait for the 3-second child to exit');
    process.kill(job.pid, 0);
    await bg.waitFor({ file: log, contains: 'WATCH-DONE', timeout: 2 });
    const text = fs.readFileSync(log, 'utf8');
    assert.ok(text.startsWith('PREEXISTING\n'), 'append, never truncate');
    assert.ok(text.includes('STDOUT one argument; not a shell'));
    assert.ok(text.includes('STDERR'));
  });
  await test('output waits for the exit and reports the code; jobs land in the shared store', async () => {
    const started = await bg.start(bg.parseStart(['--desc', 'fake build', '--shell', 'echo building; sleep 1; echo BUILD-DONE; exit 3']));
    const waited = await bg.output(bg.parseOutput([started.id, '--wait-for', 'BUILD-DONE', '--timeout', '10']));
    assert.ok(/pattern matched/.test(waited) && waited.includes('building'), waited);
    const ended = await bg.output(bg.parseOutput([started.id, '--until-exit', '--timeout', '10']));
    assert.ok(/exited with code 3/.test(ended), ended);
    assert.ok(!ended.includes('building'), 'output already read is not repeated');
    const rec = JSON.parse(fs.readFileSync(path.join(bgDir, 'jobs.json'), 'utf8')).jobs.find((j) => j.id === started.id);
    assert.strictEqual(rec.exitCode, 3);
    assert.strictEqual(rec.sessionID, 'thread-test');
    assert.strictEqual(rec.description, 'fake build');
    assert.ok(rec.started && rec.ended && rec.log, 'the fields the background panel reads');
  });
  await test('kill stops the job tree and list scopes jobs to the conversation', async () => {
    const started = await bg.start(bg.parseStart(['--desc', 'sleeper', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)']));
    children.push(started.pid);
    assert.ok(bg.list().includes('sleeper'));
    process.env.CODEX_THREAD_ID = 'another-thread';
    assert.ok(!bg.list().includes('sleeper'), 'another conversation does not see it');
    process.env.CODEX_THREAD_ID = 'thread-test';
    assert.ok((await bg.kill(started.id)).includes('stopped'));
    assert.throws(() => process.kill(started.pid, 0));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(/stopped by bg kill/.test(await bg.output(bg.parseOutput([started.id]))));
  });
  await test('a Claude-channel job knows its conversation; a finished foreground run leaves no record', async () => {
    const before = new Set(bg.readJobs().map((j) => j.id));
    const claudeEnv = { ...env, COCODE_THREAD_ID: 'ses_claude', CODEX_THREAD_ID: '' };
    const quick = spawnSync(process.execPath, [cli, 'run', '--after', '5', '--shell', 'echo quick'], { env: claudeEnv, encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(quick.status, 0, quick.stderr);
    await new Promise((r) => setTimeout(r, 1500)); // let the supervisor's exit update land
    const added = bg.readJobs().filter((j) => !before.has(j.id));
    assert.deepStrictEqual(added, [], 'the exit update must not bring the removed record back');
    const slow = spawnSync(process.execPath, [cli, 'start', '--shell', 'sleep 5'], { env: claudeEnv, encoding: 'utf8', timeout: 15000 });
    const job = JSON.parse(slow.stdout);
    children.push(job.pid);
    assert.strictEqual(bg.readJobs().find((j) => j.id === job.id).sessionID, 'ses_claude');
    await bg.kill(job.id);
  });
  await test('a program that cannot start is an error, not a listed job', async () => {
    const before = bg.readJobs().length;
    await assert.rejects(bg.start(bg.parseStart(['--', path.join(temp, 'no-such-program')])), /ENOENT/);
    assert.strictEqual(bg.readJobs().length, before);
  });
  await test('CLI returns a distinct nonzero readiness timeout', () => {
    const result = run(['wait', '--file', path.join(temp, 'absent'), '--contains', 'done', '--timeout', '0.05']);
    assert.strictEqual(result.status, 3, result.stderr);
  });
  await test('both prompts advertise a background tool and avoid fixed sleeps', () => {
    const codex = fs.readFileSync(path.join(ROOT, 'src/main/prompts/agent-instructions.md'), 'utf8');
    assert.ok(codex.includes('bgjob start --desc'));
    // zsh and bash run their `bg` builtin instead ("no job control in this shell").
    assert.ok(!/(^|[^\w])bg (start|output|kill|list)\b/.test(codex), 'prompts must not send models to the shell builtin');
    assert.ok(codex.includes('bgjob output ID --until-exit'));
    assert.ok(codex.includes('bgjob kill ID'));
    assert.ok(/Never wait with a fixed `sleep`/.test(codex));
    for (const f of ['src/main/prompts/models/gemini.core.md', 'src/main/prompts/models/deepseek.md', 'src/main/prompts/windows-shell.md']) {
      assert.ok(fs.readFileSync(path.join(ROOT, f), 'utf8').includes('bgjob start'), `${f} points at bgjob start`);
    }
    const engine = fs.readFileSync(path.join(ROOT, 'src/main/engine.cjs'), 'utf8');
    assert.ok(/env\.COCODE_BG_DIR = BACKGROUND_DIR/.test(engine) && /writableRoots: \[QUEUE_DIR, BACKGROUND_DIR(?:,|\])/.test(engine), 'codex shells can record jobs');
    assert.strictEqual((fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf8').match(/extraWritable: \(\) => \[QUEUE_DIR, claudeRuntime\.BACKGROUND_DIR(?:,|\])/g) || []).length, 2, 'Claude and Gemini sandboxes too');
    // The Claude channel has real background tools (compat/background.mjs), so its
    // prompt points at those instead of the bg CLI.
    const claude = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/compat/prompt.md'), 'utf8');
    assert.ok(claude.includes('`bash_background`'));
    assert.ok(claude.includes('`bash_output`'));
    assert.ok(/Never wait with a fixed `sleep`/.test(claude));
  });
  await test('kill rejects invalid pids without ever signalling the caller process group', async () => {
    const originalKill = process.kill;
    const calls = [];
    try {
      process.kill = (pid, signal) => { calls.push({ pid, signal }); return true; };
      for (const pid of [null, undefined, 0, -1, 1, 1.5, process.pid, process.ppid, 0x80000000]) {
        fs.writeFileSync(path.join(bgDir, 'jobs.json'), JSON.stringify({ jobs: [{ id: 'invalid', pid, command: 'test', started: Date.now(), exitCode: null }] }));
        await assert.rejects(bg.kill('invalid'), /Invalid background process pid/);
      }
      assert.ok(calls.every((call) => call.signal === 0), 'no termination signal may be sent');
    } finally { process.kill = originalKill; }
  });
  await test('compat guards apply to the actual bash tool and the legacy alias', async () => {
    process.env.COCODE_TOOL_LOG = path.join(temp, 'telemetry.jsonl');
    const { ClaudeCompat } = await import(pathToFileURL(path.join(ROOT, 'src/main/claude-engine/compat/plugin.mjs')));
    const hooks = await ClaudeCompat();
    for (const tool of ['bash', 'shell']) {
      await assert.rejects(hooks['tool.execute.before']({ tool, callID: tool }, { args: { command: 'git reset --hard' } }), /Blocked/);
    }
    await hooks['tool.execute.before']({ tool: 'bash', callID: 'safe' }, { args: { command: 'git status --short' } });
    await hooks['tool.execute.after']({ tool: 'bash', callID: 'safe', args: {} }, { output: 'ok', metadata: { exit: 0 } });
    await hooks['tool.execute.before']({ tool: 'bash', callID: 'timeout' }, { args: { command: 'echo PRIVATE_COMMAND' } });
    const clock = Date.now;
    Date.now = () => clock() + 16000;
    try {
      await hooks['tool.execute.after']({ tool: 'bash', callID: 'timeout', args: { command: 'PRIVATE_COMMAND' } }, {
        output: '<shell_metadata>shell tool terminated command after exceeding timeout 280000 ms.</shell_metadata>'
      });
    } finally {
      Date.now = clock;
    }
    const records = fs.readFileSync(process.env.COCODE_TOOL_LOG, 'utf8').trim().split('\n').map((s) => JSON.parse(s));
    const timed = records.find((r) => r.timedOut);
    assert.ok(timed && timed.slow && !timed.ok);
    assert.ok(!JSON.stringify(records).includes('PRIVATE_COMMAND'), 'telemetry must not contain argument values');
  });
})().catch((err) => {
  failed++;
  console.error(err);
}).finally(async () => {
  for (const pid of children) {
    try { process.kill(pid); } catch (_) { /* already exited */ }
  }
  // Windows may briefly retain the log handle while the child is terminating.
  await new Promise((resolve) => setTimeout(resolve, 200));
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
});

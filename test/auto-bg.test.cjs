'use strict';

/* Long commands move to the background on their own: `bg run` and the codex rewrite. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn, spawnSync } = require('child_process');
const { Readable } = require('stream');

const ROOT = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-autobg-'));
process.env.COCODE_BG_DIR = path.join(temp, 'jobs');
const cli = path.join(ROOT, 'tools/lib/bg.cjs');
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
const autoBg = require('../src/main/account/auto-bg.cjs');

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

const jobs = () => {
  try { return JSON.parse(fs.readFileSync(path.join(temp, 'jobs', 'jobs.json'), 'utf8')).jobs; } catch (_) { return []; }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const posix = process.platform !== 'win32';

  await test('a command that finishes in time behaves like running it directly', () => {
    if (!posix) return;
    const r = spawnSync(process.execPath, [cli, 'run', '--after', '5', '--shell', 'echo out; echo err >&2; exit 3'], { env, encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(r.status, 3);
    assert.match(r.stdout, /out\n/);
    assert.match(r.stdout, /err\n/);
    assert.ok(!/moved to the background/.test(r.stdout));
    assert.strictEqual(jobs().length, 0, 'a foreground run leaves no job behind');
  });

  await test('--b64 carries quotes and non-ASCII text intact', () => {
    if (!posix) return;
    const command = `printf '%s\\n' "引号 'single' \\"double\\""`;
    const b64 = Buffer.from(command, 'utf8').toString('base64');
    const r = spawnSync(process.execPath, [cli, 'run', '--after', '5', '--b64', b64], { env, encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout.trim(), `引号 'single' "double"`);
  });

  await test('a long command is handed to the background and keeps its output and exit code', async () => {
    if (!posix) return;
    const began = Date.now();
    const r = spawnSync(process.execPath, [cli, 'run', '--after', '1', '--shell', 'echo first; sleep 2; echo second; exit 7'], { env, encoding: 'utf8', timeout: 15000 });
    assert.ok(Date.now() - began < 2500, 'returned at the hand-over, not at the end');
    assert.strictEqual(r.status, 0);
    assert.match(r.stdout, /first/);
    const id = (/as job (bg-[a-z0-9]+)/.exec(r.stdout) || [])[1];
    assert.ok(id, r.stdout);
    assert.match(r.stdout, new RegExp(`bgjob kill ${id}`));
    const job = jobs().find((j) => j.id === id);
    assert.strictEqual(job.foreground, false, 'listed as a background job now');
    const rest = spawnSync(process.execPath, [cli, 'output', id, '--until-exit', '--timeout', '10'], { env, encoding: 'utf8', timeout: 15000 });
    assert.match(rest.stdout, /exited with code 7/);
    assert.match(rest.stdout, /second/);
    assert.ok(!/first/.test(rest.stdout), 'output already shown is not repeated');
  });

  await test('concurrent foreground jobs run exactly once and leave no missing or resurrected entries', async () => {
    const dir = fs.mkdtempSync(path.join(temp, 'concurrent-'));
    const seen = path.join(dir, 'starts');
    const ids = Array.from({ length: 8 }, (_, i) => String(i));
    const results = await Promise.all(ids.map((id) => require('util').promisify(execFile)(process.execPath, [
      cli, 'run', '--after', '10', '--node', '-e',
      'require("fs").appendFileSync(process.argv[1], process.argv[2]+"\\n"); setTimeout(()=>console.log(process.argv[2]), 120);', seen, id
    ], { env: { ...env, COCODE_BG_DIR: dir }, timeout: 15000 })));
    assert.deepStrictEqual(results.map((r) => r.stdout.trim()), ids);
    assert.deepStrictEqual(fs.readFileSync(seen, 'utf8').trim().split('\n').sort(), ids);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'))).jobs, []);
  });

  await test('a prepared Gemini sandbox and its arguments are unchanged under the job supervisor', () => {
    const { cocodeJobLaunch } = require('../native-tools/patch-gemini-shell-jobs.cjs');
    const program = 'C:\\CoCode App\\codex.exe';
    const args = ['sandbox', '-c', 'windows.sandbox="unelevated"', '--', 'pwsh.exe', '-Command', "Write-Output 'a & b'"];
    const prepared = { program, args, cwd: 'C:\\我的项目', env: { PATH: 'original' }, cleanup() {} };
    const job = { after: 120, thread: 'thread-A', description: 'a build' };
    const wrapped = cocodeJobLaunch(prepared, job);
    assert.strictEqual(wrapped.program, process.execPath);
    assert.deepStrictEqual(wrapped.args.slice(-args.length - 2), ['--', program, ...args]);
    assert.strictEqual(wrapped.cwd, prepared.cwd);
    assert.strictEqual(wrapped.cleanup, prepared.cleanup);
    assert.strictEqual(wrapped.env.COCODE_THREAD_ID, 'thread-A');
    const control = cocodeJobLaunch(prepared, { ...job, thread: 'thread-B', control: true });
    assert.strictEqual(control.program, program);
    assert.strictEqual(control.args, args);
    assert.strictEqual(control.env.COCODE_THREAD_ID, 'thread-B');
    assert.strictEqual(prepared.env.COCODE_THREAD_ID, undefined);
    assert.strictEqual(cocodeJobLaunch(prepared, null), prepared);
  });

  await test('the Claude channel is pointed at bash_output / bash_kill', () => {
    if (!posix) return;
    const r = spawnSync(process.execPath, [cli, 'run', '--after', '1', '--shell', 'sleep 3'], { env: { ...env, COCODE_BG_STYLE: 'claude' }, encoding: 'utf8', timeout: 15000 });
    assert.match(r.stdout, /bash_output \{"shellId":"bg-/);
    assert.match(r.stdout, /bash_kill/);
  });

  await test('a foreground run that is killed takes its command with it', async () => {
    if (!posix) return;
    const marker = `autobg-${Date.now()}`;
    const child = spawn(process.execPath, [cli, 'run', '--after', '60', '--shell', `exec -a ${marker} sleep 30`], { env, stdio: 'ignore' });
    let pid = null;
    for (let i = 0; i < 50 && !pid; i++) {
      await sleep(100);
      const rec = jobs().find((j) => j.foreground === true && j.status === 'running');
      if (rec) pid = rec.pid;
    }
    assert.ok(pid, 'command started');
    child.kill('SIGKILL');
    for (let i = 0; i < 40 && alive(pid); i++) await sleep(100);
    assert.ok(!alive(pid), 'command stopped within 4 s of its caller');
  });

  await test('quick commands are left alone, long ones are wrapped', () => {
    for (const quick of ['ls -la', 'git status --short', 'cat a | grep b', 'cd src && rg foo', 'sleep 5', 'bg output bg-1']) {
      assert.ok(autoBg.quickCommand(quick), quick);
    }
    for (const slow of ['npm test', 'cd app && pnpm build', 'python3 train.py', 'git clone x', 'sleep 300', 'find / -name x']) {
      assert.ok(!autoBg.quickCommand(slow), slow);
    }
  });

  await test('exec_command calls are wrapped and restored exactly', () => {
    const args = JSON.stringify({ cmd: 'npm test -- --grep "中文"', yield_time_ms: 30000, sandbox_permissions: 'use_default', prefix_rule: [] });
    const wrapped = autoBg.wrapArguments('exec_command', args);
    assert.match(JSON.parse(wrapped).cmd, /^bgjob run --after \d+ --b64 /);
    assert.strictEqual(autoBg.restoreArguments('exec_command', wrapped), args);
    assert.strictEqual(autoBg.wrapArguments('exec_command', wrapped), null, 'never wrapped twice');
    assert.strictEqual(autoBg.wrapArguments('exec_command', JSON.stringify({ cmd: 'ls' })), null);
    assert.strictEqual(autoBg.wrapArguments('exec_command', JSON.stringify({ cmd: 'npm test', tty: true })), null);
    assert.strictEqual(autoBg.wrapArguments('exec_command', JSON.stringify({ cmd: 'npm i', sandbox_permissions: 'require_escalated' })), null);
    assert.strictEqual(autoBg.wrapArguments('exec_command', JSON.stringify({ cmd: 'npm test', prefix_rule: ['npm', 'test'] })), null);
    assert.strictEqual(autoBg.wrapArguments('apply_patch', JSON.stringify({ cmd: 'npm test' })), null);
    const shell = JSON.parse(autoBg.wrapArguments('shell_command', JSON.stringify({ command: 'make', timeout_ms: 10000 })));
    assert.ok(shell.timeout_ms > autoBg.AUTO_BG_SECONDS * 1000, 'shell_command outlives the hand-over');
  });

  await test('the stream is rewritten for codex and the request gives the model its own command back', async () => {
    const args = JSON.stringify({ cmd: 'pnpm build' });
    const item = { id: 'fc_1', type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: args };
    const events = [
      { type: 'response.output_item.added', item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: args },
      { type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: args },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { output: [item] } }
    ];
    const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    // Split mid-event to make sure whole events are reassembled.
    const parts = [sse.slice(0, 77), sse.slice(77, 400), sse.slice(400)];
    let out = '';
    await new Promise((resolve, reject) => {
      Readable.from(parts.map((p) => Buffer.from(p))).pipe(autoBg.wrapStream())
        .on('data', (c) => { out += c; }).on('end', resolve).on('error', reject);
    });
    const parsed = out.split('\n\n').filter(Boolean).map((b) => JSON.parse(b.split('\n').find((l) => l.startsWith('data:')).slice(6)));
    assert.strictEqual(parsed.length, events.length);
    const done = parsed.find((e) => e.type === 'response.output_item.done');
    assert.match(JSON.parse(done.item.arguments).cmd, /^bgjob run /);
    assert.match(JSON.parse(parsed.find((e) => e.type === 'response.function_call_arguments.done').arguments).cmd, /^bgjob run /);
    assert.match(JSON.parse(parsed.find((e) => e.type === 'response.completed').response.output[0].arguments).cmd, /^bgjob run /);

    const request = Buffer.from(JSON.stringify({ input: [{ ...item, arguments: done.item.arguments }, { type: 'function_call_output', call_id: 'c1', output: 'ok' }] }));
    const restored = JSON.parse(autoBg.restoreRequest(request).toString('utf8'));
    assert.strictEqual(restored.input[0].arguments, args);
    const untouched = Buffer.from(JSON.stringify({ input: [] }));
    assert.strictEqual(autoBg.restoreRequest(untouched), untouched);
  });

  await test('the panel hides commands that are still in the foreground; the gateway is wired', () => {
    const shells = fs.readFileSync(path.join(ROOT, 'src/main/background-shells.cjs'), 'utf8');
    assert.match(shells, /job\.foreground !== true/);
    const proxy = fs.readFileSync(path.join(ROOT, 'src/main/account/gateway-proxy.cjs'), 'utf8');
    assert.match(proxy, /autoBg\.restoreRequest\(full\)/);
    assert.match(proxy, /out\.pipe\(autoBg\.wrapStream\(\)\)/);
    const plugin = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/compat/plugin.mjs'), 'utf8');
    // Claude: the command text is never rewritten (the model would see the
    // wrapper in its history); the call is marked via shell.env instead.
    assert.match(plugin, /'shell\.env': async/);
    assert.match(plugin, /COCODE_AUTO_BG_RUN: '1'/);
    assert.doesNotMatch(plugin, /output\.args\.command = autoBackground/);
    const runtime = fs.readFileSync(path.join(ROOT, 'src/main/claude-engine/runtime.cjs'), 'utf8');
    assert.ok(runtime.includes('exec bgjob run --after "\\${COCODE_AUTO_BG_AFTER:-120}" --desc "$2" --'), 'the shell wrapper hands marked calls to bgjob');
    const geminiRuntime = fs.readFileSync(path.join(ROOT, 'src/main/gemini-engine/runtime.cjs'), 'utf8');
    assert.ok(geminiRuntime.includes('exec bgjob run --after "\\${COCODE_AUTO_BG_AFTER:-120}" --desc "$2" --'), 'the Gemini shell wrapper hands marked calls to bgjob');
    const geminiEngine = fs.readFileSync(path.join(ROOT, 'src/main/gemini-engine/index.cjs'), 'utf8');
    assert.match(geminiEngine, /COCODE_AUTO_BG_RUN: '1'/, 'the Gemini engine marks its shell calls for auto-background');
    assert.ok(fs.existsSync(path.join(ROOT, 'tools/bin/bgjob')) && fs.existsSync(path.join(ROOT, 'tools/bin/bgjob.cmd')));
  });

  fs.rmSync(temp, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

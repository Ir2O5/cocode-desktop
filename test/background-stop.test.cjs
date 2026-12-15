'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-stop-'));
process.env.COCODE_BG_DIR = dir;
const source = fs.readFileSync(path.join(__dirname, '../src/main/claude-engine/compat/background.mjs'), 'utf8')
  .replace('../../../../tools/lib/job-store.cjs', require('node:url').pathToFileURL(require.resolve('../tools/lib/job-store.cjs')).href);
const schema = require('node:url').pathToFileURL(path.join(path.dirname(require.resolve('zod/package.json')), 'index.js')).href;
const load = async (text) => import(`data:text/javascript;base64,${Buffer.from(text.replace("'zod'", JSON.stringify(schema))).toString('base64')}`);
const write = (pid, extra = {}) => fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify({
  jobs: [{ id: 'foreign', pid, command: 'test', started: Date.now(), exitCode: null, log: path.join(dir, 'job.log'), ...extra }]
}));

(async () => {
  const { CocodeBackground } = await load(source);
  const plugin = await CocodeBackground();
  const originalKill = process.kill;
  const signals = [];
  try {
    process.kill = (pid, signal) => { if (signal !== 0) signals.push({ pid, signal }); return true; };
    for (const pid of [null, undefined, 0, -1, 1, 1.5, process.pid, process.ppid, 0x80000000]) {
      write(pid);
      await assert.rejects(plugin.tool.bash_kill.execute({ shellId: 'foreign' }), /Invalid background process pid/);
    }
    assert.deepStrictEqual(signals, []);
  } finally { process.kill = originalKill; }
  console.log('  ok  Claude background stop never signals invalid, self or parent pids');

  const windowsSource = source.replaceAll('process.platform', "'win32'").replace(
    "import { spawn } from 'node:child_process';",
    'const spawn = globalThis.__cocodeTestSpawn;'
  );
  globalThis.__cocodeTestSpawn = () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('taskkill unavailable')));
    return child;
  };
  try {
    write(987654, { supervisor: process.pid });
    const windows = await (await load(windowsSource)).CocodeBackground();
    await assert.rejects(windows.tool.bash_kill.execute({ shellId: 'foreign' }), /taskkill unavailable/);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'))).jobs[0].exitCode, null);
  } finally { delete globalThis.__cocodeTestSpawn; }
  console.log('  ok  Windows taskkill spawn failure is handled, not an unhandled error');

  // Resolve the old conversation's request last; it must not restore its jobs.
  const requests = [];
  const S = { activeThreadId: 'one' };
  const chip = { hidden: true, classList: { toggle() {} }, querySelector: () => null, addEventListener() {} };
  const window = { UI: { frames: { hidden: false } } };
  const document = Object.assign(new EventTarget(), { querySelector: () => null });
  const ctx = {
    window, document, setTimeout() {}, setInterval: () => 1, clearInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/features/background-tasks.js'), 'utf8'), ctx);
  const feature = window.Features.backgroundTasks({
    S, api: { bg: { list: (id) => new Promise((resolve) => requests.push({ id, resolve })) } },
    $: () => chip, tr: (s) => s, h() {}, icon() {}, toast() {}, popover() {}
  });
  const one = feature.refresh(true);
  S.activeThreadId = 'two';
  const two = feature.refresh(true);
  assert.deepStrictEqual(requests.map((r) => r.id), ['one', 'two']);
  requests[1].resolve([]);
  await two;
  requests[0].resolve([{ id: 'old', status: 'running' }]);
  await one;
  assert.strictEqual(chip.hidden, true);
  console.log('  ok  switching conversations cannot show or stop jobs from a stale request');
  console.log('\n3 passed, 0 failed');
})().catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => fs.rmSync(dir, { recursive: true, force: true }));

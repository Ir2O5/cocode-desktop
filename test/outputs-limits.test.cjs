'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-outputs-limits-'));
process.env.CODEX_AGENT_HOME = path.join(tmp, 'home');
const outputs = require('../src/main/outputs.cjs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

test('explicit paths bypass depth and caps while validating real paths and file type', () => {
  const deep = path.join(ws, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
  fs.mkdirSync(deep, { recursive: true });
  const proof = path.join(deep, 'proof.md');
  const outside = path.join(tmp, 'outside.md');
  fs.writeFileSync(outside, 'outside');
  fs.writeFileSync(proof, 'proof');
  const link = path.join(ws, 'escape.md');
  fs.symlinkSync(outside, link);
  const dir = path.join(deep, 'folder');
  fs.mkdirSync(dir);
  const since = Date.now() - 2000;
  const found = outputs.scan(ws, since, { include: [proof, outside, link, dir] });
  assert.ok(found.some((f) => f.path === proof), 'depth 7 explicit file is found');
  assert.ok(!found.some((f) => f.path === outside || f.path === link || f.path === dir));
  assert.equal(found.complete, false, 'the deeper directory still marks discovery incomplete');
  const flat = path.join(tmp, 'flat');
  fs.mkdirSync(flat);
  fs.writeFileSync(path.join(flat, 'ok.md'), 'ok');
  assert.equal(outputs.scan(flat, since, {}).complete, true);
});

test('onlyAgent filters unreported old files but keeps explicit reports and birthtime files', async () => {
  const root = path.join(tmp, 'filter');
  fs.mkdirSync(root, { recursive: true });
  const old = path.join(root, 'old.md');
  fs.writeFileSync(old, 'old');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const since = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.utimesSync(old, new Date(), new Date());
  const born = path.join(root, 'born.md');
  fs.writeFileSync(born, 'new');
  assert.deepEqual(outputs.scan(root, since, {}).map((f) => path.basename(f.path)), ['born.md']);
  assert.ok(outputs.scan(root, since, { include: [old] }).some((f) => f.path === old));
  assert.deepEqual(outputs.scan(root, since, { onlyAgent: false }).map((f) => path.basename(f.path)).sort(), ['born.md', 'old.md']);
});

test('async scan returns explicit deep files and yields while walking many files', async () => {
  const root = path.join(tmp, 'many');
  fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 2500; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), '');
  const deep = path.join(root, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'deep.md');
  fs.mkdirSync(path.dirname(deep), { recursive: true });
  fs.writeFileSync(deep, 'deep');
  const since = Date.now() - 2000;
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  try {
    const found = await outputs.scanAsync(root, since, { include: [deep] });
    assert.ok(found.some((f) => f.path === deep));
    assert.ok(ticks > 0, 'timers must get a turn while the directory is traversed');
  } finally {
    clearInterval(timer);
  }
});

test('async scan supports cancellation and reports incomplete scans', async () => {
  const root = path.join(tmp, 'cancel');
  fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, `c${i}.txt`), '');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(outputs.scanAsync(root, Date.now() - 5000, { signal: controller.signal }), (err) => err.name === 'AbortError');
  const probe = path.join(tmp, 'depth');
  const deep = path.join(probe, '1', '2', '3', '4', '5', '6', '7', 'x.md');
  fs.mkdirSync(path.dirname(deep), { recursive: true });
  fs.writeFileSync(deep, 'x');
  const scanned = outputs.scan(probe, Date.now() - 2000, {});
  assert.equal(scanned.complete, false, 'hitting the depth cap is reported');
});

test('explicit reports keep their budget ahead of newer inferred files', async () => {
  const root = path.join(tmp, 'priority');
  fs.mkdirSync(root, { recursive: true });
  const base = Date.now() - 100000;
  const explicit = path.join(root, 'report.md');
  fs.writeFileSync(explicit, 'report');
  const paths = [];
  for (let i = 0; i < 250; i++) {
    const p = path.join(root, `f${String(i).padStart(3, '0')}.md`);
    fs.writeFileSync(p, 'x');
    const mtime = new Date(base + 2000 + i * 10);
    fs.utimesSync(p, mtime, mtime);
    paths.push(p);
  }
  fs.utimesSync(explicit, new Date(base + 500), new Date(base + 500));
  const found = outputs.scan(root, base, { include: [explicit] });
  assert.equal(found.length, 200, 'the result cap still applies');
  assert.equal(found.complete, false, 'truncated results report incomplete');
  assert.equal(found[0].path, explicit, 'explicit report survives even with the oldest mtime');
  assert.equal(found[1].path, paths.at(-1), 'newest inferred file comes first');
  assert.equal(found.at(-1).path, paths[51], 'older inferred files lose the remaining slots');
  for (let i = 2; i < found.length; i++) assert.ok(found[i - 1].mtimeMs >= found[i].mtimeMs);

  const asyncFound = await outputs.scanAsync(root, base, { include: [explicit] });
  assert.equal(asyncFound.length, 200);
  assert.equal(asyncFound.complete, false);
  assert.equal(asyncFound[0].path, explicit);
  assert.equal(asyncFound[1].path, paths.at(-1));
});

test('the 20,000-entry boundary is reported without walking past it', () => {
  const root = path.join(tmp, 'entries');
  fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(root, `e${i}.tmp`), '');
  const future = Date.now() + 600000;
  const exact = outputs.scan(root, future, { onlyAgent: false });
  assert.equal(exact.length, 0);
  assert.equal(exact.complete, true, 'exactly 20,000 entries is still a complete scan');
  fs.writeFileSync(path.join(root, 'one-more.tmp'), '');
  const over = outputs.scan(root, future, { onlyAgent: false });
  assert.equal(over.complete, false, 'the 20,001st entry marks the scan incomplete');
});

test('hidden and skipped directories are refused for explicit paths and symlink targets', async () => {
  const root = path.join(tmp, 'rules');
  fs.mkdirSync(path.join(root, '.secret'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(root, 'real'), { recursive: true });
  const hidden = path.join(root, '.secret', 'hidden.md');
  const skipped = path.join(root, 'node_modules', 'pkg', 'index.md');
  const inside = path.join(root, 'real', 'inside.md');
  for (const p of [hidden, skipped, inside]) fs.writeFileSync(p, 'x');
  const viaHidden = path.join(root, 'alias.md');
  fs.symlinkSync(hidden, viaHidden);
  const since = Date.now() - 2000;
  const found = outputs.scan(root, since, { include: [hidden, skipped, inside, viaHidden] });
  assert.ok(found.some((f) => f.path === inside));
  assert.ok(!found.some((f) => [hidden, skipped, viaHidden].includes(f.path)));
  const asyncFound = await outputs.scanAsync(root, since, { include: [hidden, skipped, inside, viaHidden] });
  assert.ok(asyncFound.some((f) => f.path === inside));
  assert.ok(!asyncFound.some((f) => [hidden, skipped, viaHidden].includes(f.path)));
});

const RENDERER = fs.readFileSync(path.join(__dirname, '../src/renderer/features/outputs.js'), 'utf8');
function harness(scan) {
  const cwd = '/ws';
  const now = Date.now() / 1000;
  const turn1 = { id: 't1', startedAt: now - 30, completedAt: now, items: [], diff: '' };
  const turn2 = { id: 't2', startedAt: now - 20, completedAt: now, items: [], diff: '' };
  const view = { id: 'A', cwd, turns: [turn1, turn2], outputs: [] };
  const S = { views: new Map([['A', view]]), activeThreadId: 'B', info: { home: '/home/u' } };
  const renders = [];
  const api = { outputs: { scan, save: async () => {} } };
  const sandbox = {
    window: { Features: {}, FilePaths: { resolve: (p, base) => path.resolve(base || '/', p) } },
    atob, TextDecoder, Uint8Array, console
  };
  vm.createContext(sandbox);
  vm.runInContext(RENDERER, sandbox);
  const out = sandbox.window.Features.outputs({ $: () => null, S, api, diffStats: () => ({ add: 0, del: 0 }), scheduleTurnRender: (...a) => renders.push(a) });
  return { view, turn1, turn2, S, out, renders };
}

test('collectOutputs merges out-of-order rounds and ignores stale or orphaned results', async () => {
  const pending = [];
  const scan = (cwd, since, opts) => new Promise((resolve) => pending.push({ opts, resolve }));
  const h = harness(scan);
  const p1 = h.out.collectOutputs(h.view, h.turn1);
  const p2 = h.out.collectOutputs(h.view, h.turn2);
  assert.deepEqual(pending.map((p) => p.opts.turnId), ['t1', 't2']);
  pending[1].resolve([{ path: '/ws/two.md', rel: 'two.md', mtimeMs: 200, created: true }]);
  await p2;
  pending[0].resolve([{ path: '/ws/one.md', rel: 'one.md', mtimeMs: 100, created: true }]);
  await p1;
  assert.deepEqual(JSON.parse(JSON.stringify(h.view.outputs.map((o) => [o.path, o.turnId]))), [['/ws/two.md', 't2'], ['/ws/one.md', 't1']]);

  const pOld = h.out.collectOutputs(h.view, h.turn2);
  const old = pending.at(-1);
  const pNew = h.out.collectOutputs(h.view, h.turn2);
  const fresh = pending.at(-1);
  fresh.resolve([{ path: '/ws/latest.md', rel: 'latest.md', mtimeMs: 500, created: true }]);
  await pNew;
  old.resolve([{ path: '/ws/stale.md', rel: 'stale.md', mtimeMs: 900, created: true }]);
  await pOld;
  assert.ok(h.view.outputs.some((o) => o.path === '/ws/latest.md'));
  assert.ok(!h.view.outputs.some((o) => o.path === '/ws/stale.md'));

  const orphanView = { id: 'gone', cwd: '/ws', turns: [], outputs: [] };
  const goneTurn = { id: 'g1', startedAt: Date.now() / 1000, items: [] };
  orphanView.turns.push(goneTurn);
  const pGone = h.out.collectOutputs(orphanView, goneTurn);
  pending.at(-1).resolve([{ path: '/ws/ghost.md', rel: 'ghost.md', mtimeMs: 700, created: true }]);
  await pGone;
  assert.deepEqual(orphanView.outputs, [], 'a view no longer registered must not be updated');

  const pCwd = h.out.collectOutputs(h.view, h.turn1);
  h.view.cwd = '/other';
  pending.at(-1).resolve([{ path: '/ws/moved.md', rel: 'moved.md', mtimeMs: 800, created: true }]);
  await pCwd;
  assert.ok(!h.view.outputs.some((o) => o.path === '/ws/moved.md'));
  assert.equal(h.renders.length, 0, 'updating a background conversation never refreshes the active panel');
});

test('renderer accepts the IPC scan envelope and records incomplete discovery', async () => {
  let resolve;
  const h = harness(() => new Promise((r) => { resolve = r; }));
  const p = h.out.collectOutputs(h.view, h.turn2);
  resolve({ items: [{ path: '/ws/partial.md', rel: 'partial.md', mtimeMs: 300, created: true }], complete: false });
  await p;
  assert.ok(h.view.outputs.some((o) => o.path === '/ws/partial.md'));
  assert.equal(h.view.outputsIncomplete, true);
  const h2 = harness(async () => ({ items: [], complete: true }));
  await h2.out.collectOutputs(h2.view, h2.turn1);
  assert.equal(h2.view.outputsIncomplete, false);
});

test('an older mtime from a later callback cannot overwrite a newer version of the same path', async () => {
  let resolve;
  const h = harness(() => new Promise((r) => { resolve = r; }));
  const p = h.out.collectOutputs(h.view, h.turn2);
  h.view.outputs = [{ path: '/ws/report.md', rel: 'report.md', size: 10, mtimeMs: 900, created: true, turnId: 't2' }];
  resolve([{ path: '/ws/report.md', rel: 'report.md', size: 5, mtimeMs: 100, created: true }]);
  await p;
  assert.equal(h.view.outputs.find((o) => o.path === '/ws/report.md').mtimeMs, 900);
});

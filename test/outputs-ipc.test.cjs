'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { registerOutputIpc } = require('../src/main/ipc/outputs.cjs');

const root = path.resolve('demo');
const extra = path.resolve('extra');

function register(outputs, projectRoots = () => [root]) {
  const handlers = {};
  registerOutputIpc({
    handle(channel, fn) {
      assert.equal(handlers[channel], undefined);
      handlers[channel] = fn;
    },
    projectRoots,
    outputs: {
      isInside: (file, roots) => roots.some((dir) => path.resolve(file).startsWith(dir + path.sep)),
      ...outputs
    }
  });
  return handlers;
}

test('scan uses one current workspace snapshot and stops after 500 accepted paths', async () => {
  let reads = 0;
  const calls = [];
  const items = Object.defineProperty(['partial'], 'complete', { value: false });
  const scan = register({
    scanAsync: (...args) => { calls.push(args); return items; }
  }, () => ++reads === 1 ? [root, extra] : [extra])['outputs:scan'];
  const allowed = [extra, ...Array.from({ length: 499 }, (_, i) => path.join(extra, String(i)))];
  const include = [null, 'relative', root + '-other', path.resolve('outside'), ...allowed];
  Object.defineProperty(include, include.length, { get: () => assert.fail('read past limit') });
  assert.deepEqual(await scan(root + path.sep, '42', { include, threadId: 't', onlyAgent: false }),
    { items, complete: false });
  assert.equal(reads, 1);
  const [cwd, since, opts] = calls[0];
  assert.equal(cwd, root + path.sep);
  assert.equal(since, 42);
  assert.deepEqual(opts.include, allowed);
  assert.equal(opts.threadId, 't');
  assert.equal(opts.onlyAgent, false);
  assert.deepEqual(await scan(root), { items: [], complete: true });
  assert.equal(reads, 2);
  assert.deepEqual(await scan(null), { items: [], complete: true });
  assert.equal(calls.length, 1);
});

test('scans without a thread are independent and default to agent outputs', async () => {
  const calls = [];
  const scan = register({ scanAsync: (...args) => { calls.push(args); return []; } })['outputs:scan'];
  const results = await Promise.all([scan(root), scan(path.join(root, 'sub'), 'bad', {
    threadId: 123, include: 'bad', onlyAgent: 0
  })]);
  for (const [, since, opts] of calls) {
    assert.equal(since, 0);
    assert.equal(opts.threadId, null);
    assert.equal(opts.onlyAgent, true);
    assert.deepEqual(opts.include, []);
    assert.equal(opts.signal.aborted, false);
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(results, [{ items: [], complete: true }, { items: [], complete: true }]);
});

test('only matching thread/turn pairs cancel, even after stale completion or rejection', async () => {
  const pending = [];
  const scan = register({
    scanAsync: (_, __, { signal }) => new Promise((resolve, reject) => pending.push({ signal, resolve, reject }))
  })['outputs:scan'];
  const start = () => scan(root, 0, { threadId: 'a:b', turnId: 'c' });
  const first = start();
  const other = scan(root, 0, { threadId: 'a', turnId: 'b:c' });
  assert.equal(pending[0].signal.aborted, false);
  const second = start();
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve([]);
  await first;
  const third = start();
  assert.equal(pending[2].signal.aborted, true);
  pending[3].reject(new Error('scan failed'));
  await assert.rejects(third, /scan failed/);
  const fourth = start();
  assert.equal(pending[3].signal.aborted, false);
  assert.equal(pending[1].signal.aborted, false);
  for (const index of [1, 2, 4]) pending[index].resolve([]);
  await Promise.all([other, second, fourth]);
});

test('an abort listener can synchronously supersede the cancelling request', async () => {
  const signals = [];
  const scan = register({ scanAsync: (_, __, { signal }) => { signals.push(signal); return []; } })['outputs:scan'];
  const start = () => scan(root, 0, { threadId: 't' });
  const first = start();
  let nested;
  signals[0].addEventListener('abort', () => { nested = start(); });
  const second = start();
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, false, true]);
  await Promise.all([first, second, nested]);
});

test('storage handlers forward arguments and normalize invalid save lists', () => {
  const echo = (...args) => args;
  const handlers = register({ load: echo, save: echo, existingPaths: echo }, () => assert.fail('unexpected roots'));
  assert.deepEqual(Object.keys(handlers).sort(), ['outputs:existing', 'outputs:load', 'outputs:save', 'outputs:scan']);
  assert.deepEqual(handlers['outputs:load']('t'), ['t']);
  assert.deepEqual(handlers['outputs:save']('t', ['file']), ['t', ['file']]);
  assert.deepEqual(handlers['outputs:save']('t', {}), ['t', []]);
  assert.deepEqual(handlers['outputs:existing'](['file']), [['file']]);
});

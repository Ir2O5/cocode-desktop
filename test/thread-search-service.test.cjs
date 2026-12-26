'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createThreadSearch } = require('../src/main/thread-search-service.cjs');

function fixture(idleMs) {
  const children = [];
  const service = createThreadSearch({ idleMs, fork() {
    const child = new EventEmitter();
    child.sent = [];
    child.postMessage = (msg) => child.sent.push(msg);
    child.kill = () => child.emit('killed');
    children.push(child);
    return child;
  } });
  return { children, ...service };
}

test('searches start lazily, share an index, and receive only their own replies', async () => {
  const s = fixture();
  assert.deepEqual(await s.search(' X '), []);
  assert.equal(s.children.length, 0);
  const first = s.search('  one  '), second = s.search('a'.repeat(201));
  assert.equal(s.children.length, 1);
  const [child] = s.children;
  assert.deepEqual(child.sent.map((m) => m.query), ['one', 'a'.repeat(200)]);
  child.emit('message', { id: child.sent[1].id, error: 'failed' });
  child.emit('message', { id: child.sent[0].id, hits: ['one'] });
  await assert.rejects(second, /failed/);
  assert.deepEqual(await first, ['one']);
  s.stop();
});

test('a crash rejects all outstanding queries; late exits do not disturb the replacement', async () => {
  const s = fixture();
  const crashed = Promise.all([s.search('one'), s.search('two')].map((p) => assert.rejects(p, /failed/)));
  s.children[0].emit('error', 'FatalError');
  await crashed;
  const next = s.search('three');
  s.children[0].emit('exit', 1);
  s.children[1].emit('message', { id: s.children[1].sent[0].id, hits: [] });
  assert.deepEqual(await next, []);
  const interrupted = s.search('four');
  s.children[1].emit('exit', 1);
  await assert.rejects(interrupted, /exited/);
});

test('duplicate requests share one in-flight scan, but a later search revalidates files', async () => {
  const s = fixture();
  const a = s.search(' topic '), b = s.search('topic');
  const [child] = s.children;
  assert.equal(child.sent.length, 1);
  child.emit('message', { id: child.sent[0].id, hits: ['result'] });
  assert.deepEqual(await Promise.all([a, b]), [['result'], ['result']]);
  const next = s.search('topic');
  assert.equal(child.sent.length, 2);
  child.emit('message', { id: child.sent[1].id, hits: ['changed'] });
  assert.deepEqual(await next, ['changed']);
  s.stop();
});

test('idle cleanup releases the index, and shutdown settles in-flight requests', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = fixture(10);
  const result = s.search('hello');
  const child = s.children[0];
  let killed = false;
  child.once('killed', () => { killed = true; });
  child.emit('message', { id: child.sent[0].id, hits: [] });
  assert.deepEqual(await result, []);
  t.mock.timers.tick(9);
  const active = s.search('still busy');
  t.mock.timers.tick(20);
  assert.equal(killed, false);
  child.emit('message', { id: child.sent[1].id, hits: [] });
  await active;
  t.mock.timers.tick(10);
  assert.equal(killed, true);
  const next = s.search('again');
  assert.equal(s.children.length, 2);
  s.stop();
  await assert.rejects(next, /stopped/);
});

test('warm loads the index ahead of the first query and reuses the same worker', async () => {
  const s = fixture();
  s.warm();
  assert.equal(s.children.length, 1);
  assert.deepEqual(s.children[0].sent[0], { id: 'warm', warm: true });
  s.warm();
  assert.equal(s.children.length, 1, 'a second warm keeps the running worker');
  const pending = s.search('topic');
  assert.equal(s.children[0].sent.length, 2);
  s.children[0].emit('message', { id: 'warm', hits: [] });
  s.children[0].emit('message', { id: s.children[0].sent[1].id, hits: [{ threadId: 't' }] });
  assert.deepEqual(await pending, [{ threadId: 't' }]);
  s.stop();
});

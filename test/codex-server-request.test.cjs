'use strict';

/*
 * A server request (approval or question) the engine no longer holds must not
 * be reported as delivered. The renderer only paints "已回答" when respond()
 * returns something other than false, so this is what keeps a stale card from
 * claiming an answer the model never received.
 */

const assert = require('assert');
const { CodexAppServer } = require('../src/main/codex-client.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function makeClient() {
  const client = new CodexAppServer({ binary: 'x', env: {}, cwd: '.', clientInfo: {} });
  client.writes = [];
  client._write = (msg) => client.writes.push(msg);
  return client;
}

test('answering a live server request is delivered once', () => {
  const client = makeClient();
  client._onLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'item/tool/requestUserInput', params: {} }));
  assert.strictEqual(client.respond(7, { answers: {} }), true);
  assert.strictEqual(client.writes.length, 1);
  assert.deepStrictEqual(client.writes[0], { jsonrpc: '2.0', id: 7, result: { answers: {} } });
});

test('a second answer to the same request is refused', () => {
  const client = makeClient();
  client._onLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'item/tool/requestUserInput', params: {} }));
  client.respond(7, { answers: {} });
  assert.strictEqual(client.respond(7, { answers: {} }), false);
  assert.strictEqual(client.writes.length, 1);
});

test('an unknown id is refused instead of written into the pipe', () => {
  const client = makeClient();
  assert.strictEqual(client.respond(99, { answers: {} }), false);
  assert.strictEqual(client.respondError(99, -32000, 'nope'), false);
  assert.strictEqual(client.writes.length, 0);
});

test('a request resolved by the engine cannot be answered afterwards', () => {
  const client = makeClient();
  client._onLine(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'item/tool/requestUserInput', params: {} }));
  client._onLine(JSON.stringify({ jsonrpc: '2.0', method: 'serverRequest/resolved', params: { requestId: 8 } }));
  assert.strictEqual(client.respond(8, { answers: {} }), false);
  assert.strictEqual(client.writes.length, 0);
});

test('a string id round-trips', () => {
  const client = makeClient();
  client._onLine(JSON.stringify({ jsonrpc: '2.0', id: 'acp:7', method: 'item/commandExecution/requestApproval', params: {} }));
  assert.strictEqual(client.respond('acp:7', { decision: 'accept' }), true);
  assert.strictEqual(client.writes.length, 1);
});

let failed = 0;
for (const { name, fn } of tests) {
  try { fn(); console.log('  ok  ', name); }
  catch (err) { failed++; console.log('  FAIL', name, '\n       ', err.message); }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

'use strict';

/*
 * Engine request ids repeat across engine processes (`acp:fullAccess:7`). The
 * approval hub used to remember an id as handled forever, so the desktop's
 * answer to a later request with the same id was dropped and the agent waited
 * for an approval that was never delivered.
 */

const assert = require('assert');
const { ApprovalHub } = require('../src/main/mobile-approvals.cjs');

const METHOD = 'item/commandExecution/requestApproval';
const params = { threadId: 't', command: 'rm -rf x' };
const make = () => new ApprovalHub({ respondRequest: () => {}, notify: () => {} });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('a new request with a reused id is not treated as already handled', () => {
  const hub = make();
  hub.onServerRequest('acp:fullAccess:7', METHOD, params);
  hub.markResolved('acp:fullAccess:7', 'desktop');
  assert.strictEqual(hub.isResolved('acp:fullAccess:7'), true, 'same request, answered once');
  hub.onServerRequest('acp:fullAccess:7', METHOD, params); // next engine process, same number
  assert.strictEqual(hub.isResolved('acp:fullAccess:7'), false, 'the new request must be answerable');
});

test('a question card reusing an approval id is not treated as answered', () => {
  const hub = make();
  hub.onServerRequest('3', METHOD, params);
  hub.markResolved('3', 'desktop');
  assert.strictEqual(hub.isResolved('3'), true, 'the approval was answered');
  // request_user_input shares the id space but is not an approval; the old
  // record must not swallow the card's answer.
  hub.onServerRequest('3', 'item/tool/requestUserInput', { threadId: 't', questions: [] });
  assert.strictEqual(hub.isResolved('3'), false, 'the question card must be answerable');
});

test('an answer from the phone still blocks a second answer to the same request', () => {
  const hub = make();
  hub.onServerRequest('acp:default:3', METHOD, params);
  hub.respond('acp:default:3', 'accept', 'phone');
  assert.strictEqual(hub.isResolved('acp:default:3'), true);
});

test('a phone-side timeout does not stop the desktop from answering', () => {
  const hub = make();
  hub.onServerRequest('acp:default:9', METHOD, params);
  hub.pending.get('acp:default:9').at -= 31 * 60 * 1000;
  hub.sweep();
  assert.strictEqual(hub.resolved.get('acp:default:9').by, 'timeout');
  assert.strictEqual(hub.isResolved('acp:default:9'), false);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  ok   ${t.name}`); } catch (err) { failed++; console.log(`  FAIL ${t.name}\n       ${err.stack || err.message}`); }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

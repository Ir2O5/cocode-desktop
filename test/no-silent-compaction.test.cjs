'use strict';

// Gemini and DeepSeek are compacted only where the user set it: no automatic
// compact-and-retry after an overflow, and the gateway keeps every image and
// tool output in their requests. Other families keep the old recovery.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-nsc-'));

const { ContextGuard } = require('../src/main/context-guard.cjs');
const { shrinkRequest, KEEP_IMAGES } = require('../src/main/account/request-guard.cjs');
const { allowsSilentCompaction } = require('../src/main/model-profiles.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok   ${name}`);
}

function fakeEngine() {
  const e = new EventEmitter();
  e.calls = [];
  e.request = async (method, params) => {
    e.calls.push(method);
    if (method === 'thread/compact/start') setImmediate(() => e.emit('notification', 'turn/completed', { threadId: params.threadId, turn: { status: 'completed' } }));
    return {};
  };
  return e;
}

const overflow = (threadId) => ({ threadId, turn: { error: { codexErrorInfo: 'contextWindowExceeded' } } });

(async () => {
  await test('DeepSeek / Gemini overflow is left to the user', async () => {
    for (const model of ['deepseek-v4.1-flash', 'gemini-3.8-pro']) {
      const engine = fakeEngine();
      const guard = new ContextGuard({ engine, mayCompact: (p) => allowsSilentCompaction(p.model) });
      const events = [];
      guard.on('manual', () => events.push('manual'));
      guard.on('recovering', () => events.push('recovering'));
      guard.remember({ threadId: 't1', model, input: [] });
      engine.emit('notification', 'turn/completed', overflow('t1'));
      await new Promise((r) => setImmediate(r));
      assert.deepStrictEqual(events, ['manual'], model);
      assert.deepStrictEqual(engine.calls, [], model);
    }
  });

  await test('other families still compact and re-send once', async () => {
    const engine = fakeEngine();
    const guard = new ContextGuard({ engine, mayCompact: (p) => allowsSilentCompaction(p.model) });
    const done = new Promise((resolve) => guard.on('recovered', resolve));
    guard.remember({ threadId: 't2', model: 'gpt-6', input: [] });
    engine.emit('notification', 'turn/completed', overflow('t2'));
    await done;
    assert.deepStrictEqual(engine.calls, ['thread/compact/start', 'turn/start']);
  });

  await test('keepContent keeps every image and tool output', async () => {
    const img = (i) => ({ type: 'input_image', image_url: `data:image/png;base64,${Buffer.from(`img${i}`).toString('base64')}` });
    const body = { model: 'deepseek-v4.1-flash', input: [{ role: 'user', content: Array.from({ length: KEEP_IMAGES + 3 }, (_, i) => img(i)) }] };
    const buf = Buffer.from(JSON.stringify(body));
    const kept = shrinkRequest(buf, 'application/json', { keepContent: true });
    assert.strictEqual(kept.stats, null);
    const defaultKept = shrinkRequest(buf, 'application/json');
    assert.strictEqual(defaultKept.buffer, buf);
    assert.strictEqual(defaultKept.stats, null);
    const dropped = shrinkRequest(buf, 'application/json', { keepContent: false });
    assert.strictEqual(dropped.stats.dropped, 3);
  });

  console.log(`\n${passed} passed, 0 failed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

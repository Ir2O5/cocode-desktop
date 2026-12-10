'use strict';

const assert = require('assert');
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');

(async () => {
  const engine = Object.create(GeminiEngine.prototype);
  engine.thread = () => ({ id: 't1', acpId: 'a1', model: 'm', effort: 'medium', preview: '', updatedAt: 0, usageTotal: 0 });
  engine.state = new Map();
  engine.prompting = new Set();
  engine.watchdogs = new Map();
  engine.deps = { settings: () => ({ model: 'm' }) };
  engine.emit = () => {};
  engine._saveStore = () => {};
  engine._armWatchdog = () => {};
  engine._assertShellPolicy = () => {};
  engine._applyMode = async () => {};
  engine._applyModel = async () => {};
  engine._killThreadConn = () => {};
  let calls = 0;
  const request = () => {
    calls++;
    if (calls === 1) return Promise.reject(Object.assign(new Error('bound account busy'), { code: 409 }));
    return Promise.resolve({ usage: { inputTokens: 1, outputTokens: 1 } });
  };
  engine._attach = async () => ({ conn: { alive: true, request }, busy: 0 });
  let finished = null;
  engine._finishTurn = (id, status, error) => { finished = { id, status, error }; };

  await engine._turnStart({ threadId: 't1', input: [{ type: 'text', text: 'hi' }], _noUserItem: true });
  for (let i = 0; i < 70 && !finished; i++) await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(calls, 2, 'one retry after 409');
  assert.ok(finished && finished.status === 'completed', `finished=${JSON.stringify(finished)}`);
  console.log('ok');
})().catch((err) => { console.error(err); process.exit(1); });

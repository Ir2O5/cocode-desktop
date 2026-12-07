'use strict';

process.env.COCODE_CLAUDE_IDLE_MS = '300';
process.env.COCODE_CLAUDE_REASONING_MS = '80';
process.env.COCODE_CLAUDE_CANCEL_MS = '90';

const assert = require('assert');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
const { reasoningLimitMs, LIMITS_MS, RECOVERY_PROMPT } = require('../src/main/claude-engine/reasoning-policy.cjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function build(handler, settings = {}) {
  const config = { model: 'claude-test', retry: {}, ...settings };
  const engine = new ClaudeEngine({ settings: () => config });
  engine.threads = [{ id: 'reasoning-test', cwd: process.cwd(), model: 'claude-test' }];
  engine._saveStore = () => {};
  engine._saveTurns = () => {};
  engine._turns = () => [];
  engine._usageFor = () => null;
  engine._usageForAsync = async () => null;
  engine._lastCompletionForAsync = async () => null;
  const calls = [];
  const timers = new Set();
  let pending = null;
  let promptCount = 0;
  let effortFails = false;
  let acknowledgeCancel = true;
  let killed = false;
  const conn = {
    alive: true,
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'session/set_config_option') {
        if (effortFails) throw new Error('unsupported setting');
        return {};
      }
      return new Promise((resolve) => {
        pending = resolve;
        handler({ engine, count: ++promptCount, params, chunk, resolve, repeat });
      });
    },
    notify: (method) => {
      calls.push({ method });
      if (method === 'session/cancel' && acknowledgeCancel && pending) {
        for (const timer of timers) clearInterval(timer);
        timers.clear();
        pending({ stopReason: 'cancelled' });
        pending = null;
      }
    },
    kill: () => {
      killed = true;
      conn.alive = false;
      for (const timer of timers) clearInterval(timer);
      timers.clear();
    }
  };
  const entry = { conn, busy: 0, sessions: new Set(['reasoning-test']) };
  engine._attach = async (id) => { engine.sessionConn.set(id, entry); return entry; };
  engine._setOptions = async (_entry, id, _model, effort) => { engine.thread(id).appliedEffort = effort; };
  function chunk(kind = 'agent_thought_chunk', text = 'planning') {
    engine._onNotification(entry, 'session/update', { sessionId: 'reasoning-test', update: { sessionUpdate: kind, messageId: 'same-message', content: { type: 'text', text } } });
  }
  function repeat(fn) {
    const timer = setInterval(fn, 15);
    timers.add(timer);
    return timer;
  }
  const notices = [];
  engine.on('notice', (n) => notices.push(n));
  async function run(effort) {
    const done = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('turn never settled')), 2500);
      const listener = (method, params) => {
        if (method !== 'turn/completed') return;
        clearTimeout(timeout);
        engine.off('notification', listener);
        resolve(params.turn);
      };
      engine.on('notification', listener);
    });
    await engine.request('turn/start', { threadId: 'reasoning-test', effort, input: [{ type: 'text', text: 'ORIGINAL_TASK' }] });
    try { return await done; }
    finally { for (const timer of timers) clearInterval(timer); timers.clear(); }
  }
  return { engine, entry, calls, notices, run, chunk, count: () => promptCount, killed: () => killed, failEffort: () => { effortFails = true; }, ignoreCancel: () => { acknowledgeCancel = false; } };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('no effort or legacy override imposes a thinking deadline', () => {
  for (const [effort, expected] of Object.entries(LIMITS_MS)) assert.strictEqual(reasoningLimitMs({}, effort, ''), expected);
  assert.strictEqual(reasoningLimitMs({ retry: { reasoningTimeoutSec: 4 } }, 'high', ''), 0);
  assert.strictEqual(reasoningLimitMs({ retry: { reasoningTimeoutSec: 0 } }, 'high', ''), 0);
  assert.strictEqual(reasoningLimitMs({}, 'medium', '25'), 0);
});

test('a naturally ended reasoning-only response can recover once', async () => {
  const f = build(({ count, chunk, repeat, resolve }) => {
    if (count === 1) { chunk(); resolve({ stopReason: 'end_turn' }); return; }
    chunk('agent_message_chunk', 'Completed a concrete step.');
    resolve({ stopReason: 'end_turn' });
  });
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'completed');
  assert.strictEqual(f.count(), 2);
  assert.strictEqual(turn.recovery.to, 'low');
  assert.ok(f.notices.some((n) => n.message.includes('本轮临时使用 low')));
  const prompts = f.calls.filter((c) => c.method === 'session/prompt');
  assert.strictEqual(prompts[1].params.prompt[0].text, RECOVERY_PROMPT);
  assert.ok(!prompts[1].params.prompt[0].text.includes('ORIGINAL_TASK'), 'do not replay the original prompt');
  const items = turn.items.filter((i) => i.type === 'reasoning' || i.type === 'agentMessage');
  assert.strictEqual(new Set(items.map((i) => i.id)).size, items.length, 'recovery item ids must be distinct');
  assert.ok(!f.killed(), 'a cooperative session must not recycle its process');
  assert.strictEqual(f.engine.thread('reasoning-test').requestedEffort, 'medium');
  await f.run();
  assert.strictEqual(f.engine.thread('reasoning-test').appliedEffort, 'medium', 'the next turn restores the requested level');
});

test('a second naturally ended reasoning-only response stops rather than looping', async () => {
  const f = build(({ chunk, resolve }) => { chunk(); resolve({ stopReason: 'end_turn' }); });
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'reasoning_only');
  assert.strictEqual(f.count(), 2);
});

test('a low-effort selection is not repeatedly retried at the same level', async () => {
  const f = build(({ chunk, resolve }) => { chunk(); resolve({ stopReason: 'end_turn' }); });
  const turn = await f.run('low');
  assert.strictEqual(turn.error.code, 'reasoning_only');
  assert.strictEqual(f.count(), 1);
});

test('failed effort control prevents the recovery request', async () => {
  const f = build(({ chunk, resolve }) => { chunk(); resolve({ stopReason: 'end_turn' }); });
  f.failEffort();
  const turn = await f.run('medium');
  assert.strictEqual(turn.error.code, 'effort_control_failed');
  assert.strictEqual(f.count(), 1);
});

test('an explicitly selected effort must be acknowledged before normal generation', async () => {
  const f = build(() => {});
  f.engine.thread('reasoning-test').appliedModel = 'claude-test';
  f.failEffort();
  await assert.rejects(ClaudeEngine.prototype._setOptions.call(f.engine, f.entry, 'reasoning-test', 'claude-test', 'medium'), /未发送请求/);
  assert.strictEqual(f.count(), 0);
});

test('a model the engine rejects stops the send instead of running on the old model', async () => {
  // "model not found: anthropic/gemini-…" used to be followed by the prompt going
  // out anyway and dying with "OpenCode service failure".
  const f = build(() => {});
  f.failEffort(); // every set_config_option is refused, the model switch included
  await assert.rejects(ClaudeEngine.prototype._setOptions.call(f.engine, f.entry, 'reasoning-test', 'claude-other', 'medium'), /没能切换到所选模型，未发送请求/);
  assert.ok(f.notices.every((n) => !/claude-other|anthropic\//.test(n.message)), 'no model id in the notice');
  assert.strictEqual(f.count(), 0, 'no prompt was sent');
  assert.notStrictEqual(f.engine.thread('reasoning-test').appliedModel, 'claude-other');
});

test('recovery can be disabled without changing the selected effort', async () => {
  const f = build(({ chunk, resolve }) => { chunk(); resolve({ stopReason: 'end_turn' }); }, { retry: { reasoningRecovery: false } });
  const turn = await f.run('high');
  assert.strictEqual(turn.error.code, 'reasoning_only');
  assert.strictEqual(f.count(), 1);
});

test('completed tool activity is never replayed to recover a later length stop', async () => {
  const f = build(({ engine, chunk, resolve }) => {
    engine.state.get('reasoning-test').items.push({ type: 'commandExecution', id: 'done-tool', status: 'completed' });
    chunk();
    resolve({ stopReason: 'max_tokens' });
  });
  const turn = await f.run('medium');
  assert.strictEqual(turn.error.code, 'output_limit');
  assert.strictEqual(f.count(), 1);
});

// 2026-10-30: after 53 steps of tool work a Claude turn ended on a bare thought
// (stop reason end_turn) and was filed as "completed", so the agent just went
// quiet. The whole-turn check saw plenty of content and let it pass.
const toolDone = (engine, id = 'done-tool') => engine.state.get('reasoning-test').items.push({ type: 'commandExecution', id, status: 'completed' });

test('a turn that did work and ends on a bare thought is nudged once, and then completes', async () => {
  const f = build(({ engine, count, chunk, resolve }) => {
    if (count === 1) { toolDone(engine); chunk(); resolve({ stopReason: 'end_turn' }); return; }
    chunk('agent_message_chunk', 'Carried on and finished.');
    resolve({ stopReason: 'end_turn' });
  });
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'completed');
  assert.strictEqual(f.count(), 2);
  const prompts = f.calls.filter((c) => c.method === 'session/prompt');
  assert.strictEqual(prompts[1].params.prompt[0].text, RECOVERY_PROMPT);
  assert.ok(!prompts[1].params.prompt[0].text.includes('ORIGINAL_TASK'), 'the original request is not replayed');
  assert.ok(f.notices.some((n) => n.message.includes('最后一步只给出了思考')));
  assert.ok(turn.items.some((i) => i.type === 'commandExecution'), 'the work already done is kept');
});

test('if it goes quiet again after the nudge, the turn fails with a clear message instead of ending in silence', async () => {
  const f = build(({ engine, count, chunk, resolve }) => { toolDone(engine, `tool-${count}`); chunk(); resolve({ stopReason: 'end_turn' }); });
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'reasoning_tail');
  assert.ok(turn.error.message.includes('继续'), 'it tells the user how to go on');
  assert.strictEqual(f.count(), 2, 'one nudge, never a loop');
});

test('with automatic recovery off the quiet ending is still reported, not hidden', async () => {
  const f = build(({ engine, chunk, resolve }) => { toolDone(engine); chunk(); resolve({ stopReason: 'end_turn' }); }, { retry: { reasoningRecovery: false } });
  const turn = await f.run('medium');
  assert.strictEqual(turn.error.code, 'reasoning_tail');
  assert.strictEqual(f.count(), 1);
});

test('a reply followed by a thought is a normal ending and is left alone', async () => {
  const f = build(({ engine, chunk, resolve }) => {
    toolDone(engine);
    engine.state.get('reasoning-test').items.push({ type: 'agentMessage', id: 'reply', text: 'Here is the result.' });
    chunk();
    resolve({ stopReason: 'end_turn' });
  });
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'completed');
  assert.strictEqual(f.count(), 1);
});

test('a length, turn-limit or refusal stop after work is reported as itself, not nudged', async () => {
  for (const [stopReason, code] of [['max_tokens', 'output_limit'], ['max_turn_requests', 'turn_limit']]) {
    const f = build(({ engine, chunk, resolve }) => { toolDone(engine); chunk(); resolve({ stopReason }); });
    const turn = await f.run('medium');
    assert.strictEqual(turn.error.code, code, stopReason);
    assert.strictEqual(f.count(), 1, stopReason);
  }
  const f = build(({ engine, chunk, resolve }) => { toolDone(engine); chunk(); resolve({ stopReason: 'refusal' }); });
  await f.run('medium');
  assert.strictEqual(f.count(), 1, 'a refusal is not retried');
});

test('at low effort the nudge still happens, without asking for a setting that is already in place', async () => {
  const f = build(({ engine, count, chunk, resolve }) => {
    if (count === 1) { toolDone(engine); chunk(); resolve({ stopReason: 'end_turn' }); return; }
    chunk('agent_message_chunk', 'Done.');
    resolve({ stopReason: 'end_turn' });
  });
  const turn = await f.run('low');
  assert.strictEqual(turn.status, 'completed');
  assert.strictEqual(f.count(), 2);
  assert.ok(!f.calls.some((c) => c.method === 'session/set_config_option'), 'no effort change was requested');
});

// The same night, the other "the agent just stopped" case: the provider's content
// filter blocked a reply (finish reason `content-filter`, zero output). That was
// filed as a normal ending too.
test('a reply blocked by the provider content filter is reported as that, not as a normal ending', async () => {
  const f = build(({ engine, chunk, resolve }) => { toolDone(engine); chunk(); resolve({ stopReason: 'end_turn' }); });
  f.engine._lastCompletionForAsync = async () => ({ finish: 'content-filter', output: 0 });
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'failed');
  assert.strictEqual(turn.error.code, 'content_filtered');
  assert.ok(turn.error.message.includes('内容过滤'));
  assert.strictEqual(f.count(), 1, 'the same context would only be blocked again: no automatic retry');
  assert.ok(turn.items.some((i) => i.type === 'commandExecution'), 'the work already done is kept');
});

test('a content-filter block is reported as itself even when the turn only thought', async () => {
  const f = build(({ chunk, resolve }) => { chunk(); resolve({ stopReason: 'end_turn' }); });
  f.engine._lastCompletionForAsync = async () => ({ finish: 'content-filter', output: 0 });
  const turn = await f.run('medium');
  assert.strictEqual(turn.error.code, 'content_filtered');
  assert.strictEqual(f.count(), 1, 'no low-effort recovery for a blocked reply');
});

test('a normal finish reason is not mistaken for a block', async () => {
  const f = build(({ engine, count, chunk, resolve }) => {
    if (count === 1) { toolDone(engine); chunk(); resolve({ stopReason: 'end_turn' }); return; }
    chunk('agent_message_chunk', 'Done.');
    resolve({ stopReason: 'end_turn' });
  });
  f.engine._lastCompletionForAsync = async () => ({ finish: 'tool-calls', output: 40 });
  const turn = await f.run('medium');
  assert.notStrictEqual(turn.error && turn.error.code, 'content_filtered');
  assert.strictEqual(turn.status, 'completed');
});

test('only a trailing thought counts: thinking in the middle of a turn is fine', () => {
  const engine = new ClaudeEngine({ settings: () => ({ retry: {} }) });
  const ends = (...types) => engine._endsOnBareReasoning({ items: types.map((type) => ({ type })) });
  assert.strictEqual(ends('userMessage', 'commandExecution', 'reasoning'), true);
  assert.strictEqual(ends('userMessage', 'fileChange', 'reasoning', 'reasoning'), true);
  assert.strictEqual(ends('userMessage', 'commandExecution', 'reasoning', 'agentMessage'), false);
  assert.strictEqual(ends('userMessage', 'agentMessage', 'reasoning'), false);
  assert.strictEqual(ends('userMessage', 'reasoning'), false, 'nothing was done: that is the whole-turn case');
  assert.strictEqual(ends('commandExecution'), false);
  assert.strictEqual(ends(), false);
});

test('running tools are not mistaken for excessive reasoning', async () => {
  const f = build(({ engine, chunk, resolve }) => {
    const st = engine.state.get('reasoning-test');
    const tool = { type: 'commandExecution', id: 'running-tool', status: 'inProgress' };
    st.items.push(tool);
    st.open.set(tool.id, tool);
    chunk();
    setTimeout(() => {
      st.open.delete(tool.id);
      tool.status = 'completed';
      chunk('agent_message_chunk', 'Tool finished.');
      resolve({ stopReason: 'end_turn' });
    }, 200);
  });
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'completed');
  assert.ok(!f.calls.some((c) => c.method === 'session/cancel'));
});

test('waiting for the user to approve a tool is not a reasoning stall', async () => {
  const f = build(({ engine, chunk, resolve }) => {
    engine._hasPendingApproval = () => true;
    chunk();
    setTimeout(() => {
      engine._hasPendingApproval = () => false;
      chunk('agent_message_chunk', 'Approval completed.');
      resolve({ stopReason: 'end_turn' });
    }, 200);
  });
  assert.strictEqual((await f.run('medium')).status, 'completed');
  assert.ok(!f.calls.some((c) => c.method === 'session/cancel'));
});

test('visible output ends a reasoning phase instead of carrying its deadline forward', async () => {
  const f = build(({ engine, chunk, resolve }) => {
    const st = engine.state.get('reasoning-test');
    chunk();
    assert.ok(st.reasoningSince > 0);
    chunk('agent_message_chunk', 'A concrete result.');
    assert.strictEqual(st.reasoningSince, 0);
    resolve({ stopReason: 'end_turn' });
  });
  assert.strictEqual((await f.run('medium')).status, 'completed');
});

test('continuous thinking is never cancelled or downgraded by the old deadline', async () => {
  const f = build(({ chunk, repeat, resolve }) => {
    chunk(); repeat(() => chunk());
    setTimeout(() => { chunk('agent_message_chunk', 'Finished after extended thinking.'); resolve({ stopReason: 'end_turn' }); }, 220);
  }, { retry: { reasoningTimeoutSec: 0.01 } });
  f.ignoreCancel();
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'completed');
  assert.strictEqual(f.count(), 1);
  assert.ok(!f.killed());
  assert.ok(!f.calls.some((c) => c.method === 'session/cancel'));
  assert.strictEqual(f.engine.thread('reasoning-test').appliedEffort, 'medium');
});

test('long thinking leaves another session sharing the process intact', async () => {
  const f = build(({ chunk, repeat, resolve }) => {
    chunk(); repeat(() => chunk());
    setTimeout(() => { chunk('agent_message_chunk', 'Done.'); resolve({ stopReason: 'end_turn' }); }, 220);
  });
  f.ignoreCancel();
  f.engine.sessionConn.set('other-thread', f.entry);
  const turn = await f.run('medium');
  assert.strictEqual(turn.status, 'completed');
  assert.ok(!f.killed());
  assert.strictEqual(f.engine.sessionConn.get('other-thread'), f.entry);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (err) { failed++; console.error(`  FAIL ${name}: ${err.stack}`); }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();

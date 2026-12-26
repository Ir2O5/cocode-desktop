'use strict';

/*
 * The compat plugin's work state for opencode compaction.
 *
 * opencode summarises a long session from its history. The plugin records the
 * files changed, the commands run and the latest todo list as they happen, and
 * appends them (plus guidance to keep the user's own words) to the compaction
 * prompt through `experimental.session.compacting`.
 *
 * Run: node test/claude-compaction-state.test.cjs
 */

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

const PLUGIN = path.join(__dirname, '..', 'src/main/claude-engine/compat/plugin.mjs');
let seq = 0;

async function hooks() {
  delete process.env.COCODE_TOOL_LOG;
  const mod = await import(`${pathToFileURL(PLUGIN).href}?state=${++seq}`);
  return mod.ClaudeCompat();
}

async function run(h, sessionID, tool, args, output = {}) {
  const callID = `c${++seq}`;
  await h['tool.execute.before']({ tool, sessionID, callID }, { args });
  await h['tool.execute.after']({ tool, sessionID, callID, args }, { title: '', output: '', metadata: {}, ...output });
}

async function compact(h, sessionID) {
  const out = { context: [], prompt: undefined };
  await h['experimental.session.compacting']({ sessionID }, out);
  return out;
}

(async () => {
  process.stdout.write('\nclaude-compaction-state\n');

  await test('the plugin only exports ClaudeCompat (opencode loads every exported function)', async () => {
    const mod = await import(`${pathToFileURL(PLUGIN).href}?exports=1`);
    const fns = Object.entries(mod).filter(([, v]) => typeof v === 'function').map(([k]) => k);
    assert.deepStrictEqual(fns, ['ClaudeCompat']);
  });

  await test('without recorded work only the guidance is added and the template is kept', async () => {
    const h = await hooks();
    const out = await compact(h, 's-empty');
    assert.strictEqual(out.prompt, undefined, 'the default template must not be replaced');
    assert.strictEqual(out.context.length, 1);
    assert.ok(/user's own words/.test(out.context[0]));
    assert.ok(/Keep every file path, directory and file name mentioned in this session verbatim/.test(out.context[0]));
    assert.ok(/error/i.test(out.context[0]));
  });

  await test('files, commands and todos are carried into compaction', async () => {
    const h = await hooks();
    await run(h, 's1', 'read', { filePath: '/repo/a.js' });
    await run(h, 's1', 'edit', { filePath: '/repo/a.js' });
    await run(h, 's1', 'edit', { filePath: '/repo/a.js' });
    await run(h, 's1', 'write', { filePath: '/repo/b.md' });
    await run(h, 's1', 'bash', { command: 'git status' }, { metadata: { exit: 0 } });
    await run(h, 's1', 'bash', { command: 'npm test' }, { metadata: { exit: 1 } });
    await run(h, 's1', 'todowrite', { todos: [{ content: 'fix parser', status: 'completed' }, { content: 'update docs', status: 'pending' }] });
    const [, block] = (await compact(h, 's1')).context;
    assert.ok(block.startsWith('<work-state>'), block);
    assert.ok(block.includes('/repo/a.js (edit ×2)'));
    assert.ok(block.includes('/repo/b.md (write)'));
    assert.ok(!block.includes('git status'), 'inspection commands are not progress');
    assert.ok(block.includes('`npm test` → exit 1'));
    assert.ok(block.includes('[pending] update docs'));
    assert.ok(!block.includes('/repo/a.js (read'), 'reads are not changes');
  });

  await test('sessions are kept apart', async () => {
    const h = await hooks();
    await run(h, 'parent', 'write', { filePath: '/repo/p.txt' });
    await run(h, 'child', 'write', { filePath: '/repo/c.txt' });
    const [, block] = (await compact(h, 'parent')).context;
    assert.ok(block.includes('/repo/p.txt'));
    assert.ok(!block.includes('/repo/c.txt'));
  });

  await test('secrets in commands are masked and long lists stay bounded', async () => {
    const h = await hooks();
    await run(h, 's2', 'bash', { command: 'curl -H "Authorization: Bearer sk-live-123" --data api_key=abc https://x' }, { metadata: { exit: 0 } });
    const [, first] = (await compact(h, 's2')).context;
    assert.ok(first.includes('curl -H'), first);
    assert.ok(!first.includes('sk-live-123') && !first.includes('api_key=abc'), first);
    for (let i = 0; i < 20; i++) await run(h, 's2', 'bash', { command: `make step${i}` }, { metadata: { exit: 0 } });
    for (let i = 0; i < 60; i++) await run(h, 's2', 'edit', { filePath: `/repo/f${i}.js` });
    const [, block] = (await compact(h, 's2')).context;
    assert.ok(!block.includes('make step11`'), 'only the last commands are kept');
    assert.ok(block.includes('make step19'));
    assert.ok(!block.includes('/repo/f19.js'), 'only the most recent files are kept');
    assert.ok(block.includes('/repo/f59.js'));
  });

  await test('a malformed compaction output object is ignored', async () => {
    const h = await hooks();
    await h['experimental.session.compacting']({ sessionID: 'x' }, {});
    await h['experimental.session.compacting']({ sessionID: 'x' }, undefined);
  });

  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

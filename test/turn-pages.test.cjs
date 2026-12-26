'use strict';

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cocode-turn-pages-'));
process.env.CODEX_AGENT_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const { GeminiEngine } = require('../src/main/gemini-engine/index.cjs');
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
const { historyIndex, readTurnPage } = require('../src/main/turn-pages.cjs');

const rows = (count) => Array.from({ length: count }, (_, i) => ({
  id: `t${i}`, status: 'completed', items: [
    { type: 'agentMessage', text: `${i} ` + '测试 😊 "}]},{\\ \\" ,[[ {'.repeat(120) },
    { type: 'commandExecution', output: [{ parts: ['\\', '}, {', ['a', 'b']] }] }
  ],
  usage: { input: 3, output: 2, lastContext: i + 1 }
}));

test('range paging: UTF-8, nested JSON, escaped delimiters and arbitrary page lengths', async () => {
  const file = path.join(home, 'array.json');
  const turns = rows(103);
  // Force the escaped quote and its backslash to straddle a block boundary.
  const tail = turns.at(-1).items[0];
  tail.text = '"';
  const original = JSON.stringify(turns);
  const end = original.lastIndexOf('"text":"');
  const trailing = Buffer.byteLength(original.slice(end + '"text":"\\"'.length));
  tail.text = '"' + 'x'.repeat(65535 - trailing);
  fs.writeFileSync(file, JSON.stringify(turns));
  const index = historyIndex(file);
  const jump = await readTurnPage(file, index, { cursor: '68', limit: 4 });
  assert.deepEqual(jump.data, turns.slice(31, 35).reverse());
  let cursor = null;
  const seen = [];
  for (const limit of [30, 1, 47, 25]) {
    const page = await readTurnPage(file, index, { cursor, limit });
    assert.ok(page);
    seen.push(...page.data);
    cursor = page.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(seen, turns.reverse());
});

test('cached boundaries avoid rescanning repeated pages and bound jumps between pages', async (t) => {
  const file = path.join(home, 'cached.json');
  const turns = rows(160);
  fs.writeFileSync(file, JSON.stringify(turns));
  const index = historyIndex(file);
  const page = (cursor, limit) => readTurnPage(file, index, { cursor, limit });
  await page(0, 50);
  await page(50, 50);
  const open = fs.promises.open;
  const reads = [];
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    return {
      close: () => handle.close(),
      read(buffer, offset, length, position) {
        reads.push({ length, position });
        return handle.read(buffer, offset, length, position);
      }
    };
  });
  for (const start of [0, 50]) {
    const result = await page(start, 50);
    assert.deepEqual(result.data, turns.slice(110 - start, 160 - start).reverse());
    assert.equal(result.nextCursor, String(start + 50));
    const position = index.ends.get(start + 50);
    assert.deepEqual(reads.splice(0), [{ position, length: index.ends.get(start) - position + 1 }]);
  }
  const jump = await page(55, 3);
  assert.deepEqual(jump.data, turns.slice(102, 105).reverse());
  assert.equal(reads[0].position + reads[0].length, index.ends.get(50) + 1);
  fs.writeFileSync(file + '.new', JSON.stringify(rows(160)));
  fs.renameSync(file + '.new', file);
  assert.equal(await page(0, 50), null);
});

test('Gemini reads only requested pages; resume and usage refresh reuse scalar totals, not message objects', async () => {
  const engine = new GeminiEngine({});
  const id = 'gem-page';
  const file = path.join(home, 'engines/gemini/turns', `${id}.json`);
  const turns = rows(100);
  turns.at(-1).geminiFork = { after: 'internal' };
  turns.at(-1).items.splice(1, 0, { type: 'agentMessage', text: 'more' });
  engine.threads = [{ id, usageTotal: { totalTokens: 720 }, contextWindow: 8000 }];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(turns));
  let fullReads = 0, usage;
  const read = engine._turns.bind(engine);
  engine._turns = (...args) => { fullReads++; return read(...args); };
  engine.on('notification', (method, params) => { if (method === 'thread/tokenUsage/updated') usage = params.tokenUsage; });
  const first = await engine.request('thread/turns/list', { threadId: id });
  assert.equal(first.data[0].items[0].text, turns.at(-1).items[0].text + 'more');
  assert.ok(!('geminiFork' in first.data[0]));
  first.data[0].items[0].text = 'edited';
  await engine.request('thread/resume', { threadId: id });
  await engine.request('thread/tokenUsage/refresh', { threadId: id });
  assert.equal(usage.last.inputTokens, 100);
  assert.equal(usage.total.totalTokens, 720);
  const older = await engine.request('thread/turns/list', { threadId: id, cursor: first.nextCursor });
  assert.equal(older.data[0].id, 't69');
  assert.equal(fullReads, 0);
  const fresh = await engine.request('thread/turns/list', { threadId: id });
  assert.notEqual(fresh.data[0].items[0].text, 'edited');
  const replacement = rows(70);
  replacement.at(-1).usage.lastContext = 4321;
  fs.writeFileSync(`${file}.new`, JSON.stringify(replacement));
  fs.renameSync(`${file}.new`, file);
  await engine.request('thread/resume', { threadId: id });
  assert.equal(usage.last.inputTokens, 4321);
  assert.equal(fullReads, 1);
});

test('legacy Gemini accounts exactly once and does not confuse context samples with lifetime spend', async () => {
  const engine = new GeminiEngine({});
  const id = 'legacy';
  engine.threads = [{ id }];
  const file = path.join(home, 'engines/gemini/turns', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rows(81)));
  let usage, reads = 0;
  engine.on('notification', (_, params) => { usage = params.tokenUsage; });
  const read = engine._turns.bind(engine);
  engine._turns = (...args) => { reads++; return read(...args); };
  for (let i = 0; i < 2; i++) {
    await engine.request('thread/turns/list', { threadId: id });
    await engine.request('thread/resume', { threadId: id });
    assert.equal(usage.total.totalTokens, 405);
    assert.equal(usage.last.inputTokens, 81);
  }
  assert.equal(reads, 1);
});

test('Claude handles replacement, old cursors and unsaved tails without losing or duplicating any turn', async () => {
  const engine = new ClaudeEngine({});
  const id = 'claude-page';
  const list = (cursor) => engine.request('thread/turns/list', { threadId: id, cursor, limit: 15 });
  engine._saveTurns(id, rows(60));
  let fullReads = 0;
  const read = engine._turns.bind(engine);
  engine._turns = (...args) => { fullReads++; return read(...args); };
  const first = await list();
  assert.equal(first.data[0].id, 't59');
  assert.equal((await list(first.nextCursor)).data[0].id, 't44');
  assert.equal(fullReads, 0);
  engine._saveTurns(id, rows(35));
  assert.equal((await list(first.nextCursor)).data[0].id, 't19');
  engine.unsavedTurns.set(id, [{ id: 't34' }, { id: 'not-on-disk' }]);
  const page = await list();
  assert.equal(page.unsaved, true);
  assert.deepEqual(page.data.slice(0, 3).map((turn) => turn.id), ['not-on-disk', 't34', 't33']);
  assert.deepEqual((await list('9999')).data, []);
});

'use strict';

/*
 * Sidebar search finds conversations by what was said in them, and the search
 * box goes away when the user clicks elsewhere.
 *
 * Run: node test/thread-search.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-search-'));
process.env.CODEX_AGENT_HOME = HOME;
const S = require('../src/main/thread-search.cjs');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

const line = (o) => `${JSON.stringify(o)}\n`;
const day = path.join(HOME, 'codex_home', 'sessions', '2026', '11', '02');
fs.mkdirSync(day, { recursive: true });
const TID = '01a1998e-04c0-7022-9b6f-de7da163c28d';
fs.writeFileSync(path.join(day, `rollout-2026-11-02T07-59-43-${TID}.jsonl`), [
  line({ type: 'session_meta', payload: { id: TID } }),
  line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions 企业微信' }] } }),
  line({ type: 'event_msg', payload: { type: 'item_completed', thread_id: TID, item: { type: 'UserMessage', content: [{ type: 'text', text: '<previous_conversation>旧摘要 企业微信</previous_conversation>\n帮我查一下 GPT 额度' }] } } }),
  line({ type: 'event_msg', payload: { type: 'item_completed', thread_id: TID, item: { type: 'CommandExecution', command: 'grep 企业微信' } } }),
  line({ type: 'event_msg', payload: { type: 'item_completed', thread_id: TID, item: { type: 'AgentMessage', content: [{ type: 'Text', text: '额度现在是 70%，额度同步正常。' }] } } })
].join(''));
// A sub-agent rollout rolls up into its parent and is not searched on its own.
fs.writeFileSync(path.join(day, `rollout-2026-11-02T08-00-00-${TID}_01a19999-0000-7000-8000-000000000000.jsonl`),
  line({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'child', item: { type: 'AgentMessage', content: [{ type: 'Text', text: '额度' }] } } }));
const turns = path.join(HOME, 'engines', 'opencode', 'turns');
fs.mkdirSync(turns, { recursive: true });
fs.writeFileSync(path.join(turns, 'ses_abc.json'), JSON.stringify([{ id: 't', items: [
  { type: 'userMessage', content: [{ type: 'text', text: '把 MCP 连接到企业微信' }] },
  { type: 'commandExecution', aggregatedOutput: '额度 额度 额度' },
  { type: 'agentMessage', text: '企业微信已接入。' }
] }]));

process.stdout.write('\nthread search: content\n');

test('finds conversations by what the user and the assistant said', () => {
  const hits = S.search('额度');
  assert.deepStrictEqual(hits.map((h) => h.threadId), [TID]);
  assert.strictEqual(hits[0].count, 3);
  assert.strictEqual(hits[0].role, 'user');
  assert.ok(/GPT 额度/.test(hits[0].snippet));
});

test('both engines are searched', () => {
  const hits = S.search('企业微信');
  assert.deepStrictEqual(hits.map((h) => h.threadId), ['ses_abc'], 'instructions, tool calls and handoff digests do not count');
  assert.strictEqual(hits[0].count, 2);
});

test('rollout blocks preserve split UTF-8, long lines, final unterminated events and fallback precedence', () => {
  const file = path.join(HOME, 'boundary.jsonl');
  const prefix = '{"payload":{"type":"agent_message","message":"';
  const message = 'a'.repeat(65535 - Buffer.byteLength(prefix)) + '猫🙂' + 'x'.repeat(140000);
  const old = prefix + message + '"}}';
  fs.writeFileSync(file, old);
  assert.deepStrictEqual(S.readRollout(file).messages, [{ role: 'assistant', text: message }]);
  const typed = { payload: { type: 'item_completed', thread_id: 't', item: { type: 'UserMessage', content: [{ text: '正文' }] } } };
  fs.appendFileSync(file, '\r\n\nbroken\r\n' + line(typed) + old + '\n');
  assert.deepStrictEqual(S.readRollout(file), { threadId: 't', messages: [{ role: 'user', text: '正文' }] });
});

test('case-insensitive; too short or no match gives nothing', () => {
  assert.strictEqual(S.search('mcp')[0].threadId, 'ses_abc');
  assert.deepStrictEqual(S.search('额'), []);
  assert.deepStrictEqual(S.search('不存在的词'), []);
});

test('a changed file is read again, an unchanged one is not', () => {
  const file = path.join(turns, 'ses_abc.json');
  const before = S._cache.get(file);
  S.search('企业微信');
  assert.strictEqual(S._cache.get(file), before, 'cached');
  fs.writeFileSync(file, JSON.stringify([{ id: 't', items: [{ type: 'agentMessage', text: '换了内容，飞书' }] }]));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  assert.deepStrictEqual(S.search('飞书').map((h) => h.threadId), ['ses_abc']);
});

test('cached searches preserve case in snippets, non-overlapping counts and rank across stores', () => {
  const gemini = path.join(HOME, 'engines', 'gemini', 'turns');
  fs.mkdirSync(gemini, { recursive: true });
  const put = (dir, id, text) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify([
    { items: [{ type: 'agentMessage', text }] }
  ]));
  put(gemini, 'mixed', 'ÖK 中 AaAaA');
  put(turns, 'mixed', 'Aa');
  put(turns, 'second', 'aa');
  assert.deepStrictEqual(S.search('AA').map(({ threadId, count }) => [threadId, count]), [['mixed', 3], ['second', 1]]);
  assert.deepStrictEqual(S.search('ök 中', { limit: 1 }), [{ threadId: 'mixed', count: 1, role: 'assistant', snippet: 'ÖK 中 AaAaA' }]);
  for (const file of [path.join(gemini, 'mixed.json'), path.join(turns, 'mixed.json')]) {
    fs.unlinkSync(file);
    S.search('aa');
    assert.ok(!S._cache.has(file), 'deleted conversations must not be retained');
  }
  assert.deepStrictEqual(S.search('aa').map((h) => h.threadId), ['second']);
});

test('a narrower search skips unrelated messages and a replacement invalidates both misses and hits', () => {
  const file = path.join(turns, 'narrow.json');
  const content = (text) => JSON.stringify([{ items: [
    { type: 'agentMessage', text: 'nothing here' },
    { type: 'agentMessage', text: `${text} ${text} backup` }
  ] }]);
  fs.writeFileSync(file, content('NEEDLE'));
  const mtime = new Date('2025-01-01T00:00:00Z');
  fs.utimesSync(file, mtime, mtime);
  assert.equal(S.search('need')[0].count, 2);
  const entry = S._cache.get(file);
  assert.equal(entry.candidates.messages.length, 1);
  const first = S.search('needle');
  assert.equal(first[0].count, 2);
  first[0].count = 0;
  assert.equal(S.search('NEEDLE')[0].count, 2, 'caller changes must not alter the cached summary');
  assert.deepEqual(S.search('unique'), []);
  fs.writeFileSync(file + '.tmp', content('UNIQUE'));
  fs.utimesSync(file + '.tmp', mtime, mtime);
  fs.renameSync(file + '.tmp', file);
  assert.deepEqual(S.search('needle'), []);
  assert.equal(S.search('unique')[0].count, 2);
  for (let i = 0; i < 30; i++) S.search(`absent${i}`);
  assert.ok(S._cache.get(file).matches.size <= 8);
  fs.unlinkSync(file);
  assert.deepEqual(S.search('unique'), []);
});

test('a partially written rollout is reindexed on completion, including changes from legacy to typed messages', () => {
  const file = path.join(day, 'growing.jsonl');
  fs.writeFileSync(file, line({ type: 'session_meta', payload: { id: 'growing' } }) +
    line({ payload: { type: 'user_message', message: 'legacy result' } }));
  const typed = line({ payload: { type: 'item_completed', item: {
    type: 'AgentMessage', content: [{ text: 'typed result' }]
  } } });
  fs.appendFileSync(file, typed.slice(0, -5));
  assert.deepEqual(S.search('typed result'), []);
  assert.equal(S.search('legacy result')[0].threadId, 'growing');
  fs.appendFileSync(file, typed.slice(-5));
  assert.equal(S.search('typed result')[0].threadId, 'growing');
  assert.deepEqual(S.search('legacy result'), []);
  fs.unlinkSync(file);
});

test('a file over the text budget remains searchable and only keeps a bounded prefix subset', () => {
  const file = path.join(turns, 'oversize.json');
  const source = read('src/main/thread-search.cjs');
  const limited = { exports: {} };
  // Exercise eviction with a small fixture rather than allocating tens of MiB
  // in every test run. Use the same module and its normal file readers.
  const localRequire = require('module').createRequire(require.resolve('../src/main/thread-search.cjs'));
  new Function('require', 'module', source.replace(/const TEXT_BUDGET = [^;]+;/, 'const TEXT_BUDGET = 1024;')
    .replace(/const CANDIDATE_RESERVE = [^;]+;/, 'const CANDIDATE_RESERVE = 256;'))(localRequire, limited);
  const index = limited.exports;
  const home = path.join(HOME, 'small-budget');
  const large = path.join(home, 'engines', 'gemini', 'turns', path.basename(file));
  fs.mkdirSync(path.dirname(large), { recursive: true });
  fs.writeFileSync(large, JSON.stringify([{ items: [
    { type: 'agentMessage', text: 'ALL TEXT '.repeat(4096) },
    { type: 'userMessage', content: [{ text: 'Tiny Match' }] }
  ] }]));
  const search = (q) => index.search(q, { home });
  assert.equal(search('tiny')[0].count, 1);
  const cached = index._cache.get(large);
  assert.equal(cached.messages, null);
  assert.equal(cached.candidates.messages.length, 1);
  assert.equal(search('tiny ma')[0].count, 1);
  assert.equal(index._cache.get(large), cached);
  assert.equal(search('ALL')[0].count, 4096);
  assert.equal(index._cache.get(large).chars, 0);
  assert.equal(search('all')[0].count, 4096);
  assert.equal(search('match')[0].role, 'user');
});

process.stdout.write('\nthread search: sidebar\n');

const APP = require('./renderer-source.cjs').appSource();

test('the sidebar filters by title or message match and shows the matching line', () => {
  assert.strictEqual((APP.match(/\.filter\(\(t\) => matchesSearch\(t, q\)\)/g) || []).length, 3, 'all three lists');
  assert.ok(!/threadTitle\(t\)\.toLowerCase\(\)\.includes\(q\)\)/.test(APP), 'no title-only filter left');
  assert.ok(/S\.contentHits\.has\(t\.id\)/.test(APP));
  assert.ok(/h\('span\.thread-snippet'/.test(APP));
  assert.ok(/handle\('threads:search'/.test(read('src/main.cjs')) && /searchThreads:/.test(read('src/preload.cjs')));
});

test('opening a message match lands on it with the find bar', () => {
  assert.ok(/\$\('find-input'\)\.value = query;\s*findOpen\(\);/.test(APP));
});

test('a click elsewhere or Escape closes the search box', () => {
  assert.ok(/document\.addEventListener\('mousedown', \(e\) => \{\s*if \(\$\('sidebar-search'\)\.hidden\) return;/.test(APP));
  assert.ok(/if \(S\.search && t\.closest\('#project-tree'\)\) return;/.test(APP), 'results stay clickable');
  assert.ok(/e\.key === 'Escape'[\s\S]{0,60}closeThreadSearch\(\)/.test(APP));
});

fs.rmSync(HOME, { recursive: true, force: true });
process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

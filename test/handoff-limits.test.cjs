'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const H = require('../src/renderer/handoff.js');

const user = (text) => ({ type: 'userMessage', content: [{ type: 'text', text }] });
const agent = (text) => ({ type: 'agentMessage', text });

test('a single huge turn and the wrapped handoff both stay within the budget', () => {
  const huge = { items: [user('请检查这些数据'), ...Array.from({ length: 7 }, () => agent('甲'.repeat(4000)))] };
  const digest = H.digest({ turns: [huge] });
  assert.ok(digest.length <= 24000, `digest was ${digest.length}`);
  const wrapped = H.withContext([{ type: 'text', text: '继续' }], digest)[0].text;
  assert.ok(wrapped.length <= 24000, `wrapped package was ${wrapped.length}`);
  assert.ok(digest.includes('请检查这些数据'));
});

test('a file-only turn still carries files and says no text was available', () => {
  const digest = H.digest({ turns: [{ items: [{ type: 'fileChange', changes: [{ path: '/tmp/a.txt' }] }] }] });
  assert.ok(digest.includes('- /tmp/a.txt'));
  assert.ok(digest.includes('没有可用的文字记录'));
});

test('files are newest-first, capped at 20, and deduped by normalized path', () => {
  const turns = [];
  for (let i = 1; i <= 21; i++) turns.push({ items: [{ type: 'fileChange', changes: [{ path: `/repo/f${i}.txt` }] }] });
  turns.push({ items: [{ type: 'fileChange', changes: [{ path: '/repo/f21.txt' }] }] });
  const picked = H.selectFiles(turns, { platform: 'linux' });
  assert.equal(picked.length, 20);
  assert.equal(picked[0].path, '/repo/f21.txt');
  assert.equal(picked.filter((f) => f.path === '/repo/f21.txt').length, 1);
  const sameName = H.selectFiles([{ items: [{ type: 'fileChange', changes: [
    { path: '/repo/a/same.txt' }, { path: '/repo/b/same.txt' }, { path: '/repo/a/./same.txt' }
  ] }] }]);
  assert.equal(sameName.length, 2);
  assert.equal(H.normalizePath('C:\\Work\\A.txt', '', 'win32'), 'c:/work/a.txt');
  assert.equal(H.normalizePath('docs\\a.txt', 'C:\\Work\\', 'win32'), 'c:/work/docs/a.txt');
});

test('a later correction replaces the earlier active constraint', () => {
  const turns = [
    { items: [user('要求：保留原始数据表，不要改动表头。'), agent('明白')] },
    { items: [user('取消保留原始数据表的要求，改为只保留摘要。'), agent('已改为摘要')] },
    { items: [user('另外不要使用英文注释。'), agent('好的')] },
    { items: [user('取消不要使用英文注释的要求。'), agent('已取消')] }
  ];
  const digest = H.digest({ turns });
  const start = digest.indexOf('有效约束');
  assert.ok(start >= 0);
  const end = digest.indexOf('\n\n', start);
  const active = digest.slice(start, end < 0 ? undefined : end);
  assert.ok(active.includes('只保留摘要'));
  assert.ok(!active.includes('不要改动表头'));
  assert.ok(!active.includes('另外不要使用英文注释'));
});

test('an unfinished turn becomes an explicit open item', () => {
  const digest = H.digest({ turns: [{ status: 'inProgress', items: [user('继续做实验'), agent('处理中')] }] });
  assert.ok(digest.includes('当前未完成事项'));
  assert.ok(digest.includes('进行中'));
  assert.ok(digest.includes('继续做实验'));
});

'use strict';

/*
 * The live status line under a working CoBot: what it is doing, and for how long.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { phrase, activity } = require('../src/renderer/cobot-chat.js');

const tr = (text, args = []) => text.replace(/\{(\d)\}/g, (_, i) => args[i]);
const NOW = 1_000_000;

test('a running step shows its label and, after a few seconds, how long it has run', () => {
  assert.equal(phrase({ steps: [{ kind: 'execute', status: 'running', at: NOW - 2000 }] }, tr, NOW), '正在执行命令');
  assert.equal(phrase({ steps: [{ kind: 'execute', status: 'running', at: NOW - 142000 }] }, tr, NOW), '正在执行命令 · 2分22秒');
  assert.equal(phrase({ steps: [{ kind: 'read', status: 'running', at: NOW - 9000 }] }, tr, NOW), '正在阅读文件 · 9秒');
  assert.equal(phrase({ steps: [{ kind: 'read', status: 'running' }] }, tr, NOW), '正在阅读文件', 'no timestamp, no clock');
});

test('between tools the Bot is shown thinking or writing, never what it thinks', () => {
  const done = [{ kind: 'read', status: 'completed', at: NOW - 60000 }];
  assert.equal(phrase({ phase: 'working', state: 'thinking', stateAt: NOW - 30000, steps: done }, tr, NOW), '正在思考 · 30秒');
  assert.equal(phrase({ phase: 'working', state: 'replying', stateAt: NOW - 1000, steps: done }, tr, NOW), '正在组织回复');
  assert.equal(phrase({ phase: 'working', state: 'replying', stateAt: NOW, summary: '正在核对数据', steps: done }, tr, NOW), '正在组织回复',
    'writing the answer wins over an earlier self-reported status');
  assert.equal(phrase({ phase: 'working', state: 'thinking', summary: '正在核对数据', steps: done }, tr, NOW), '正在核对数据');
  assert.equal(phrase({ phase: 'working', state: 'thinking', steps: [{ kind: 'edit', status: 'running', at: NOW }] }, tr, NOW), '正在修改文件',
    'a running tool wins over a stale moment');
});

test('starting, waiting, failures and the name prefix', () => {
  assert.equal(phrase({ phase: 'starting', startedAt: NOW - 6000, steps: [] }, tr, NOW), '正在准备回复 · 6秒');
  assert.equal(phrase({ phase: 'waiting', steps: [] }, tr, NOW), '正在等待');
  assert.equal(phrase({ phase: 'completed', steps: [{ kind: 'execute', status: 'completed' }] }, tr, NOW), '刚刚完成');
  assert.equal(phrase({ phase: 'failed', steps: [{ kind: 'execute', status: 'failed' }] }, tr, NOW), '刚才没有完成');
  assert.equal(phrase({ phase: 'working', steps: [{ kind: 'execute', status: 'failed' }] }, tr, NOW), '遇到点问题，正在调整');
  assert.equal(activity({ steps: [{ kind: 'edit', status: 'running' }] }, 'Alpha', tr, NOW), 'Alpha · 正在修改文件');
});

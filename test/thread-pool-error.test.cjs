'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = path.join(__dirname, '../src/renderer');
function load(lang) {
  const window = { __COCODE_LANG__: lang, UI: {} };
  const context = { window, document: { addEventListener() {} } };
  for (const file of ['i18n-en.js', 'i18n.js', 'thread.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(dir, file), 'utf8'), context, { filename: file });
  }
  return window.ThreadRender.friendlyError;
}

const zh = load('zh');
const en = load('en');
const wrapped = (message) => `unexpected status 429 Too Many Requests: ${JSON.stringify({
  error: { message, type: 'service_unavailable', code: 'service_unavailable' }
})}, url: https://example.invalid/v1`;

assert.strictEqual(zh(wrapped('Claude 额度暂时不可用，预计 41 分钟后恢复，非常抱歉')),
  '当前该模型算力紧张，请等待约 41 分钟后再试。');
assert.strictEqual(zh(wrapped('GPT 暂不可用，预计 2 小时 3 分钟后恢复')),
  '当前该模型算力紧张，请等待约 123 分钟后再试。');
assert.strictEqual(zh(wrapped('Claude 额度暂时不可用，预计 1 天 2 小时后恢复')),
  '当前该模型算力紧张，请等待约 1560 分钟后再试。');
assert.strictEqual(zh(wrapped('GPT 额度暂时不可用，预计 不到 1 分钟后恢复')),
  '当前该模型算力紧张，请等待约 1 分钟后再试。');
assert.strictEqual(zh(wrapped('Claude 额度暂时不可用，非常抱歉，请稍后再试')),
  '当前该模型算力紧张，请稍后再试。');
assert.strictEqual(en(wrapped('GPT 额度暂时不可用，预计 41 分钟后恢复')),
  'This model is currently at capacity. Please try again in about 41 minutes.');
assert.strictEqual(en(wrapped('GPT 额度暂时不可用，请稍后再试')),
  'This model is currently at capacity. Please try again later.');
assert.strictEqual(zh(wrapped('请求太频繁，请稍后再试')),
  '请求太频繁被限流了，稍等一会儿再试。');
assert.strictEqual(zh('unexpected status 429: rate limit exceeded'),
  '请求太频繁被限流了，稍等一会儿再试。');
console.log('Pool recovery and ordinary rate-limit messages: OK');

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
const empty502 = 'unexpected status 502 Bad Gateway: Unknown error, url: http://127.0.0.1:61556/v1/responses';
const empty502Hint = '网关返回 502（Bad Gateway）：请求没有到达 CoCode 服务器，通常是本机代理/VPN 拦截了连接，或本机网关端口被占用。请关闭代理（或让 localhost 直连），完全退出并重启 CoCode 后重试。';
assert.strictEqual(zh(empty502), empty502Hint);
assert.strictEqual(zh('unexpected status 502 Bad Gateway: Unknown error'), empty502Hint);
assert.strictEqual(en(empty502),
  'Gateway returned 502 (Bad Gateway): the request did not reach CoCode. A local proxy/VPN or an occupied local gateway port is the usual cause. Disable the proxy (or bypass it for localhost), fully quit and restart CoCode, then try again.');
assert.strictEqual(zh('unexpected status 502 Bad Gateway: {"error":{"message":"upstream failed"}}, url: http://127.0.0.1:61556/v1/responses'),
  'upstream failed');
const unavailable = 'unexpected status 503 Service Unavailable: 当前模型所有渠道均不可用，请稍后重试, url: http://127.0.0.1:52872/v1/responses, cf-ray: a6a0c18ffc612f59-LAX';
assert.strictEqual(zh(unavailable), '当前模型暂时不可用，请稍后重试。');
assert.strictEqual(en(unavailable), 'This model is temporarily unavailable. Please try again later.');
assert.strictEqual(zh('当前模型所有渠道均不可用，请稍后重试, cf-ray: a6a0c18ffc612f59-LAX, url: https://example.invalid/v1/responses'),
  '当前模型暂时不可用，请稍后重试。');
assert.strictEqual(zh('unexpected status 503 Service Unavailable: upstream busy, url: https://example.invalid/v1/responses, cf-ray: abc'),
  'upstream busy');
assert.strictEqual(zh('上游服务繁忙, url: http://127.0.0.1:52872/v1/responses, cf-ray: abc'),
  '上游服务繁忙');
console.log('Pool recovery and ordinary rate-limit messages: OK');

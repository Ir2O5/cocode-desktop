'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { handle } = require('../src/main/mcp/youtube-mcp.cjs');
const { normalizeMcpServers } = require('../src/main/settings.cjs');
const { anyNeedsPrivate } = require('../src/main/node-runtime.cjs');

const call = (params) => ({ id: 1, method: 'tools/call', params: { name: 'youtube_search', arguments: params } });

test('the built-in YouTube connector exposes only public read-only search', async () => {
  const preset = { name: 'youtube', builtin: 'youtube', command: 'cocode-youtube', bearerToken: 'fake-test-key' };
  assert.equal(anyNeedsPrivate(normalizeMcpServers([preset])), true);
  assert.equal((await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).result.protocolVersion, '2025-03-26');
  const { result } = await handle({ id: 2, method: 'tools/list' });
  assert.deepEqual(result.tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]), [['youtube_search', true]]);
  assert.equal(await handle({ method: 'notifications/initialized' }), null);
});

test('search uses only the official API, caps output and keeps the key out of the URL and errors', async () => {
  const key = 'fake-test-key';
  const { result } = await handle(call({ query: ' Word tables ', limit: 1 }), { key, fetcher: async (url, options) => {
    assert.equal(url.origin, 'https://youtube.googleapis.com');
    assert.equal(url.pathname, '/youtube/v3/search');
    assert.equal(url.searchParams.get('q'), 'Word tables');
    assert.equal(url.searchParams.get('maxResults'), '1');
    assert.equal(url.searchParams.get('type'), 'video');
    assert.ok(!url.href.includes(key));
    assert.equal(options.headers['x-goog-api-key'], key);
    assert.equal(options.redirect, 'error');
    const item = { id: { videoId: '0TESTvideo1' }, snippet: { title: 'Tables', channelTitle: 'Docs' } };
    return { ok: true, json: async () => ({ items: [item, item] }) };
  } });
  assert.deepEqual(JSON.parse(result.content[0].text), [{ title: 'Tables', channel: 'Docs', url: 'https://www.youtube.com/watch?v=0TESTvideo1' }]);
  const invalid = await handle(call({ query: '', limit: 40 }), { key, fetcher: () => assert.fail('Should validate before requesting') });
  assert.equal(invalid.result.isError, true);
  const failure = await handle(call({ query: 'test' }), { key, fetcher: async () => { throw new Error(key); } });
  assert.equal(failure.result.isError, true);
  assert.ok(!JSON.stringify(failure).includes(key));
});

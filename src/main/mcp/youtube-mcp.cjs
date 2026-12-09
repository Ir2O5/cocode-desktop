'use strict';

const { createInterface } = require('node:readline');

const SEARCH = 'youtube_search';
const TOOLS = [{
  name: SEARCH,
  description: 'Search public YouTube videos. Returns titles, channel names, publication dates and watch URLs. Does not play, download or modify videos.',
  inputSchema: {
    type: 'object', required: ['query'], additionalProperties: false,
    properties: { query: { type: 'string', minLength: 1, maxLength: 300 }, limit: { type: 'integer', minimum: 1, maximum: 10 } }
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
}];

async function searchVideos({ query, limit = 5 } = {}, { key, fetcher = fetch } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 300
    || !Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error('Enter a search term and a result limit between 1 and 10.');
  if (!key) throw new Error('Add a restricted YouTube Data API key in CoCode Connector Settings.');
  const url = new URL('https://youtube.googleapis.com/youtube/v3/search');
  url.search = new URLSearchParams({
    part: 'snippet', type: 'video', q: query.trim(), maxResults: String(limit),
    fields: 'items(id/videoId,snippet(title,channelTitle,publishedAt))'
  });
  let response;
  try {
    response = await fetcher(url, {
      headers: { 'x-goog-api-key': key }, redirect: 'error', signal: AbortSignal.timeout(12000)
    });
  } catch {
    throw new Error('Could not reach the YouTube Data API. Check the network and try again.');
  }
  if (!response.ok) throw new Error(`YouTube Data API returned HTTP ${response.status}. Check the key, API access and quota.`);
  try {
    const data = await response.json();
    return (Array.isArray(data.items) ? data.items : []).slice(0, limit).flatMap(({ id, snippet }) => (
      /^[A-Za-z0-9_-]{11}$/.test(id?.videoId || '') && snippet ? [{
        title: snippet.title, channel: snippet.channelTitle, publishedAt: snippet.publishedAt,
        url: `https://www.youtube.com/watch?v=${id.videoId}`
      }] : []
    ));
  } catch {
    throw new Error('Could not read the YouTube Data API response.');
  }
}

async function handle(msg, options) {
  if (!msg || msg.id == null) return null;
  const result = (value) => ({ jsonrpc: '2.0', id: msg.id, result: value });
  switch (msg.method) {
    case 'initialize':
      return result({ protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(msg.params?.protocolVersion)
        ? msg.params.protocolVersion : '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'cocode-youtube', version: '1.0.0' } });
    case 'ping': return result({});
    case 'tools/list': return result({ tools: TOOLS });
    case 'tools/call':
      try {
        if (msg.params?.name !== SEARCH) throw new Error('Unknown YouTube tool.');
        const videos = await searchVideos(msg.params.arguments || {}, options);
        return result({ content: [{ type: 'text', text: JSON.stringify(videos) }] });
      } catch (err) {
        return result({ isError: true, content: [{ type: 'text', text: err.message }] });
      }
    default: return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
  }
}

if (require.main === module) {
  const reply = (value) => { if (value) process.stdout.write(`${JSON.stringify(value)}\n`); };
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
    let request;
    try { request = JSON.parse(line); }
    catch { return reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    handle(request, { key: process.env.COCODE_YOUTUBE_API_KEY }).then(reply);
  });
}

module.exports = { handle };

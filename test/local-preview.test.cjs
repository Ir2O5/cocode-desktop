'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createLocalPreviewServer } = require('../src/main/local-preview-server.cjs');
const outputs = require('../src/main/outputs.cjs');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-preview-'));
  const file = path.join(dir, '动态 #.svg');
  fs.writeFileSync(file, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const data = await outputs.preview(file, [dir], dir);
  assert.strictEqual(data.kind, 'text');
  assert.ok(data.text.startsWith('<svg'));
  const html = path.join(dir, 'index.html');
  fs.writeFileSync(html, '<script src="./script.js"></script>');
  assert.strictEqual((await outputs.preview(html, [dir], dir)).kind, 'text');
  const large = path.join(dir, 'large.js');
  fs.writeFileSync(large, 'a'.repeat(300 * 1024));
  const limited = await outputs.preview(large, [dir], dir);
  assert.strictEqual(limited.text.length, 256 * 1024);
  assert.strictEqual(limited.truncated, true);
  for (const [name, kind] of [['clip.wav', 'audio'], ['clip.webm', 'video']]) {
    const media = path.join(dir, name);
    fs.writeFileSync(media, 'local-media');
    const item = await outputs.preview(media, [dir], dir);
    assert.strictEqual(item.kind, kind);
    assert.match(item.url, /^file:/);
    assert.strictEqual(Object.hasOwn(item, 'text'), false);
  }
  const server = createLocalPreviewServer();
  try {
    const url = new URL(await server.open(file, dir));
    assert.strictEqual(await server.open(file, dir), url.href);
    assert.notStrictEqual(new URL(await server.open(html, dir)).origin, url.origin);
    const request = (pathname, headers = {}) => new Promise((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port: url.port, path: pathname, headers: { host: url.host, ...headers } }, (res) => {
        let body = ''; res.on('data', (b) => { body += b; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }); req.on('error', reject);
    });
    const response = await request(url.pathname);
    assert.strictEqual(response.status, 200);
    assert.match(response.headers['content-type'], /image\/svg\+xml/);
    assert.strictEqual(response.body, data.text);
    assert.strictEqual((await request(url.pathname, { 'if-none-match': response.headers.etag })).status, 304);
    assert.strictEqual((await request(url.pathname, { range: 'bytes=0-3' })).body, '<svg');
    const invalid = await request(url.pathname, { range: 'bytes=9999-' });
    assert.strictEqual(invalid.status, 416);
    assert.strictEqual(invalid.headers['content-range'], `bytes */${Buffer.byteLength(data.text)}`);
    assert.strictEqual((await request('/', { 'sec-fetch-site': 'same-origin' })).body, '<script src="./script.js"></script>');
    assert.strictEqual((await request('/', { 'sec-fetch-site': 'cross-site' })).status, 403);
    fs.writeFileSync(path.join(dir, '.env'), 'fixture-secret');
    fs.symlinkSync('.env', path.join(dir, 'innocent.txt'));
    assert.strictEqual((await request('/.env')).status, 404);
    assert.strictEqual((await request('/innocent.txt')).status, 404);
    assert.strictEqual((await request(url.pathname, { host: `attacker.localhost:${url.port}` })).status, 404);
    fs.symlinkSync(os.tmpdir(), path.join(dir, 'outside'));
    assert.strictEqual((await request('/outside/')).status, 404);
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('ok: HTML/SVG source, bounded file reads, native media and scoped local browser server');
})().catch((error) => { console.error(error); process.exitCode = 1; });

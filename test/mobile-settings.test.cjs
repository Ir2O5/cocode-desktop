'use strict';

// Desktop 「手机端」 settings: the LAN pairing code must stay visible after
// signing in, and an outdated account server must produce a readable error.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { HttpAccountProvider } = require('../src/main/account/http-provider.cjs');

const SETTINGS = fs.readFileSync(path.join(__dirname, '../src/renderer/settings.js'), 'utf8');

async function main() {
  const section = SETTINGS.slice(SETTINGS.indexOf('function mobileAppSection()'), SETTINGS.indexOf('async function mobile(root)'));
  assert.ok(section.includes('const renderQr = async () => {'), 'mobile section found');
  assert.ok(!/accountMode/.test(section), 'signing in must not hide the LAN pairing QR');
  assert.ok(!/\b(?:qrBox|pairingSection)\b/.test(section.slice(section.indexOf('api.auth.status()'), section.indexOf('pairingSection.appendChild'))),
    'the auth status check leaves the LAN QR alone');
  assert.match(section, /账号中继 · 跨网连接/, 'the desk setting uses the same cross-network name as the phone');
  assert.match(section, /开启账号中继/);
  assert.match(section, /局域网扫码配对/, 'Wi-Fi pairing remains a separate choice');
  assert.ok(/device\.client === 'admin' \? tr\('管理后台'\)/.test(SETTINGS), 'admin console sessions get a readable name');

  // An account server without /v1/auth/mobile/qr forwards it to new-api.
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid URL (${req.method} ${req.url})`, type: 'invalid_request_error' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const provider = new HttpAccountProvider(`http://127.0.0.1:${server.address().port}`);
    await assert.rejects(() => provider.createMobileQr('token', null), (err) => {
      assert.strictEqual(err.code, 'unsupported');
      assert.match(err.message, /账号服务器版本较旧/);
      assert.ok(!/Invalid URL/.test(err.message));
      return true;
    });
  } finally {
    server.close();
  }
  console.log('mobile settings: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

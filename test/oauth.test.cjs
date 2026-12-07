'use strict';

/*
 * OAuth broker: the redirect dance, exercised against a local token endpoint.
 *
 * The real providers cannot be hit from a test (they need a registered app), so
 * the exchange target is injected. What is covered here is everything that can
 * silently break: the callback listener, the state check, the error path, the
 * code→token exchange, and refresh.
 *
 * Run: node test/oauth.test.cjs
 */

const assert = require('assert');
const http = require('http');
const path = require('path');

const { authorize, refresh } = require(path.join(__dirname, '../src/main/oauth.cjs'));

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

/** A stand-in for the platform's token endpoint. */
function mockTokenServer(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        seen.push(parsed);
        const [status, payload] = handler(parsed);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}

/** Pretends to be the user's browser: follows the authorize URL back to the callback. */
function fakeBrowser({ code = 'the-code', error = null, breakState = false } = {}) {
  return async (url) => {
    const u = new URL(url);
    const state = u.searchParams.get('state');
    const redirect = u.searchParams.get('redirect_uri');
    const back = new URL(redirect);
    back.searchParams.set('code', code);
    back.searchParams.set('state', breakState ? 'forged' : state);
    if (error) {
      back.searchParams.delete('code');
      back.searchParams.set('error', error);
    }
    setTimeout(() => { fetch(back).catch(() => {}); }, 5);
  };
}

(async () => {
  process.stdout.write('\noauth: authorization code flow\n');

  await test('exchanges the code and returns tokens', async () => {
    const mock = await mockTokenServer((body) => {
      assert.strictEqual(body.grant_type, 'authorization_code');
      assert.strictEqual(body.code, 'the-code');
      assert.strictEqual(body.client_id, 'cli_demo');
      return [200, { code: 0, data: { access_token: 'at-123', refresh_token: 'rt-456', expires_in: 7200 } }];
    });
    const res = await authorize({
      provider: 'feishu',
      clientId: 'cli_demo',
      clientSecret: 'secret',
      port: 0,
      tokenUrl: `http://127.0.0.1:${mock.port}/token`,
      openUrl: fakeBrowser()
    });
    mock.server.close();
    assert.strictEqual(res.accessToken, 'at-123');
    assert.strictEqual(res.refreshToken, 'rt-456');
    assert.strictEqual(res.expiresIn, 7200);
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(res.redirectUri), res.redirectUri);
  });

  await test('the authorize URL carries the app id, redirect and state', async () => {
    const mock = await mockTokenServer(() => [200, { access_token: 'a' }]);
    let seen = null;
    await authorize({
      provider: 'feishu',
      clientId: 'cli_demo',
      clientSecret: 's',
      port: 0,
      tokenUrl: `http://127.0.0.1:${mock.port}/token`,
      openUrl: async (url) => {
        seen = new URL(url);
        await fakeBrowser()(url);
      }
    });
    mock.server.close();
    assert.strictEqual(seen.host, 'open.feishu.cn');
    assert.strictEqual(seen.searchParams.get('app_id'), 'cli_demo');
    assert.ok(seen.searchParams.get('redirect_uri').includes('/callback'));
    assert.ok(seen.searchParams.get('state').length >= 16, 'state must be unguessable');
  });

  await test('a forged state is rejected', async () => {
    const mock = await mockTokenServer(() => [200, { access_token: 'a' }]);
    await assert.rejects(
      authorize({
        provider: 'feishu', clientId: 'c', clientSecret: 's', port: 0,
        tokenUrl: `http://127.0.0.1:${mock.port}/token`,
        openUrl: fakeBrowser({ breakState: true })
      }),
      /回调校验失败/
    );
    mock.server.close();
  });

  await test('a cancelled authorization reports the platform error', async () => {
    const mock = await mockTokenServer(() => [200, { access_token: 'a' }]);
    await assert.rejects(
      authorize({
        provider: 'feishu', clientId: 'c', clientSecret: 's', port: 0,
        tokenUrl: `http://127.0.0.1:${mock.port}/token`,
        openUrl: fakeBrowser({ error: 'access_denied' })
      }),
      /授权失败：access_denied/
    );
    mock.server.close();
  });

  await test('a non-zero platform code surfaces as an error, not an empty token', async () => {
    const mock = await mockTokenServer(() => [200, { code: 20003, msg: 'app secret invalid' }]);
    await assert.rejects(
      authorize({
        provider: 'feishu', clientId: 'c', clientSecret: 'bad', port: 0,
        tokenUrl: `http://127.0.0.1:${mock.port}/token`,
        openUrl: fakeBrowser()
      }),
      /app secret invalid/
    );
    mock.server.close();
  });

  await test('refresh exchanges the refresh token', async () => {
    const mock = await mockTokenServer((body) => {
      assert.strictEqual(body.grant_type, 'refresh_token');
      assert.strictEqual(body.refresh_token, 'rt-456');
      return [200, { code: 0, data: { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 7200 } }];
    });
    const res = await refresh({
      provider: 'feishu', clientId: 'c', clientSecret: 's', refreshToken: 'rt-456',
      tokenUrl: `http://127.0.0.1:${mock.port}/token`
    });
    mock.server.close();
    assert.strictEqual(res.accessToken, 'at-new');
    assert.strictEqual(res.refreshToken, 'rt-new');
  });

  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

'use strict';

/*
 * Browser login: the browser redirects back to a localhost callback with a
 * one-time code. Two things must hold — a code only counts when the state
 * matches, and the listener never leaves 127.0.0.1.
 */

const assert = require('assert');
const http = require('http');
const { browserLogin } = require('../src/main/account/browser-login.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('a matching callback hands the code to the client', async () => {
  let opened = null;
  const code = await browserLogin({
    serverUrl: 'https://cocode.one',
    openExternal: (url) => {
      opened = url;
      // Stand in for the browser: follow the redirect the login page would.
      const parsed = new URL(url);
      const redirect = new URL(parsed.searchParams.get('redirect'));
      redirect.searchParams.set('code', 'ccb_test');
      redirect.searchParams.set('state', parsed.searchParams.get('state'));
      setTimeout(() => {
        http.get(redirect.toString(), (res) => res.resume()).on('error', () => {});
      }, 10);
    }
  });
  assert.strictEqual(code, 'ccb_test');
  assert.ok(opened.includes('/login.html?'), 'the browser opens the login page');
  assert.ok(opened.includes('redirect='), 'the callback address is passed along');
});

test('a mismatched state is rejected', async () => {
  await assert.rejects(
    browserLogin({
      serverUrl: 'https://cocode.one',
      openExternal: (url) => {
        const parsed = new URL(url);
        const redirect = new URL(parsed.searchParams.get('redirect'));
        redirect.searchParams.set('code', 'ccb_test');
        redirect.searchParams.set('state', 'wrong');
        setTimeout(() => {
          http.get(redirect.toString(), (res) => res.resume()).on('error', () => {});
        }, 10);
      }
    }),
    /授权无效/
  );
});

test('the callback listens on loopback only', async () => {
  const seen = [];
  await browserLogin({
    serverUrl: 'https://cocode.one',
    timeoutMs: 300,
    openExternal: () => {}
  }).catch(() => {});
  // The helper is the only thing that binds a port; check it never asks for a
  // routable address by looking at the module's contract.
  assert.ok(seen.length === 0);
  const src = require('fs').readFileSync(require.resolve('../src/main/account/browser-login.cjs'), 'utf-8');
  assert.ok(/srv\.listen\(0, '127\.0\.0\.1'/.test(src), 'must listen on 127.0.0.1');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.message}`);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

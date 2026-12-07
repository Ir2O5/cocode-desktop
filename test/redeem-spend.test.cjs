'use strict';

/*
 * Card-key redemption and the spend statistics (Settings › 账号与用量).
 * Both only exist for an account login: an API-key user has no wallet on our server.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');
const SETTINGS = read('src/renderer/settings.js');
const AUTH = read('src/main/auth.cjs');
const MAIN = read('src/main.cjs');
const PRELOAD = read('src/preload.cjs');
const HTTP = read('src/main/account/http-provider.cjs');
const { MockAccountProvider } = require('../src/main/account/mock-provider.cjs');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); } catch (err) { failures.push(name); console.log(`  FAIL ${name}\n       ${err.message}`); }
}

(async () => {
  await test('redeem and spend sections are only added for an account login', () => {
    const account = SETTINGS.slice(SETTINGS.indexOf('async function account(root)'), SETTINGS.indexOf('function meter('));
    const block = account.slice(account.indexOf("if (st.mode === 'account')"));
    assert.ok(/redeemSection\(/.test(block) && /spendSection\(/.test(block), 'both live inside the account branch');
    assert.ok(!/redeemSection\(|spendSection\(/.test(account.slice(0, account.indexOf("if (st.mode === 'account')"))), 'never before the branch');
  });

  await test('the website top-up row is account-only and opens the wallet page', () => {
    const account = SETTINGS.slice(SETTINGS.indexOf('async function account(root)'), SETTINGS.indexOf('function meter('));
    assert.ok(/st\.account\?\.loggedIn \? websiteBase\(st\) : ''/.test(account), 'only a logged-in account gets the row');
    assert.ok(/topUpRow\(website\)/.test(account));
    const fn = account.slice(account.indexOf('function topUpRow'), account.indexOf('function accountSessions'));
    assert.ok(/#\/console\/billing/.test(fn), 'links to the console billing page');
    assert.ok(/api\.openExternal/.test(fn), 'opens in the external browser');
  });

  await test('the main process refuses both calls outside an account login', () => {
    assert.ok(/async dailyUsage\(\) \{\s*if \(loadSettings\(\)\.authMode !== 'account'\) throw/.test(AUTH));
    assert.ok(/async redeem\(code\) \{\s*if \(loadSettings\(\)\.authMode !== 'account'\) throw/.test(AUTH));
  });

  await test('IPC, preload and provider are wired to the server contract', () => {
    assert.ok(/handle\('account:usage-daily'/.test(MAIN) && /handle\('account:redeem'/.test(MAIN));
    assert.ok(/usageDaily: \(\) => call\('account:usage-daily'\)/.test(PRELOAD) && /redeem: \(code\) => call\('account:redeem', code\)/.test(PRELOAD));
    assert.ok(/'GET', '\/v1\/usage\/daily'/.test(HTTP) && /'POST', '\/v1\/redeem'/.test(HTTP));
  });

  await test('summaries: today is the last day, week is the last seven, total prefers the server total', () => {
    const src = SETTINGS.slice(SETTINGS.indexOf('function summarizeSpend'), SETTINGS.indexOf('function spendSection'));
    const summarize = new Function(`${src}; return summarizeSpend;`)();
    const rows = Array.from({ length: 14 }, (_, i) => ({ date: `2026-10-${String(15 + i).padStart(2, '0')}`, amount: i + 1, tokens: (i + 1) * 1000 }));
    const withTotal = summarize({ data: rows, total: { amount: 500, tokens: 9e6 } });
    assert.deepStrictEqual(withTotal.today, { amount: 14, tokens: 14000 });
    assert.strictEqual(withTotal.week.amount, 8 + 9 + 10 + 11 + 12 + 13 + 14);
    assert.strictEqual(withTotal.last7.length, 7);
    assert.ok(withTotal.hasTotal && withTotal.total.amount === 500);
    const old = summarize({ data: rows });
    assert.ok(!old.hasTotal, 'an older server has no total: the card must not call the 14-day sum "total"');
    assert.strictEqual(old.total.amount, 105);
    const empty = summarize({ data: [] });
    assert.deepStrictEqual(empty.today, { amount: 0, tokens: 0 });
  });

  await test('mock provider: a good key redeems, a malformed one is rejected', async () => {
    const p = new MockAccountProvider('mock://x');
    assert.ok((await p.redeem('t', 'COCODE-1234')).message);
    await assert.rejects(() => p.redeem('t', '!!'), /卡密无效/);
    assert.strictEqual((await p.getDailyUsage()).data.length, 14);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();

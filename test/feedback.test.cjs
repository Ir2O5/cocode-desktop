'use strict';

/* One-click feedback: what is collected, that it is redacted, and that it is wired. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-feedback-'));
process.env.CODEX_AGENT_HOME = home;
fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
const feedback = require('../src/main/feedback.cjs');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (err) { failures.push({ name, err }); console.log(`  FAIL ${name}`); }
}

(async () => {
  await test('secrets and the user name never leave the machine', () => {
    const userHome = os.homedir();
    const exampleKey = 'sk-proj-' + 'X'.repeat(24);
    const text = [
      'Authorization: Bearer abcdefghijklmnop1234',
      `key ${exampleKey}`,
      'ccsk_should_go? no: ccsk-0123456789abcdef',
      '{"access_token":"tok-secret-value","password": "hunter22"}',
      'url https://x.test/a?key=AIzaSECRET&x=1',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk',
      `path ${userHome}/Desktop/project`
    ].join('\n');
    const out = feedback.redact(text);
    for (const secret of ['abcdefghijklmnop1234', exampleKey.slice(0, 18), '0123456789abcdef', 'tok-secret-value', 'hunter22', 'AIzaSECRET', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIi']) {
      assert.ok(!out.includes(secret), `leaked ${secret}`);
    }
    assert.ok(!out.includes(userHome), 'home folder is shortened');
    assert.ok(out.includes('~/Desktop/project'));
    assert.ok(out.includes('x=1'), 'ordinary text stays');
  });

  await test('the report carries time, version, model, conversation and the log tail', async () => {
    const now = Date.now();
    const lines = Array.from({ length: 100 }, (_, i) =>
      `${new Date(now - (100 - i) * 1000).toISOString()} model=Deepseek status=200 dur=0.1s bytes=${i} end=done note="Bearer secrettoken123456"`);
    fs.writeFileSync(path.join(home, 'logs', 'gateway.log'), `${lines.join('\n')}\n`);
    const c = await feedback.collect({ source: 'turn-error', message: 'stream disconnected before completion', threadId: 't1', turnId: 'u1', model: 'Deepseek-v4.1-flash' }, { appVersion: '2.1.4', authMode: 'account' });
    assert.strictEqual(c.source, 'turn-error');
    assert.strictEqual(c.message, 'stream disconnected before completion');
    assert.strictEqual(c.context.app, '2.1.4');
    assert.strictEqual(c.context.threadId, 't1');
    assert.ok(c.context.time && c.context.platform);
    const gw = c.context.logs.gateway.split('\n');
    assert.strictEqual(gw.length, 40, 'only the tail');
    assert.ok(gw[gw.length - 1].includes('bytes=99'));
    assert.ok(!c.context.logs.gateway.includes('secrettoken123456'));
  });

  await test('only recent, allowlisted diagnostic fields are attached from existing sources', async () => {
    const now = Date.now();
    const recent = new Date(now - 1000).toISOString();
    const old = new Date(now - 31 * 60_000).toISOString();
    const openCode = path.join(home, 'engines', 'opencode', 'home', 'data', 'opencode', 'log');
    fs.mkdirSync(openCode, { recursive: true });
    fs.writeFileSync(path.join(openCode, 'opencode.log'), [
      `timestamp=${old} level=ERROR error="ENOENT old-record"`,
      `timestamp=${recent} level=ERROR service=acp sessionID=ses_other error="ENOENT other-session"`,
      `timestamp=${recent} level=ERROR service=acp sessionID=ses_active error="SQLITE_CONSTRAINT sensitive engine detail"`,
      `INFO ${recent} service=provider body="private text"`,
    ].join('\n'));
    const fileDate = [new Date(now - 1000).getFullYear(), new Date(now - 1000).getMonth() + 1, new Date(now - 1000).getDate()]
      .map((part) => String(part).padStart(2, '0')).join('-');
    fs.writeFileSync(path.join(home, 'logs', `events-${fileDate}.jsonl`), [
      { t: old, scope: 'turn', event: 'start', thread: 'ses_active' },
      { t: recent, scope: 'engine', event: 'initialize-failed', durationMs: 60001, reason: 'timeout', stderr: 'private log' },
      { t: recent, scope: 'turn', event: 'finish', thread: 'ses_active', status: 'failed', error: 'OpenCode service failure', prompt: 'secret prompt' },
      { t: recent, scope: 'turn', event: 'idle-timeout', thread: 'ses_other' },
      { t: recent, scope: 'unrelated', event: 'file-open', path: '/secret' },
      { t: recent, scope: 'files', event: 'reveal-missing', path: path.join(os.homedir(), 'Desktop', '答案.docx'), matches: 0 },
      { t: recent, scope: 'turn', event: 'start', thread: 'ses_active', engine: 'codex' },
    ].map(JSON.stringify).join('\n'));
    fs.writeFileSync(path.join(home, 'logs', 'gateway.log'), [
      `${old} model=stale status=502 dur=1s bytes=16 end=done`,
      `${recent} model=Claude-Sonnet-5.5 status=200 dur=0.3s bytes=2183 end=done channels=${JSON.stringify({
        incomplete: false, parseErrors: 0, blocks: [{ type: 'text', chars: 18, text: 'private model output', sha256: 'test-digest' }],
      })} note="unexpected EOF private source data"`,
    ].join('\n'));
    const c = await feedback.collect({ threadId: 'ses_active', acp: { code: -32603, service: 'session', errorName: 'private-error', data: 'private-data' } });
    const { gateway, internal, engine } = c.context.logs;
    assert.match(gateway, /status=200.*"chars":18.*reason=connection-reset/);
    assert.match(internal, /turn\/finish.*"status":"failed".*"reason":"service-failure"/);
    assert.match(internal, /engine\/initialize-failed.*"durationMs":60001.*"reason":"timeout"/);
    assert.match(engine, /ERROR OpenCode service=acp reason=storage-error/);
    assert.match(engine, /ACP session\/prompt {"code":-32603,"service":"session"}/);
    assert.match(internal, /files\/reveal-missing.*"matches":0.*"path":"~\/Desktop\/答案\.docx"/);
    assert.match(internal, /turn\/start.*"engine":"codex"/);
    assert.doesNotMatch(`${gateway}\n${internal}\n${engine}`, /stale|old-record|ses_other|idle-timeout|private|secret|digest|sensitive|missing-file/);
  });

  await test('IPC payload fields dropped by the preload are reported', async () => {
    const c = await feedback.collect({
      source: 'toast',
      message: 'An object could not be cloned.',
      ipcDrops: ['memory:status: arg0.0.onClick (function)']
    }, { appVersion: '2.3.0' });
    assert.match(c.context.details, /IPC: memory:status: arg0\.0\.onClick \(function\)/);
  });

  await test('a huge log is trimmed so the report fits what the server keeps', async () => {
    const stamp = new Date(Date.now() - 1000).toISOString();
    const block = { type: 'text', chars: Number.MAX_VALUE, mismatches: Number.MAX_VALUE, text: 'x'.repeat(500) };
    const big = Array.from({ length: 40 }, () => `${stamp} model=large status=200 dur=2s bytes=12000 end=done channels=${
      JSON.stringify({ blocks: Array(8).fill(block) })}`).join('\n');
    fs.writeFileSync(path.join(home, 'logs', 'gateway.log'), big);
    const c = await feedback.collect({ message: 'm', details: '诊'.repeat(9000) }, { appVersion: '1' });
    assert.ok(Buffer.byteLength(JSON.stringify(c.context)) <= feedback.MAX_CONTEXT);
    assert.ok(c.context.details.length <= feedback.MAX_TEXT + 1);
    assert.match(c.context.logs.gateway, /model=large/);
  });

  await test('the user must confirm; logs are on by default but opt-out also updates the preview', async () => {
    const payload = { source: 'turn-error', message: 'error', context: { logs: { gateway: 'request diagnostics', internal: 'internal diagnostics', engine: 'engine diagnostics' } } };
    const sent = [];
    const window = { I18N: { t: (s) => s }, agent: { feedback: { collect: async () => payload, send: async (p) => { sent.push(p); } } } };
    vm.runInNewContext(read('src/renderer/features/feedback.js'), { window, setTimeout: () => {} });
    for (const action of ['cancel', 'opt-out', 'default']) {
      const nodes = [];
      const h = (tag, attrs) => {
        const node = { tag, textContent: attrs?.text, addEventListener: (type, handler) => { node[type] = handler; } };
        nodes.push(node);
        return node;
      };
      const ui = window.Features.feedback({ h, toast: () => {}, dialog: async () => {
        const box = nodes.find((node) => node.tag === 'input');
        const preview = nodes.find((node) => node.tag === 'pre.feedback-preview');
        assert.strictEqual(box.checked, true);
        assert.match(preview.textContent, /internal diagnostics/);
        if (action === 'opt-out') {
          box.checked = false;
          box.change();
          assert.doesNotMatch(preview.textContent, /diagnostics/);
        }
        return action !== 'cancel';
      } });
      await ui.open({ message: 'error' });
    }
    assert.strictEqual(sent.length, 2);
    assert.ok(!Object.hasOwn(sent[0].context, 'logs'));
    assert.strictEqual(sent[1].context.logs.engine, 'engine diagnostics');
  });

  await test('the mock account server accepts it and refuses an empty one', async () => {
    const { MockAccountProvider: MockProvider } = require('../src/main/account/mock-provider.cjs');
    const p = new MockProvider('mock://');
    assert.ok((await p.sendFeedback(null, { message: 'x' })).ticket);
    await assert.rejects(p.sendFeedback(null, { message: '', note: '' }));
  });

  await test('it is wired: IPC, preload, error toasts, failed turns, the page', () => {
    assert.ok(/handle\('feedback:collect'/.test(read('src/main.cjs')) && /handle\('feedback:send'/.test(read('src/main.cjs')));
    assert.ok(/feedback: \{\s*collect: \(ctx\) => call\('feedback:collect', ctx\),\s*send: \(payload\) => call\('feedback:send', payload\)/.test(read('src/preload.cjs')));
    assert.ok(/'\/v1\/feedback'/.test(read('src/main/account/http-provider.cjs')));
    const ui = read('src/renderer/ui.js');
    assert.ok(/kind === 'error' && feedback && !action/.test(ui), 'error toasts get a report button');
    assert.ok(/window\.Feedback\.open\(\{ source: 'toast'/.test(ui));
    const thread = read('src/renderer/thread.js');
    assert.ok(/button\.turn-error-feedback/.test(thread) && /source: 'turn-error'/.test(thread));
    const html = read('src/renderer/index.html');
    assert.ok(/src="features\/feedback\.js"/.test(html));
    assert.ok(/id="btn-feedback"/.test(html) && /class="[^"]*feedback-btn/.test(html), 'the avatar bar carries a permanent feedback button');
    assert.ok(/\$\('btn-feedback'\)\.addEventListener\('click', \(\) => window\.Feedback\.open\(\{ source: 'sidebar' \}\)\)/.test(read('src/renderer/app.js')));
    const page = read('src/renderer/features/feedback.js');
    assert.ok(/confirmText: tr\('发送'\)/.test(page) && /cancelText: tr\('取消'\)/.test(page), 'the user confirms or cancels');
    assert.ok(/feedback: false/.test(page), 'a failed report does not offer to report itself');
    const en = read('src/renderer/i18n-en.js');
    for (const s of ['反馈', '发送反馈', '反馈这个问题', '查看将要发送的全部内容', '反馈已发送，编号 {0}']) assert.ok(en.includes(`"${s}"`), s);
  });

  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`${f.name}\n${f.err.stack}\n`);
  process.exit(failures.length ? 1 : 0);
})();

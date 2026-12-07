'use strict';

/*
 * `webfetch URL`: read one page as plain text from the agent's shell. On
 * Windows under 默认权限 it is the only HTTPS reader that works inside the
 * sandbox (Schannel-based curl.exe / Invoke-WebRequest fail), so it must ship
 * like `websearch`, decode Chinese pages and never wait for input.
 *
 * Run: node test/webfetch.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'tools', 'lib', 'webfetch.cjs');
const wf = require(CLI);

let passed = 0;
const failures = [];
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('ships with both wrappers on the bundled Electron', () => {
  const sh = path.join(ROOT, 'tools', 'bin', 'webfetch');
  const cmd = path.join(ROOT, 'tools', 'bin', 'webfetch.cmd');
  assert.ok(fs.statSync(sh).mode & 0o111, 'shell wrapper must be executable');
  for (const f of [sh, cmd]) {
    const text = fs.readFileSync(f, 'utf-8');
    assert.ok(/ELECTRON_RUN_AS_NODE=1/.test(text) && /CODEXAGENT_ELECTRON/.test(text) && /webfetch\.cjs/.test(text), f);
  }
});

test('page text keeps headings, lists and paragraphs and drops chrome', () => {
  const html = `<!doctype html><html><head><title>标题 &amp; 测试</title><style>body{}</style></head><body>
    <nav><a>首页</a></nav><textarea style="display:none">&lt;style&gt;#x{}&lt;/style&gt;</textarea>
    <script>var a = "<p>no</p>";</script><h2>第一节</h2><p>正文&nbsp;一&#x4E8C;&#19977;</p>
    <ul><li>甲</li><li>乙</li><li>|</li></ul><h3></h3><footer>版权</footer></body></html>`;
  const { title, text } = wf.htmlToText(html);
  assert.strictEqual(title, '标题 & 测试');
  assert.ok(text.includes('## 第一节'));
  assert.ok(text.includes('正文 一二三'), 'entities decoded');
  assert.ok(/- 甲\n- 乙/.test(text), 'list items stay together');
  for (const gone of ['首页', '#x{}', 'no', '版权', 'body{}', '- |']) assert.ok(!text.includes(gone), `${gone} removed`);
  assert.ok(!/^#+\s*$/m.test(text), 'empty headings removed');
});

test('GBK pages decode from the header or the meta tag', () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  assert.strictEqual(wf.decodeBody(gbk, wf.charsetOf('text/html; charset=GBK', gbk)), '中文');
  const page = Buffer.concat([Buffer.from('<meta charset="gb2312">'), gbk]);
  assert.strictEqual(wf.charsetOf('text/html', page), 'gb2312');
  assert.ok(wf.decodeBody(page, 'gb2312').endsWith('中文'));
});

test('arguments: bare domains get https, paging and output flags parse', () => {
  assert.deepStrictEqual(wf.parseArgs(['--start', '200', '-o', 'a.pdf', 'example.com/x']), { max: 20000, start: 200, output: 'a.pdf', url: 'https://example.com/x' });
});

test('fetch follows redirects and inflates gzip; the CLI pages and saves', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/old') { res.writeHead(302, { location: '/page' }); return res.end(); }
    if (req.url === '/file.bin') { res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end(Buffer.from('%PDF-1.4')); }
    const body = zlib.gzipSync(Buffer.from(`<html><head><title>T</title></head><body><p>${'字'.repeat(30)}</p></body></html>`));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await wf.fetchRaw(`${base}/old`);
    assert.strictEqual(res.url, `${base}/page`);
    assert.ok(res.body.toString('utf8').includes('<title>T</title>'));
    // Async: a synchronous child would block this process and its test server.
    const { execFile } = require('child_process');
    const run = (...a) => new Promise((resolve, reject) => execFile(process.execPath, [CLI, ...a], { encoding: 'utf-8' }, (err, out) => (err ? reject(err) : resolve(out))));
    const first = await run('--max', '500', '--start', '10', `${base}/old`);
    assert.ok(first.includes('# T') && first.includes('正文 30 字，本次显示 10-30'), first);
    const tmp = path.join(require('os').tmpdir(), `wf-${process.pid}.pdf`);
    assert.ok((await run('-o', tmp, `${base}/file.bin`)).includes('已保存'));
    assert.strictEqual(fs.readFileSync(tmp, 'utf8'), '%PDF-1.4');
    fs.rmSync(tmp, { force: true });
    assert.ok((await run(`${base}/file.bin`)).includes('webfetch -o'), 'binary content points at -o instead of printing bytes');
  } finally {
    server.close();
  }
});

test('every codex family and the Windows note point at webfetch, not curl', () => {
  const dir = path.join(ROOT, 'src/main/prompts/models');
  for (const f of ['deepseek', 'default', 'glm', 'qwen', 'kimi', 'gpt', 'grok', 'gemini', 'mimo', 'minimax', 'hunyuan']) {
    const text = fs.readFileSync(path.join(dir, `${f}.md`), 'utf-8');
    assert.ok(/webfetch URL/.test(text), `${f} mentions webfetch`);
    assert.ok(!/`curl` a URL|`curl -sL` a URL/.test(text), `${f} no longer sends models to curl`);
  }
  assert.ok(/`webfetch URL` to read a page/.test(fs.readFileSync(path.join(ROOT, 'src/main/prompts/windows-shell.md'), 'utf-8')));
});

(async () => {
  for (const { name, fn } of tests) {
    try { await fn(); passed++; process.stdout.write(`  ok   ${name}\n`); }
    catch (err) { failures.push({ name, err }); process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`); }
  }
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
  if (failures.length) {
    for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
    process.exit(1);
  }
})();

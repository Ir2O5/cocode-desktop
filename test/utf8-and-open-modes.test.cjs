'use strict';

/*
 * 1. Streams are decoded as one UTF-8 stream: a CJK character or emoji split
 *    across two chunks must not turn into U+FFFD (the "?" diamond seen in
 *    Claude's thinking, 2026-10-31).
 * 2. Settings › 链接/文件打开方式 decide every click in the conversation.
 * 3. The settings page groups its rows by topic.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---- UTF-8 ---------------------------------------------------------------------

test('ACP connection keeps a character split across stdout chunks', async () => {
  const { AcpConnection } = require('../src/main/claude-engine/acp-connection.cjs');
  // A child that writes one JSON line in two halves, cutting "思" (3 bytes) in the middle.
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-')), 'child.cjs');
  fs.writeFileSync(script, `
    const line = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { text: '正在思考 🐱' } }) + '\\n');
    const cut = line.indexOf(Buffer.from('思')) + 1;
    process.stdout.write(line.subarray(0, cut));
    setTimeout(() => { process.stdout.write(line.subarray(cut)); setTimeout(() => process.exit(0), 50); }, 80);
  `);
  const conn = new AcpConnection({ command: process.execPath, args: [script], cwd: os.tmpdir(), env: process.env });
  const got = await new Promise((resolve, reject) => {
    conn.on('notification', (method, params) => resolve(params.text));
    setTimeout(() => reject(new Error('no notification')), 3000);
  });
  assert.strictEqual(got, '正在思考 🐱');
});

async function through(transform, parts) {
  let out = '';
  transform.on('data', (c) => { out += c; });
  for (const p of parts) transform.write(p);
  transform.end();
  await new Promise((r) => transform.on('end', r));
  return out;
}

const splitEvent = () => {
  const ev = Buffer.from('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"中文😺"}\n\n');
  const cut = ev.indexOf(Buffer.from('文')) + 2;
  return [ev.subarray(0, cut), ev.subarray(cut)];
};

test('gateway stream transforms keep split characters whole', async () => {
  const shape = require('../src/main/account/tool-shape.cjs');
  const overflow = require('../src/main/account/overflow.cjs');
  const map = new shape.ToolMap();
  map.add('mcp__x', 'y');
  for (const tr of [shape.restoreStream(map), overflow.fixStream(() => {})]) {
    const out = await through(tr, splitEvent());
    assert.ok(out.includes('中文😺'), out);
    assert.ok(!out.includes('\uFFFD'));
  }
});

test('the screen-control relay decodes stdout as one stream', () => {
  assert.ok(/child\.stdout\.setEncoding\('utf8'\)/.test(read('src/main/mcp-image-relay.cjs')));
});

test('a keepalive is never written in the middle of an event', () => {
  const src = read('src/main/account/gateway-proxy.cjs');
  assert.ok(/if \(!atBoundary\) return;/.test(src));
});

// ---- open modes ----------------------------------------------------------------

test('message links go through the link setting, not straight to the browser', () => {
  const thread = read('src/renderer/thread.js');
  const handler = thread.slice(thread.indexOf("const a = e.target.closest('a[data-external]')"), thread.indexOf('// Workspace file links'));
  assert.ok(/window\.App\.openLink\(/.test(handler), handler);
  const app = require('./renderer-source.cjs').appSource();
  assert.ok(/openLink,\n\s*openFile,/.test(app), 'exposed on window.App');
});

test('every file click goes through the file setting', () => {
  const app = require('./renderer-source.cjs').appSource();
  const at = app.indexOf('function openFile(');
  const fn = app.slice(at, app.indexOf('return inPanel();', at));
  assert.ok(/S\.settings\.fileOpenMode/.test(fn));
  assert.ok(/mode === 'system'/.test(fn) && /mode === 'ask'/.test(fn));
  const click = app.slice(app.indexOf('// Left click previews in the side panel'), app.indexOf('function bindContextMenus'));
  assert.ok(/openFile\(p, /.test(click), 'chips and paths use the setting');
  assert.ok(!/window\.Panel\.openOutputs\(S\.views\.get\(S\.activeThreadId\), p\);\n\s*\}\);/.test(click));
  assert.ok(/window\.App\.openFile\(absPath/.test(read('src/renderer/thread.js')), 'markdown file links too');
});

test('files open in the side panel by default; full-window preview is opt-in', () => {
  const settings = read('src/main/settings.cjs');
  assert.ok(/fileOpenMode: 'panel'/.test(settings));
  assert.ok(/s\.fileOpenMode = 'panel'/.test(settings));
  assert.ok(/fileOpenModePanelDefault/.test(settings));
  const open = read('src/renderer/features/open-targets.js');
  assert.ok(/S\.settings\.fileOpenMode \|\| 'panel'/.test(open));
});

test('the sticky project header keeps an opaque hover background', () => {
  const css = read('src/renderer/style.css');
  const at = css.indexOf('.project-row:hover {');
  assert.ok(at >= 0);
  const block = css.slice(at, css.indexOf('}', at));
  assert.ok(/linear-gradient\(var\(--bg-hover\)/.test(block));
  assert.ok(/var\(--bg-sidebar\)/.test(block));
});

test('changing a conversation setting updates the live copy', () => {
  const s = read('src/renderer/settings.js');
  const general = s.slice(s.indexOf('async function general('), s.indexOf('// ---- Notifications'));
  assert.ok(/window\.App\.settingsChanged\(next\)/.test(general));
  assert.ok(/s\.fileOpenMode = 'panel'/.test(read('src/main/settings.cjs')), 'invalid values fall back to the side panel');
});

// ---- grouping ------------------------------------------------------------------

test('settings rows are grouped by topic', () => {
  const s = read('src/renderer/settings.js');
  const order = (fnStart, fnEnd, labels) => {
    const body = s.slice(s.indexOf(fnStart), s.indexOf(fnEnd));
    const at = labels.map((l) => body.indexOf(`tr('${l}')`));
    at.forEach((i, k) => assert.ok(i >= 0, `${labels[k]} missing from ${fnStart}`));
    assert.deepStrictEqual([...at].sort((a, b) => a - b), at, `${fnStart}: ${labels.join(' → ')}`);
  };
  order('async function general(', '// ---- Account & usage', ['界面', '界面语言', '节省电量', '对话', '运行中发消息', '发送快捷键', '链接打开方式', '文件打开方式', '通知']);
  // 外观: colour scheme, theme and pet together.
  order('async function appearance(', '// ---- Skills', ['外观', '深浅色']);
  order('async function pluginRows(', 'const linkTo', ['配色主题', '桌宠', '插件']);
  order('async function provider(', 'const WINDOW_PRESETS', ['模型服务', '登录方式', 'API 配置', '智能体', '子智能体', '连接与重试']);
  order('async function prompts(', '/** Disconnect handling', ['提示词', '提示词文件夹', '打开文件夹', '提示词文件']);
  assert.ok(!/Claude 专用引擎|魔改 OpenCode 内核/.test(s), 'the Claude runtime blurb is gone');
  const ctx = s.slice(s.indexOf('async function contextSection('), s.indexOf('// ---- Personalization'));
  assert.ok(!/链接打开方式|Claude 专用引擎|发送快捷键/.test(ctx), 'the context section only holds context settings');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${err.stack || err.message}`);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

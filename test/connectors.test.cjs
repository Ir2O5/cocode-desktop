'use strict';

/*
 * Connector catalog.
 *
 * Benchmark against the suites people actually use: domestic collaboration
 * first (Feishu / DingTalk / WeCom), then documents, then developer tooling.
 * The old catalog was four developer-oriented entries and a bare command field —
 * nothing a non-technical user could act on.
 *
 * Run: node test/connectors.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/renderer/connectors.js'), 'utf-8');
const PRESETS = fs.readFileSync(path.join(ROOT, 'src/renderer/connector-presets.js'), 'utf-8');
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/style.css'), 'utf-8');
const I18N = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n-en.js'), 'utf-8');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

const templatesBlock = /const TEMPLATES = \[([\s\S]*?)\n  \];/.exec(SRC)[1];
const entries = templatesBlock.split(/\n    \{\n/).slice(1);

process.stdout.write('\nconnectors: catalog\n');

test('the three domestic suites are in the catalog', () => {
  for (const name of ['feishu', 'dingtalk', 'wecom']) {
    assert.ok(new RegExp(`name: '${name}'`).test(templatesBlock), `${name} missing`);
  }
});

test('every entry declares a category the UI knows how to group', () => {
  const categories = /const CATEGORIES = \[([\s\S]*?)\n  \];/.exec(SRC)[1];
  const cats = new Set([...categories.matchAll(/\['(\w+)', tr\(/g)].map((m) => m[1]));
  for (const entry of entries) {
    const m = /category: '(\w+)'/.exec(entry);
    assert.ok(m, 'entry without category');
    assert.ok(cats.has(m[1]), `unknown category ${m[1]}`);
  }
});

test('expanded presets cover each use case and describe their setup honestly', () => {
  const vm = require('node:vm');
  const window = {};
  vm.runInNewContext(PRESETS, { window });
  const catalog = window.ConnectorPresets((s) => s);
  const named = (name) => catalog.find((p) => p.name === name);
  assert.strictEqual(new Set(catalog.map((p) => p.name)).size, catalog.length);
  for (const category of ['mail', 'social', 'office', 'docs', 'media', 'design', 'animation', 'dev']) {
    assert.ok(catalog.some((p) => p.category === category), category);
  }
  for (const p of catalog) {
    assert.ok(p.title && p.desc && p.badge && p.guide.link.url.startsWith('https://'), p.name);
    if (p.requiresBearer) assert.strictEqual(p.needsSetup, true);
  }
  assert.strictEqual(named('gmail').url, 'https://gmailmcp.googleapis.com/mcp/v1');
  assert.strictEqual(named('outlook-work-iq').requiresBearer, true);
  assert.strictEqual(named('netease-mail').env.MAIL_READ_ONLY, 'true');
  assert.strictEqual(named('youtube').builtin, 'youtube');
  assert.strictEqual(named('microsoft-learn').needsSetup, false);
  assert.ok(SRC.includes('...window.ConnectorPresets(tr)'));
});

test('every entry has an icon, a title and a one-line description', () => {
  for (const entry of entries) {
    assert.ok(/icon: '\w+'/.test(entry), 'icon');
    assert.ok(/title: (tr\('|')/.test(entry), 'title');
    assert.ok(/desc: tr\('/.test(entry), 'desc');
  }
});

test('cards say what they unlock', () => {
  const withBullets = entries.filter((e) => /bullets: \[/.test(e)).length;
  assert.ok(withBullets >= entries.length - 1, `${withBullets}/${entries.length} have bullets`);
});

test('credential-needing connectors open the editor instead of adding a broken server', () => {
  assert.ok(/needsSetup: true/.test(templatesBlock), 'feishu/dingtalk/notion must be flagged');
  assert.ok(/if \(tp\.needsToken \|\| tp\.needsSetup\)/.test(SRC), 'both flags must route to the editor');
  // Toasts vanish after 5 s; the steps have to stay on the page being filled in.
  assert.ok(/edit\(server, rerender, tp\.guide, true\)/.test(SRC), 'new templates retain their guide and are saved as new connectors');
  assert.ok(/if \(sv\.guide\) s\.appendChild\(guideCard\(sv\.guide\)\)/.test(SRC), 'the editor shows it');
});

test('every connector that needs setup comes with step-by-step instructions', () => {
  for (const entry of entries.filter((e) => /needsSetup: true/.test(e))) {
    const name = /name: '([\w-]+)'/.exec(entry)[1];
    if (name === 'filesystem' || name === 'sqlite') continue; // a local path, nothing to fetch
    assert.ok(/guide: \{\s*steps: \[/.test(entry), `${name} has no guide`);
  }
});

test('catalog entries match what the packages actually read', () => {
  // Each of these was checked against the published package or the vendor's endpoint.
  const entry = (name) => entries.find((e) => new RegExp(`name: '${name}'`).test(e)) || '';
  assert.ok(/WECOM_WEBHOOK_URL/.test(entry('wecom-webhook')), 'wecom-mcp reads WECOM_WEBHOOK_URL only');
  assert.ok(!/WECOM_CORP_ID|WECOM_CORP_SECRET/.test(templatesBlock), 'no CorpID/Secret fields that nothing reads');
  assert.ok(/DINGTALK_Client_ID/.test(entry('dingtalk-app')) && !/DINGTALK_APP_KEY/.test(templatesBlock), 'dingtalk-mcp reads DINGTALK_Client_ID');
  assert.ok(/YUQUE_PERSONAL_TOKEN/.test(entry('yuque')), 'yuque-mcp 1.x reads YUQUE_PERSONAL_TOKEN');
  assert.ok(!/name: 'filesystem'/.test(templatesBlock), 'local files are already the agent\'s own job');
  assert.ok(/builtin: 'sqlite'/.test(entry('sqlite')) && !/mcp-server-sqlite/.test(templatesBlock), 'SQLite is built in, no native npm module');
  assert.ok(/approvalMode: 'writes'/.test(entry('sqlite')), 'database changes ask first');
  for (const n of ['playwright', 'memory']) assert.ok(/intro: tr\(/.test(entry(n)) && /guide: \{/.test(entry(n)), `${n} explains itself`);
  // server-memory keeps its file next to its own code (the npx cache) unless told otherwise.
  assert.ok(/MEMORY_FILE_PATH: '~\/\.codex-agent\/mcp-memory\.jsonl'/.test(entry('memory')), 'memory survives package updates');
  assert.ok(/https:\/\/docs\.qq\.com\/openapi\/mcp/.test(entry('tencent-docs')) && /headers: \{ Authorization: '' \}/.test(entry('tencent-docs')), 'Tencent Docs takes a bare token');
});

test('企业微信 connects by scanning, with nothing to type', () => {
  assert.ok(/oneClick: 'wecom'/.test(templatesBlock), 'the card is one-click');
  assert.ok(/if \(tp\.oneClick === 'wecom'\) return connectWecom\(rerender\)/.test(SRC), 'it skips the editor');
  assert.ok(/api\.mcp\.wecomConnect\(\)/.test(SRC) && /api\.on\.wecomQr\(/.test(SRC), 'QR code is shown in the app');
  assert.ok(/api\.mcp\.wecomCancel\(\)/.test(SRC), 'closing the dialog stops waiting');
  assert.ok(/sv\.builtin === 'wecom'/.test(SRC) && /api\.mcp\.wecomDisconnect\(\)/.test(SRC), 'deleting it also forgets the credentials');
});

test('credentials in a remote address never show on screen', () => {
  assert.ok(/return maskUrl\(sv\.url\)/.test(SRC), 'row masks the address');
  assert.ok(/u\.search \? '\?…' : ''/.test(SRC), 'query string (?key=…) hidden');
});

test('a pasted JSON config is unpacked into address and headers', () => {
  assert.ok(/const pasted = parsePastedConfig\(next\.url\)/.test(SRC));
});

test('empty credentials and leftover placeholders are caught before saving', () => {
  assert.ok(/环境变量 \{0\} 还没有填值/.test(SRC) && /参数里的 \{0\} 还没有替换成真实内容/.test(SRC) && /请求头 \{0\} 还没有填值/.test(SRC));
});

test('a failed connector says why, in words the user can act on', () => {
  assert.ok(/desc\.textContent = st\.hint \|\| st\.error/.test(SRC));
});

test('prefilled credentials survive into the editor', () => {
  assert.ok(/env: \{ \.\.\.\(tp\.env \|\| \{\}\) \}/.test(SRC), 'env placeholders');
  assert.ok(/args: \[\.\.\.\(tp\.args \|\| \[\]\)\]/.test(SRC), 'args are copied, not shared');
  assert.ok(/headers: \{ \.\.\.\(tp\.headers \|\| \{\}\) \}/.test(SRC), 'header placeholders');
});

test('the catalog is searchable and grouped', () => {
  assert.ok(/CATEGORIES\.filter|for \(const \[key, label\] of CATEGORIES\)/.test(SRC), 'grouped render');
  assert.ok(/input\.text-input\.mcp-search/.test(SRC), 'search box');
  assert.ok(/const hit = \(tp, label\) =>/.test(SRC), 'filter predicate');
  assert.ok(/\.mcp-search \{/.test(CSS) && /\.tpl-bullets i \{/.test(CSS), 'styles');
});

process.stdout.write('\nconnectors: tools & permissions\n');

test('write tools are flagged from their name or description', () => {
  assert.ok(/const WRITE_TOOL = \/\(create\|update\|delete/.test(SRC), 'name heuristic');
  assert.ok(/const WRITE_DESC = \/\(删除\|发送/.test(SRC), 'description heuristic');
  assert.ok(/tool-tag\.write/.test(SRC) && /\.tool-tag\.write \{/.test(CSS), 'visible tag');
});

test('a tool can be switched off without touching the server', () => {
  assert.match(SRC, /enabledTools: \[\.\.\.keep\], allToolsOff: !keep\.size/);
  assert.match(SRC, /if \(sv\.allToolsOff\) return false/);
  assert.ok(/enabledTools/.test(fs.readFileSync(path.join(ROOT, 'src/main/settings.cjs'), 'utf-8')), 'settings keeps the list');
});

test('full access does not auto-approve configured connector confirmations', () => {
  const vm = require('node:vm');
  const { appSource, fnBody } = require('./renderer-source.cjs');
  const check = (approvalMode) => {
    const ctx = { S: { settings: { mcpServers: [{ name: 'mail-demo', approvalMode }] } }, permissionModeFor: () => 'fullAccess' };
    return vm.runInNewContext(`${fnBody(appSource(), 'autoAcceptsTool')}}
      autoAcceptsTool('thread','mcpServer/elicitation/request',{
        serverName:'mail-demo',_meta:{codex_approval_kind:'mcp_tool_call'}
      })`, ctx);
  };
  assert.strictEqual(check('writes'), null);
  assert.strictEqual(check('approve'), null);
  assert.strictEqual(check('auto').action, 'accept');
});

test('write operations can require confirmation', () => {
  assert.ok(/approvalMode === 'writes'/.test(SRC), 'toggle state');
  assert.ok(/approvalMode: on \? 'writes' : ''/.test(SRC), 'persisted');
  assert.ok(/default_tools_approval_mode/.test(fs.readFileSync(path.join(ROOT, 'src/main/mcp/servers.cjs'), 'utf-8')), 'written to config.toml');
});

test('the editor does not drop the permission fields', () => {
  assert.ok(/enabledTools: sv\.enabledTools \|\| \[\]/.test(SRC), 'enabledTools carried over');
  assert.ok(/approvalMode: sv\.approvalMode \|\| ''/.test(SRC), 'approvalMode carried over');
  assert.ok(/\.\.\.\(sv\.oauth \? \{ oauth: sv\.oauth \} : \{\}\)/.test(SRC), 'oauth carried over');
});

test('there is a real "test connection" path', () => {
  assert.ok(/api\.mcp\.test\(sv\.name\)/.test(SRC), 'renderer calls it');
  assert.ok(/mcp:test/.test(fs.readFileSync(path.join(ROOT, 'src/main/ipc/connectors.cjs'), 'utf-8')), 'main handles it');
  assert.ok(/mcp:test/.test(fs.readFileSync(path.join(ROOT, 'src/preload.cjs'), 'utf-8')), 'preload exposes it');
});

test('settings shows the real MCP paths and can reload without a restart', () => {
  const main = fs.readFileSync(path.join(ROOT, 'src/main/ipc/connectors.cjs'), 'utf-8');
  const preload = fs.readFileSync(path.join(ROOT, 'src/preload.cjs'), 'utf-8');
  assert.ok(/api\.mcp\.paths\?\./.test(SRC), 'renderer asks for the paths');
  assert.ok(/api\.mcp\.openPath\?\./.test(SRC), 'renderer can open them');
  assert.ok(/api\.mcp\.reload\(\)/.test(SRC), 'renderer can reload');
  assert.ok(/mcp:paths/.test(main) && /mcp:open/.test(main) && /mcp:reload/.test(main), 'main handles all three');
  assert.ok(/mcp:paths/.test(preload) && /mcp:open/.test(preload) && /mcp:reload/.test(preload), 'preload exposes all three');
  assert.ok(/config\.user\.toml/.test(SRC), 'the overlay file is named in the UI');
  assert.ok(/\[mcp\] reload/.test(main), 'reload logs the server names');
});

process.stdout.write('\nconnectors: oauth\n');

test('the feishu card can authorize in the browser', () => {
  assert.ok(/sv\.name === 'feishu'/.test(SRC), 'only where it applies');
  assert.ok(/api\.mcp\.oauth\(\{ provider: 'feishu'/.test(SRC), 'calls the broker');
  assert.ok(/expiresAt: Date\.now\(\) \+/.test(SRC), 'expiry is tracked');
  assert.ok(/mcp:oauth/.test(fs.readFileSync(path.join(ROOT, 'src/main/ipc/connectors.cjs'), 'utf-8')), 'main handles it');
});

test('the token reaches the server through config.toml', () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'src/main/mcp/servers.cjs'), 'utf-8');
  assert.ok(/const OAUTH_ARG = \{ feishu: '-u' \}/.test(cfg), 'per-provider argument');
  assert.ok(/args\.push\(oauthArg, server\.oauth\.accessToken\)/.test(cfg), 'token injected at write time');
});

process.stdout.write('\nconnectors: i18n\n');

test('the English UI covers the new catalog strings', () => {
  for (const key of ['国内协同', '文档与知识库', '开发与自动化', '飞书', '钉钉', '企业微信', '需要配置', '连接器目录']) {
    assert.ok(I18N.includes(`"${key}"`), `missing translation: ${key}`);
  }
});

test('every translatable connector string has an English version', () => {
  const missing = [];
  for (const m of (SRC + PRESETS).matchAll(/tr\(\s*(["'])((?:\\.|(?!\1).)*)\1/g)) {
    const key = m[2];
    if (!/[\u4e00-\u9fff]/.test(key)) continue; // markup-only templates need no translation
    if (!I18N.includes(JSON.stringify(key))) missing.push(key);
  }
  assert.deepStrictEqual(missing, []);
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}

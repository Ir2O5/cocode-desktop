'use strict';

/*
 * MCP must work end to end on every channel:
 *  - a connector with "all tools" selected must not be written as enabled_tools = []
 *    (codex reads that as "allow nothing");
 *  - Claude-engine conversations get the user's connectors, not only screen control;
 *  - third-party models get namespaced tools flattened, and their calls come back
 *    with the namespace restored so codex can route them.
 */

const assert = require('assert');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-mcp-'));

const servers = require('../src/main/mcp/servers.cjs');
const { parseMcpImport } = require('../src/main/mcp/import.cjs');
const shape = require('../src/main/account/tool-shape.cjs');
const { renderCodexConfig } = require('../src/main/codex-config.cjs');
const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
const { normalizeMcpServers } = require('../src/main/settings.cjs');
const { explainedRow } = require('../src/main/ipc/connectors.cjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const userServer = (over = {}) => ({
  name: 'probe', title: 'Probe', enabled: true, transport: 'stdio', command: '/usr/bin/python3', args: ['srv.py'],
  env: { K: 'v' }, url: '', bearerToken: '', enabledTools: [], approvalMode: '', ...over
});

// ---- config ------------------------------------------------------------------

test('"all tools" is not written as an empty allow-list', () => {
  const toml = servers.toCodexToml(userServer());
  assert.ok(!/enabled_tools/.test(toml), toml);
  assert.ok(/\[mcp_servers\."probe"\]/.test(toml));
  assert.ok(/command = "\/usr\/bin\/python3"/.test(toml));
});

test('a real selection is still written', () => {
  const toml = servers.toCodexToml(userServer({ enabledTools: ['echo'] }));
  assert.ok(/enabled_tools = \["echo"\]/.test(toml), toml);
});

test('explicit all-off cannot be confused with the legacy all-on setting', () => {
  const [off] = normalizeMcpServers([userServer({ allToolsOff: true, enabledTools: ['echo'] })]);
  const settings = { mcpServers: [off] };
  assert.equal(off.allToolsOff, true);
  assert.match(servers.toCodexToml(off), /\nenabled_tools = \[\]\n/);
  assert.deepEqual(servers.acpList(settings), []);
  assert.deepEqual(servers.sdkMap(settings), {});
});

test('remote connectors carry their bearer token as a header', () => {
  const toml = servers.toCodexToml(userServer({ transport: 'http', url: 'https://x/mcp', bearerToken: 'tok' }));
  assert.ok(/url = "https:\/\/x\/mcp"/.test(toml));
  assert.ok(/http_headers = \{ "Authorization" = "Bearer tok" \}/.test(toml));
});

test('config.toml renders user connectors and the API proxy address', () => {
  const toml = renderCodexConfig(
    { authMode: 'apiKey', api: { baseUrl: 'https://api.example.com/v1' }, model: 'deepseek-v4', retry: {}, mcpServers: [userServer()] },
    { apiGatewayUrl: 'http://127.0.0.1:5555/v1' }
  );
  assert.ok(/base_url = "http:\/\/127\.0\.0\.1:5555\/v1"/.test(toml), 'API mode goes through the local proxy');
  assert.ok(/\[mcp_servers\."probe"\]/.test(toml));
  const direct = renderCodexConfig({ authMode: 'apiKey', api: { baseUrl: 'https://api.example.com/v1' }, model: 'm', retry: {} }, {});
  assert.ok(/base_url = "https:\/\/api\.example\.com\/v1"/.test(direct), 'without a proxy the endpoint is used directly');
});

test('Claude engines get user connectors plus screen control', () => {
  const screen = { name: 'cua-driver', enabled: true, transport: 'stdio', command: '/e', args: ['relay'], env: { A: '1' } };
  const settings = { mcpServers: [userServer(), userServer({ name: 'off', enabled: false }), userServer({ name: 'web', transport: 'http', url: 'https://w', bearerToken: 't' })] };
  const acp = servers.acpList(settings, [screen]);
  assert.deepStrictEqual(acp.map((s) => s.name), ['probe', 'web', 'cua-driver'], 'disabled connectors stay out');
  assert.deepStrictEqual(acp[0].env, [{ name: 'K', value: 'v' }]);
  assert.deepStrictEqual(acp[1], { type: 'http', name: 'web', url: 'https://w', headers: [{ name: 'Authorization', value: 'Bearer t' }] });
  const sdk = servers.sdkMap(settings, [screen]);
  assert.deepStrictEqual(Object.keys(sdk), ['probe', 'web', 'cua-driver']);
  assert.deepStrictEqual(sdk.web, { type: 'http', url: 'https://w', headers: { Authorization: 'Bearer t' } });
  assert.deepStrictEqual(sdk.probe.args, ['srv.py']);
});

test('the opencode engine asks for every connector, not just the screen', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/claude-engine/index.cjs'), 'utf-8');
  assert.ok(/mcpServers\.acpList\(/.test(src));
});

test('remote connectors can send their own headers (腾讯文档 takes a bare token)', () => {
  const sv = userServer({ transport: 'http', url: 'https://docs.qq.com/openapi/mcp', headers: { Authorization: 'raw-token' } });
  assert.deepStrictEqual(servers.httpHeaders(sv), { Authorization: 'raw-token' });
  assert.ok(/http_headers = \{ "Authorization" = "raw-token" \}/.test(servers.toCodexToml(sv)));
  const both = servers.httpHeaders(userServer({ transport: 'http', bearerToken: 't', headers: { 'X-Vendor': 'v', Empty: '' } }));
  assert.deepStrictEqual(both, { Authorization: 'Bearer t', 'X-Vendor': 'v' }, 'empty values are not sent');
});

test('settings keep headers and the built-in marker, and drop bad header names', () => {
  const { normalizeMcpServers } = require('../src/main/settings.cjs');
  const list = normalizeMcpServers([{ name: 'a', transport: 'http', url: 'https://x', headers: { 'Good-Name': 'v', 'bad name': 'x', Inject: 'a\r\nX-Evil: 1' }, builtin: 'wecom' }, { name: 'b', builtin: 'evil' }]);
  assert.deepStrictEqual(list[0].headers, { 'Good-Name': 'v', Inject: 'aX-Evil: 1' }, 'no header injection through newlines');
  assert.strictEqual(list[0].builtin, 'wecom');
  assert.ok(!('builtin' in list[1]), 'unknown built-ins are dropped');
});

test('the built-in 企业微信 connector is launched from the app, whatever is stored', () => {
  const sv = { name: 'wecom', builtin: 'wecom', enabled: true, transport: 'stdio', command: '/old/version/CoCode', args: ['stale'], env: {} };
  const spec = servers.launchSpec(sv);
  assert.strictEqual(spec.command, process.execPath);
  assert.ok(spec.args[0].endsWith(path.join('mcp', 'wecom-mcp.cjs')));
  assert.strictEqual(spec.env.ELECTRON_RUN_AS_NODE, '1');
  assert.ok(spec.env.WECOM_CLI_CONFIG_DIR.startsWith(process.env.CODEX_AGENT_HOME), 'credentials stay in CoCode\'s own directory');
  assert.deepStrictEqual(Object.keys(servers.sdkMap({ mcpServers: [sv] })), ['wecom']);
});

test('Windows stdio connectors run under the GUI host so no console opens', () => {
  const win = { platform: 'win32', execPath: 'C:\\Apps\\CoCode\\CoCode.exe' };
  const spec = servers.launchSpec(userServer({ command: 'npx', args: ['-y', '@upstash/context7-mcp'] }), win);
  assert.strictEqual(spec.command, win.execPath);
  assert.ok(spec.args[0].endsWith(path.join('mcp', 'stdio-host.cjs')));
  assert.deepStrictEqual(spec.args.slice(1), ['npx', '-y', '@upstash/context7-mcp']);
  assert.strictEqual(spec.env.ELECTRON_RUN_AS_NODE, '1');
  const own = servers.launchSpec(userServer({ command: win.execPath }), win);
  assert.strictEqual(own.command, win.execPath);
  assert.deepStrictEqual(own.args, ['srv.py'], 'a server already launched through CoCode.exe is not wrapped twice');
  assert.strictEqual(servers.launchSpec(userServer({ command: 'npx' })).command, 'npx', 'other platforms keep their direct launch');
});

test('the Windows stdio host relays bytes and exits with its child', async () => {
  const { spawn } = require('child_process');
  const host = path.join(__dirname, '../src/main/mcp/stdio-host.cjs');
  const child = spawn(process.execPath, [host, process.execPath, '-e', 'process.stdin.pipe(process.stdout)'], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  timer.unref();
  child.stdin.end('{"jsonrpc":"2.0","id":1}\n');
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  assert.strictEqual(code, 0, err);
  assert.strictEqual(out, '{"jsonrpc":"2.0","id":1}\n');
});

test('the host quotes Windows cmd paths and keeps /D-free argument boundaries', () => {
  const host = require('../src/main/mcp/stdio-host.cjs');
  assert.strictEqual(host.quoteCmd('plain'), 'plain');
  assert.strictEqual(host.quoteCmd('a b'), '"a b"');
  assert.strictEqual(host.commandLine('C:\\Users\\Xuantian Lan\\npx.cmd', ['-y', 'pkg']),
    '""C:\\Users\\Xuantian Lan\\npx.cmd" -y pkg"');
});

test('a connector that dies on start is explained from its settings', () => {
  const closed = 'MCP startup failed: handshaking with MCP server failed: connection closed: initialize response';
  const none = () => false;
  assert.deepStrictEqual(servers.diagnose(userServer({ command: '/opt/node/bin/node', args: ['/tmp/mcp-probe.cjs'], env: {} }), closed, { exists: (p) => p === '/opt/node/bin/node' }), { reason: 'missing_file', value: '/tmp/mcp-probe.cjs' });
  assert.deepStrictEqual(servers.diagnose(userServer({ command: '/gone/node', args: [] }), closed, { exists: none }), { reason: 'missing_command', value: '/gone/node' });
  assert.deepStrictEqual(servers.diagnose(userServer({ command: 'npx', args: ['-y', 'x', '--app-id', '<APP_ID>'] }), closed), { reason: 'placeholder', value: '<APP_ID>' });
  assert.deepStrictEqual(servers.diagnose(userServer({ command: 'npx', args: ['-y', 'wecom-mcp'], env: { WECOM_WEBHOOK_URL: '' } }), closed), { reason: 'empty_env', value: 'WECOM_WEBHOOK_URL' });
  assert.deepStrictEqual(servers.diagnose(userServer({ command: 'npx', args: ['-y', 'x'], env: { K: 'v' } }), closed), { reason: 'exited' });
  assert.deepStrictEqual(servers.diagnose(userServer({ transport: 'http', url: 'https://x' }), 'HTTP 401 Unauthorized'), { reason: 'unauthorized' });
  assert.strictEqual(servers.diagnose(userServer(), null), null, 'healthy connectors get no hint');
});

test('企业微信 MCP: reads and writes are separate tools', () => {
  const wecomMcp = require('../src/main/mcp/wecom-mcp.cjs');
  assert.deepStrictEqual(wecomMcp.TOOLS.map((t) => t.name), ['wecom_catalog', 'wecom_schema', 'wecom_query', 'wecom_write']);
  for (const m of ['calendar.schedules.list', 'doc.search', 'smartsheet.records.query', 'disk.files.download', 'identity.whoami', 'sheet.cells.find']) assert.ok(wecomMcp.isReadMethod(m), m);
  for (const m of ['message.send', 'mail.send', 'doc.create', 'sheet.cells.set', 'todo.finish', 'calendar.schedules.cancel', 'doc.contents.overwrite']) assert.ok(!wecomMcp.isReadMethod(m), m);
});

test('企业微信 MCP: a write cannot slip through the read-only tool', async () => {
  const { callTool } = require('../src/main/mcp/wecom-mcp.cjs');
  const r = await callTool('wecom_query', { method: 'message.send', params: {} });
  assert.ok(r.isError && /wecom_write/.test(r.content[0].text));
  const bad = await callTool('wecom_query', { method: 'rm -rf /' });
  assert.ok(bad.isError, 'only dotted method names reach the CLI');
});

test('企业微信 CLI: the binary is taken out of the npm tarball', () => {
  const zlib = require('zlib');
  const { extractFromTgz } = require('../src/main/wecom.cjs');
  const header = (name, size) => {
    const b = Buffer.alloc(512);
    b.write(name, 0);
    b.write(size.toString(8).padStart(11, '0'), 124);
    b.write('0', 156);
    return b;
  };
  const pad = (buf) => Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
  const tar = Buffer.concat([
    header('package/package.json', 2), pad(Buffer.from('{}')),
    header('package/bin/wecom-cli', 5), pad(Buffer.from('ELF!!')),
    Buffer.alloc(1024)
  ]);
  assert.strictEqual(String(extractFromTgz(zlib.gzipSync(tar), 'package/bin/wecom-cli')), 'ELF!!');
  assert.strictEqual(extractFromTgz(zlib.gzipSync(tar), 'package/bin/other'), null);
});

test('the built-in SQLite connector runs on the private Node from a copy outside the app bundle', () => {
  const sv = { name: 'sqlite', builtin: 'sqlite', enabled: true, transport: 'stdio', command: 'cocode-sqlite', args: ['/data/grades.db'], env: {} };
  const spec = servers.launchSpec(sv);
  assert.ok(spec.args[0].startsWith(process.env.CODEX_AGENT_HOME) && spec.args[0].endsWith('sqlite-mcp.cjs'), 'asar cannot be read by an outside Node');
  assert.ok(fs.readFileSync(spec.args[0]).equals(fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mcp', 'sqlite-mcp.cjs'))), 'copy matches the app');
  assert.strictEqual(spec.args[1], '/data/grades.db');
  assert.ok(!spec.args.includes('mcp-server-sqlite'), 'no npm package');
  const nodeRuntime = require('../src/main/node-runtime.cjs');
  assert.strictEqual(nodeRuntime.anyNeedsPrivate([sv]), true);
  assert.deepStrictEqual(servers.diagnose({ ...sv, args: ['/nope/x.db'] }, 'connection closed', { exists: () => false }), { reason: 'missing_file', value: '/nope/x.db' });
  assert.deepStrictEqual(servers.diagnose({ ...sv, args: ['<数据库文件路径>'] }, 'closed'), { reason: 'placeholder', value: '<数据库文件路径>' });
});

test('SQLite: queries cannot write, changes go through the write tool, a wrong path creates nothing', () => {
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch (_) {
    process.stdout.write('         (skipped: this Node has no node:sqlite)\n');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-sqlite-'));
  const file = path.join(dir, '成绩.db');
  const db = new sqlite.DatabaseSync(file);
  db.exec("CREATE TABLE s(id INTEGER PRIMARY KEY, name TEXT, score REAL); INSERT INTO s(name, score) VALUES ('张三', 91.5), ('李四', 78)");
  db.close();
  const { execFileSync } = require('child_process');
  const script = path.join(__dirname, '..', 'src', 'main', 'mcp', 'sqlite-mcp.cjs');
  const call = (dbPath, name, args) => {
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }
    ].map((m) => JSON.stringify(m)).join('\n') + '\n';
    const out = execFileSync(process.execPath, [script, dbPath], { input, stdio: ['pipe', 'pipe', 'ignore'] }).toString();
    return JSON.parse(out.trim().split('\n').pop()).result;
  };
  const q = call(file, 'sqlite_query', { sql: 'SELECT name FROM s WHERE score > ?', params: [80] });
  assert.deepStrictEqual(JSON.parse(q.content[0].text).rows, [{ name: '张三' }]);
  const blocked = call(file, 'sqlite_query', { sql: 'DELETE FROM s' });
  assert.ok(blocked.isError && /sqlite_execute/.test(blocked.content[0].text));
  const changed = call(file, 'sqlite_execute', { sql: 'UPDATE s SET score = score + 1 WHERE name = ?', params: ['李四'] });
  assert.strictEqual(JSON.parse(changed.content[0].text).changes, 1);
  const missing = path.join(dir, 'typo.db');
  assert.ok(call(missing, 'sqlite_tables', {}).isError);
  assert.ok(!fs.existsSync(missing), 'no empty database is created');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- tool shape ----------------------------------------------------------------

const NS_BODY = {
  model: 'deepseek-v4',
  tools: [
    { type: 'function', name: 'exec_command', parameters: {} },
    { type: 'namespace', name: 'mcp__probe', description: 'Tools in the mcp__probe namespace.', tools: [{ type: 'function', name: 'echo', description: 'Echo', parameters: { type: 'object' } }] },
    { type: 'namespace', name: 'mcp__cua-driver', tools: [{ type: 'function', name: 'click', parameters: {} }] }
  ],
  input: [
    { type: 'message', role: 'user', content: [] },
    { type: 'function_call', name: 'echo', namespace: 'mcp__probe', arguments: '{}', call_id: 'c1' }
  ]
};

test('namespaces are flattened into plain functions, history included', () => {
  const { buffer, map } = shape.shapeRequest(Buffer.from(JSON.stringify(NS_BODY)));
  const body = JSON.parse(buffer.toString());
  assert.deepStrictEqual(body.tools.map((t) => [t.type, t.name]), [
    ['function', 'exec_command'], ['function', 'mcp__probe__echo'], ['function', 'mcp__cua-driver__click']
  ]);
  assert.strictEqual(body.tools[1].description, 'Echo');
  assert.deepStrictEqual(body.input[1].name, 'mcp__probe__echo');
  assert.ok(!('namespace' in body.input[1]));
  assert.strictEqual(map.size, 2);
});

test('bodies without namespaces are passed through byte for byte', () => {
  const raw = Buffer.from(JSON.stringify({ model: 'x', tools: [{ type: 'function', name: 'a' }] }));
  const out = shape.shapeRequest(raw);
  assert.strictEqual(out.buffer, raw);
  assert.strictEqual(out.map, null);
});

test('very long names stay within 64 characters and stay unique', () => {
  const a = shape.flatName('mcp__' + 'x'.repeat(50), 'tool_one');
  const b = shape.flatName('mcp__' + 'x'.repeat(50), 'tool_two');
  assert.ok(a.length <= 64 && b.length <= 64);
  assert.notStrictEqual(a, b);
});

test('calls come back namespaced, also when a gateway normalised the name', () => {
  const { map } = shape.shapeRequest(Buffer.from(JSON.stringify(NS_BODY)));
  const ev = 'event: response.output_item.done\ndata: ' + JSON.stringify({ type: 'response.output_item.done', item: { type: 'function_call', name: 'mcp__cua_driver__click', arguments: '{}' } });
  const fixed = shape.restoreEvent(ev, map);
  const data = JSON.parse(fixed.split('\n').find((l) => l.startsWith('data:')).slice(5));
  assert.deepStrictEqual([data.item.name, data.item.namespace], ['click', 'mcp__cua-driver']);
  assert.ok(fixed.startsWith('event: response.output_item.done\n'));
  const untouched = 'event: x\ndata: {"type":"function_call","name":"exec_command"}';
  assert.strictEqual(shape.restoreEvent(untouched, map), untouched, 'native tools are left alone');
});

test('the SSE transform survives events split across chunks', async () => {
  const { map } = shape.shapeRequest(Buffer.from(JSON.stringify(NS_BODY)));
  const tr = shape.restoreStream(map);
  const done = { type: 'response.completed', response: { output: [{ type: 'function_call', name: 'mcp__probe__echo' }] } };
  const text = `event: response.created\ndata: {"type":"response.created"}\n\nevent: response.completed\ndata: ${JSON.stringify(done)}\n\n`;
  let out = '';
  tr.on('data', (c) => { out += c; });
  for (let i = 0; i < text.length; i += 7) tr.write(text.slice(i, i + 7));
  tr.end();
  await new Promise((r) => tr.on('end', r));
  assert.ok(out.includes('"namespace":"mcp__probe"'), out);
  assert.ok(out.includes('"name":"echo"'));
  assert.ok(out.startsWith('event: response.created\ndata: {"type":"response.created"}\n\n'));
});

// ---- proxy end to end --------------------------------------------------------------

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

async function roundTrip(model, proxyOpts = {}) {
  let seen = null;
  let seenHeaders = null;
  const upstream = http.createServer((req, res) => {
    // The proxy pre-warms the connection with a HEAD to the origin.
    if (req.method !== 'POST') return res.end();
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen = JSON.parse(body);
      seenHeaders = req.headers;
      const flat = (seen.tools.find((t) => /echo$/.test(t.name)) || {}).name;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const item = { type: 'function_call', call_id: 'c', name: flat || 'echo', arguments: '{"text":"hi"}' };
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item })}\n\n`);
      res.end('event: response.completed\ndata: {"type":"response.completed","response":{"output":[]}}\n\n');
    });
  });
  const up = await listen(upstream);
  const proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${up}/v1`, getAccessToken: async () => 'upstream-key', ...proxyOpts });
  await proxy.start();
  const res = await fetch(`${proxy.baseUrl}/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proxy.localKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...NS_BODY, model, stream: true })
  });
  const text = await res.text();
  proxy.stop();
  upstream.close();
  return { seen, seenHeaders, text };
}

test('proxy: a third-party model sees flat tools and codex gets namespaced calls', async () => {
  const { seen, seenHeaders, text } = await roundTrip('deepseek-v4', { deltaUpload: false });
  assert.ok(!seen.tools.some((t) => t.type === 'namespace'), 'no namespace reaches the upstream');
  assert.ok(seen.tools.some((t) => t.name === 'mcp__probe__echo'));
  assert.strictEqual(seenHeaders.authorization, 'Bearer upstream-key', 'local key is swapped for the real one');
  assert.ok(!seenHeaders['x-cocode-delta'], 'API-key proxies never use incremental upload');
  assert.ok(/"name":"echo","namespace":"mcp__probe"|"namespace":"mcp__probe"/.test(text), text);
});

test('proxy: OpenAI models keep the native namespace shape', async () => {
  const { seen, text } = await roundTrip('gpt-5.6-sol');
  assert.ok(seen.tools.some((t) => t.type === 'namespace' && t.name === 'mcp__probe'));
  assert.ok(text.includes('"name":"echo"') && !text.includes('"namespace"'), 'response passed through untouched');
});

// ---- cross-agent parity: import, OAuth state, transport, advanced limits ----

test('import: one config can carry stdio, HTTP and SSE servers', () => {
  const parsed = parseMcpImport(JSON.stringify({
    mcpServers: {
      fs: { command: 'npx', args: ['-y', 'server-fs'], env: { TOKEN: '${TOKEN}' } },
      docs: { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer t' } },
      old: { type: 'sse', url: 'https://old.example/sse', disabled: true }
    }
  }));
  assert.deepStrictEqual(parsed.servers.map((s) => s.name), ['fs', 'docs', 'old']);
  assert.strictEqual(parsed.servers[0].transport, 'stdio');
  assert.strictEqual(parsed.servers[0].env.TOKEN, '${TOKEN}', 'placeholders are kept for the editor to fill');
  assert.strictEqual(parsed.servers[1].transport, 'http');
  assert.deepStrictEqual(parsed.servers[1].headers, { Authorization: 'Bearer t' });
  assert.strictEqual(parsed.servers[2].transport, 'sse');
  assert.strictEqual(parsed.servers[2].enabled, false);
});

test('import: VS Code "servers", a bare map and a single server are accepted', () => {
  const vscode = parseMcpImport(JSON.stringify({ servers: { web: { type: 'stdio', command: 'node', args: ['server.js'] } } }));
  assert.deepStrictEqual(vscode.servers.map((s) => s.name), ['web']);
  const bare = parseMcpImport(JSON.stringify({ alpha: { command: 'node' }, beta: { url: 'https://b/mcp' } }));
  assert.deepStrictEqual(bare.servers.map((s) => s.name), ['alpha', 'beta']);
  const one = parseMcpImport(JSON.stringify({ url: 'https://one/mcp' }));
  assert.strictEqual(one.servers[0].name, 'imported');
  assert.strictEqual(one.servers[0].transport, 'http');
});

test('import: array exports work and bad input is reported, never dropped silently', () => {
  const arr = parseMcpImport(JSON.stringify({ mcpServers: [{ name: 'a', command: 'node' }, { name: 'b', url: 'https://b' }] }));
  assert.deepStrictEqual(arr.servers.map((s) => s.name), ['a', 'b']);
  const bad = parseMcpImport('{not json');
  assert.strictEqual(bad.servers.length, 0);
  assert.ok(bad.errors.length);
  const empty = parseMcpImport(JSON.stringify({ mcpServers: { broken: { port: 3000 } } }));
  assert.deepStrictEqual(empty.servers, []);
  assert.deepStrictEqual(empty.errors, ['broken']);
});

test('codex config: per-connector timeouts and parallel calls are written', () => {
  const toml = servers.toCodexToml(userServer({ startupTimeoutSec: 90, toolTimeoutSec: 120, supportsParallelToolCalls: true }));
  assert.ok(/startup_timeout_sec = 90/.test(toml), toml);
  assert.ok(/tool_timeout_sec = 120/.test(toml), toml);
  assert.ok(/supports_parallel_tool_calls = true/.test(toml), toml);
});

test('ACP/SDK: SSE keeps its own transport instead of becoming stdio', () => {
  const sse = userServer({ transport: 'sse', url: 'https://x/sse', headers: { Authorization: 't' } });
  assert.deepStrictEqual(servers.toAcp(sse), { type: 'sse', name: 'probe', url: 'https://x/sse', headers: [{ name: 'Authorization', value: 't' }] });
  assert.deepStrictEqual(servers.toSdk(sse), { type: 'sse', url: 'https://x/sse', headers: { Authorization: 't' } });
});

test('settings: SSE, OAuth scopes and timeouts survive normalisation', () => {
  const [s] = normalizeMcpServers([{
    name: 'old', transport: 'sse', url: 'https://x/sse',
    scopes: ['read', ' write ', ''], startupTimeoutSec: 90, toolTimeoutSec: 120, supportsParallelToolCalls: true
  }]);
  assert.strictEqual(s.transport, 'sse');
  assert.deepStrictEqual(s.scopes, ['read', 'write']);
  assert.strictEqual(s.startupTimeoutSec, 90);
  assert.strictEqual(s.toolTimeoutSec, 120);
  assert.strictEqual(s.supportsParallelToolCalls, true);
});

test('status: auth state, server info, resources and templates reach the renderer', () => {
  const row = servers.statusRow({
    name: 'probe',
    runtimeStatus: 'connected',
    authStatus: 'oauth',
    serverInfo: { name: 'probe', title: 'Probe', version: '1.2.3' },
    serverCapabilities: { resources: { subscribe: false } },
    tools: { echo: { name: 'echo', description: 'Echo text' } },
    resources: [{ uri: 'probe://hello', name: 'Hello', mimeType: 'text/plain' }],
    resourceTemplates: [{ uriTemplate: 'probe://{id}', name: 'Item' }],
    toolsError: null
  });
  assert.strictEqual(row.auth, 'oauth');
  assert.deepStrictEqual(row.server, { name: 'probe', title: 'Probe', version: '1.2.3', description: null });
  assert.strictEqual(row.resources[0].uri, 'probe://hello');
  assert.strictEqual(row.resourceTemplates[0].uriTemplate, 'probe://{id}');
  assert.ok(row.capabilities.resources);
});

test('status: not-logged-in is actionable, and a stored login is not a failure', () => {
  const login = explainedRow({ name: 'web', runtimeStatus: 'authenticationRequired', authStatus: 'notLoggedIn', tools: {}, toolsError: null }, [{ name: 'web', transport: 'http', url: 'https://x' }]);
  assert.strictEqual(login.needsLogin, true);
  assert.ok(login.hint);
  const reauth = explainedRow({ name: 'web', runtimeStatus: 'failed', authStatus: 'oauth', failureReason: 'reauthenticationRequired', tools: {}, toolsError: null }, []);
  assert.strictEqual(reauth.needsLogin, true);
  const ok = explainedRow({ name: 'web', runtimeStatus: 'connected', authStatus: 'oauth', tools: { echo: { name: 'echo' } }, toolsError: null }, []);
  assert.ok(!ok.needsLogin);
  assert.strictEqual(ok.auth, 'oauth');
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
  fs.rmSync(process.env.CODEX_AGENT_HOME, { recursive: true, force: true });
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

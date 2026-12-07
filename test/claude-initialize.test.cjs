'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-acp-init-'));
process.env.CODEX_AGENT_HOME = profile;
const { ClaudeEngine } = require('../src/main/claude-engine/index.cjs');
const { AcpConnection } = require('../src/main/claude-engine/acp-connection.cjs');

(async () => {
  const cwd = process.cwd();
  process.chdir(profile);
  // _connection launches `<binary> acp --port ...`. Node runs this local ACP
  // fixture on Windows too; the first child deliberately never acknowledges.
  fs.writeFileSync('acp', `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (process.env.FIXTURE_NO_ACK) return;
      const result = method === 'initialize' ? { agentCapabilities: { mcpCapabilities: { http: true } } } : {};
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    });
  `);
  let stall = true;
  let waitForBoth;
  const both = new Promise(r => { waitForBoth = r; });
  let preparing = 0;
  const engine = new ClaudeEngine({
    app: { isPackaged: false }, resolveBinary: () => process.execPath,
    extraWritable: () => [], settings: () => ({ model: 'Claude-test', multiAgent: false }),
    endpoint: () => ({ baseURL: 'http://127.0.0.1:1', apiKey: 'fixture' }),
    baseEnv: async () => {
      if (++preparing === 2) waitForBoth();
      await both;
      return { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...(stall ? { FIXTURE_NO_ACK: '1' } : {}) };
    }
  });
  const calls = [];
  const children = new Map();
  const request = AcpConnection.prototype.request;
  AcpConnection.prototype.request = function (method, params, timeout) {
    calls.push(method);
    if (method === 'initialize') children.set(this, once(this, 'exit'));
    return request.call(this, method, params, method === 'initialize' && stall ? 200 : timeout);
  };
  try {
    const start = () => engine.request('thread/start', { model: 'Claude-test', cwd: profile, sandbox: 'danger-full-access' });
    const failed = await Promise.allSettled([start(), start()]);
    assert.deepEqual(calls, ['initialize'], 'concurrent callers must wait on one handshake; no session request can escape');
    for (const result of failed) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.cause.code, 'ETIMEDOUT');
    }
    assert.equal(engine.conns.size, 0, 'a timed-out child cannot be reused before its exit event');
    stall = false;
    const entry = await engine._connection('fullAccess', '', 'Claude-test');
    await children.values().next().value;
    assert.equal(await engine._connection('fullAccess', '', 'Claude-test'), entry);
    assert.ok(entry.mcpHttp && entry.conn.alive);
    assert.deepEqual(calls, ['initialize', 'initialize'], 'retry boots exactly one fresh child, with no prompt replay');
    console.log('PASS concurrent cold starts, timeout cleanup, fresh retry and ready-connection reuse');
  } finally {
    AcpConnection.prototype.request = request;
    engine.stop();
    for (const child of children.keys()) if (child.alive) child.kill();
    await Promise.all(children.values());
    process.chdir(cwd);
    fs.rmSync(profile, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });

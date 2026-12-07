'use strict';

/*
 * End to end with the bundled Codex and a mock upstream:
 *  - a saved custom sub-agent is advertised to the model as a spawn_agent role,
 *  - a child spawned with that role gets the role's instructions and the
 *    identity contract (a role replaces the global child instructions),
 *  - no child — role or default — is offered spawn_agent (the proxy's depth guard).
 * Measured while writing this: Codex does not pick up roles from a config.toml
 * rewritten under a running app-server, which is why the app restarts it.
 */

const assert = require('node:assert/strict');
const { on, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

async function run({ binary, home }) {
  const { ensureAppDirs, CODEX_HOME } = require('../src/main/paths.cjs');
  const { writeCatalog } = require('../src/main/model-catalog.cjs');
  const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
  const { CodexAppServer } = require('../src/main/codex-client.cjs');
  const { writeCodexConfig, ENV_ACCOUNT_KEY } = require('../src/main/codex-config.cjs');
  const { loadSettings } = require('../src/main/settings.cjs');
  const { CONTRACT_MARK } = require('../src/main/subagent-contract.cjs');
  const custom = require('../src/main/custom-agents.cjs');

  const parent = 'Deepseek-v4.1-flash';
  const ROLE_TEXT = 'ROLE-TEXT-7f3a: read the files and report risks.';
  const spawnTool = (tools) => (tools || []).find((t) => /spawn_agent$/.test(t.name || ''));
  const seen = { schema: null, children: [], spawnResults: [] };
  let started = false;
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    const body = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(data) : data);
    const text = JSON.stringify(body);
    const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    const response = { id: 'resp', model: body.model, status: 'completed', output: [] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send('response.created', { response: { ...response, status: 'in_progress' } });
    if (text.includes(CONTRACT_MARK)) {
      seen.children.push({
        role: text.includes('ROLE-TEXT-7f3a'),
        contracts: text.split(CONTRACT_MARK).length - 1,
        tools: (body.tools || []).map((t) => t.name).filter(Boolean)
      });
    } else if (!started) {
      started = true;
      const tool = spawnTool(body.tools);
      seen.schema = tool ? tool.parameters?.properties?.agent_type?.description || '' : null;
      const calls = [
        { task_name: 'role_child', message: 'with role', agent_type: 'reviewer', fork_turns: 'none' },
        { task_name: 'plain_child', message: 'no role', fork_turns: 'none' }
      ];
      calls.forEach((args, i) => {
        const json = JSON.stringify(args);
        const call = { type: 'function_call', id: `fc_${i}`, name: tool.name, call_id: `call_spawn_${i}`, arguments: json };
        send('response.output_item.added', { output_index: i, item: { ...call, arguments: '' } });
        send('response.function_call_arguments.delta', { output_index: i, item_id: call.id, delta: json });
        send('response.function_call_arguments.done', { output_index: i, item_id: call.id, arguments: json });
        send('response.output_item.done', { output_index: i, item: call });
        response.output.push(call);
      });
    } else {
      for (const item of body.input || []) {
        if (item.type === 'function_call_output' && String(item.call_id).startsWith('call_spawn_')) seen.spawnResults.push(String(item.output));
      }
    }
    send('response.completed', { response });
    res.end();
  });

  let proxy;
  let client;
  try {
    ensureAppDirs();
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    proxy = new GatewayProxy({ getUpstream: () => `http://127.0.0.1:${upstream.address().port}/v1`, getAccessToken: async () => 'test-token', deltaUpload: false });
    await proxy.start();
    const settings = { ...loadSettings(), authMode: 'account', model: parent, multiAgent: true, contextWindow: 100000 };
    const catalogPath = writeCatalog(binary, [parent], settings);
    assert.ok(catalogPath);
    const runtime = { accountGatewayUrl: proxy.baseUrl, catalogPath };

    // The user saves an agent; the app rewrites config.toml and restarts Codex
    // (Engine.writeConfig + restart). Codex reads its roles only at start, so the
    // roster has to be on disk before the process comes up.
    custom.saveAgent({ name: 'reviewer', description: 'Careful reviewer for correctness risks.', prompt: ROLE_TEXT, access: 'readonly', model: '' });
    writeCodexConfig(settings, runtime);
    client = new CodexAppServer({
      binary, cwd: home, clientInfo: { name: 'custom-agent-wire', version: '1' },
      env: { ...process.env, HOME: home, CODEX_HOME, [ENV_ACCOUNT_KEY]: proxy.localKey }
    });
    await client.start();
    const { thread } = await client.request('thread/start', { cwd: home, model: parent, sandbox: 'read-only', approvalPolicy: 'never' }, 10000);
    const completed = (async () => {
      for await (const [method, params] of on(client, 'notification', { signal: AbortSignal.timeout(15000) })) {
        if (method === 'turn/completed' && params.threadId === thread.id) return params.turn;
      }
    })();
    const [, turn] = await Promise.all([
      client.request('turn/start', { threadId: thread.id, model: parent, input: [{ type: 'text', text: 'Delegate two tasks.' }] }, 10000),
      completed
    ]);
    assert.equal(turn.status, 'completed', turn.error?.message);
    for (let i = 0; i < 40 && seen.children.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 100));

    assert.ok(seen.schema, 'the parent was offered spawn_agent');
    assert.match(seen.schema, /reviewer: \{\s*Careful reviewer for correctness risks\./, 'the custom role is listed for the model');
    assert.doesNotMatch(JSON.stringify(seen.spawnResults), /unknown|not found|invalid/i, JSON.stringify(seen.spawnResults));
    assert.equal(seen.children.length, 2, 'both children ran');
    const roleChild = seen.children.find((c) => c.role);
    const plainChild = seen.children.find((c) => !c.role);
    assert.ok(roleChild && plainChild, 'exactly one child carries the role text');
    assert.ok(roleChild.contracts >= 1 && plainChild.contracts >= 1, 'every child carries the identity contract, role or not');
    for (const child of [roleChild, plainChild]) {
      assert.ok(!child.tools.some((name) => /spawn_agent$/.test(name)), `a child must not be offered spawn_agent: ${child.tools.join(',')}`);
      assert.ok(child.tools.some((name) => /wait_agent$/.test(name)), 'the rest of the collaboration tools stay');
    }
    console.log('ok: custom role advertised to the model, applied to its child with the contract, and no child can spawn');
  } finally {
    if (client?.alive) {
      const exited = once(client, 'exit');
      client.stop();
      await exited;
    }
    proxy?.stop();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
}

async function main() {
  const platform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
  const dir = path.join(__dirname, '..', 'bin', `${platform}-${process.arch}`);
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const binary = [path.join(dir, 'bin', exe), path.join(dir, exe)].find((file) => fs.existsSync(file));
  if (!binary) {
    console.log('skip: custom sub-agent wire test requires the bundled Codex binary');
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-custom-wire-'));
  process.env.CODEX_AGENT_HOME = home;
  try {
    await run({ binary, home });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

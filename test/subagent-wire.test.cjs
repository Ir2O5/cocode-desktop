'use strict';

const assert = require('node:assert/strict');
const { on, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

async function run({ binary, home, parent, child, childOverride = child, native = false, nativeParent = false, blockedChild = false }) {
  const { ensureAppDirs, CODEX_HOME } = require('../src/main/paths.cjs');
  const { writeCatalog } = require('../src/main/model-catalog.cjs');
  const { GatewayProxy } = require('../src/main/account/gateway-proxy.cjs');
  const { CodexAppServer } = require('../src/main/codex-client.cjs');
  const fanout = Number(process.env.COCODE_TEST_SPAWN_FANOUT) || 1;
  const limited = process.env.COCODE_TEST_SPAWN_LIMIT === '1';
  const concurrency = 3;
  const expectedChildren = limited ? Math.min(fanout, concurrency - 1) : fanout;
  const requests = [];
  const toolResults = [];
  let parentStarted = false;
  let releaseChildren = false;
  const pendingChildren = [];
  const childIdentity = [];
  const childTasks = [];
  const task = (i) => `任务 ${i}: return OK.\n请保留换行。`;
  let advertisedName;
  let portable = false;
  let nativeMail = false;
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    const body = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(data) : data);
    requests.push(body.model);
    if (body.model === child) {
      childIdentity.push(JSON.stringify(body).includes('Delegated sub-agent identity and authority'));
      const handoff = body.input?.find((item) => item.type === 'agent_message' && item.author === '/root');
      const parts = handoff?.content || [];
      const texts = parts.filter((part) => part.type === 'input_text').map((part) => part.text);
      // Plaintext that Codex mislabels as encrypted_content is normalized to
      // input_text before it reaches the upstream; accept either wire form.
      childTasks.push(native
        ? (parts.find((part) => part.type === 'encrypted_content')?.encrypted_content || texts[texts.length - 1])
        : texts.join(''));
      upstream.emit('child-request');
    }
    for (const item of body.input || []) {
      if (item.type === 'function_call_output' && item.call_id.startsWith('call_spawn_test_')) toolResults.push(item.output);
    }
    const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    const response = { id: `resp_${requests.length}`, model: body.model, status: 'completed', output: [] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send('response.created', { response: { ...response, status: 'in_progress' } });
    if (body.model === parent && !parentStarted) {
      parentStarted = true;
      const mail = nativeParent ? body.tools.find((t) => t.name === 'collaboration')?.tools : body.tools;
      const prefix = nativeParent ? '' : 'collaboration__';
      const field = (name) => mail?.find((t) => t.name === prefix + name)?.parameters?.properties?.message;
      portable = ['spawn_agent', 'followup_task', 'send_message'].every((name) => field(name)?.type === 'string' && !field(name).encrypted);
      nativeMail = ['spawn_agent', 'followup_task', 'send_message'].every((name) => field(name)?.type === 'string' && field(name).encrypted === true);
      advertisedName = mail?.find((tool) => tool.name === prefix + 'spawn_agent')?.name;
      for (let i = 0; i < fanout; i++) {
        const args = JSON.stringify({ task_name: `wire_child_${i}`, message: field('spawn_agent')?.encrypted ? 'gAAAAA' + 'A'.repeat(160) : task(i), model: childOverride, fork_turns: 'none' });
        const call = { type: 'function_call', id: `fc_spawn_${i}`, name: advertisedName, ...(nativeParent && { namespace: 'collaboration' }), call_id: `call_spawn_test_${i}`, arguments: args };
        send('response.output_item.added', { output_index: i, item: { ...call, arguments: '' } });
        send('response.function_call_arguments.delta', { output_index: i, item_id: call.id, delta: args });
        send('response.function_call_arguments.done', { output_index: i, item_id: call.id, arguments: args });
        send('response.output_item.done', { output_index: i, item: call });
        response.output.push(call);
      }
    } else if (body.model === parent) {
      releaseChildren = true;
      for (const finish of pendingChildren.splice(0)) finish();
    }
    const finish = () => {
      send('response.completed', { response });
      res.end();
    };
    // Keep children active until all spawn results reach the parent; otherwise
    // a completed child could free a slot and hide a broken concurrency cap.
    if (body.model === child && !releaseChildren && fanout > 1) {
      pendingChildren.push(finish);
      return;
    }
    finish();
  });
  let proxy;
  let client;
  try {
    ensureAppDirs();
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    proxy = new GatewayProxy({
      getUpstream: () => `http://127.0.0.1:${upstream.address().port}/v1`,
      getAccessToken: async () => 'test-token',
      deltaUpload: false
    });
    await proxy.start();
    const catalog = writeCatalog(binary, [parent, child], { model: parent, contextWindow: 100000, multiAgent: true });
    assert.ok(catalog);
    const budget = require('../src/main/subagent-limits.cjs').codexThreadLimit({
      subagentLimitEnabled: limited, subagentConcurrency: concurrency
    });
    fs.writeFileSync(path.join(CODEX_HOME, 'config.toml'), [
      `model = ${JSON.stringify(parent)}`,
      'model_provider = "local"',
      `model_catalog_json = ${JSON.stringify(catalog)}`,
      '[features]',
      'plugins = false',
      '[features.multi_agent_v2]',
      'expose_spawn_agent_model_overrides = true',
      `subagent_developer_instructions = ${JSON.stringify(require('../src/main/subagent-contract.cjs').CHILD_INSTRUCTIONS)}`,
      '[agents]',
      `max_concurrent_threads_per_session = ${budget}`,
      '[model_providers.local]',
      'name = "Local test"',
      `base_url = ${JSON.stringify(proxy.baseUrl)}`,
      'env_key = "SPAWN_TEST_KEY"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0'
    ].join('\n'));
    client = new CodexAppServer({
      binary, cwd: home, clientInfo: { name: 'spawn-wire-test', version: '1' },
      env: { ...process.env, HOME: home, CODEX_HOME, SPAWN_TEST_KEY: proxy.localKey }
    });
    await client.start();
    const { thread } = await client.request('thread/start', {
      cwd: home, model: parent, sandbox: 'read-only', approvalPolicy: 'never'
    }, 10000);
    const completed = (async () => {
      for await (const [method, params] of on(client, 'notification', { signal: AbortSignal.timeout(10000) })) {
        if (method === 'turn/completed' && params.threadId === thread.id) return params.turn;
      }
    })();
    const [, turn] = await Promise.all([
      client.request('turn/start', { threadId: thread.id, model: parent, input: [{ type: 'text', text: 'Spawn the test child.' }] }, 10000),
      completed
    ]);
    assert.equal(turn.status, 'completed', turn.error?.message);
    assert.equal(advertisedName, nativeParent ? 'spawn_agent' : 'collaboration__spawn_agent');
    assert.equal(nativeMail, nativeParent, 'an OpenAI parent must keep the reserved encrypted schema');
    assert.equal(portable, !nativeParent, 'third-party sends keep the portable plaintext schema');
    if (blockedChild) {
      // OpenAI encrypts the brief because its reserved schema marks `message`
      // encrypted. A third-party child cannot read that ciphertext, so the proxy
      // refuses the handoff (openai/codex#34833); the child must never start.
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(requests.filter((m) => m === child).length, 0, 'ciphertext brief must not reach a third-party child');
      console.log(`ok: ${parent} keeps the reserved collaboration schema; ciphertext brief blocked for ${child}`);
      return;
    }
    assert.match(JSON.stringify(toolResults), /wire_child/);
    assert.doesNotMatch(JSON.stringify(toolResults), /unknown model/i);
    while (requests.filter((m) => m === child).length < expectedChildren) {
      await once(upstream, 'child-request', { signal: AbortSignal.timeout(5000) });
    }
    assert.equal(requests.filter((m) => m === child).length, expectedChildren);
    assert.equal(childIdentity.length, expectedChildren);
    assert.ok(childIdentity.every(Boolean), 'each child must receive its identity and permission contract');
    assert.equal(childTasks.length, expectedChildren);
    assert.equal(new Set(childTasks).size, expectedChildren, 'children must receive their own tasks');
    const sentTasks = Array.from({ length: fanout }, (_, i) => task(i));
    assert.ok(childTasks.every((text) => sentTasks.some((brief) => native ? text === brief : text.endsWith(brief))),
      `each ${child} child must receive the full task in its provider's wire format`);
    if (limited && fanout > expectedChildren) assert.match(JSON.stringify(toolResults), /limit/i);
    else assert.doesNotMatch(JSON.stringify(toolResults), /limit reached/i);
    console.log(`ok: bundled Codex started ${expectedChildren}/${fanout} children (${limited ? `limit ${concurrency} including root` : 'unlimited'}) with full tasks on ${child}`);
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
    console.log('skip: spawn wire test requires the bundled Codex binary');
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-spawn-wire-'));
  process.env.CODEX_AGENT_HOME = home;
  try {
    const deepseek = 'Deepseek-v4.1-flash';
    await run({ binary, home, parent: deepseek, child: 'GPT-6.2-Sol', childOverride: 'GPT6.2sol', native: true });
    if (!process.env.COCODE_TEST_SPAWN_FANOUT) {
      await run({ binary, home, parent: 'kimi-k2.7-code', child: deepseek });
      await run({ binary, home, parent: 'GPT-6.2-Sol', child: deepseek, nativeParent: true, blockedChild: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

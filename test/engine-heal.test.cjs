'use strict';

/*
 * config.toml holds the loopback gateway's random port. If something else rewrites
 * the file, codex keeps dialling a dead port ("Reconnecting... waiting for network")
 * and no request ever reaches the server. Engine.heal() must notice and repair it.
 *
 * Run: ELECTRON_RUN_AS_NODE=1 <electron> test/engine-heal.test.cjs
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-engine-heal-'));
const { CODEX_HOME } = require('../src/main/paths.cjs');
const settingsMod = require('../src/main/settings.cjs');
const settings = { ...settingsMod.loadSettings(), authMode: 'account' };
settingsMod.loadSettings = () => settings; // engine.cjs destructures it at require time
const { Engine } = require('../src/main/engine.cjs');

fs.mkdirSync(CODEX_HOME, { recursive: true });
const cfg = path.join(CODEX_HOME, 'config.toml');

let port = 61423;
const engine = new Engine({ app: {}, accountManager: {}, gatewayProxy: { get baseUrl() { return `http://127.0.0.1:${port}/v1`; } }, nativeTools: null });
let writes = 0;
engine.writeConfig = () => { writes += 1; fs.writeFileSync(cfg, `base_url = "http://127.0.0.1:${port}/v1"\n`); };

(async () => {
  fs.writeFileSync(cfg, 'base_url = "http://127.0.0.1:49445/v1"\n');
  assert.strictEqual(await engine.heal(), true, 'a stale port is repaired');
  assert.strictEqual(writes, 1);
  assert.ok(fs.readFileSync(cfg, 'utf-8').includes(':61423/'));

  assert.strictEqual(await engine.heal(), false, 'a correct file is left alone');
  assert.strictEqual(writes, 1);

  const other = require('net').createServer().listen(0, '127.0.0.1');
  await new Promise((r) => other.once('listening', r));
  fs.writeFileSync(cfg, `base_url = "http://127.0.0.1:${other.address().port}/v1"\n`);
  assert.strictEqual(await engine.heal(), false, 'an address another live instance answers on is not stolen');
  other.close();

  fs.unlinkSync(cfg);
  assert.strictEqual(await engine.heal(), false, 'a missing file is not this check\'s business');

  settings.authMode = 'apiKey';
  fs.writeFileSync(cfg, 'base_url = "http://x"\n');
  assert.strictEqual(await engine.heal(), false, 'only account mode uses the loopback gateway');

  console.log('engine-heal: ok');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });

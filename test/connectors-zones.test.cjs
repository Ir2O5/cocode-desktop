'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { normalizeMcpServers } = require('../src/main/settings.cjs');
const { httpHeaders, toCodexToml, toAcp, toSdk } = require('../src/main/mcp/servers.cjs');
const src = fs.readFileSync(path.join(__dirname, '../src/renderer/connectors.js'), 'utf8');
const definitions = src.slice(src.indexOf('  const ZONES = ['), src.indexOf('  const TEMPLATES = ['));
const context = vm.createContext({ tr: (s) => s });
vm.runInContext(`${definitions}\nthis.zoneOf = connectorZone;`, context);

assert.strictEqual(context.zoneOf({ name: 'wecom' }), 'domestic');
assert.strictEqual(context.zoneOf({ name: 'feishu' }), 'domestic');
assert.strictEqual(context.zoneOf({ name: 'tencent-docs' }), 'domestic');
assert.strictEqual(context.zoneOf({ name: 'slack' }), 'international');
assert.strictEqual(context.zoneOf({ name: 'notion' }), 'international');
assert.strictEqual(context.zoneOf({ name: 'sqlite' }), 'general');
assert.strictEqual(context.zoneOf({ name: 'custom' }), 'general');
assert.strictEqual(context.zoneOf({ name: 'wecom', zone: 'international' }), 'international');

const [legacy, custom, invalid] = normalizeMcpServers([
  { name: 'wecom', command: 'wecom', env: { TOKEN: 'original' } },
  { name: 'custom', zone: 'international', transport: 'http', url: 'https://example.invalid/mcp', bearerToken: 'original' },
  { name: 'invalid', zone: 'invalid' }
]);
assert.strictEqual(legacy.env.TOKEN, 'original');
assert.strictEqual(context.zoneOf(legacy), 'domestic');
assert.strictEqual(custom.zone, 'international');
assert.strictEqual(custom.bearerToken, 'original');
assert.deepStrictEqual(httpHeaders(custom), { Authorization: 'Bearer original' });
assert.match(toCodexToml(custom), /Authorization/);
assert.strictEqual(toAcp(custom).headers[0].value, 'Bearer original');
assert.strictEqual(toSdk(custom).headers.Authorization, 'Bearer original');
assert.ok(!Object.hasOwn(invalid, 'zone'));
assert.strictEqual(context.zoneOf(invalid), 'general');

assert.match(src, /name: 'slack'[\s\S]*?url: 'https:\/\/mcp\.slack\.com\/mcp'/);
// Slack's official MCP is OAuth-first now: the card must route through setup
// and the row offers "sign in with browser" instead of demanding a pasted token.
assert.match(src, /name: 'slack'[\s\S]*?needsSetup: true/);
assert.match(src, /用浏览器登录/);
assert.ok(!/next\.name === 'slack' && !next\.bearerToken/.test(src), 'Slack no longer requires a pasted token');
assert.match(src, /role: 'group', 'aria-label': tr\('连接器分区'\)/);
assert.match(src, /connectorZone\(sv\) === selectedZone/);
assert.match(src, /connectorZone\(tp\) === selectedZone/);
assert.match(src, /zone: zone\.value/);
console.log('connector zones, existing configuration and Slack template: passed');

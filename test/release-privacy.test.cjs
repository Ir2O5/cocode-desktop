'use strict';

const assert = require('assert');
const fs = process.versions.electron ? require('original-fs') : require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const privacy = require('../scripts/release/privacy.cjs');
const beforePack = require('../scripts/before-pack.cjs').default;
const afterPack = require('../scripts/after-pack.cjs').default;
const pkg = require('../package.json');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-release-privacy-'));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function put(name, data) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function bundleFixtures() {
  const contents = 'fixture archive';
  const sha256 = createHash('sha256').update(contents).digest('hex');
  const assets = { 'darwin-arm64': 'mac.tar.gz', 'linux-x64': 'linux.tar.gz' };
  const version = 'fixture';
  const file = (name) => {
    const url = `cua-driver/${version}/${name}`;
    put(`native-tools/out/${url}`, contents);
    return { url, sha256 };
  };
  put('native-tools/tools.json', JSON.stringify({ tools: [{ id: 'cua-driver', version, assets }] }));
  put('native-tools/out/manifest.json', JSON.stringify({ tools: [{ id: 'cua-driver', version, files: {
    'darwin-arm64': file(assets['darwin-arm64']), 'linux-x64': file(assets['linux-x64'])
  } }] }));
  for (const name of ['transformers.min.js', 'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm', 'LICENSE']) {
    put(`src/renderer/vendor/voice-runtime/${name}`, contents);
  }
  put('src/renderer/vendor/voice-runtime/version.txt', '3.8.1');
}

function archive(file, entries) {
  const header = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const bytes = Buffer.from(value);
    const parts = name.split('/');
    let node = header;
    for (const part of parts.slice(0, -1)) node = (node.files[part] ||= { files: {} });
    node.files[parts.at(-1)] = { size: bytes.length, offset: String(offset) };
    bodies.push(bytes);
    offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify(header));
  const padding = Buffer.alloc((4 - json.length % 4) % 4);
  const size = Buffer.alloc(16);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(8 + json.length + padding.length, 4);
  size.writeUInt32LE(4 + json.length + padding.length, 8);
  size.writeUInt32LE(json.length, 12);
  fs.writeFileSync(file, Buffer.concat([size, json, padding, ...bodies]));
}

const scan = (text, terms = [], name = 'skills/example/SKILL.md') => privacy.scanBytes(name, Buffer.from(text), terms);

test('personal paths are blocked but portable placeholders and relative runtime paths are allowed', () => {
  for (const text of ['/Users/release-owner/Documents', '/home/release-owner/private', 'C:\\Users\\release-owner\\private']) {
    assert.ok(scan(text).some((f) => f.rule === 'personal-home-path'));
  }
  for (const text of ['/Users/你的名字/Documents', '/Users/you/Documents', '/home/name)', 'engines/opencode/home/config/opencode/plugins/']) {
    assert.deepStrictEqual(scan(text), []);
  }
});

test('server addresses are blocked without blocking loopback or documentation addresses', () => {
  assert.ok(scan('connect 198.18.0.12').some((f) => f.rule === 'server-ip-literal'));
  assert.deepStrictEqual(scan('127.0.0.1 0.0.0.0 192.0.2.1 203.0.113.2'), []);
});

test('credentials are detected and matched values never appear in diagnostics', () => {
  const value = 'secret-not-for-log-123';
  const findings = scan(`password = '${value}'`);
  assert.ok(findings.some((f) => f.rule === 'credential-literal'));
  assert.ok(!JSON.stringify(findings).includes(value));
  assert.throws(() => privacy.enforce({ findings, files: 1 }), (err) => !err.message.includes(value));
  assert.ok(scan('sk-' + 'A'.repeat(32)).some((f) => f.rule === 'credential-material'));
  assert.ok(scan('socks5://person:credential@example.com').some((f) => f.rule === 'credential-in-url'));
  assert.ok(scan('-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(100)).some((f) => f.rule === 'credential-material'));
  assert.deepStrictEqual(scan("type: q.isSecret ? 'password' : 'text'"), []);
  assert.deepStrictEqual(scan("const ENV_API_KEY = 'COCODE_LOCAL_API_KEY'"), []);
});

test('private build identifiers are found in both UTF-8 and UTF-16 binary data', () => {
  for (const encoding of ['utf8', 'utf16le']) {
    const bytes = Buffer.concat([Buffer.from([0]), Buffer.from('private-owner-marker', encoding)]);
    assert.ok(privacy.scanBytes('bin/tool', bytes, ['private-owner-marker'], false)
      .some((f) => f.rule === 'private-build-identifier'));
  }
  const findings = scan('private-owner-marker', ['private-owner-marker'], 'skills/private-owner-marker/SKILL.md');
  assert.ok(!JSON.stringify(findings).includes('private-owner-marker'));
});

test('packaging excludes local profiles from every explicitly filtered resource', () => {
  for (const entry of pkg.build.extraResources.filter((r) => r.filter)) {
    for (const name of ['.env', 'nested/.env.local', 'nested/code.bak-secret', 'auth.json', 'nested/account.json', 'nested/MEMORY.md', 'nested/model_catalog.json']) {
      assert.strictEqual(privacy.selected(name, entry.filter), false, `${entry.to}: ${name}`);
    }
    assert.ok(privacy.selected('nested/runtime.cjs', entry.filter));
  }
  assert.strictEqual(pkg.build.beforePack, 'scripts/before-pack.cjs');
  assert.strictEqual(pkg.build.afterPack, 'scripts/after-pack.cjs');
});

test('source audit ignores personal project files and does not modify them', async () => {
  const settings = { version: pkg.version, build: { files: pkg.build.files, extraResources: [pkg.build.extraResources.find((r) => r.to === 'skills')] } };
  put('package.json', JSON.stringify(settings));
  put('src/main.cjs', "'use strict';\n");
  bundleFixtures();
  put('skills/example/SKILL.md', 'Use the installed skill directory.');
  const personal = put('config.json', 'password = "private-local-value"');
  put('MEMORY.md', '/Users/private-person/Documents');
  put('AGENTS.md', 'Keep deployment at 198.18.0.12 private.');
  const before = fs.readFileSync(personal);
  let result = privacy.auditSource(root);
  assert.deepStrictEqual(result.findings, []);
  const context = { electronPlatformName: 'darwin', arch: 3, packager: { projectDir: root } };
  const options = { prepareVoice: async (dir) => {
    assert.strictEqual(dir, root);
    put('src/renderer/vendor/voice-runtime/models/test-model/onnx/test.onnx', Buffer.from([0, 1, 2]));
  } };
  await beforePack(context, { ...options, claudeBundleCheck: () => ({}) });
  assert.deepStrictEqual(fs.readFileSync(personal), before);
  const leak = put('skills/example/leak.md', '198.18.0.12');
  const modelLeak = put('src/renderer/vendor/voice-runtime/models/test-model/leak.json', '198.18.0.12');
  result = privacy.auditSource(root);
  assert.deepStrictEqual(result.findings.filter((f) => f.rule === 'server-ip-literal').map((f) => f.file).sort(), [
    'skills/example/leak.md', 'src/renderer/vendor/voice-runtime/models/test-model/leak.json'
  ]);
  await assert.rejects(beforePack(context, { ...options, claudeBundleCheck: () => ({}) }), /privacy check blocked/);
  fs.unlinkSync(leak);
  fs.unlinkSync(modelLeak);
});

test('streamed files cannot hide private terms across chunk boundaries', () => {
  const marker = '198.18.0.12';
  const file = put('skills/example/large.bin', Buffer.concat([
    Buffer.alloc(1024 * 1024 - 4), Buffer.from(marker), Buffer.alloc(10)
  ]));
  assert.ok(privacy.auditSource(root).findings.some((f) => f.rule === 'private-build-identifier'));
  fs.unlinkSync(file);
});

test('post-pack audit checks ASAR entries and loose resources, not just source', async () => {
  const resources = path.join(root, 'packed/resources');
  fs.mkdirSync(resources, { recursive: true });
  const file = path.join(resources, 'app.asar');
  const entries = { 'src/main.cjs': "'use strict';", 'package.json': JSON.stringify({ version: pkg.version }) };
  for (const name of ['src/main/account/request-guard.cjs', 'src/main/account/gateway-proxy.cjs']) {
    entries[name] = fs.readFileSync(path.join(__dirname, '..', name));
    put(name, entries[name]);
  }
  archive(file, entries);
  assert.deepStrictEqual(privacy.auditResources(root, resources).findings, []);
  const context = { electronPlatformName: 'linux', arch: 'x64', appOutDir: path.join(root, 'packed'), packager: { projectDir: root } };
  await afterPack(context, { copyClaude: async () => {} });
  assert.strictEqual(fs.readFileSync(path.join(resources, 'engines/cua-driver/fixture/linux.tar.gz'), 'utf8'), 'fixture archive');
  assert.ok(!fs.existsSync(path.join(resources, 'engines/cua-driver/fixture/mac.tar.gz')));
  archive(file, { 'src/main.cjs': 'contact 198.18.0.12', 'auth.json': '{}' });
  const result = privacy.auditResources(root, resources);
  assert.ok(result.findings.some((f) => f.rule === 'server-ip-literal'));
  assert.ok(result.findings.some((f) => f.rule === 'private-runtime-file'));
  archive(file, { 'src/main.cjs': "'use strict';" });
  put('packed/resources/skills/example/MEMORY.md', 'private');
  assert.ok(privacy.auditResources(root, resources).findings.some((f) => f.rule === 'private-runtime-file'));
  await assert.rejects(afterPack(context, { copyClaude: async () => {} }), /privacy check blocked/);
});

(async () => {
  let failed = 0;
  try {
    for (const { name, fn } of tests) {
      try { await fn(); console.log(`  ok  ${name}`); }
      catch (err) { failed++; console.error(`  FAIL ${name}: ${err.message}`); }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log(`${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();

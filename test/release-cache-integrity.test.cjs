'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { enforceCacheIntegrity, checkBehavior } = require('../scripts/release/cache-integrity.cjs');
const afterPack = require('../scripts/after-pack.cjs').default;
const project = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-cache-release-'));
const resources = path.join(root, 'resources');
fs.mkdirSync(resources);
const archivePath = path.join(resources, 'app.asar');
const guardName = 'src/main/account/request-guard.cjs';
const proxyName = 'src/main/account/gateway-proxy.cjs';
const sources = {
  'package.json': Buffer.from(JSON.stringify({ version: require('../package.json').version })),
  [guardName]: fs.readFileSync(path.join(project, guardName)),
  [proxyName]: fs.readFileSync(path.join(project, proxyName))
};
let passed = 0;

function archive(entries) {
  const header = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const bytes = Buffer.from(content);
    const parts = name.split('/');
    let parent = header;
    for (const part of parts.slice(0, -1)) parent = (parent.files[part] ||= { files: {} });
    parent.files[parts.at(-1)] = { offset: String(offset), size: bytes.length };
    bodies.push(bytes);
    offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify(header));
  const padding = Buffer.alloc((4 - json.length % 4) % 4);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + json.length + padding.length, 4);
  prefix.writeUInt32LE(4 + json.length + padding.length, 8);
  prefix.writeUInt32LE(json.length, 12);
  fs.writeFileSync(archivePath, Buffer.concat([prefix, json, padding, ...bodies]));
}

async function test(name, run) {
  await run();
  passed++;
  console.log(`  ok  ${name}`);
}

(async () => {
  await test('actual packed guard preserves all model families and both protocols', () => {
    archive(sources);
    enforceCacheIntegrity(project, resources);
  });

  await test('stale packed modules fail even if version still matches', () => {
    for (const name of [guardName, proxyName]) {
      archive({ ...sources, [name]: Buffer.concat([sources[name], Buffer.from('\n// stale build\n')]) });
      assert.throws(() => enforceCacheIntegrity(project, resources), /differs from release source/);
    }
  });

  await test('the released unsafe default fails the packed-code behavior contract', () => {
    const unsafe = Buffer.from(sources[guardName].toString().replace(
      /\{ keepContent = true[^}]*\} = \{\}/, '{ keepContent = false } = {}'));
    assert.notDeepStrictEqual(unsafe, sources[guardName], 'fixture must represent the old unsafe default');
    assert.throws(() => checkBehavior(unsafe), /historical image/);
  });

  await test('missing packed files and wrong versions fail closed', () => {
    const missing = { ...sources };
    delete missing[guardName];
    archive(missing);
    assert.throws(() => enforceCacheIntegrity(project, resources), /missing packed entry/);
    archive({ ...sources, 'package.json': '{"version":"0.0.0"}' });
    assert.throws(() => enforceCacheIntegrity(project, resources), /packed version differs/);
  });

  await test('invalid archive offsets cannot pass the gate', () => {
    fs.writeFileSync(archivePath, Buffer.alloc(16));
    assert.throws(() => enforceCacheIntegrity(project, resources), /invalid ASAR/);
  });

  await test('manual artifact checker exits nonzero for stale artifacts', () => {
    archive({ ...sources, [proxyName]: 'outdated proxy' });
    const result = spawnSync(process.execPath, [
      path.join(project, 'scripts/release/cache-integrity.cjs'), resources, project
    ], { encoding: 'utf8' });
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /differs from release source/);
  });
  await test('all platform hooks reject stale artifacts before signing or producing installers', async () => {
    archive({ ...sources, [proxyName]: 'outdated proxy' });
    for (const platform of ['linux', 'win32', 'darwin']) {
      const appOutDir = path.join(root, platform);
      const target = platform === 'darwin'
        ? path.join(appOutDir, 'CoCode.app', 'Contents', 'Resources')
        : path.join(appOutDir, 'resources');
      fs.mkdirSync(target, { recursive: true });
      fs.copyFileSync(archivePath, path.join(target, 'app.asar'));
      await assert.rejects(afterPack({
        electronPlatformName: platform, appOutDir,
        packager: { projectDir: project, appInfo: { productFilename: 'CoCode' } }
      }), /Release cache integrity check blocked/);
    }
  });
  console.log(`${passed} passed, 0 failed`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

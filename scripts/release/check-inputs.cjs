'use strict';

/*
 * Pin the non-npm build inputs (codex binaries, patched opencode, Gemini CLI,
 * Cua driver) so a release cannot silently mix versions or use a stale bundle.
 *
 *   node scripts/release/check-inputs.cjs --update   # rewrite the lock
 *   node scripts/release/check-inputs.cjs            # verify before building
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const LOCK = path.join(__dirname, 'inputs.lock.json');
const MANIFEST = 'native-tools/out/manifest.json';
const CODEX = 'bin/mac-arm64/codex';
const CODEX_FILES = ['bin/mac-arm64/codex-code-mode-host', 'bin/mac-arm64/codex-exec-server', 'bin/mac-arm64/codex-path/rg'];
const OFFICE = 'office-runtime/node_modules';
const { modInputs } = require('./cua-mod.cjs');

const hash = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file)
    .on('data', (chunk) => h.update(chunk))
    .on('error', reject)
    .on('end', () => resolve(h.digest('hex')));
});

async function buildLock() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST), 'utf8'));
  const files = {};
  for (const tool of manifest.tools) {
    for (const entry of Object.values(tool.files || {})) {
      const file = path.join(ROOT, 'native-tools/out', entry.url);
      if (!fs.existsSync(file)) throw new Error(`missing input: ${entry.url}`);
      files[`native-tools/out/${entry.url}`] = await hash(file);
    }
  }
  for (const rel of modInputs) {
    if (fs.existsSync(path.join(ROOT, rel))) files[rel] = await hash(path.join(ROOT, rel));
  }
  for (const rel of CODEX_FILES) {
    if (!fs.existsSync(path.join(ROOT, rel))) throw new Error(`missing input: ${rel}`);
    files[rel] = await hash(path.join(ROOT, rel));
  }
  const codexVersion = execFileSync(path.join(ROOT, CODEX), ['--version'], { encoding: 'utf8' }).trim();
  const lock = {
    generatedFor: require(path.join(ROOT, 'package.json')).version,
    codex: { path: CODEX, version: codexVersion, sha256: await hash(path.join(ROOT, CODEX)) },
    manifest: { path: MANIFEST, sha256: await hash(path.join(ROOT, MANIFEST)) },
    files
  };
  fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2) + '\n');
  console.log(`wrote ${path.relative(ROOT, LOCK)} (${Object.keys(files).length} bundles)`);
  return lock;
}

async function verify(lock) {
  const problems = [];
  const version = require(path.join(ROOT, 'package.json')).version;
  if (lock.generatedFor !== version) problems.push(`input lock is for ${lock.generatedFor}, expected ${version}`);
  const check = async (rel, want) => {
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) { problems.push(`missing ${rel}`); return; }
    const got = await hash(file);
    if (got !== want) problems.push(`sha256 mismatch ${rel}`);
  };
  await check(lock.codex.path, lock.codex.sha256);
  await check(lock.manifest.path, lock.manifest.sha256);
  for (const [rel, want] of Object.entries(lock.files)) await check(rel, want);
  for (const rel of modInputs) {
    if (!lock.files[rel] && fs.existsSync(path.join(ROOT, rel))) problems.push(`unlocked input: ${rel}`);
  }
  if (!fs.existsSync(path.join(ROOT, OFFICE))) problems.push(`missing ${OFFICE}`);
  try {
    const version = execFileSync(path.join(ROOT, CODEX), ['--version'], { encoding: 'utf8' }).trim();
    if (version !== lock.codex.version) problems.push(`codex version ${version} != ${lock.codex.version}`);
  } catch (error) {
    problems.push(`codex --version failed: ${error.message}`);
  }
  if (problems.length) {
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(`inputs do not match scripts/release/inputs.lock.json; run --update only when intentionally changing them`);
    process.exit(1);
  }
  console.log(`build inputs ok: ${Object.keys(lock.files).length} bundles, codex ${lock.codex.version}`);
}

(async () => {
  const lock = process.argv.includes('--update')
    ? await buildLock()
    : JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  await verify(lock);
})().catch((error) => { console.error(error.stack || error.message); process.exit(1); });

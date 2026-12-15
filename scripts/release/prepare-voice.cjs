'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { runtimeRoot, release, archive, runtimeFiles } = require('../../src/main/voice-model.cjs');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const markerText = `${release}:${archive.name}`;

async function runtimeMatches(dest) {
  if ((await fsp.readFile(path.join(dest, 'version.txt'), 'utf8').catch(() => '')) !== markerText) return false;
  for (const [name, expected] of Object.entries(runtimeFiles)) {
    const bytes = await fsp.readFile(path.join(dest, name)).catch(() => null);
    if (!bytes || sha256(bytes) !== expected) return false;
  }
  return true;
}

async function prepareVoice(root) {
  const dest = path.join(root, 'src', 'renderer', runtimeRoot);
  if (await runtimeMatches(dest)) return;
  const tempRoot = path.join(root, '.tmp');
  await fsp.mkdir(tempRoot, { recursive: true });
  const temp = await fsp.mkdtemp(path.join(tempRoot, 'voice-'));
  try {
    const file = path.join(temp, 'voice.tar.bz2');
    const result = await fetch(archive.url, { signal: AbortSignal.timeout(600000) });
    if (!result.ok || !result.body) throw new Error(`Voice runtime download failed (HTTP ${result.status})`);
    await pipeline(Readable.fromWeb(result.body), fs.createWriteStream(file));
    if (sha256(await fsp.readFile(file)) !== archive.sha256) throw new Error('Voice runtime archive checksum mismatch');
    await promisify(execFile)('tar', ['-xjf', file, '-C', temp], { windowsHide: true, timeout: 240000 });
    const staging = path.join(temp, 'runtime');
    await fsp.mkdir(staging, { recursive: true });
    for (const [name, expected] of Object.entries(runtimeFiles)) {
      const bytes = await fsp.readFile(path.join(temp, archive.name, name));
      if (sha256(bytes) !== expected) throw new Error(`Voice runtime checksum mismatch: ${name}`);
      await fsp.writeFile(path.join(staging, name), bytes);
    }
    await fsp.writeFile(path.join(staging, 'version.txt'), markerText);
    // Swap in the verified runtime only after every file passed its checksum;
    // a failed download leaves the previous runtime untouched.
    await fsp.rm(dest, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(staging, dest);
  } finally {
    await fsp.rm(temp, { recursive: true, force: true });
  }
}

module.exports = { prepareVoice };
if (require.main === module) prepareVoice(path.resolve(__dirname, '../..')).catch((err) => { console.error(err.message); process.exitCode = 1; });

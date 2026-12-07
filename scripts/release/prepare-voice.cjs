'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { modelRoot, modelRevision, modelFiles } = require('../../src/main/voice-model.cjs');

const version = '3.8.1';
const integrity = 'tsTk4zVjImqdqjS8/AOZg2yNLd1z9S5v+7oUPpXaasDRwEDhB+xnglK1k5cad26lL5/ZIaeREgWWy0bs9y9pPA==';
const entries = [
  'dist/transformers.min.js',
  'dist/ort-wasm-simd-threaded.jsep.mjs',
  'dist/ort-wasm-simd-threaded.jsep.wasm',
  'LICENSE'
];

async function prepareRuntime(root) {
  const dest = path.join(root, 'src', 'renderer', 'vendor', 'voice-runtime');
  const marker = path.join(dest, 'version.txt');
  if (await fs.readFile(marker, 'utf8').catch(() => '') === version &&
      (await Promise.all(entries.map((name) => fs.stat(path.join(dest, path.basename(name))).catch(() => null)))).every((st) => st?.isFile())) return;
  const tempRoot = path.join(root, '.tmp');
  await fs.mkdir(tempRoot, { recursive: true });
  const temp = await fs.mkdtemp(path.join(tempRoot, 'voice-'));
  try {
    const filename = `transformers-${version}.tgz`;
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    await promisify(execFile)(npm, ['pack', `https://registry.npmjs.org/@huggingface/transformers/-/${filename}`, '--pack-destination', temp, '--ignore-scripts', '--quiet'], {
      windowsHide: true, shell: process.platform === 'win32', timeout: 120000
    });
    const archive = path.join(temp, `huggingface-${filename}`);
    const payload = await fs.readFile(archive);
    if (createHash('sha512').update(payload).digest('base64') !== integrity) throw new Error('Voice runtime checksum mismatch');
    await promisify(execFile)('tar', ['-xf', archive, '-C', temp, ...entries.map((name) => `package/${name}`)], { windowsHide: true });
    await fs.mkdir(dest, { recursive: true });
    for (const name of entries) await fs.copyFile(path.join(temp, 'package', name), path.join(dest, path.basename(name)));
    await fs.writeFile(marker, version);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function prepareVoice(root) {
  await prepareRuntime(root);
  for (const [name, sha256] of Object.entries(modelFiles)) {
    const file = path.join(root, 'src', 'renderer', modelRoot, name);
    const matches = (bytes) => createHash('sha256').update(bytes).digest('hex') === sha256;
    const existing = await fs.readFile(file).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (existing && matches(existing)) continue;
    const url = `https://huggingface.co/Xenova/whisper-tiny/resolve/${modelRevision}/${name}`;
    const result = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!result.ok) throw new Error(`Voice asset download failed: ${name} (HTTP ${result.status})`);
    const bytes = Buffer.from(await result.arrayBuffer());
    if (!matches(bytes)) throw new Error(`Voice asset checksum mismatch: ${name}`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
}

module.exports = { prepareVoice };
if (require.main === module) prepareVoice(path.resolve(__dirname, '../..')).catch((err) => { console.error(err.message); process.exitCode = 1; });

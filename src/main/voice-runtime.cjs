'use strict';

// Downloads and verifies SenseVoice when the user opts into local recognition.
// The archive is the official GitHub release; COCODE_VOICE_MODEL_URL may point
// to a mirror with the exact same bytes and SHA-256.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { release, archive, runtimeFiles } = require('./voice-model.cjs');

const execFileAsync = promisify(execFile);
const MARKER = `${release}:${archive.name}`;
const DOWNLOAD_TIMEOUT_MS = 600000;
const PROGRESS_STEP_BYTES = 1024 * 1024;

let defaultFetch = typeof fetch === 'function' ? fetch : null;
try {
  const { net } = require('electron');
  if (net && typeof net.fetch === 'function') defaultFetch = (url, init) => net.fetch(url, init);
} catch (_) {}

async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function defaultExtract(file, dir) {
  await execFileAsync('tar', ['-xjf', file, '-C', dir], { windowsHide: true, timeout: 240000 });
}

// Only the old app-managed cache. Bundled files disappear with app.asar,
// and opt-in downloads use a different directory so a restart cannot purge them.
async function removeLegacyVoiceRuntime(userData) {
  const dir = path.join(userData, 'voice-runtime');
  try {
    if (!(await fsp.lstat(dir)).isDirectory()) return false;
    const marker = path.join(dir, 'version.txt');
    const markerStat = await fsp.lstat(marker);
    if (!markerStat.isFile() || markerStat.size !== Buffer.byteLength(MARKER) ||
        await fsp.readFile(marker, 'utf8') !== MARKER) return false;
    const files = [];
    for (const [name, expected] of Object.entries(runtimeFiles)) {
      const file = path.join(dir, name);
      const stat = await fsp.lstat(file);
      if (!stat.isFile() || await sha256File(file) !== expected) return false;
      files.push({ file, stat });
    }
    files.push({ file: marker, stat: markerStat });
    for (const { file, stat } of files) {
      const now = await fsp.lstat(file);
      if (now.ino !== stat.ino || now.ctimeMs !== stat.ctimeMs || !now.isFile()) return false;
    }
    for (const { file } of files) await fsp.unlink(file);
    await fsp.rmdir(dir).catch(() => {}); // Leave unrelated files alone.
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

function createVoiceRuntime({ cacheDir, fetchImpl = defaultFetch, extract = defaultExtract } = {}) {
  if (!cacheDir) throw new TypeError('cacheDir is required');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is unavailable');
  if (typeof extract !== 'function') throw new TypeError('extract is unavailable');

  const dir = path.resolve(cacheDir);
  let verified = null;
  let inflight = null;
  let controller = null;

  async function installedBytes() {
    let total = 0;
    for (const name of Object.keys(runtimeFiles)) {
      try { total += (await fsp.stat(path.join(dir, name))).size; } catch (_) {}
    }
    return total;
  }

  async function checkInstalled() {
    try {
      const marker = (await fsp.readFile(path.join(dir, 'version.txt'), 'utf8')).trim();
      if (marker !== MARKER) return false;
      for (const name of Object.keys(runtimeFiles)) {
        await fsp.access(path.join(dir, name));
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function verifyInstalled() {
    if (!await checkInstalled()) return false;
    for (const [name, expected] of Object.entries(runtimeFiles)) {
      if (await sha256File(path.join(dir, name)) !== expected) return false;
    }
    verified = true;
    return true;
  }

  async function status() {
    const ready = verified === null ? await verifyInstalled() : verified;
    return {
      ready: Boolean(ready),
      version: release,
      dir,
      downloadBytes: archive.size,
      installedBytes: ready ? await installedBytes() : 0
    };
  }

  function progressReporter(onProgress) {
    let lastAt = 0;
    let lastBytes = 0;
    return (phase, received, total, force = false) => {
      if (!onProgress) return;
      const now = Date.now();
      if (!force && phase === 'download' && received - lastBytes < PROGRESS_STEP_BYTES && now - lastAt < 250) return;
      lastAt = now;
      lastBytes = received;
      const safeTotal = total > 0 ? total : archive.size;
      const payload = {
        phase,
        received,
        total: safeTotal,
        percent: safeTotal ? Math.min(100, Math.round((received / safeTotal) * 100)) : null
      };
      try { onProgress(payload); } catch (_) {}
    };
  }

  async function download(onProgress) {
    const url = String(process.env.COCODE_VOICE_MODEL_URL || archive.url).trim();
    if (!/^https:\/\//i.test(url)) throw new Error('语音模型下载地址必须是 https://');
    const report = progressReporter(onProgress);
    await fsp.mkdir(path.dirname(dir), { recursive: true });
    const temp = await fsp.mkdtemp(path.join(path.dirname(dir), '.voice-runtime-'));
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      controller.signal.throwIfAborted();
      report('download', 0, archive.size, true);
      const response = await fetchImpl(url, {
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'User-Agent': 'CoCode/voice-runtime' }
      });
      if (!response.ok || !response.body) throw new Error(`语音模型下载失败 (HTTP ${response.status})`);
      const total = Number(response.headers.get('content-length')) || archive.size;
      const archiveFile = path.join(temp, 'runtime.tar.bz2');
      let received = 0;
      const body = typeof response.body.getReader === 'function' ? Readable.fromWeb(response.body) : response.body;
      await pipeline(body, new Transform({
        transform(chunk, encoding, done) {
          received += chunk.length;
          report('download', received, total);
          done(null, chunk);
        }
      }), fs.createWriteStream(archiveFile), { signal: controller.signal });
      report('verify', received, total, true);
      if (await sha256File(archiveFile) !== archive.sha256) {
        throw new Error('语音模型归档校验失败');
      }
      report('extract', received, total, true);
      await extract(archiveFile, temp);
      const staging = path.join(temp, 'runtime');
      await fsp.mkdir(staging, { recursive: true });
      for (const [name, expected] of Object.entries(runtimeFiles)) {
        const file = path.join(temp, archive.name, name);
        if (!(await fsp.lstat(file)).isFile() || await sha256File(file) !== expected) throw new Error(`语音模型文件校验失败：${name}`);
        await fsp.rename(file, path.join(staging, name));
      }
      await fsp.writeFile(path.join(staging, 'version.txt'), MARKER);
      controller.signal.throwIfAborted();
      await fsp.rm(dir, { recursive: true, force: true });
      await fsp.rename(staging, dir);
      verified = true;
      report('ready', received, total, true);
      return status();
    } finally {
      clearTimeout(timer);
      await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  }

  function ensure(onProgress) {
    if (verified) return status();
    if (inflight) return inflight;
    controller = new AbortController();
    inflight = (async () => {
      if (await verifyInstalled()) return status();
      controller.signal.throwIfAborted();
      return download(onProgress);
    })().finally(() => { inflight = null; controller = null; });
    return inflight;
  }

  function cancel() {
    if (controller) controller.abort();
  }

  return { dir, status, ensure, cancel };
}

module.exports = { createVoiceRuntime, removeLegacyVoiceRuntime, MARKER };

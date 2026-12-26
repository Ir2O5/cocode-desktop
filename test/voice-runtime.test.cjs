'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { runtimeFiles } = require('../src/main/voice-model.cjs');
const { createVoiceRuntime, removeLegacyVoiceRuntime, MARKER } = require('../src/main/voice-runtime.cjs');

test('upgrade removes only a complete, unmodified legacy cache and preserves opt-in downloads', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-voice-upgrade-'));
  const original = { ...runtimeFiles };
  t.after(() => {
    Object.assign(runtimeFiles, original);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const old = path.join(home, 'voice-runtime');
  const local = path.join(home, 'voice-runtime-local');
  assert.equal(await removeLegacyVoiceRuntime(home), false);
  fs.mkdirSync(old);
  const names = Object.keys(runtimeFiles);
  for (const name of names) {
    fs.writeFileSync(path.join(old, name), name);
    runtimeFiles[name] = createHash('sha256').update(name).digest('hex');
  }
  const marker = path.join(old, 'version.txt');
  fs.writeFileSync(marker, MARKER + '-custom');
  assert.equal(await removeLegacyVoiceRuntime(home), false);
  fs.writeFileSync(marker, MARKER);
  fs.cpSync(old, local, { recursive: true });
  const last = names.at(-1);
  const file = path.join(old, last);
  fs.writeFileSync(file, 'modified');
  assert.equal(await removeLegacyVoiceRuntime(home), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'modified');
  assert.equal(fs.readdirSync(old).length, names.length + 1);
  if (process.platform !== 'win32') {
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(local, last), file);
    assert.equal(await removeLegacyVoiceRuntime(home), false);
    fs.unlinkSync(file);
  }
  fs.writeFileSync(file, last);
  fs.writeFileSync(path.join(old, 'notes.txt'), 'keep');
  assert.equal(await removeLegacyVoiceRuntime(home), true);
  assert.deepEqual(fs.readdirSync(old), ['notes.txt']);
  assert.equal(await removeLegacyVoiceRuntime(home), false);
  assert.equal((await createVoiceRuntime({ cacheDir: local }).status()).ready, true);
});

test('cancelling during initial verification prevents a download', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-voice-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = createVoiceRuntime({ cacheDir: dir, fetchImpl: () => assert.fail('unexpected download') });
  const task = runtime.ensure();
  runtime.cancel();
  await assert.rejects(task, { name: 'AbortError' });
});

test('reports an empty cache and surfaces download failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-voice-runtime-'));
  try {
    const runtime = createVoiceRuntime({
      cacheDir: path.join(dir, 'voice-runtime'),
      fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers(), body: null })
    });
    const status = await runtime.status();
    assert.equal(status.ready, false);
    assert.equal(status.version, '2.0.4');
    assert.match(MARKER, /^2\.0\.4:/);
    await assert.rejects(runtime.ensure(), /HTTP 503/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects non-HTTPS model URLs before touching the network', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-voice-runtime-'));
  const previous = process.env.COCODE_VOICE_MODEL_URL;
  process.env.COCODE_VOICE_MODEL_URL = 'http://example.com/model.tar.bz2';
  try {
    const runtime = createVoiceRuntime({
      cacheDir: path.join(dir, 'voice-runtime'),
      fetchImpl: async () => { throw new Error('network must not be touched'); }
    });
    await assert.rejects(runtime.ensure(), /https:\/\//);
  } finally {
    if (previous === undefined) delete process.env.COCODE_VOICE_MODEL_URL;
    else process.env.COCODE_VOICE_MODEL_URL = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

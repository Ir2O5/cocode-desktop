'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runtimeFiles } = require('../src/main/voice-model.cjs');
const { registerVoiceProtocol } = require('../src/main/voice-protocol.cjs');

const fetched = [];
const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-voice-protocol-'));
for (const name of Object.keys(runtimeFiles)) fs.writeFileSync(path.join(runtimeDir, name), 'fixture');
let handler;
registerVoiceProtocol({ handle(scheme, fn) { assert.equal(scheme, 'cocode-voice'); handler = fn; } },
  { async fetch(url) { fetched.push(url); return new Response('ok', { status: 200 }); } }, { runtimeDir });
const get = (pathname, method = 'GET') => handler({ url: `cocode-voice://local${pathname}`, method });

(async () => {
  for (const [name] of Object.entries(runtimeFiles)) {
    fetched.length = 0;
    const response = await get(`/voice/runtime/${name}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Type'), name.endsWith('.wasm') ? /^application\/wasm$/ : name.endsWith('.js') ? /^text\/javascript$/ : /^application\/octet-stream$/);
    assert.match(response.headers.get('Content-Security-Policy'), /wasm-unsafe-eval/);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0], pathToFileURL(path.join(runtimeDir, name)).href);
  }
  for (const page of ['/', '/voice/voice-frame.js', '/voice/voice-worker.js']) {
    const response = await get(page);
    assert.equal(response.status, 200, page);
  }
  const worker = fs.readFileSync(path.join(__dirname, '../src/renderer/voice/voice-worker.js'), 'utf8');
  assert.ok(worker.includes("importScripts('/voice/runtime/sherpa-onnx-asr.js', '/voice/runtime/sherpa-onnx-wasm-main-vad-asr.js')"));
  assert.ok(worker.includes('locateFile: (file) => `/voice/runtime/${file}`'));
  fetched.length = 0;
  assert.equal((await get('/voice/other.js')).status, 404);
  assert.equal((await get('/voice/voice-worker.js', 'POST')).status, 404);
  assert.equal((await get('/', 'POST')).status, 404);
  assert.equal(fetched.length, 0, 'unknown files or methods never touch the filesystem');
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  console.log('ok: voice protocol serves only the downloaded SenseVoice runtime and worker files');
})().catch((err) => { console.error(err); process.exitCode = 1; });

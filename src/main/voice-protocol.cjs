'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { modelRoot, modelFiles } = require('./voice-model.cjs');

const SCHEME = 'cocode-voice';
const ROOT = path.join(__dirname, '../renderer');
const FILES = new Map([
  ['/', ['voice/voice-frame.html', 'text/html; charset=utf-8']],
  ['/voice/voice-frame.js', ['voice/voice-frame.js', 'text/javascript']],
  ['/voice/voice-worker.mjs', ['voice/voice-worker.mjs', 'text/javascript']],
  ...['transformers.min.js', 'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'].map((name) => [
    `/vendor/voice-runtime/${name}`, [`vendor/voice-runtime/${name}`, name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript']
  ]),
  ...Object.keys(modelFiles).filter((name) => name.endsWith('.json') || name.endsWith('.onnx')).map((name) => [
    `/${modelRoot}/${name}`, [`${modelRoot}/${name}`, name.endsWith('.json') ? 'application/json' : 'application/octet-stream']
  ]),
]);
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; " +
  "connect-src 'self'; base-uri 'none'";

const voiceScheme = { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true } };

function registerVoiceProtocol(protocol, net) {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    const file = url.hostname === 'local' && request.method === 'GET' && FILES.get(url.pathname);
    if (!file) return new Response('Not found', { status: 404 });
    try {
      const response = await net.fetch(pathToFileURL(path.join(ROOT, file[0])).href);
      return new Response(response.body, { status: response.status, headers: {
        'Content-Type': file[1], 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff'
      } });
    } catch (_) {
      return new Response('Not found', { status: 404 });
    }
  });
}

module.exports = { voiceScheme, registerVoiceProtocol };

'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runtimeRoot, runtimeFiles } = require('./voice-model.cjs');

const SCHEME = 'cocode-voice';
const ROOT = path.join(__dirname, '../renderer');
const contentType = (name) => name.endsWith('.wasm') ? 'application/wasm'
  : name.endsWith('.js') ? 'text/javascript'
  : name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
const FILES = new Map([
  ['/', ['voice/voice-frame.html', 'text/html; charset=utf-8']],
  ['/voice/voice-frame.js', ['voice/voice-frame.js', 'text/javascript']],
  ['/voice/voice-worker.js', ['voice/voice-worker.js', 'text/javascript']],
  ...Object.keys(runtimeFiles).map((name) => [
    `/voice/runtime/${name}`, [`${runtimeRoot}/${name}`, contentType(name)]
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

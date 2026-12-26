'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runtimeFiles } = require('./voice-model.cjs');

const SCHEME = 'cocode-voice';
const ROOT = path.join(__dirname, '../renderer');
const RUNTIME_PREFIX = '/voice/runtime/';
const contentType = (name) => name.endsWith('.wasm') ? 'application/wasm'
  : name.endsWith('.js') ? 'text/javascript'
  : name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
const FILES = new Map([
  ['/', ['voice/voice-frame.html', 'text/html; charset=utf-8']],
  ['/voice/voice-frame.js', ['voice/voice-frame.js', 'text/javascript']],
  ['/voice/voice-worker.js', ['voice/voice-worker.js', 'text/javascript']]
]);
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; " +
  "connect-src 'self'; base-uri 'none'";

const voiceScheme = { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true } };

/**
 * Serve the voice frame from the app and the downloaded runtime from userData.
 * Only the cache directory managed by voice-runtime.cjs can serve the model.
 */
function registerVoiceProtocol(protocol, net, { runtimeDir } = {}) {
  const runtimeBase = runtimeDir && path.resolve(runtimeDir);
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== 'local' || request.method !== 'GET') return new Response('Not found', { status: 404 });
    let file = null;
    if (url.pathname.startsWith(RUNTIME_PREFIX)) {
      const name = url.pathname.slice(RUNTIME_PREFIX.length);
      if (runtimeBase && Object.hasOwn(runtimeFiles, name)) {
        file = [path.join(runtimeBase, name), contentType(name)];
      }
    } else {
      file = FILES.get(url.pathname) || null;
    }
    if (!file) return new Response('Not found', { status: 404 });
    try {
      const absolute = path.isAbsolute(file[0]) ? file[0] : path.join(ROOT, file[0]);
      const response = await net.fetch(pathToFileURL(absolute).href);
      return new Response(response.body, { status: response.status, headers: {
        'Content-Type': file[1], 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff'
      } });
    } catch (_) {
      return new Response('Not found', { status: 404 });
    }
  });
}

module.exports = { voiceScheme, registerVoiceProtocol };

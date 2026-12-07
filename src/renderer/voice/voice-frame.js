'use strict';

window.addEventListener('message', (event) => {
  const port = event.ports[0];
  if (event.source !== window.parent || event.source === window || event.data !== 'cocode:voice-connect' || !port) return;
  const worker = new Worker('/voice/voice-worker.mjs', { type: 'module' });
  worker.addEventListener('message', ({ data }) => port.postMessage(data));
  worker.addEventListener('error', () => port.postMessage({ unavailable: true }));
  port.onmessage = ({ data }) => worker.postMessage(data, data.samples ? [data.samples.buffer] : []);
}, { once: true });

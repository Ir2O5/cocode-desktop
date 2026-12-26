'use strict';

// SenseVoice-Small runs in this classic worker on sherpa-onnx's WebAssembly
// runtime. The model ships inside the preloaded .data bundle and never leaves
// the machine.
let runtimeReady;
const ready = new Promise((resolve) => { runtimeReady = resolve; });
self.Module = {
  locateFile: (file) => `/voice/runtime/${file}`,
  print: () => {},
  printErr: () => {},
  onRuntimeInitialized: runtimeReady
};
importScripts('/voice/runtime/sherpa-onnx-asr.js', '/voice/runtime/sherpa-onnx-wasm-main-vad-asr.js');

let recognizer;
let recognizerLanguage;
let modelFilesReleased = false;

function languageTag(value) {
  if (value === 'zh' || value === 'chinese') return 'zh';
  if (value === 'en' || value === 'english') return 'en';
  return '';
}

async function getRecognizer(language) {
  const tag = languageTag(language);
  if (recognizer && recognizerLanguage === tag) return recognizer;
  if (recognizer) {
    recognizer.free();
    recognizer = null;
  }
  await ready;
  if (modelFilesReleased) {
    // The renderer recreates this worker when the language setting changes, so
    // this only guards against an unexpected mid-worker switch.
    throw new Error('voice language changed');
  }
  const config = {
    modelConfig: {
      senseVoice: { model: './sense-voice.onnx', language: tag, useInverseTextNormalization: 1 },
      tokens: './tokens.txt'
    },
    featConfig: { sampleRate: 16000, featureDim: 80 }
  };
  recognizer = new globalThis[Symbol.for('sherpaOnnx.OfflineRecognizer')](config, self.Module);
  recognizerLanguage = tag;
  // The official .data bundle preloads the weights into Emscripten's MEMFS.
  // The recognizer has already copied what it needs, so drop the preloaded
  // copies to keep the idle footprint down.
  for (const name of ['/sense-voice.onnx', '/tokens.txt', '/silero_vad.onnx']) {
    try { self.Module.FS_unlink(name); } catch (_) { /* already absent */ }
  }
  modelFilesReleased = true;
  return recognizer;
}

self.addEventListener('message', async ({ data }) => {
  try {
    const rec = await getRecognizer(data.language);
    if (data.warmup) {
      self.postMessage({ ready: true });
      return;
    }
    const stream = rec.createStream();
    try {
      stream.acceptWaveform(16000, data.samples);
      rec.decode(stream);
      const { text } = rec.getResult(stream);
      self.postMessage({ text: String(text || '').trim(), id: data.id });
    } finally {
      stream.free();
    }
  } catch (err) {
    console.warn('[voice]', err && err.message ? err.message : String(err));
    self.postMessage({ error: true, id: data.id, partial: Boolean(data.partial) });
  }
});

import { env, pipeline } from '../vendor/voice-runtime/transformers.min.js';

env.allowLocalModels = true;
env.allowRemoteModels = false;
env.useBrowserCache = false;
env.localModelPath = new URL('../vendor/voice-runtime/models/', import.meta.url).href;
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.proxy = false;
env.backends.onnx.wasm.wasmPaths = new URL('../vendor/voice-runtime/', import.meta.url).href;

let loading;
self.addEventListener('message', async ({ data }) => {
  try {
    loading ||= pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny', {
      local_files_only: true, device: 'wasm', dtype: 'q8'
    });
    const recognizer = await loading;
    if (data.warmup) {
      self.postMessage({ ready: true });
      return;
    }
    // Cap decoding by audio length so noise cannot turn into a runaway repeating transcript.
    const maxNewTokens = Math.ceil(data.samples.length / 16000 * 12) + 16;
    const { text } = await recognizer(data.samples, {
      task: 'transcribe', language: data.language, chunk_length_s: 25, stride_length_s: 4, max_new_tokens: maxNewTokens
    });
    self.postMessage({ text: String(text || '').trim() });
  } catch (err) {
    console.warn('[voice]', err.message);
    self.postMessage({ error: true });
  }
});

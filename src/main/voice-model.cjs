'use strict';

// Offline SenseVoice-Small (zh/en/ja/ko/yue) int8 model with the sherpa-onnx
// WebAssembly runtime. prepare-voice.cjs downloads the official v2.0.4 archive,
// verifies these SHA-256 values and copies only the four files below.
const runtimeRoot = 'vendor/voice-runtime';
const release = '2.0.4';
const archive = {
  name: 'sherpa-onnx-wasm-2.0.4-vad-asr-sense-voice-int8-silero-vad',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-wasm-2.0.4-vad-asr-sense-voice-int8-silero-vad.tar.bz2',
  sha256: '839728551f3f3abbe05fba8e8e47e17756648298c9ac5fb59cf0f1e740ebd37b'
};
const runtimeFiles = {
  'sherpa-onnx-asr.js': 'b95d619a9f857e412c964c1c3184d341f926a6d2afa1879f0bd627dcbd6f62bc',
  'sherpa-onnx-wasm-main-vad-asr.js': '05f9786551eadcb5437f483c2e1b23f1de0a34a2522b04024eb10d639608643a',
  'sherpa-onnx-wasm-main-vad-asr.wasm': 'bcdb4f39353785f1848cd8cf4a5cd6ada6cb017ed6a142b442f34d16fe0b32ad',
  'sherpa-onnx-wasm-main-vad-asr.data': '4c063aa4af215b02b6c127f3b7be8ae8405ff1285a18117e746f4abe53e5b3be'
};

module.exports = { runtimeRoot, release, archive, runtimeFiles };

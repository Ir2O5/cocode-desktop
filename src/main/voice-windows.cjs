'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');

const RATE = 16000;
const MAX_SAMPLES = RATE * 6;
const LOCALES = new Map([['chinese', 'zh-CN'], ['english', 'en-US']]);

function wave(samples) {
  if (!(samples instanceof Float32Array) || !samples.length || samples.length > MAX_SAMPLES) {
    throw new TypeError('Invalid voice samples');
  }
  const bytes = samples.length * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF');
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(bytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] || 0));
    wav.writeInt16LE(Math.round(value * (value < 0 ? 32768 : 32767)), 44 + i * 2);
  }
  return wav;
}

function command(locale, probe) {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
$info = $installed | Where-Object { $_.Culture.Name -eq '${locale}' } | Select-Object -First 1
if (!$info -and '${locale}' -eq 'en-US') {
  $info = $installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq 'en' } | Select-Object -First 1
}
if (!$info) { exit 2 }
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($info)
try {
  $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
  ${probe ? '[Console]::Write("ready")' : `
  $stream = [IO.MemoryStream]::new()
  try {
    [Console]::OpenStandardInput().CopyTo($stream)
    $stream.Position = 0
    $engine.SetInputToWaveStream($stream)
    $phrases = while ($result = $engine.Recognize()) { $result.Text }
    [Console]::Write(($phrases -join ' '))
  } finally {
    $engine.SetInputToNull()
    $stream.Dispose()
  }`}
} finally { $engine.Dispose() }
`;
  return Buffer.from(script, 'utf16le').toString('base64');
}

function createWindowsVoice({ platform = process.platform, systemRoot = process.env.SystemRoot, execute = execFile } = {}) {
  let active;
  async function run(language, samples) {
    const locale = LOCALES.get(language);
    if (platform !== 'win32' || !locale || !systemRoot || active) return null;
    const probe = samples === undefined;
    const input = probe ? undefined : wave(samples);
    const controller = new AbortController();
    active = controller;
    try {
      const exe = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      return await new Promise((resolve) => {
        const child = execute(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command(locale, probe)],
          { windowsHide: true, timeout: 8000, maxBuffer: 16384, signal: controller.signal },
          (err, stdout) => resolve(err ? null : stdout.trim()));
        child.stdin?.on('error', () => {}); // The recognizer may exit before reading input.
        child.stdin?.end(input);
      });
    } finally {
      if (active === controller) active = null;
    }
  }
  return {
    async available(language) { return (await run(language)) === 'ready'; },
    transcribe(language, samples) { return samples === undefined ? null : run(language, samples); },
    cancel() {
      const controller = active;
      active = null;
      controller?.abort();
    }
  };
}

module.exports = { createWindowsVoice };

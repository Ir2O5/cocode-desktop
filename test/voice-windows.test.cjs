'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PassThrough } = require('node:stream');
const { createWindowsVoice } = require('../src/main/voice-windows.cjs');

function harness(platform = 'win32') {
  const calls = [];
  const voice = createWindowsVoice({ platform, systemRoot: 'C:\\Windows', execute(exe, args, options, done) {
    const stdin = new PassThrough();
    const parts = [];
    stdin.on('data', (bytes) => parts.push(bytes));
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    calls.push({ exe, script, options, parts, done });
    options.signal.addEventListener('abort', () => done(new Error('aborted')));
    return { stdin };
  } });
  return { calls, voice };
}

test('probe checks an installed recognizer and free dictation grammar without audio', async () => {
  const { voice, calls } = harness();
  const availability = voice.available('chinese');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.exe, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.match(call.script, /InstalledRecognizers/);
  assert.match(call.script, /Culture\.Name -eq 'zh-CN'/);
  assert.match(call.script, /LoadGrammar/);
  assert.deepEqual(call.parts, []);
  call.done(null, 'ready');
  assert.equal(await availability, true);
  const missing = voice.available('chinese');
  calls[1].done(new Error('no recognizer'));
  assert.equal(await missing, false);
});

test('passes only bounded 16-bit mono PCM over stdin and returns native Unicode text', async () => {
  const { calls, voice } = harness();
  const result = voice.transcribe('english', Float32Array.of(-1, 0, 1));
  const wav = Buffer.concat(calls[0].parts);
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.deepEqual([44, 46, 48].map((offset) => wav.readInt16LE(offset)), [-32768, 0, 32767]);
  calls[0].done(null, '  识别成功  ');
  assert.equal(await result, '识别成功');
  await assert.rejects(voice.transcribe('english', new Float32Array(96001)), /Invalid voice samples/);
  assert.equal(await voice.transcribe('not-a-language', Float32Array.of(1)), null);
  assert.equal(calls.length, 1);
});

test('cancellation terminates the current subprocess without affecting the next probe', async () => {
  const { voice, calls } = harness();
  const canceled = voice.available('chinese');
  assert.equal(await voice.available('chinese'), false);
  voice.cancel();
  const next = voice.available('english');
  assert.equal(await canceled, false);
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(calls[1].options.signal.aborted, false);
  calls[1].done(null, 'ready');
  assert.equal(await next, true);
  const other = harness('darwin');
  assert.equal(await other.voice.available('english'), false);
  assert.equal(other.calls.length, 0);
});

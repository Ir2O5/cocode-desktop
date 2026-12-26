'use strict';

const assert = require('node:assert/strict');
const { VoiceSegments, SAMPLE_RATE, level, prepare, cleanTranscript } = require('../src/shared/voice-segments.js');

const size = Math.round(SAMPLE_RATE * .08);
const frame = (value) => new Float32Array(size).fill(value);
const silence = frame(.0004);
const speech = frame(.04);
const soft = frame(.015);
const push = (segments, samples, count) =>
  Array.from({ length: count }, () => segments.push(samples, level(samples))).filter(Boolean);
// Running speech rises and falls between syllables instead of holding one level.
const talk = (segments, count) => Array.from({ length: count }, (_, i) => {
  const samples = i % 2 ? soft : speech;
  return segments.push(samples, level(samples));
}).filter(Boolean);

const input = new VoiceSegments(SAMPLE_RATE);
assert.equal(push(input, silence, 500).length, 0);
assert.equal(input.hasSpeech(), false);
assert.ok(input.length <= size * 4, 'silent input keeps at most a short lead-in');
assert.equal(push(input, speech, 10).length, 0);
const [phrase] = push(input, silence, 7);
assert.ok(phrase && phrase.audio.includes(speech[0]), 'a short pause emits a phrase while still recording');
assert.equal(input.flush(), null, 'a completed phrase is not sent again at pause');
assert.equal(phrase.continues, undefined);

const chunks = talk(input, 120);
assert.equal(chunks.length, 2, 'continuous speech is sent without waiting for a pause');
assert.ok(chunks.every((chunk) => chunk.continues), 'input limits never turn a prefix into a command');
assert.ok(chunks.every(({ audio, rate }) => audio.length <= 4.8 * rate + size));
push(input, speech, 3);
assert.ok(input.flush()?.audio.includes(speech[0]), 'the last phrase is flushed when the microphone stops');
assert.equal(input.flush(), null);

const split = new VoiceSegments(SAMPLE_RATE);
talk(split, 57);
assert.equal(push(split, silence, 3)[0].continues, true);
assert.deepEqual(push(split, silence, 3), [{ boundary: true }], 'silence counts on both sides of the limit');
assert.equal(split.flush(), null);
assert.deepEqual(push(split, silence, 20), []);

const quiet = frame(.0024);
assert.equal(push(input, quiet, 6).length, 0);
const [quietPhrase] = push(input, silence, 7);
assert.ok(quietPhrase?.audio.includes(quiet[0]), 'low-level speech is not discarded as silence');

const noisy = new VoiceSegments(SAMPLE_RATE);
const steady = frame(.004);
assert.equal(push(noisy, steady, 130).length, 0, 'steady noise above the activity floor is not sent for recognition');
assert.equal(noisy.flush(), null, 'the leftover steady noise is discarded at pause');
assert.equal(talk(noisy, 60).length, 1, 'speech over the same noise level is still sent');

assert.equal(cleanTranscript('我看你,'.repeat(30)), '', 'a repeated-phrase loop is discarded');
assert.equal(cleanTranscript('今天我们来讨论语音输入的问题，我看你，我看你，我看你，我看你'),
  '今天我们来讨论语音输入的问题，我看你，我看你，我看你，我看你', 'a short repeat inside real speech is kept');
assert.equal(cleanTranscript('哈哈哈哈哈哈哈哈哈哈哈哈哈哈'), '哈哈哈哈哈哈哈哈哈哈哈哈哈哈', 'laughter is kept');
assert.equal(cleanTranscript(' Hello world. '), 'Hello world.');
assert.equal(cleanTranscript('今天下午3點,我們開會'), '今天下午3点,我们开会', 'Whisper Traditional glyphs are normalized');
assert.equal(cleanTranscript('這個問題我覺得應該再討論一下'), '这个问题我觉得应该再讨论一下');
assert.equal(cleanTranscript(''), '');
assert.equal(cleanTranscript('嗯'), '', 'a lone filler from silence is dropped');
assert.equal(cleanTranscript('嗯，'), '', 'filler plus punctuation is dropped');
assert.equal(cleanTranscript('啊？'), '', 'a questioning filler is dropped');
assert.equal(cleanTranscript('哦哦哦'), '', 'repeated fillers are dropped');
assert.equal(cleanTranscript('停'), '停', 'real one-word commands survive the filter');
assert.equal(cleanTranscript('回车。'), '回车。', 'a punctuated one-word command survives');

(async () => {
  const quietAudio = await prepare(quietPhrase);
  assert.ok(Math.abs(Math.max(...quietAudio) - .0024 * 32) < 1e-6, 'quiet speech is amplified with bounded gain');
  const normal = frame(.4);
  assert.deepEqual(await prepare({ audio: normal, rate: SAMPLE_RATE }), normal, 'normal levels are unchanged');
  const muted = frame(0);
  assert.deepEqual(await prepare({ audio: muted, rate: SAMPLE_RATE }), muted, 'silence is not amplified');
  console.log('ok: live phrase boundaries, bounded silence, quiet speech and final audio flush');
})().catch((err) => { console.error(err); process.exitCode = 1; });

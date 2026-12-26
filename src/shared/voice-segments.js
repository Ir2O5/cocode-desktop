'use strict';

(function (root) {
  const simplify = typeof module !== 'undefined' && module.exports
    ? require('./voice-simplify.js')
    : root.VoiceSimplify;
  const SAMPLE_RATE = 16000;
  const ACTIVITY = .0008;
  const MAX_GAIN = 32;
  const TARGET_PEAK = .2;
  const PRE_ROLL = .24;
  const BREAK = .48;
  const MAX_LENGTH = 4.8;
  // Speech rises and falls from syllable to syllable; steady noise and hum do not.
  // Measured on 80 ms frames: speech peak/floor >= 2.8, steady noise <= 1.04.
  const MIN_DYNAMICS = 1.6;
  const MIN_FRAMES_FOR_DYNAMICS = 6;
  const HALLUCINATION_LOOP = /(.{3,12}?)\1{3,}/gu;

  function level(samples) {
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / Math.max(1, samples.length));
  }

  // Whisper can fall into a loop on noise ("我看你,我看你,..."). Drop output that is
  // mostly one repeated phrase; short natural repeats such as "哈哈哈哈" are kept.
  // Spoken fillers that add nothing to a typed instruction. Kept only when the
  // word is part of a longer phrase ("那个文件" is not removed).
  const FILLER = /(^|[，。！？、\s])(?:嗯+|呃+|额+|啊+|那个|就是说|然后呢)(?=[，。！？、\s]|$)/gu;
  // A recognizer asked to transcribe silence or steady noise answers with a
  // filler ("嗯", "啊") or bare punctuation. Nothing was said, so nothing should
  // reach the prompt; real one-word commands ("停", "回车") are untouched.
  const FILLER_ONLY = /^(?:嗯+|呃+|额+|啊+|哦+|唉+|哎+|那个|就是说|然后呢)+$/u;

  function cleanTranscript(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    const value = simplify ? simplify.toSimplified(raw) : raw;
    const compact = value.replace(/[\s\p{P}]+/gu, '');
    if (!compact || FILLER_ONLY.test(compact)) return '';
    if (compact.length < 12) return value;
    for (const match of compact.matchAll(HALLUCINATION_LOOP)) {
      if (new Set(match[1]).size > 1 && match[0].length >= compact.length * .6) return '';
    }
    // Dictation reads better without filler and stutters; the recognizer's own
    // punctuation and ITN are preserved.
    const cleaned = value
      .replace(FILLER, '$1')
      .replace(/([我你他她它这那就])\1{2,}/gu, '$1$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
    // Everything was filler: report "nothing heard" instead of the raw text.
    return cleaned && cleaned.replace(/[\s\p{P}]+/gu, '') ? cleaned : '';
  }

  class VoiceSegments {
    constructor(rate) {
      this.rate = rate;
      this.reset();
    }

    reset() {
      this.frames = [];
      this.levels = [];
      this.length = 0;
      this.voiced = 0;
      this.quiet = 0;
      this.continuing = false;
    }

    push(samples, rms) {
      if (!samples.length) return null;
      this.frames.push(samples);
      this.levels.push(rms);
      this.length += samples.length;
      if (rms >= ACTIVITY) {
        this.voiced += samples.length;
        this.quiet = 0;
      } else if (!this.voiced && !this.continuing) {
        // Keep the onset of the next word, not minutes of preceding silence.
        while (this.frames.length > 1 && this.length - this.frames[0].length >= PRE_ROLL * this.rate) {
          this.length -= this.frames.shift().length;
          this.levels.shift();
        }
      } else {
        this.quiet += samples.length;
      }
      if ((this.voiced || this.continuing) && (this.quiet >= BREAK * this.rate || this.length >= MAX_LENGTH * this.rate)) {
        // Preserve a pause that straddles the recognizer's input limit.
        const quiet = this.quiet;
        const chunk = this.flush();
        if (chunk?.audio && quiet < BREAK * this.rate) {
          this.quiet = quiet;
          this.continuing = true;
          chunk.continues = true;
        }
        return chunk;
      }
      return null;
    }

    hasSpeech() {
      return this.voiced >= .08 * this.rate;
    }

    // Too short to judge counts as dynamic, so brief words are never discarded.
    hasDynamics() {
      if (this.levels.length < MIN_FRAMES_FOR_DYNAMICS) return true;
      const sorted = [...this.levels].sort((a, b) => a - b);
      const floor = Math.max(sorted[Math.floor(sorted.length * .1)], 1e-6);
      return sorted[sorted.length - 1] / floor >= MIN_DYNAMICS;
    }

    flush() {
      // The last word can land exactly at the limit. Close the sentence
      // without sending another (silent) buffer to the recognizer.
      let output = this.continuing ? { boundary: true } : null;
      if (this.hasSpeech() && this.hasDynamics()) {
        const audio = new Float32Array(this.length);
        let offset = 0;
        for (const frame of this.frames) { audio.set(frame, offset); offset += frame.length; }
        output = { audio, rate: this.rate };
      }
      this.reset();
      return output;
    }
  }

  async function prepare({ audio, rate }) {
    if (rate !== SAMPLE_RATE) {
      const context = new OfflineAudioContext(1, Math.ceil(audio.length * SAMPLE_RATE / rate), SAMPLE_RATE);
      const buffer = context.createBuffer(1, audio.length, rate);
      buffer.copyToChannel(audio, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.start();
      audio = (await context.startRendering()).getChannelData(0);
    }
    let peak = 0;
    for (const sample of audio) peak = Math.max(peak, Math.abs(sample));
    // Boost quiet speech before inference, without amplifying silence or clipping.
    if (peak > 0 && peak < TARGET_PEAK) {
      const gain = Math.min(MAX_GAIN, TARGET_PEAK / peak);
      audio = audio.map((sample) => sample * gain);
    }
    return audio;
  }

  const api = { SAMPLE_RATE, VoiceSegments, level, prepare, cleanTranscript };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceSegments = api;
})(typeof window === 'undefined' ? globalThis : window);

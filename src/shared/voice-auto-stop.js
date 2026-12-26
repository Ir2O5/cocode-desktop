'use strict';

/*
 * "Stop when the user stops talking" for voice input. Pure state machine so
 * the UI can keep the microphone open without a timer drifting: every audio
 * block is classified as speech or silence, silence accumulates, and only a
 * run that has already produced speech can stop. Default is off; the settings
 * switch decides whether the renderer uses it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceAutoStop = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_THRESHOLD = 0.12;
  const DEFAULT_HOLD_MS = 2500;

  /**
   * @param {{hadSpeech:boolean, quietMs:number}} state
   * @param {number} amplitude 0..1 level of this block
   * @param {number} blockMs duration of this block
   * @returns {{hadSpeech:boolean, quietMs:number, stop:boolean}}
   */
  function nextQuiet(state, amplitude, blockMs, { threshold = DEFAULT_THRESHOLD, holdMs = DEFAULT_HOLD_MS } = {}) {
    const prev = state || { hadSpeech: false, quietMs: 0 };
    const level = Number(amplitude) || 0;
    if (level >= threshold) return { hadSpeech: true, quietMs: 0, stop: false };
    if (!prev.hadSpeech) return { hadSpeech: false, quietMs: 0, stop: false };
    const quietMs = (Number(prev.quietMs) || 0) + Math.max(0, Number(blockMs) || 0);
    return { hadSpeech: true, quietMs, stop: quietMs >= holdMs };
  }

  return { nextQuiet, DEFAULT_THRESHOLD, DEFAULT_HOLD_MS };
});

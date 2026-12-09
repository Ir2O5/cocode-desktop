'use strict';

/*
 * Where the next recognized phrase goes.
 *
 * A selection captured when recording starts used to be kept for the whole
 * run. Selecting all before dictating therefore replaced the complete draft
 * with the first phrase, which reads as "starting voice input again cleared my
 * text". Dictation appends to a full selection instead.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceRange = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function number(value, fallback) {
    return Number.isFinite(value) ? value : fallback;
  }

  function insertionRange(input, run) {
    const value = String(input.value ?? '');
    const draft = String(run.draft ?? '');
    const edited = value !== draft;
    const length = value.length;
    let start = edited ? number(input.selectionStart, length) : number(run.insertAt, length);
    let end = edited ? start : number(run.replaceTo, start);
    start = Math.max(0, Math.min(length, start));
    end = Math.max(start, Math.min(length, end));
    if (!edited && draft && start === 0 && end >= draft.length) {
      start = end = draft.length;
    }
    return { start, end, edited };
  }

  return { insertionRange };
});

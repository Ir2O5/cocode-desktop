'use strict';

/*
 * Which language the local recognizer should expect.
 *
 * The interface language is not the spoken language: an English UI with a
 * Chinese system is common here, and forcing Whisper to English turned Chinese
 * speech into English hallucination. Follow the system locale by default and
 * let Settings › Security override it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceLanguage = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function normalize(value) {
    return value === 'zh' || value === 'en' ? value : 'auto';
  }

  function whisperLanguage(setting, locale) {
    const choice = normalize(setting);
    if (choice === 'zh') return 'chinese';
    if (choice === 'en') return 'english';
    return /^zh(?:[-_]|$)/i.test(String(locale || '')) ? 'chinese' : 'english';
  }

  return { normalize, whisperLanguage };
});

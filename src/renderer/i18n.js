'use strict';

/**
 * Small i18n layer for the renderer.
 *
 * Chinese source strings are the keys, so a missing translation degrades to the
 * Chinese text instead of showing a raw key. `tr()` calls are resolved when the
 * page loads; switching the language reloads the window so module-level tables
 * (settings tabs, permission labels…) are rebuilt in the new language.
 */
(function () {
  const EN = window.I18N_EN || {};
  let lang = window.__COCODE_LANG__ === 'en' ? 'en' : 'zh';

  function format(text, params) {
    if (params === undefined || params === null) return text;
    const positional = Array.isArray(params) || typeof params !== 'object';
    const values = positional && !Array.isArray(params) ? [params] : params;
    return String(text).replace(/\{(\w+)\}/g, (m, k) => {
      const v = positional ? values[Number(k)] : values[k];
      return v === undefined || v === null ? m : String(v);
    });
  }

  function t(text, params) {
    if (typeof text !== 'string' || !text) return text;
    const src = lang === 'en' && Object.prototype.hasOwnProperty.call(EN, text) ? EN[text] : text;
    return format(src, params);
  }

  /** Translate static markup marked with data-i18n* attributes. */
  function apply(root = document) {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.getAttribute('data-i18n'));
    for (const el of root.querySelectorAll('[data-i18n-title]')) el.setAttribute('title', t(el.getAttribute('data-i18n-title')));
    for (const el of root.querySelectorAll('[data-i18n-placeholder]')) el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
  }

  function setLang(next) {
    const value = next === 'en' ? 'en' : 'zh';
    if (value === lang) return Promise.resolve();
    lang = value;
    return window.agent
      .updateSettings({ language: value })
      .then(() => window.location.reload())
      .catch((err) => {
        lang = window.__COCODE_LANG__ === 'en' ? 'en' : 'zh';
        throw err;
      });
  }

  window.I18N = {
    get lang() {
      return lang;
    },
    get isEnglish() {
      return lang === 'en';
    },
    t,
    apply,
    setLang,
    format,
    locale: () => (lang === 'en' ? 'en-US' : 'zh-CN')
  };
})();

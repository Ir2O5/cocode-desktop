'use strict';

/*
 * Text that reaches the screen from an engine or the gateway must not show
 * internal model identifiers: routing ids, the engine's provider prefix, or an
 * upstream vendor's own model name quoted in a "model not found" error. Users
 * see the picker's display name.
 *
 * Pure functions, no DOM: the same file runs in the page and in the tests.
 */
(function (root) {
  // Engine / router provider prefixes in front of a model id.
  const PREFIX_RE = /\b(?:anthropic|openai|google|gemini|deepseek|openrouter|azure|bedrock|vertex|cocode|cocode-claude)\/(?=[\w.-])/gi;

  // Any error about an unknown or unavailable model: its text names the model the
  // router tried, which may be an upstream name the catalog never shows.
  const MODEL_ERROR_RE = /model[_ ]?not[_ ]?found|unknown model|invalid model|no such model|model .{0,80}(?:does not exist|not exist|is not available|not supported|unavailable)|模型不存在|无可用渠道|no available channel/i;

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /**
   * @param {string} text
   * @param {Array<{id:string, displayName?:string}>} models  the catalog
   */
  function scrub(text, models) {
    let out = String(text || '');
    if (!out) return out;
    if (MODEL_ERROR_RE.test(out)) return '所选模型暂时不可用，请换一个模型或稍后再试。';
    out = out.replace(PREFIX_RE, '');
    // Longest id first, so `x-tiered` is not left half-replaced by `x`.
    const list = (models || []).filter((m) => m && m.id).sort((a, b) => b.id.length - a.id.length);
    for (const m of list) {
      const name = m.displayName || m.id;
      if (name === m.id) continue;
      out = out.replace(new RegExp(`(^|[^\\w.-])${escapeRe(m.id)}(?![\\w.-])`, 'g'), `$1${name}`);
    }
    // An id saved before the public rename is the same model, not a different
    // one. Exact-match replacement above cannot see it because the old id is
    // not in the current list; compare normalized keys so no internal id
    // reaches the transcript.
    const byKey = new Map();
    for (const m of list) {
      const key = norm(m.id);
      if (key) byKey.set(key, m);
    }
    out = out.replace(/[A-Za-z0-9][A-Za-z0-9._-]*/g, (token) => {
      const m = byKey.get(norm(token));
      return m ? (m.displayName || m.id) : token;
    });
    return out;
  }

  const ROUTE_SUFFIX_RE = /^(?:tiered|xhigh|high|medium|low|latest|\d{4}|\d{8})$/;
  // Route prefixes, separators and case do not make a different model.
  const norm = (s) => String(s || '').toLowerCase().replace(/^official\/(?=gemini-)/, 'official-')
    .replace(/^.*[/:]/, '').replace(/[^a-z0-9]/g, '');

  /** Whether two ids name the same model under different spellings/aliases. */
  function sameModelId(a, b) {
    if (!a || !b) return false;
    return norm(a) === norm(b);
  }

  /**
   * An id stored on this computer before the server switched to public names
   * maps to the public id in the current list. Exact match first, then the
   * longest public name the old id starts with (a route suffix could be left
   * over). Unknown ids come back unchanged: the gateway still accepts them.
   */
  function matchModelId(id, models) {
    if (!id || !Array.isArray(models) || !models.length) return id;
    if (models.some((m) => m.id === id)) return id;
    const want = norm(id);
    if (!want) return id;
    let best = null;
    for (const m of models) {
      const n = norm(m.id);
      if (!n) continue;
      if (n === want) return m.id;
      // Only a route suffix may be left over; a shorter model name is not a match.
      if (want.startsWith(n) && ROUTE_SUFFIX_RE.test(want.slice(n.length)) && (!best || n.length > norm(best.id).length)) best = m;
    }
    return best ? best.id : id;
  }

  const api = { scrub, matchModelId, sameModelId, modelKey: norm, MODEL_ERROR_RE };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PublicText = api;
})(typeof window !== 'undefined' ? window : globalThis);

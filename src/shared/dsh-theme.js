'use strict';

/*
 * DSH colour themes → CoCode colour variables.
 *
 * DSH themes (dafy-whale-theme, dsh-theme-kit, …) set `--dsw-alias-*` /
 * `--dsw-specific-*` tokens, either per scheme ({light, dark}) or as one value
 * with a fixed colorScheme. CoCode only takes the colours, as data: every value
 * is checked to be a plain colour expression, so a theme file cannot smuggle in
 * rules, url() requests or anything else that is not a colour.
 *
 * Theme file (<CONFIG_DIR>/themes/*.json):
 *   { "id": "dafy", "name": "蓝色大肥鱼", "colorScheme": "light" | "dark" (optional),
 *     "tokens": { "--dsw-alias-bg-base": { "light": "#E9F3FC", "dark": "#0A1428" }, "--bg": "#fff", … } }
 * Keys may be DSH tokens or CoCode's own variables (VARS below).
 *
 * Browser global: window.DshTheme. Node: module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DshTheme = api;
})(typeof self !== 'undefined' ? self : this, function () {
  /** CoCode variable → DSH tokens that can supply it, first match wins. */
  const MAP = {
    '--bg': ['--dsw-alias-bg-base'],
    '--bg-sidebar': ['--dsw-specific-sidebar-fill', '--dsw-alias-bg-layer-2'],
    '--bg-elev': ['--dsw-alias-bg-overlay', '--dsw-alias-bg-layer-1'],
    '--bg-subtle': ['--dsw-alias-bg-layer-1'],
    '--bg-hover': ['--dsw-alias-interactive-bg-hover', '--dsw-specific-sidebar-nav-item-hover'],
    '--bg-active': ['--dsw-alias-interactive-bg-active', '--dsw-specific-sidebar-nav-item-active'],
    '--bg-user': ['--dsw-specific-bubble', '--dsw-alias-bg-layer-2'],
    '--bg-code': ['--dsw-alias-markdown-code-block', '--dsw-alias-bg-layer-1'],
    '--text': ['--dsw-alias-label-primary', '--dsw-alias-text-primary'],
    '--text-2': ['--dsw-alias-label-secondary', '--dsw-alias-text-secondary'],
    '--text-3': ['--dsw-alias-label-tertiary', '--dsw-alias-text-tertiary', '--dsw-alias-label-caption'],
    '--border': ['--dsw-alias-border-l1'],
    '--border-strong': ['--dsw-alias-border-l2'],
    '--accent': ['--dsw-alias-button-primary-fill', '--dsw-alias-brand-primary'],
    '--accent-text': ['--dsw-alias-label-primary-foreground'],
    '--link': ['--dsw-alias-brand-text', '--dsw-alias-brand-primary'],
    '--green': ['--dsw-alias-state-success-primary'],
    '--red': ['--dsw-alias-state-error-primary'],
    '--amber': ['--dsw-alias-state-warn-primary']
  };
  const VARS = Object.keys(MAP);

  // Colour expressions only: hex, rgb()/hsl()/oklch()/color-mix(), named colours.
  // No quotes, braces, semicolons, url(), var() or anything that loads a resource.
  const SAFE_VALUE = /^[#a-zA-Z0-9(),.%\s/+-]{1,80}$/;
  const FORBIDDEN = /url|image|expression|attr|var|env|import|\\/i;

  function cleanValue(v) {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    return SAFE_VALUE.test(s) && !FORBIDDEN.test(s) ? s : null;
  }

  /** One token value → { light, dark } (either may be null). */
  function split(v, scheme) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return { light: cleanValue(v.light), dark: cleanValue(v.dark) };
    }
    const c = cleanValue(v);
    if (scheme === 'light') return { light: c, dark: null };
    if (scheme === 'dark') return { light: null, dark: c };
    return { light: c, dark: c };
  }

  /**
   * Parse a theme file. Returns { id, name, colorScheme, light, dark } where
   * light / dark map CoCode variables to values. Throws with a readable reason.
   */
  function normalize(raw, fallbackId) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('主题文件不是一个 JSON 对象');
    const id = String(raw.id || fallbackId || '').trim().replace(/[^\w.-]/g, '-').slice(0, 64);
    if (!id) throw new Error('主题文件缺少 id');
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 40) : id;
    const colorScheme = raw.colorScheme === 'light' || raw.colorScheme === 'dark' ? raw.colorScheme : null;
    const tokens = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {};

    const light = {};
    const dark = {};
    for (const cocodeVar of VARS) {
      // CoCode's own variable written directly wins over a mapped DSH token.
      const sources = [cocodeVar, ...MAP[cocodeVar]];
      for (const key of sources) {
        if (!(key in tokens)) continue;
        const v = split(tokens[key], colorScheme);
        if (v.light && !(cocodeVar in light)) light[cocodeVar] = v.light;
        if (v.dark && !(cocodeVar in dark)) dark[cocodeVar] = v.dark;
      }
    }
    if (!Object.keys(light).length && !Object.keys(dark).length) throw new Error('主题文件里没有可用的颜色');
    return { id, name, colorScheme, light, dark };
  }

  /** Check an already-normalized theme again (e.g. one read back from disk). */
  function revalidate(theme) {
    const t = theme && typeof theme === 'object' ? theme : {};
    const light = t.light && typeof t.light === 'object' ? t.light : {};
    const dark = t.dark && typeof t.dark === 'object' ? t.dark : {};
    const tokens = {};
    for (const v of VARS) {
      if (v in light || v in dark) tokens[v] = { light: light[v] || null, dark: dark[v] || null };
    }
    return normalize({ id: t.id, name: t.name, colorScheme: t.colorScheme, tokens });
  }

  function block(selector, vars) {
    const body = Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`).join('\n');
    return body ? `${selector} {\n${body}\n}\n` : '';
  }

  /**
   * CSS for a normalized theme, scoped to :root[data-plugin-theme="<id>"] so it
   * layers over style.css without touching it. More specific than the built-in
   * :root[data-theme="…"] rules, and ordered so the dark block wins in dark mode.
   */
  function css(theme) {
    const root = `:root[data-plugin-theme="${theme.id}"]`;
    return [
      block(`${root}:not([data-theme="dark"])`, theme.light),
      block(`${root}[data-theme="dark"]`, theme.dark),
      Object.keys(theme.dark).length
        ? `@media (prefers-color-scheme: dark) {\n${block(`${root}[data-theme="system"]`, theme.dark)}}\n`
        : ''
    ].join('');
  }

  return { normalize, revalidate, css, cleanValue, MAP, VARS };
});

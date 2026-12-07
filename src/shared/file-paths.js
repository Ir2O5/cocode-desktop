'use strict';

/*
 * One place that turns a path written in a conversation into a real filesystem
 * path.
 *
 * Agents write `~/...`, absolute paths, Windows drive paths and workspace-relative
 * paths in the same transcript. Prefixing everything with the workspace made every
 * `~/…` reference resolve to `<cwd>/~/…`, so the viewer reported files that plainly
 * exist as missing (2026-11-06).
 *
 * Loaded by the renderer as a plain <script> and by the main process through
 * require(), so both sides agree on the answer.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FilePaths = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

  /** `~/x`, `~\x` → the user's home directory. */
  function expandHome(target, home) {
    const p = String(target == null ? '' : target).trim();
    const base = String(home == null ? '' : home).trim().replace(/[\\/]+$/, '');
    if (p === '~') return base || p;
    if (!/^~[\\/]/.test(p) || !base) return p;
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
    return `${base}${sep}${p.slice(2).replace(/[\\/]/g, sep)}`;
  }

  function isAbsolute(p) {
    return ABSOLUTE.test(String(p == null ? '' : p).trim());
  }

  /**
   * Resolve a conversation path against the workspace (`cwd`) and the user's
   * home directory. Absolute paths — including `~` — are returned untouched by
   * the cwd step, which is the whole point: only true relative paths get a
   * prefix.
   */
  function resolve(target, cwd, home) {
    let p = String(target == null ? '' : target).trim();
    if (!p) return '';
    if (/^file:\/\//i.test(p)) {
      try {
        p = decodeURIComponent(new URL(p).pathname).replace(/^\/([A-Za-z]:[\\/])/, '$1');
      } catch (_) { /* keep as written */ }
    }
    // `src/app.js:42` and `src/app.js:42:7` name a location inside a file. A
    // Windows drive (`C:\…`) never matches because it needs digits.
    p = p.replace(/#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/i, '').replace(/(?::\d+){1,2}$/, '');
    if (/%[0-9a-f]{2}/i.test(p)) {
      try { p = decodeURIComponent(p); } catch (_) { /* keep as written */ }
    }
    p = expandHome(p, home);
    if (ABSOLUTE.test(p)) return p;
    const base = String(cwd == null ? '' : cwd).trim().replace(/[\\/]+$/, '');
    if (!base) return p;
    return `${base}/${p.replace(/^\.\//, '')}`;
  }

  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');

  /**
   * Absolute file paths a conversation actually touched: files it wrote or
   * edited, read, passed to tools, or listed as outputs. Newest last.
   */
  function touchedPaths(view) {
    const out = [];
    const add = (p) => { if (typeof p === 'string' && p.length < 1024 && ABSOLUTE.test(p.trim())) out.push(p.trim()); };
    const walk = (v, depth) => {
      if (depth > 4 || v == null) return;
      if (typeof v === 'string') add(v);
      else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
      else if (typeof v === 'object') Object.values(v).forEach((x) => walk(x, depth + 1));
    };
    for (const o of (view && view.outputs) || []) add(o && o.path);
    for (const turn of (view && view.turns) || []) {
      for (const item of turn.items || []) {
        for (const c of item.changes || []) add(c && c.path);
        for (const a of item.commandActions || []) add(a && a.path);
        if (item.arguments && typeof item.arguments === 'object') walk(item.arguments, 0);
      }
    }
    return out;
  }

  /**
   * `resolve`, but a relative path that names a file this conversation touched
   * outside the workspace (`报告.md` written to the Desktop) opens that file
   * instead of a non-existent `<workspace>/报告.md`. A path that does match a
   * touched file inside the workspace keeps the workspace answer.
   */
  function resolveIn(target, view, home) {
    const cwd = view && view.cwd;
    const direct = resolve(target, cwd, home);
    const written = String(target == null ? '' : target).trim();
    if (!direct || /^file:\/\//i.test(written) || ABSOLUTE.test(expandHome(written, home))) return direct;
    const known = touchedPaths(view);
    if (!known.length) return direct;
    const insensitive = /^[A-Za-z]:/.test(direct) || /^[A-Za-z]:/.test(known[0]);
    const key = (p) => (insensitive ? norm(p).toLowerCase() : norm(p));
    const want = key(direct);
    if (known.some((p) => key(p) === want)) return direct;
    const rel = key(direct.slice(String(cwd || '').replace(/[\\/]+$/, '').length)).replace(/^\/?/, '/');
    if (rel === '/') return direct;
    for (let i = known.length - 1; i >= 0; i--) if (key(known[i]).endsWith(rel)) return known[i];
    return direct;
  }

  return { resolve, resolveIn, touchedPaths, expandHome, isAbsolute };
});

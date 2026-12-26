'use strict';

/*
 * Built-in colour themes (设置 › 外观 › 配色主题).
 *
 * One source for every surface: the main window, the file and browser windows
 * (data-palette on :root plus a generated <style>), and the screen-control
 * windows that float over other apps (floatCss, inserted by the main process).
 * Rules that are not plain colour tokens live in renderer/themes.css.
 *
 * The choice is stored in settings.pluginTheme as "builtin:<key>", so a built-in
 * theme and a plugin theme can never be active together. '' is 素墨, the stock
 * colours of style.css, and needs no override.
 *
 * Browser global: window.ColorThemes. Node: module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ColorThemes = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const PREFIX = 'builtin:';
  const STOCK = { key: 'ink', name: '素墨', id: '' };

  const THEMES = [
    {
      key: 'terracotta',
      name: '赤陶',
      light: {
        '--bg': '#fcfbf8',
        '--bg-sidebar': '#f6f4ee',
        '--bg-elev': '#ffffff',
        '--bg-subtle': '#f6f4ee',
        '--bg-hover': 'rgba(61, 57, 41, 0.06)',
        '--bg-active': 'rgba(61, 57, 41, 0.09)',
        '--bg-user': '#f4efe5',
        '--bg-code': '#f8f6f1',
        '--text': '#1f1e1b',
        '--text-2': '#504e48',
        '--text-3': '#625f57',
        '--border': 'rgba(61, 57, 41, 0.12)',
        '--border-strong': 'rgba(61, 57, 41, 0.21)',
        '--sugg-halo': 'rgba(217, 119, 87, 0.045)',
        '--accent': '#e08e70',
        '--accent-text': '#24120b',
        '--link': '#b0522f',
        '--green': '#4a6d36',
        '--red': '#b3261e',
        '--amber': '#8f5b10',
        '--warn-bg': '#f6ead6',
        '--warn-text': '#6b4a18',
        '--warn-border': 'rgba(143, 91, 16, 0.24)',
        '--diff-add-bg': 'rgba(90, 125, 62, 0.13)',
        '--diff-del-bg': 'rgba(179, 38, 30, 0.09)',
        '--shadow': '0 8px 28px rgba(61, 48, 32, 0.13), 0 1px 3px rgba(61, 48, 32, 0.08)'
      },
      dark: {
        '--bg': '#262624',
        '--bg-sidebar': '#1f1e1d',
        '--bg-elev': '#30302e',
        '--bg-subtle': '#32312e',
        '--bg-hover': 'rgba(245, 240, 225, 0.06)',
        '--bg-active': 'rgba(245, 240, 225, 0.11)',
        '--bg-user': '#3a3833',
        '--bg-code': '#1c1b1a',
        '--text': '#f0eee6',
        '--text-2': '#bbb8ac',
        '--text-3': '#a29f94',
        '--border': 'rgba(245, 240, 225, 0.1)',
        '--border-strong': 'rgba(245, 240, 225, 0.19)',
        '--sugg-halo': 'rgba(217, 119, 87, 0.04)',
        '--accent': '#d97757',
        '--accent-text': '#24120b',
        '--link': '#eb9f84',
        '--green': '#a5bd86',
        '--red': '#f28b7d',
        '--amber': '#e3b265',
        '--warn-bg': '#3b3021',
        '--warn-text': '#eed7ae',
        '--warn-border': 'rgba(238, 215, 174, 0.17)',
        '--diff-add-bg': 'rgba(150, 180, 110, 0.14)',
        '--diff-del-bg': 'rgba(242, 110, 90, 0.13)',
        '--shadow': '0 10px 32px rgba(0, 0, 0, 0.46), 0 1px 3px rgba(0, 0, 0, 0.36)'
      }
    },
    {
      key: 'azure',
      name: '晴蓝',
      light: {
        '--bg': '#fbfdff',
        '--bg-sidebar': '#edf3fe',
        '--bg-elev': '#ffffff',
        '--bg-subtle': '#edf3fe',
        '--bg-hover': 'rgba(38, 82, 168, 0.06)',
        '--bg-active': 'rgba(65, 118, 230, 0.15)',
        '--bg-user': '#e0ebff',
        '--bg-code': '#f4f8ff',
        '--text': '#0f1a2e',
        '--text-2': '#43526c',
        '--text-3': '#56647d',
        '--border': 'rgba(38, 72, 140, 0.12)',
        '--border-strong': 'rgba(38, 72, 140, 0.22)',
        '--sugg-halo': 'rgba(65, 118, 230, 0.04)',
        '--accent': '#396bd6',
        '--accent-text': '#ffffff',
        '--link': '#2b5fcf',
        '--green': '#12753f',
        '--red': '#c92a36',
        '--amber': '#94590a',
        '--warn-bg': '#fbf1dd',
        '--warn-text': '#6b4c12',
        '--warn-border': 'rgba(148, 89, 10, 0.22)',
        '--diff-add-bg': 'rgba(19, 140, 75, 0.1)',
        '--diff-del-bg': 'rgba(201, 42, 54, 0.08)',
        '--shadow': '0 8px 28px rgba(28, 56, 112, 0.14), 0 1px 3px rgba(28, 56, 112, 0.08)'
      },
      dark: {
        '--bg': '#171c26',
        '--bg-sidebar': '#11151d',
        '--bg-elev': '#202734',
        '--bg-subtle': '#222a39',
        '--bg-hover': 'rgba(183, 208, 255, 0.07)',
        '--bg-active': 'rgba(122, 170, 255, 0.17)',
        '--bg-user': '#283750',
        '--bg-code': '#10141c',
        '--text': '#e8eefa',
        '--text-2': '#aab7cd',
        '--text-3': '#8a98b0',
        '--border': 'rgba(183, 208, 255, 0.11)',
        '--border-strong': 'rgba(183, 208, 255, 0.2)',
        '--sugg-halo': 'rgba(122, 170, 255, 0.045)',
        '--accent': '#7aaaff',
        '--accent-text': '#0b1a36',
        '--link': '#8db6ff',
        '--green': '#5fd39a',
        '--red': '#ff8a8a',
        '--amber': '#f2bd5c',
        '--warn-bg': '#352e20',
        '--warn-text': '#f0dbb0',
        '--warn-border': 'rgba(240, 219, 176, 0.16)',
        '--diff-add-bg': 'rgba(95, 211, 154, 0.12)',
        '--diff-del-bg': 'rgba(255, 120, 120, 0.12)',
        '--shadow': '0 10px 32px rgba(2, 6, 16, 0.55), 0 1px 3px rgba(2, 6, 16, 0.42)'
      }
    },
    {
      key: 'violet',
      name: '罗兰',
      light: {
        '--bg': '#fcfcfe',
        '--bg-sidebar': '#efeff7',
        '--bg-elev': '#ffffff',
        '--bg-subtle': '#efeff7',
        '--bg-hover': 'rgba(78, 78, 134, 0.07)',
        '--bg-active': 'rgba(150, 150, 200, 0.28)',
        '--bg-user': '#c0c0de',
        '--bg-code': '#f6f6fb',
        '--text': '#1d1d30',
        '--text-2': '#4b4b65',
        '--text-3': '#5b5b77',
        '--border': 'rgba(78, 78, 134, 0.14)',
        '--border-strong': 'rgba(78, 78, 134, 0.26)',
        '--sugg-halo': 'rgba(192, 192, 222, 0.12)',
        '--accent': '#54548c',
        '--accent-text': '#ffffff',
        '--link': '#4f4fa3',
        '--green': '#2b7350',
        '--red': '#b83248',
        '--amber': '#8a5a14',
        '--warn-bg': '#f7eedf',
        '--warn-text': '#694b18',
        '--warn-border': 'rgba(138, 90, 20, 0.22)',
        '--diff-add-bg': 'rgba(43, 128, 88, 0.11)',
        '--diff-del-bg': 'rgba(184, 50, 72, 0.09)',
        '--shadow': '0 8px 28px rgba(48, 48, 92, 0.15), 0 1px 3px rgba(48, 48, 92, 0.08)'
      },
      dark: {
        '--bg': '#1e1e2a',
        '--bg-sidebar': '#171721',
        '--bg-elev': '#282837',
        '--bg-subtle': '#2a2a3a',
        '--bg-hover': 'rgba(192, 192, 222, 0.08)',
        '--bg-active': 'rgba(192, 192, 222, 0.16)',
        '--bg-user': '#3b3b54',
        '--bg-code': '#15151e',
        '--text': '#eeeef7',
        '--text-2': '#b6b6ce',
        '--text-3': '#9b9bb6',
        '--border': 'rgba(192, 192, 222, 0.13)',
        '--border-strong': 'rgba(192, 192, 222, 0.24)',
        '--sugg-halo': 'rgba(192, 192, 222, 0.045)',
        '--accent': '#c0c0de',
        '--accent-text': '#1d1d30',
        '--link': '#b3b3f0',
        '--green': '#8fcfae',
        '--red': '#f393a2',
        '--amber': '#e6bc79',
        '--warn-bg': '#363023',
        '--warn-text': '#ecdab4',
        '--warn-border': 'rgba(236, 218, 180, 0.16)',
        '--diff-add-bg': 'rgba(143, 207, 174, 0.12)',
        '--diff-del-bg': 'rgba(243, 130, 148, 0.13)',
        '--shadow': '0 10px 32px rgba(6, 6, 16, 0.52), 0 1px 3px rgba(6, 6, 16, 0.4)'
      }
    },
    {
      key: 'starlight',
      name: '星芒',
      light: {
        '--bg': '#ffffff',
        '--bg-sidebar': '#f7f5fa',
        '--bg-elev': '#ffffff',
        '--bg-subtle': '#f4f1f8',
        '--bg-hover': 'rgba(90, 50, 140, 0.06)',
        '--bg-active': '#ece3fb',
        '--bg-user': '#ece3fb',
        '--bg-code': '#faf9fc',
        '--text': '#1f1f1f',
        '--text-2': '#444746',
        '--text-3': '#5b5a62',
        '--border': 'rgba(70, 45, 105, 0.12)',
        '--border-strong': 'rgba(70, 45, 105, 0.22)',
        '--sugg-halo': 'rgba(155, 114, 203, 0.06)',
        '--accent': '#7438d2',
        '--accent-text': '#ffffff',
        '--link': '#7438d2',
        '--green': '#146c2e',
        '--red': '#b3261e',
        '--amber': '#8a5a00',
        '--warn-bg': '#fdf3dc',
        '--warn-text': '#664700',
        '--warn-border': 'rgba(138, 90, 0, 0.22)',
        '--diff-add-bg': 'rgba(20, 108, 46, 0.1)',
        '--diff-del-bg': 'rgba(179, 38, 30, 0.08)',
        '--shadow': '0 8px 28px rgba(70, 40, 110, 0.13), 0 1px 3px rgba(70, 40, 110, 0.08)'
      },
      dark: {
        '--bg': '#131314',
        '--bg-sidebar': '#1b1a1e',
        '--bg-elev': '#1f1e22',
        '--bg-subtle': '#29272d',
        '--bg-hover': 'rgba(230, 220, 245, 0.07)',
        '--bg-active': '#3a2c55',
        '--bg-user': '#3a2c55',
        '--bg-code': '#0e0e0f',
        '--text': '#e3e3e3',
        '--text-2': '#c6c4ca',
        '--text-3': '#aaa7b1',
        '--border': 'rgba(230, 220, 245, 0.11)',
        '--border-strong': 'rgba(230, 220, 245, 0.2)',
        '--sugg-halo': 'rgba(155, 114, 203, 0.06)',
        '--accent': '#c597ff',
        '--accent-text': '#240a4a',
        '--link': '#c597ff',
        '--green': '#6dd58c',
        '--red': '#f2b8b5',
        '--amber': '#fdd663',
        '--warn-bg': '#35301f',
        '--warn-text': '#f3dfae',
        '--warn-border': 'rgba(243, 223, 174, 0.16)',
        '--diff-add-bg': 'rgba(109, 213, 140, 0.12)',
        '--diff-del-bg': 'rgba(242, 120, 110, 0.14)',
        '--shadow': '0 10px 32px rgba(0, 0, 0, 0.55), 0 1px 3px rgba(0, 0, 0, 0.42)'
      }
    }
  ].map((t) => ({ ...t, id: PREFIX + t.key }));

  /** Settings value → theme, or null for the stock colours and plugin themes. */
  function find(id) {
    return THEMES.find((t) => t.id === id) || null;
  }

  function vars(map) {
    return Object.entries(map).map(([k, v]) => `${k}:${v}`).join(';');
  }

  /** The file links drawn over plugin pages use their own variable (plugin-stage.js). */
  const tokens = (map) => ({ ...map, '--cocode-file-link': map['--link'] });

  function css(theme) {
    const root = `:root[data-palette="${theme.key}"]`;
    return [
      `${root}:not([data-theme="dark"]){${vars(tokens(theme.light))}}`,
      `${root}[data-theme="dark"]{${vars(tokens(theme.dark))}}`,
      `@media (prefers-color-scheme: dark){${root}[data-theme="system"]{${vars(tokens(theme.dark))}}}`
    ].join('\n');
  }

  /** Paint a page in the chosen theme. Safe to call on every settings change. */
  function apply(doc, id) {
    const theme = find(id);
    const key = theme ? theme.key : '';
    const root = doc.documentElement;
    if ((root.dataset.palette || '') === key) return;
    let el = doc.getElementById('color-theme');
    if (!el) {
      el = doc.createElement('style');
      el.id = 'color-theme';
      doc.head.appendChild(el);
    }
    el.textContent = theme ? css(theme) : '';
    if (theme) root.dataset.palette = key;
    else delete root.dataset.palette;
  }

  /** What a window shows before its page has painted. */
  function windowBackground(id, dark) {
    const theme = find(id);
    if (!theme) return dark ? '#181818' : '#ffffff';
    return theme[dark ? 'dark' : 'light']['--bg'];
  }

  /** Same colours under the names used by main/screen-hud-page.cjs. */
  function floatVars(map) {
    return vars({
      '--surface': map['--bg-elev'], '--surface-2': map['--bg'],
      '--ink': map['--text'], '--ink-2': map['--text-2'], '--ink-3': map['--text-3'],
      '--fill': map['--bg-hover'], '--fill-2': map['--bg-active'], '--line': map['--border'],
      '--red': map['--red'], '--amber': map['--amber'],
      '--solid': map['--accent'], '--on-solid': map['--accent-text']
    });
  }

  function floatCss(id) {
    const theme = find(id);
    if (!theme) return '';
    // Doubled :root: inserted style sheets come before the page's own.
    return `:root:root{${floatVars(theme.light)}}@media (prefers-color-scheme: dark){:root:root{${floatVars(theme.dark)}}}`;
  }

  return { THEMES, STOCK, PREFIX, find, css, apply, windowBackground, floatCss };
});

'use strict';

/*
 * Release content for the one-time "What's New" notice, plus the rule that
 * decides when it should open. Loaded by the renderer as a plain <script> and
 * by tests through require().
 *
 * When bumping package.json for a release, add that version here so the notice
 * works offline on first launch after an update. The updater's latest.json
 * notes are only a fallback for builds that do not have a bundled entry yet.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReleaseNotes = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/;

  const RELEASES = {
    '2.3.6': {
      version: '2.3.6',
      headline: { zh: 'CoCode 2.3.6 已就绪', en: 'CoCode 2.3.6 is ready' },
      summary: {
        zh: '升级模型菜单、搜索与语音体验，并上线侧边提问与接管模式。',
        en: 'A fresh model menu, better search and voice, plus side-panel questions and takeover.'
      },
      installSummary: {
        zh: '安装完成。以下是这一版的新内容。',
        en: 'Installation complete. Here’s what’s new in this version.'
      },
      sections: [
        {
          title: { zh: '新配色', en: 'New colour themes' },
          text: {
            zh: '新增赤陶、晴蓝、罗兰、星芒四套配色。',
            en: 'Terracotta, Azure, Violet and Starlight join the lineup.'
          }
        },
        {
          title: { zh: '侧边提问', en: 'Ask from the side panel' },
          text: {
            zh: '选中回复中的任意文字即可在侧边栏追问，不打断当前对话。',
            en: 'Select any text in a reply and follow up in the side panel without leaving the conversation.'
          }
        },
        {
          title: { zh: '模型菜单焕新', en: 'A refreshed model menu' },
          text: {
            zh: '最近使用、分区筛选、单行价格与折扣倍率，选模型更直观。',
            en: 'Recent models, section filters, single-line pricing and discount multipliers make choosing a model faster.'
          }
        },
        {
          title: { zh: '提示词与原生工具', en: 'Prompts and native tools' },
          text: {
            zh: '按模型优化提示词与验收规则，补齐原生工具，调用执行更稳定。',
            en: 'Model-specific prompts and acceptance rules, with native tools filled in for steadier execution.'
          }
        },
        {
          title: { zh: '搜索与文献检索', en: 'Search and literature' },
          text: {
            zh: '免费为用户内置更优秀的搜索端点；内置文献检索工具，检索更快更准。',
            en: 'A free, better search endpoint plus a built-in literature retrieval tool for faster, more accurate results.'
          }
        },
        {
          title: { zh: '云语音转写优化', en: 'Cloud speech-to-text' },
          text: {
            zh: '实时转写更快，长连接更稳，并过滤静音误识别。',
            en: 'Faster real-time transcription, a steadier connection, and fewer silence false positives.'
          }
        },
        {
          title: { zh: '接管模式上线（测试版）', en: 'Takeover mode (beta)' },
          text: {
            zh: '语音或文字指挥 AI 接管电脑，可切换应用、点击输入。',
            en: 'Tell the AI by voice or text to take over your computer, switch apps, and click or type.'
          }
        }
      ]
    }
  };

  // 2.3.7 is the local test build id and shares the 2.3.6 notice content.
  RELEASES['2.3.7'] = {
    ...RELEASES['2.3.6'],
    version: '2.3.7',
    headline: { zh: 'CoCode 2.3.7 已就绪', en: 'CoCode 2.3.7 is ready' }
  };

  function normalizeVersion(value) {
    const raw = String(value == null ? '' : value).trim();
    return VERSION_RE.test(raw) ? raw : '';
  }

  function versionParts(version) {
    const m = VERSION_RE.exec(normalizeVersion(version));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }

  function compareVersions(a, b) {
    const pa = versionParts(a);
    const pb = versionParts(b);
    if (!pa || !pb) return 0;
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
    return 0;
  }

  /**
   * Whether to open the one-time notice for `current`.
   * A missing or malformed `seen` counts as never seen; downgrades stay quiet.
   */
  function shouldShow({ current, seen, freshInstall } = {}) {
    const cur = normalizeVersion(current);
    if (!cur) return { show: false, kind: null };
    const prev = normalizeVersion(seen);
    if (prev && compareVersions(cur, prev) <= 0) return { show: false, kind: null };
    return { show: true, kind: freshInstall && !prev ? 'first-install' : 'update' };
  }

  /** Turn the updater's newline-separated `notes` into text entries for the fallback notice. */
  function parseNotes(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*[-•·*]\s*/, '').trim())
      .filter(Boolean);
    return lines.slice(0, 8).map((line) => {
      const match = /^([^：:]{2,28})[：:]\s*(.+)$/.exec(line);
      return {
        title: { zh: match ? match[1].trim() : '', en: match ? match[1].trim() : '' },
        text: { zh: match ? match[2].trim() : line, en: match ? match[2].trim() : line }
      };
    });
  }

  function fallback(version, notes) {
    const v = normalizeVersion(version) || String(version || '').trim();
    return {
      version: v,
      headline: { zh: `CoCode ${v} 已就绪`, en: `CoCode ${v} is ready` },
      summary: {
        zh: '以下是本次更新内容。',
        en: "Here's what's new in this release."
      },
      installSummary: {
        zh: '安装完成。以下是这一版的新内容。',
        en: 'Installation complete. Here’s what’s new in this version.'
      },
      sections: parseNotes(notes)
    };
  }

  function get(version) {
    return RELEASES[normalizeVersion(version)] || null;
  }

  function pick(value, lang) {
    if (value && typeof value === 'object') {
      if (lang === 'en' && value.en) return value.en;
      return value.zh || value.en || '';
    }
    return value == null ? '' : String(value);
  }

  return { RELEASES, normalizeVersion, compareVersions, shouldShow, parseNotes, fallback, get, pick };
});

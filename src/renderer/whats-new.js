'use strict';

/*
 * One-time "What's New" notice after a fresh install or a version update.
 *
 * The main process stores the installed version whose notice was already shown
 * (`lastSeenReleaseVersion`). Before it is recorded, anything newer than that
 * version opens this notice once; relaunches and downgrades stay quiet.
 *
 * The notice is a compact text board floating over the app, not a full-screen
 * page: the app stays visible behind the dimmed backdrop.
 */
(function () {
  const tr = window.I18N.t;
  const { $, h, showView, hideAnimated } = window.UI;
  const api = window.agent;
  const rules = window.ReleaseNotes;

  let opening = false;
  let lastFocus = null;

  function isOpen() {
    const root = $('whats-new');
    return Boolean(root && !root.hidden);
  }

  function textValue(value, lang) {
    if (rules && typeof rules.pick === 'function') return rules.pick(value, lang);
    if (value && typeof value === 'object') return (lang === 'en' && value.en) || value.zh || value.en || '';
    return value == null ? '' : String(value);
  }

  async function loadRelease(current) {
    const bundled = rules && typeof rules.get === 'function' ? rules.get(current) : null;
    if (bundled) return bundled;
    let notes = '';
    try {
      if (api && api.updates && typeof api.updates.state === 'function') {
        const state = await api.updates.state();
        if (state && state.current === current && state.latest === current) notes = state.notes || '';
      }
    } catch (_) {}
    if (rules && typeof rules.fallback === 'function') return rules.fallback(current, notes);
    return { version: current, headline: '', summary: '', installSummary: '', sections: [] };
  }

  async function markSeen(current, settings) {
    settings.lastSeenReleaseVersion = current;
    try {
      const saved = await api.updateSettings({ lastSeenReleaseVersion: current });
      if (saved && window.AppState && window.AppState.settings === settings) {
        settings.lastSeenReleaseVersion = String(saved.lastSeenReleaseVersion || current);
      }
    } catch (err) {
      console.warn('[whats-new] could not record seen version:', err && err.message);
    }
  }

  function render(release, kind, version) {
    const root = $('whats-new');
    if (!root) return;
    const lang = window.I18N && window.I18N.lang === 'en' ? 'en' : 'zh';
    const sectionList = Array.isArray(release && release.sections) ? release.sections : [];
    const install = kind === 'first-install';
    const value = (raw) => textValue(raw, lang);
    const headline = install ? tr('欢迎使用 CoCode') : value(release && release.headline) || tr('CoCode {0} 已就绪', [version]);
    const summary = install
      ? value(release && release.installSummary)
      : value(release && release.summary);

    const entries = [];
    for (const raw of sectionList) {
      if (!raw || typeof raw !== 'object') continue;
      const title = value(raw.title);
      const body = value(raw.text);
      if (!title && !body) continue;
      entries.push(h('li.whats-new-entry', null,
        title ? h('h3.whats-new-entry-title', { text: title }) : null,
        body ? h('p.whats-new-entry-text', { text: body }) : null
      ));
    }

    const panel = h('section.whats-new-panel', { 'aria-labelledby': 'whats-new-title' },
      h('header.whats-new-head', null,
        h('div.whats-new-kicker-row', null,
          h('span.whats-new-kicker', { text: `CoCode · ${install ? tr('首次安装') : tr('版本更新')}` }),
          h('span.whats-new-version', { text: `v${version}` })
        ),
        h('h1.whats-new-headline', { id: 'whats-new-title', text: headline }),
        h('p.whats-new-summary', { text: summary })
      ),
      h('div.whats-new-body', null,
        h('h2.whats-new-section-title', { text: tr('本次更新') }),
        entries.length
          ? h('ol.whats-new-list', null, entries)
          : h('p.whats-new-empty', { text: tr('暂无更新说明。') })
      ),
      h('footer.whats-new-footer', null,
        h('button.btn.primary.whats-new-cta', {
          type: 'button',
          text: install ? tr('开始使用') : tr('继续使用'),
          onclick: hide
        })
      )
    );

    root.innerHTML = '';
    root.classList.remove('leaving');
    root.appendChild(panel);
  }

  function hide() {
    const root = $('whats-new');
    if (!root || root.hidden || root.classList.contains('leaving')) return;
    const app = $('app');
    hideAnimated(root, () => {
      root.innerHTML = '';
      if (app) app.inert = false;
      const previous = lastFocus;
      lastFocus = null;
      if (previous && previous !== document.body && previous.isConnected && typeof previous.focus === 'function') {
        try { previous.focus({ preventScroll: true }); } catch (_) {}
      }
    });
  }

  async function maybeShow() {
    if (opening || !rules || typeof rules.shouldShow !== 'function') return false;
    const S = window.AppState;
    const settings = S && S.settings;
    const info = S && S.info;
    if (!S || !S.booted || !settings || !info) return false;
    if (!S.auth || !S.auth.ready) return false;
    if (!settings.profile || !settings.profile.completed) return false;
    const root = $('whats-new');
    if (!root || !root.hidden) return false;

    const current = String(info.version || '').trim();
    const seen = String(settings.lastSeenReleaseVersion || '').trim();
    const decision = rules.shouldShow({ current, seen, freshInstall: Boolean(S.freshInstall) });
    if (!decision.show) return false;

    opening = true;
    try {
      const release = await loadRelease(current);
      if (!S.auth || !S.auth.ready) return false;
      await markSeen(current, settings);
      if (!S.auth || !S.auth.ready || !root.hidden) return false;
      lastFocus = document.activeElement;
      render(release, decision.kind, current);
      const app = $('app');
      if (app) app.inert = true;
      showView(root);
      const cta = root.querySelector('.whats-new-cta');
      if (cta) {
        try { cta.focus({ preventScroll: true }); } catch (_) { cta.focus(); }
      }
      return true;
    } catch (err) {
      console.warn('[whats-new]', err && err.message);
      try {
        if (!root.hidden) return true;
        render(rules.fallback(current, ''), decision.kind, current);
        const app = $('app');
        if (app) app.inert = true;
        showView(root);
        return true;
      } catch (fallbackErr) {
        console.warn('[whats-new] fallback failed:', fallbackErr && fallbackErr.message);
        return false;
      }
    } finally {
      opening = false;
    }
  }

  const root = $('whats-new');
  if (root) {
    root.addEventListener('click', (event) => {
      if (event.target === root) hide();
    });
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !isOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      hide();
    }, true);
  }

  window.WhatsNew = { maybeShow, hide, isOpen };
})();

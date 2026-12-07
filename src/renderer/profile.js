'use strict';

/*
 * First-run "get to know you" wizard: three tile questions (occupation, interests,
 * age group), then recommended starter actions. Every step can be skipped.
 *
 * The card is built once per show; selecting a tile only toggles that tile, and a
 * step change swaps the step content with a directional slide, so nothing flashes.
 */
(function () {
  const tr = window.I18N.t;
  const { $, h, icon, esc } = window.UI;
  const api = window.agent;
  const P = window.Personas;

  const STEPS = [
    { key: 'occupation', title: tr('你的职业是？'), sub: tr('我们会据此推荐最常用的功能'), options: P.OCCUPATIONS, multi: false },
    { key: 'interests', title: tr('你最常做哪些事？'), sub: tr('可以多选'), options: P.INTERESTS, multi: true },
    { key: 'ageGroup', title: tr('你的年龄段是？'), sub: tr('用于调整讲解的方式和示例'), options: P.AGES, multi: false }
  ];

  let step = 0;
  let draft = null;
  let onDone = null;
  let els = null; // { card, dots, stage }
  let advanceTimer = null;

  function show({ profile, done } = {}) {
    draft = { occupation: null, interests: [], ageGroup: null, ...(profile || {}) };
    draft.interests = [...(draft.interests || [])];
    step = 0;
    onDone = done || null;
    const root = $('profile-wizard');
    root.innerHTML = '';
    const card = h('div.wizard-card no-drag');
    const dots = h('div.wizard-dots');
    for (let i = 0; i <= STEPS.length; i++) dots.appendChild(h('span'));
    const stage = h('div.wizard-stage');
    card.appendChild(dots);
    card.appendChild(stage);
    const wrap = h('div.wizard drag');
    wrap.appendChild(card);
    root.appendChild(wrap);
    els = { card, dots, stage };
    window.UI.showView(root);
    goTo(0, 0);
  }

  function hide() {
    clearTimeout(advanceTimer);
    window.UI.hideAnimated($('profile-wizard'));
  }

  async function finish(prompt) {
    const profile = { occupation: draft.occupation, interests: draft.interests, ageGroup: draft.ageGroup, completed: true };
    const next = await api.updateSettings({ profile });
    window.App.settingsChanged(next);
    hide();
    window.App.profileChanged();
    if (prompt) window.App.startWithPrompt(prompt);
    if (onDone) onDone();
  }

  /** Swap the step content; `dir` is 1 (forward), -1 (back) or 0 (no motion). */
  function goTo(next, dir) {
    clearTimeout(advanceTimer);
    step = next;
    [...els.dots.children].forEach((d, i) => {
      d.className = i === step ? 'on' : i < step ? 'done' : '';
    });
    const view = step < STEPS.length ? questionView(STEPS[step]) : recommendationView();
    view.classList.add(dir > 0 ? 'from-right' : dir < 0 ? 'from-left' : 'appear');
    els.stage.replaceChildren(view);
  }

  function questionView(q) {
    const view = h('div.wizard-step');
    view.appendChild(h('h1', { text: q.title }));
    view.appendChild(h('p.wizard-sub', { text: q.sub }));

    const isOn = (id) => (q.multi ? draft[q.key].includes(id) : draft[q.key] === id);
    const grid = h(`div.tile-grid${q.options[0].icon ? '' : '.compact'}`);
    const next = h('button.btn.primary', { type: 'button', text: tr('下一步'), onclick: () => goTo(step + 1, 1) });
    const refreshNext = () => {
      next.disabled = q.multi ? draft[q.key].length === 0 : !draft[q.key];
    };

    for (const opt of q.options) {
      const tile = h('button.tile', { type: 'button' });
      tile.innerHTML = `${opt.icon ? `<span class="tile-icon">${icon(opt.icon)}</span>` : ''}<span class="tile-label">${esc(opt.label)}</span><span class="tile-check">${icon('check')}</span>`;
      const paint = () => {
        tile.classList.toggle('on', isOn(opt.id));
        tile.setAttribute('aria-pressed', String(isOn(opt.id)));
      };
      paint();
      tile.addEventListener('click', () => {
        if (q.multi) {
          const set = new Set(draft[q.key]);
          if (set.has(opt.id)) set.delete(opt.id);
          else set.add(opt.id);
          draft[q.key] = [...set];
          paint();
        } else {
          draft[q.key] = opt.id;
          grid.querySelectorAll('.tile').forEach((t) => t.dispatchEvent(new CustomEvent('repaint')));
          // Single choice: continue automatically once the selection has registered.
          clearTimeout(advanceTimer);
          advanceTimer = setTimeout(() => goTo(step + 1, 1), window.UI.motionReduced() ? 0 : 320);
        }
        refreshNext();
      });
      tile.addEventListener('repaint', paint);
      grid.appendChild(tile);
    }
    view.appendChild(grid);
    refreshNext();

    view.appendChild(h('div.wizard-actions', null,
      step > 0 ? h('button.btn', { type: 'button', text: tr('上一步'), onclick: () => goTo(step - 1, -1) }) : h('span'),
      h('div.row', null, h('button.btn.link', { type: 'button', text: tr('跳过'), onclick: () => goTo(step + 1, 1) }), next)));
    return view;
  }

  function recommendationView() {
    const view = h('div.wizard-step');
    view.appendChild(h('h1', { text: tr('为你推荐') }));
    view.appendChild(h('p.wizard-sub', { text: tr('选一个马上开始，或者直接进入应用。之后可以在 设置 › 个性化 中修改。') }));
    const grid = h('div.reco-grid');
    for (const a of P.recommend(draft, 6)) {
      grid.appendChild(h('button.reco', { type: 'button', onclick: () => finish(a.prompt) },
        h('span.reco-title', { text: a.title }),
        h('span.reco-desc', { text: a.desc })));
    }
    view.appendChild(grid);
    view.appendChild(h('div.wizard-actions', null,
      h('button.btn', { type: 'button', text: tr('上一步'), onclick: () => goTo(step - 1, -1) }),
      h('button.btn.primary', { type: 'button', text: tr('进入应用'), onclick: () => finish(null) })));
    return view;
  }

  window.Profile = { show, hide };
})();

'use strict';

/*
 * One-time hint on the model picker (bottom right of the composer).
 *
 * New users do not realise the pill next to the send button switches the AI
 * model and its reasoning depth, so the first time the main screen is up CoCode
 * points at it once. It never comes back after being dismissed, after the picker
 * has been opened, or after it has simply sat there for a while.
 */
(function () {
  const tr = window.I18N.t;
  const KEY = 'cocode:model-pill-tip';
  const AUTO_HIDE_MS = 20000;
  const POLL_MS = 1000;

  let tip = null;
  let hideTimer = null;
  let pollTimer = null;

  function seen() {
    try { return localStorage.getItem(KEY) === '1'; } catch (_) { return false; }
  }

  function remember() {
    try { localStorage.setItem(KEY, '1'); } catch (_) {}
  }

  const button = () => document.getElementById('btn-model');

  /** The main screen is up: signed in, no wizard, no settings page, and the pill is on screen. */
  function mainScreenReady() {
    const covered = ['onboarding', 'profile-wizard', 'settings'].some((id) => {
      const el = document.getElementById(id);
      return el && !el.hidden;
    });
    if (covered || document.querySelector('.dialog-overlay')) return false;
    const btn = button();
    if (!btn) return false;
    const r = btn.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
  }

  function place() {
    const btn = button();
    if (!tip || !btn) return;
    const r = btn.getBoundingClientRect();
    tip.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    tip.style.bottom = `${Math.max(8, window.innerHeight - r.top + 12)}px`;
    // The arrow points at the middle of the pill whatever the bubble's width.
    const arrowRight = Math.max(12, Math.min(r.width - 12, r.width / 2 - 6));
    tip.style.setProperty('--tip-arrow-right', `${arrowRight}px`);
  }

  function dismiss() {
    remember();
    clearTimeout(hideTimer);
    window.removeEventListener('resize', place);
    document.removeEventListener('keydown', onKey, true);
    const btn = button();
    if (btn) btn.removeEventListener('click', dismiss, true);
    if (!tip) return;
    const el = tip;
    tip = null;
    el.classList.add('leaving');
    setTimeout(() => {
      el.remove();
      // The tour is a chain, not three timers: closing one opens the next.
      if (window.ProjectTip) window.ProjectTip.show();
    }, 160);
  }

  function onKey(e) {
    if (e.key === 'Escape') dismiss();
  }

  function show() {
    if (tip || seen()) return;
    const btn = button();
    if (!btn) return;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'model-tip-close';
    close.textContent = tr('知道了');
    close.addEventListener('click', dismiss);

    tip = document.createElement('div');
    tip.className = 'model-tip';
    tip.setAttribute('role', 'status');
    const text = document.createElement('div');
    text.className = 'model-tip-text';
    const title = document.createElement('strong');
    title.textContent = tr('在这里切换 AI 模型');
    const sub = document.createElement('span');
    sub.textContent = tr('也可以调整思考强度：想要更快选低一点，更深入选高一点。');
    text.append(title, sub);
    tip.append(text, close);
    document.body.appendChild(tip);
    remember();
    place();

    window.addEventListener('resize', place);
    document.addEventListener('keydown', onKey, true);
    // Opening the picker is the answer to the hint; do not swallow that click.
    btn.addEventListener('click', dismiss, true);
    hideTimer = setTimeout(dismiss, AUTO_HIDE_MS);
  }

  function start() {
    if (seen() || pollTimer) return;
    let stable = 0;
    pollTimer = setInterval(() => {
      if (seen()) {
        clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      // Two consecutive ready ticks: skips the frame where a wizard is closing.
      stable = mainScreenReady() ? stable + 1 : 0;
      if (stable >= 2) {
        clearInterval(pollTimer);
        pollTimer = null;
        show();
      }
    }, POLL_MS);
  }

  window.ModelTip = { start, show, dismiss, seen, KEY };
  document.addEventListener('DOMContentLoaded', start);
})();

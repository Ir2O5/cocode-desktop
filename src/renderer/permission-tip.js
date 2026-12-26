'use strict';

/*
 * One-time hint on the permission pill below the composer.
 *
 * The pill sits between the model picker (right) and the new-project button
 * (sidebar), and new users do not know that it controls file edits, commands
 * and network access. The bubble is anchored to the composer and points at the
 * pill, so it reads as the middle step between the two. Screen control has its
 * own pill under 完全访问, so this hint only mentions outbound network here.
 *
 * Shown once ever: the localStorage flag is written when the bubble appears,
 * and opening the permission menu, pressing Esc, clicking 知道了 or waiting
 * 20 seconds all dismiss it without swallowing the click.
 */
(function () {
  const tr = window.I18N.t;
  const KEY = 'cocode:permission-tip';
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

  const button = () => document.getElementById('btn-permission');
  const composer = () => document.getElementById('composer');

  /** Wait for the earlier tips, the main screen, and a visible permission pill. */
  function ready() {
    if (!window.ModelTip || !window.ModelTip.seen()) return false;
    if (!window.ProjectTip || !window.ProjectTip.seen()) return false;
    if (document.querySelector('.model-tip, .dialog-overlay, .popover')) return false;
    if (['onboarding', 'profile-wizard', 'settings'].some((id) => {
      const el = document.getElementById(id);
      return el && !el.hidden;
    })) return false;
    const btn = button();
    if (!btn) return false;
    const r = btn.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom < window.innerHeight;
  }

  function place() {
    const btn = button();
    const box = composer();
    if (!tip || !btn || !box) return;
    const p = btn.getBoundingClientRect();
    const width = tip.offsetWidth || 320;
    const pillCenter = p.left + p.width / 2;
    // Anchor to the pill itself, not the middle of the composer: the pill sits
    // at the left edge, and a centered bubble cannot point at it.
    const left = Math.max(8, Math.min(pillCenter - 28, window.innerWidth - width - 8));
    let top = p.top - tip.offsetHeight - 12;
    // Above the pill is the normal place; flip below when the window is short.
    const below = top < 8;
    if (below) top = Math.max(8, Math.min(p.bottom + 12, window.innerHeight - tip.offsetHeight - 8));
    tip.classList.toggle('below', below);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    // Arrow centre = pill centre, clamped inside the bubble.
    const arrowX = Math.max(14, Math.min(width - 14, pillCenter - left));
    tip.style.setProperty('--tip-arrow-right', `${width - arrowX - 5}px`);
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
    setTimeout(() => el.remove(), 160);
  }

  function onKey(e) {
    if (e.key === 'Escape') dismiss();
  }

  function show() {
    if (tip || seen() || !ready()) return;
    const btn = button();
    if (!btn) return;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'model-tip-close';
    close.textContent = tr('知道了');
    close.addEventListener('click', dismiss);

    tip = document.createElement('div');
    tip.className = 'model-tip permission-tip';
    tip.setAttribute('role', 'status');
    const text = document.createElement('div');
    text.className = 'model-tip-text';
    const title = document.createElement('strong');
    title.textContent = tr('在这里管理对话权限');
    const sub = document.createElement('span');
    sub.textContent = tr('选择只读、默认或完全访问；它决定智能体能改哪些文件、能否运行命令。联网在「设置 › 安全」里单独设置。');
    text.append(title, sub);
    tip.append(text, close);
    document.body.appendChild(tip);
    remember();
    place();
    requestAnimationFrame(() => { if (tip) place(); });
    setTimeout(() => { if (tip) place(); }, 300);

    window.addEventListener('resize', place);
    document.addEventListener('keydown', onKey, true);
    // Opening the permission menu is the answer to the hint; do not swallow it.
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
      // Two consecutive ready ticks: skip the frame where an earlier tip or a
      // wizard is closing.
      stable = ready() ? stable + 1 : 0;
      if (stable >= 2) {
        clearInterval(pollTimer);
        pollTimer = null;
        show();
      }
    }, POLL_MS);
  }

  window.PermissionTip = { start, show, dismiss, seen, KEY };
  document.addEventListener('DOMContentLoaded', start);
})();

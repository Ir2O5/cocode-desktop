'use strict';

(function () {
  const tr = window.I18N.t;
  const KEY = 'cocode:new-project-tip';
  const AUTO_HIDE_MS = 20000;
  let tip = null;
  let pollTimer = null;
  let hideTimer = null;
  const button = () => document.getElementById('btn-add-project');
  function seen() {
    try { return localStorage.getItem(KEY) === '1'; } catch (_) { return false; }
  }
  function remember() {
    try { localStorage.setItem(KEY, '1'); } catch (_) {}
  }
  function ready() {
    if (!window.ModelTip || !window.ModelTip.seen() || document.querySelector('.model-tip, .dialog-overlay, .popover')) return false;
    if (['onboarding', 'profile-wizard', 'settings'].some((id) => {
      const el = document.getElementById(id);
      return el && !el.hidden;
    })) return false;
    const r = button()?.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom < window.innerHeight;
  }
  function place() {
    if (!tip || !button()) return;
    const r = button().getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(r.right + 12, window.innerWidth - tip.offsetWidth - 12))}px`;
    const top = Math.max(8, Math.min(r.top - 8, window.innerHeight - tip.offsetHeight - 12));
    tip.style.top = `${top}px`;
    tip.style.setProperty('--tip-arrow-top', `${Math.max(12, r.top + r.height / 2 - top - 5)}px`);
  }
  function dismiss() {
    remember();
    clearTimeout(hideTimer);
    window.removeEventListener('resize', place);
    document.removeEventListener('keydown', onKey, true);
    button()?.removeEventListener('click', dismiss, true);
    if (!tip) return;
    const el = tip;
    tip = null;
    el.classList.add('leaving');
    setTimeout(() => {
      el.remove();
      if (window.PermissionTip) window.PermissionTip.show();
    }, 160);
  }
  function onKey(e) {
    if (e.key === 'Escape') dismiss();
  }
  function show() {
    if (tip || seen() || !ready()) return;
    tip = document.createElement('div');
    tip.className = 'model-tip project-tip';
    tip.setAttribute('role', 'status');
    const text = document.createElement('div');
    text.className = 'model-tip-text';
    const title = document.createElement('strong');
    title.textContent = tr('在这里建立新项目');
    const sub = document.createElement('span');
    sub.textContent = tr('为不同任务建立项目，选择各自的工作文件夹，文件和对话更好整理。');
    text.append(title, sub);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'model-tip-close';
    close.textContent = tr('知道了');
    close.addEventListener('click', dismiss);
    tip.append(text, close);
    document.body.appendChild(tip);
    remember();
    place();
    window.addEventListener('resize', place);
    document.addEventListener('keydown', onKey, true);
    button().addEventListener('click', dismiss, true);
    hideTimer = setTimeout(dismiss, AUTO_HIDE_MS);
  }
  function start() {
    if (seen() || pollTimer) return;
    let stable = 0;
    pollTimer = setInterval(() => {
      if (seen()) { clearInterval(pollTimer); pollTimer = null; return; }
      stable = ready() ? stable + 1 : 0;
      if (stable >= 2) {
        clearInterval(pollTimer);
        pollTimer = null;
        show();
      }
    }, 1000);
  }
  window.ProjectTip = { start, show, dismiss, seen, KEY };
  document.addEventListener('DOMContentLoaded', start);
})();

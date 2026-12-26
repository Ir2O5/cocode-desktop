'use strict';

/*
 * Persistent important-notice tip beside the bell.
 *
 * A notice from CoCode's servers (the account inbox, ids shaped like
 * `server-notice:<id>`) is important. While one is unread, a compact chip sits
 * immediately to the left of the notification bell showing the newest one. It
 * stays there — hovering, pressing Esc or clicking elsewhere never hides it —
 * until that notice is opened (marked read). The next unread server notice then
 * takes its place; when none remain the chip is removed.
 */
(function () {
  const { h, icon, motionReduced } = window.UI;
  const tr = (text, params) => window.I18N.t(text, params);

  const SERVER_PREFIX = 'server-notice:';
  const CATEGORY_LABEL = { announcement: '系统公告', model: '模型更新', refund: '退赔提醒' };
  const ENTER_ANIM_MS = 280;
  const FRESH_MS = 1100;

  let root = null;
  let parts = null;
  let current = null;
  let count = 0;
  let actions = {};
  let enterTimer = 0;
  let freshTimer = 0;
  let paintedSignature = '';
  let seenIds = new Set();

  function isImportant(entry) {
    return Boolean(entry && !entry.read && entry.kind === 'system'
      && typeof entry.id === 'string' && entry.id.startsWith(SERVER_PREFIX));
  }

  /** Unread server notices, newest first; ties fall back to the larger notice id. */
  function importantFrom(list) {
    return (Array.isArray(list) ? list : [])
      .filter(isImportant)
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
        || String(b.id).localeCompare(String(a.id), undefined, { numeric: true }));
  }

  function ensureRoot() {
    if (root && root.isConnected) return root;
    const iconBox = h('span.notif-icon.system', { 'aria-hidden': 'true', html: icon('broadcast') });
    const category = h('span.notice-tip-category.notif-category');
    const sep = h('span.notice-tip-sep', { 'aria-hidden': 'true', text: '·' });
    const title = h('span.notice-tip-title');
    const arrow = h('span.notice-tip-arrow', { 'aria-hidden': 'true', html: icon('chevronRight') });
    root = h('button.notice-tip', { id: 'notice-tip', type: 'button', hidden: true }, iconBox, category, sep, title, arrow);
    parts = { iconBox, category, title, arrow };
    root.addEventListener('click', onClick);
    // Keep an already-open notification popover from treating this click as an
    // outside click; opening the next tip notice swaps the detail in place.
    root.addEventListener('mousedown', (event) => event.stopPropagation());
    const bell = document.getElementById('btn-notifications');
    if (bell && bell.parentNode) bell.parentNode.insertBefore(root, bell);
    else (document.querySelector('.topbar-actions') || document.body).appendChild(root);
    paintedSignature = '';
    return root;
  }

  function clearAnimations() {
    clearTimeout(enterTimer); enterTimer = 0;
    clearTimeout(freshTimer); freshTimer = 0;
    if (root) root.classList.remove('is-entering', 'is-fresh');
  }

  function paint() {
    if (!root || !current) return;
    const entry = current;
    const label = tr('重要通知：{0}，共 {1} 条未读', [entry.title, count]);
    root.title = label;
    root.setAttribute('aria-label', label);
    parts.category.textContent = tr(CATEGORY_LABEL[entry.category] || CATEGORY_LABEL.announcement);
    parts.title.textContent = entry.title;
  }

  function popPulse() {
    if (!root || root.hidden || motionReduced()) return;
    clearTimeout(freshTimer);
    root.classList.remove('is-fresh');
    void root.offsetWidth;
    root.classList.add('is-fresh');
    freshTimer = setTimeout(() => {
      freshTimer = 0;
      if (root) root.classList.remove('is-fresh');
    }, FRESH_MS);
  }

  function show() {
    const node = ensureRoot();
    if (!node.hidden) return;
    node.hidden = false;
    paintedSignature = '';
    clearTimeout(enterTimer); enterTimer = 0;
    node.classList.remove('is-entering', 'is-fresh');
    if (motionReduced()) return;
    void node.offsetWidth;
    node.classList.add('is-entering');
    enterTimer = setTimeout(() => {
      enterTimer = 0;
      if (root) root.classList.remove('is-entering');
    }, ENTER_ANIM_MS);
  }

  function hide() {
    clearAnimations();
    paintedSignature = '';
    if (!root) return;
    root.hidden = true;
  }

  function onClick(event) {
    event.preventDefault();
    if (!current) return;
    if (typeof actions.open === 'function') actions.open(current);
  }

  /**
   * Mirror the notification list into the tip. Called from Notifications on
   * every list change; `handlers` is `{ open(entry) }`.
   */
  function sync(list, handlers) {
    if (handlers) actions = handlers;
    const items = importantFrom(list);
    const next = items[0] || null;
    if (!next) {
      current = null;
      count = 0;
      seenIds = new Set();
      hide();
      return;
    }
    const previousId = current ? current.id : null;
    const fresh = seenIds.size > 0 && !seenIds.has(next.id);
    seenIds = new Set(items.map((item) => item.id));
    current = next;
    count = items.length;
    show();
    const signature = [next.id, count, next.title, next.category || ''].join('\u0001');
    if (signature !== paintedSignature) {
      paint();
      paintedSignature = signature;
    }
    if (fresh && next.id !== previousId) popPulse();
  }

  window.NoticeTip = {
    sync,
    hide,
    isImportant,
    importantFrom,
    current: () => current
  };
})();

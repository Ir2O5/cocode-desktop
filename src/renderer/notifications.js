'use strict';

/*
 * Notification centre UI: the bell in the title bar, its unread badge, and the
 * list that mirrors the main process history. Entries are created elsewhere
 * (turn finished, retries exhausted, approval waiting…) through `push()`.
 */
(function () {
  const { $, h, icon, morph, popover, relativeTime, closePopover, toast } = window.UI;
  const api = window.agent;
  const tr = window.I18N.t;

  const KIND_ICON = { success: 'check', error: 'alert', approval: 'shield', automation: 'clock', info: 'sparkle', system: 'broadcast' };
  const NOTICE_LABEL = { announcement: '系统公告', model: '模型更新', refund: '退赔提醒' };

  const S = { list: [], open: false, selected: null };

  function unread() {
    return S.list.filter((e) => !e.read).length;
  }

  function unreadForBadge() {
    const active = window.AppState ? window.AppState.activeThreadId : null;
    return S.list.filter((e) => !e.read && (!active || e.threadId !== active)).length;
  }

  function renderBadge() {
    const badge = $('notification-badge');
    const btn = $('btn-notifications');
    if (badge && btn) {
      const n = unreadForBadge();
      badge.hidden = n === 0;
      badge.textContent = n > 99 ? '99+' : String(n);
      btn.classList.toggle('has-unread', n > 0);
      btn.title = n ? tr('通知（{0} 条未读）', [n]) : tr('通知');
    }
    syncTip();
  }

  /** Mirror the list into the important-notice tip beside the bell. */
  function syncTip() {
    if (!window.NoticeTip || typeof window.NoticeTip.sync !== 'function') return;
    window.NoticeTip.sync(S.list, { open: openNoticeFromTip });
  }

  async function markRead(ids) {
    try {
      S.list = await api.notifications.markRead(ids);
      renderBadge();
      redraw();
      return true;
    } catch (_) {
      toast(tr('未能同步已读状态，请稍后重试'), { kind: 'warn' });
      return false;
    }
  }

  async function markAllRead() {
    try {
      S.list = await api.notifications.markAllRead();
    } catch (_) {
      toast(tr('未能同步已读状态，请稍后重试'), { kind: 'warn' });
    }
    renderBadge();
    redraw();
  }

  /** Open the notification centre on one server notice and mark it read. */
  function openNoticeFromTip(entry) {
    if (!entry || !S.list.some((e) => e.id === entry.id && e.kind === 'system')) return;
    if (S.open && current?.isConnected) {
      S.selected = entry.id;
      redraw();
    } else {
      openPanel(entry.id);
    }
    if (!entry.read) markRead([entry.id]);
  }

  function itemRow(entry) {
    const row = h('button.notif-item', {
      type: 'button',
      class: entry.read ? '' : 'unread',
      onclick: async () => {
        if (entry.kind === 'system') {
          S.selected = entry.id;
          redraw();
          if (!entry.read) await markRead([entry.id]);
          return;
        }
        closePopover();
        S.open = false;
        // Clicking one entry reads that entry. It must not silently clear the
        // rest — "全部已读" exists for that, and opening the panel alone now
        // changes nothing at all.
        try {
          await api.notifications.markRead([entry.id]);
        } catch (_) {}
        entry.read = true;
        renderBadge();
        if (entry.threadId) window.App.openThreadAnywhere(entry.threadId, { turnId: entry.turnId || null });
      }
    });
    row.appendChild(h('span.notif-icon', { class: entry.kind || 'info', html: icon(KIND_ICON[entry.kind] || 'sparkle') }));
    const text = h('span.notif-text', null,
      entry.kind === 'system' ? h('span.notif-category', { text: tr(NOTICE_LABEL[entry.category] || NOTICE_LABEL.announcement) }) : null,
      h('span.notif-title', { text: entry.title }),
      entry.body ? h('span.notif-body', { text: entry.body }) : null);
    row.appendChild(text);
    row.appendChild(h('span.notif-time', { text: relativeTime(Math.round((entry.createdAt || 0) / 1000)) }));
    return row;
  }

  function panelContent() {
    const box = h('div.notif-panel');
    const selected = S.list.find((entry) => entry.id === S.selected && entry.kind === 'system');
    if (selected) {
      box.dataset.noticeId = selected.id;
      const back = h('button.notif-action.notif-back', {
        type: 'button', text: tr('返回通知'), onclick: () => { S.selected = null; redraw(); }
      });
      const copy = selected.body?.trim() ? h('button.notif-action.notif-copy', {
        type: 'button',
        text: tr('复制正文'),
        onclick: async () => {
          try {
            await api.copy(selected.body);
            toast(tr('已复制'), { kind: 'success' });
          } catch (_) {
            toast(tr('未能复制正文，请重试'), { kind: 'warn' });
          }
        }
      }) : null;
      box.append(h('div.notif-head', null, back, copy),
        h('article.notif-detail', null,
          h('div.notif-detail-meta', null,
            h('span.notif-icon.system', { html: icon('broadcast') }),
            h('span.notif-category', { text: tr(NOTICE_LABEL[selected.category] || NOTICE_LABEL.announcement) }),
            h('span.notif-time', { text: relativeTime(Math.round(selected.createdAt / 1000)) })),
          h('h3', { text: selected.title }), h('div.notif-detail-body', { text: selected.body })));
      return box;
    }
    S.selected = null;
    const head = h('div.notif-head', null,
      h('span.notif-head-title', { text: tr('通知') }),
      h('button.notif-action', {
        type: 'button',
        text: tr('全部已读'),
        disabled: unread() === 0,
        onclick: markAllRead
      }));
    box.appendChild(head);

    const list = h('div.notif-list');
    if (!S.list.length) {
      list.appendChild(h('div.notif-empty', null,
        h('div.notif-empty-icon', { html: icon('bell') }),
        h('div', { text: tr('暂时没有通知') }),
        h('div.muted', { text: tr('任务提醒和系统通知会显示在这里') })));
    } else {
      for (const entry of S.list) list.appendChild(itemRow(entry));
    }
    box.appendChild(list);

    if (S.list.length) {
      box.appendChild(h('div.notif-foot', null,
        h('button.notif-action', {
          type: 'button',
          text: tr('清空通知'),
          onclick: async () => {
            try {
              S.list = await api.notifications.clear();
            } catch (_) { toast(tr('未能清空系统通知，请稍后重试'), { kind: 'warn' }); }
            renderBadge();
            redraw();
          }
        })));
    }
    return box;
  }

  let current = null;
  function redraw() {
    if (!current?.isConnected || !S.open) return;
    const scroll = current.querySelector('.notif-list')?.scrollTop || 0;
    const next = panelContent();
    if (next.dataset.noticeId && next.dataset.noticeId === current.dataset.noticeId) {
      // Keep an active text selection when the notice's read status syncs.
      morph(current, next);
      return;
    }
    current.replaceWith(next);
    current = next;
    const list = current.querySelector('.notif-list');
    if (list) list.scrollTop = scroll;
  }

  function openPanel(noticeId = null) {
    const anchor = $('btn-notifications');
    if (!anchor) return;
    S.open = true;
    // Opening the list is reading it, not dismissing it: the unread count stays
    // until the user actually opens an entry or presses 全部已读. Marking
    // everything read here is what made the badge vanish before the user had
    // looked at anything. A notice id opens that notice's detail directly.
    S.selected = noticeId && S.list.some((e) => e.id === noticeId && e.kind === 'system') ? noticeId : null;
    current = panelContent();
    const frame = popover(anchor, { content: current, align: 'end', width: 380 });
    if (!frame) { current = null; S.open = false; return; }
    api.notifications.refresh?.().catch(() => {});
    // popover() removes itself on outside click / Esc without telling us.
    const watch = setInterval(() => {
      if (!current || !current.isConnected) {
        clearInterval(watch);
        S.open = false;
        current = null;
      }
    }, 400);
  }

  function init() {
    const btn = $('btn-notifications');
    if (!btn) return;
    btn.addEventListener('click', () => {
      if (S.open) {
        closePopover();
        S.open = false;
        return;
      }
      openPanel();
    });
    api.notifications.list().then((list) => {
      S.list = Array.isArray(list) ? list : [];
      renderBadge();
    }).catch(() => {});
    api.on.notificationNew((entry) => {
      if (!entry || S.list.some((e) => e.id === entry.id)) return;
      const activeId = window.AppState ? window.AppState.activeThreadId : null;
      if (activeId && entry.threadId === activeId) {
        entry.read = true;
        api.notifications.markRead([entry.id]).catch(() => {});
      }
      S.list.unshift(entry);
      renderBadge();
      redraw();
    });
    api.on.notificationChanged((list) => {
      S.list = Array.isArray(list) ? list : S.list;
      renderBadge();
      redraw();
    });
    renderBadge();
  }

  /** Record a notification (main process decides whether to also show a banner). */
  function push(entry) {
    return api.notifications.push(entry).catch(() => null);
  }

  /**
   * Opening a conversation should clear the bell for that conversation.
   *
   * Without this the red badge keeps counting notifications for a thread the
   * user is already looking at, which reads as "unread forever" to anyone who
   * cares about the dot going away.
   */
  async function markThreadRead(threadId) {
    if (!threadId) return;
    const res = await api.notifications.markThreadRead(threadId).catch(() => null);
    if (Array.isArray(res)) S.list = res;
    renderBadge();
  }

  window.Notifications = { init, push, open: openPanel, unread, markThreadRead, renderBadge };
})();

'use strict';

/*
 * Template for the macOS status menu. Kept free of Electron so the shape can be
 * checked without launching the app: recent and running conversations, the
 * notification centre, and the CoBots, each reopening the right view.
 */

function trayLabel(text, limit = 38) {
  const chars = [...String(text || '').replace(/\s+/g, ' ').trim()];
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : chars.join('');
}

function threadTitle(t, thread) {
  if (!thread) return t('新会话');
  if (thread.parentThreadId) return t('子智能体 · {0}', [thread.agentNickname || thread.name || t('助手')]);
  const name = String(thread.name || '').replace(/\s+/g, ' ').trim();
  if (name) return trayLabel(name);
  const preview = String(thread.preview || '')
    .replace(/<(plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return trayLabel(preview || t('新会话'));
}

function botState(t, bot) {
  const pending = Array.isArray(bot.pendingApprovals) ? bot.pendingApprovals.length : 0;
  if (pending) return t('{0} 项待批准', [pending]);
  if (bot.isWorking || bot.busy) {
    const phase = bot.liveProgress && bot.liveProgress.phase;
    if (phase === 'waiting') return t('等待中');
    if (phase === 'starting') return t('正在准备');
    return t('工作中');
  }
  if (bot.online) return t('在线');
  return t('空闲');
}

/**
 * @param {{threads?: object[], bots?: object[], notifications?: object[]}} data
 * @param {{t: Function, activeIds?: Set<string>, ownsBotThread?: Function,
 *   openThread: Function, openBot: Function, openNotification: Function,
 *   markAllRead: Function, openNotificationCenter: Function,
 *   openSettings: Function, openWindow: Function, quit: Function}} deps
 */
function trayMenuTemplate(data, deps) {
  const { t } = deps;
  const unread = (data.notifications || []).filter((entry) => !entry.read).length;
  const activeIds = deps.activeIds || new Set();
  const threads = (data.threads || []).filter((thread) =>
    thread && thread.id && !thread.archived && !thread.parentThreadId &&
    !(deps.ownsBotThread && deps.ownsBotThread(thread.id)));
  const isActive = (thread) => activeIds.has(thread.id) || (thread.status && thread.status.type === 'active');

  const recentItems = threads.slice(0, 8).map((thread) => ({
    label: `${isActive(thread) ? '● ' : ''}${threadTitle(t, thread)}`,
    click: () => deps.openThread(thread.id)
  }));
  if (!recentItems.length) recentItems.push({ label: t('暂无最近对话'), enabled: false });

  const active = threads.filter(isActive).slice(0, 8);
  const activeItems = active.map((thread) => ({
    label: threadTitle(t, thread),
    click: () => deps.openThread(thread.id)
  }));
  if (!activeItems.length) activeItems.push({ label: t('暂无活跃对话'), enabled: false });

  const notices = [...(data.notifications || [])]
    .sort((a, b) => (a.read ? 1 : 0) - (b.read ? 1 : 0) || (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 6);
  const noticeItems = notices.map((entry) => ({
    label: `${entry.read ? '' : '● '}${trayLabel(entry.title || entry.body || t('通知'), 36)}`,
    click: () => deps.openNotification(entry)
  }));
  if (!noticeItems.length) noticeItems.push({ label: t('暂无通知'), enabled: false });
  if (unread) noticeItems.unshift({ label: t('全部标为已读'), click: deps.markAllRead }, { type: 'separator' });
  noticeItems.push({ type: 'separator' }, { label: t('打开通知中心'), click: deps.openNotificationCenter });

  const bots = [...(data.bots || [])].filter((bot) => bot && bot.id).sort((a, b) => {
    const rank = (bot) => (bot.pendingApprovals && bot.pendingApprovals.length ? 0 : bot.isWorking || bot.busy ? 1 : bot.online ? 2 : 3);
    return rank(a) - rank(b) || String(a.name || '').localeCompare(String(b.name || ''));
  });
  const working = bots.filter((bot) => (bot.pendingApprovals && bot.pendingApprovals.length) || bot.isWorking || bot.busy).length;
  const botItems = bots.slice(0, 8).map((bot) => ({
    label: `${trayLabel(bot.name || t('CoBot'), 18)} · ${botState(t, bot)}`,
    click: () => deps.openBot(bot)
  }));
  if (!botItems.length) botItems.push({ label: t('暂无 CoBot'), enabled: false });

  return [
    { label: t('打开 CoCode'), click: deps.openWindow },
    { type: 'separator' },
    { label: t('最近对话'), submenu: recentItems },
    { label: active.length ? t('活跃对话（{0}）', [active.length]) : t('活跃对话'), submenu: activeItems },
    { label: unread ? t('通知（{0} 条未读）', [unread]) : t('通知'), submenu: noticeItems },
    { label: working ? t('CoBot（{0} 活跃）', [working]) : t('CoBot'), submenu: botItems },
    { type: 'separator' },
    { label: t('设置…'), click: deps.openSettings },
    { label: t('退出 CoCode'), click: deps.quit }
  ];
}

module.exports = { trayMenuTemplate, trayLabel, threadTitle, botState };

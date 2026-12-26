'use strict';

/*
 * CoBot workbench: inspect and edit tasks scheduled in the main process.
 */
(function () {
  const tr = window.I18N.t;
  const { h, icon, toast, dialog } = window.UI;
  const api = window.agent;

  const DEFAULT_BOT = 'cobot_default';
  const WEEKDAYS = [tr('日'), tr('一'), tr('二'), tr('三'), tr('四'), tr('五'), tr('六')];
  const INTERVALS = [[1, tr('1 小时')], [2, tr('2 小时')], [4, tr('4 小时')], [8, tr('8 小时')], [12, tr('12 小时')], [24, tr('24 小时')]];

  let editing = null;
  const taskPages = ['board'];
  let taskSnapshot = '';
  let approvalSnapshot;
  let renderVersion = 0;
  let selectedTask;
  let selectedRun;
  let filter = 'all';
  let view = 'chat';
  let bots = [];
  let botId = null;
  let panelTab = null;
  let chatVersion = 0;
  let groupId = null;
  let groupVersion = 0;
  let groupList = [];
  let draggingKey = null;
  let rowClock = false;
  let filterQuery = '';
  let rowClockTimer = null;
  const conversations = window.CobotChat.preferences(window.localStorage);
  const renderedText = new WeakMap();
  const seenBots = new Set();
  let botsPrimed = false;
  const archiving = new Set();
  const drafts = new Map();
  const attachmentDrafts = new Map();
  const quoteDrafts = new Map();
  const outgoing = new Map();
  const typingWindows = new Map();
  const launchingTasks = new Set();
  let typingTimer;
  const groupDrafts = new Map();
  let privateRecord = null;
  const chatComposers = new WeakMap();
  const chatAttachments = new WeakMap();
  const chatLogs = new WeakMap();
  const chatSearches = new WeakMap();
  let list = [];
  let modelsPromise;
  let disposeBotPanel;
  const surface = () => document.getElementById('cobot');
  const conversation = () => document.getElementById('conversation-surface');
  const nav = () => document.getElementById('btn-automations');
  const botNav = () => document.getElementById('cobot-nav');
  const activeBot = () => bots.find((bot) => bot.id === botId);
  const activeGroup = () => view === 'groups' ? groupList.find((group) => group.id === groupId) : null;
  const groupMembers = (group) => (group?.members || []).map((id) => bots.find((bot) => bot.id === id)).filter(Boolean);
  const memberLabel = (bot) => bots.some((other) => other.id !== bot.id && other.name === bot.name) ? `${bot.name} · ${bot.id}` : bot.name;
  const panelTasks = () => list.filter((task) => view === 'groups' ? task.groupId === groupId : !task.groupId && task.botId === botId);
  const botPanel = () => surface().querySelector('.cobot-bot-panel');
  const scopes = { workspaceWrite: '工作区写入', network: '工具联网', fullAccess: '完全访问' };
  const botScopes = { workspaceRead: '读取或搜索文件', workspaceWrite: '修改本地文件', shell: '运行命令', network: '访问网络', externalDirectory: '访问其他目录',
    botRead: '读取通讯录、状态或历史记录',
    botState: '修改记忆、规则或定时任务', communication: '主动发送消息或发起私聊', taskAssignment: 'CoBot 互相分配任务',
    desktop: '查看或操作桌面应用', calendar: '访问日历', reminders: '访问提醒事项',
    contacts: '访问通讯录', mail: '访问邮件', messages: '访问信息' };
  const targetRules = new Set(['desktop', 'calendar', 'reminders', 'contacts', 'mail', 'messages']);
  const desktopScopes = { desktopObserve: '查看应用窗口状态', desktopView: '查看应用界面与截图', desktopClick: '点击、滚动或打开应用',
    desktopType: '在应用中输入文字与按键', desktopSubmit: '在应用中发送、提交或确认',
    desktopForeground: '允许应用短暂切到前台', desktopBrowserAttach: '连接当前浏览器个人资料',
    calendarRead: '读取日历日程', calendarWrite: '在日历中新建日程', remindersRead: '读取提醒事项', remindersWrite: '新建提醒事项',
    contactsRead: '按姓名查找通讯录联系人', contactsWrite: '新建通讯录联系人', mailRead: '搜索或读取邮件', mailDraft: '创建邮件草稿',
    messagesRead: '读取指定号码或地址的信息历史', messagesSend: '发送一条信息' };
  const botModels = () => modelsPromise ||= api.cobot.models().finally(() => { modelsPromise = null; });
  const modeButton = nav();
  const entrance = window.CobotAvatar.node({ id: 'cobot-entrance', look: { shape: 'round', color: 'graphite' } },
    { size: 22, track: 'eyes', slot: 'entrance' });
  entrance.classList.add('cobot-entrance-face');
  modeButton.prepend(entrance);
  const entranceCount = h('span.cobot-unread', { hidden: true });
  const entranceApproval = h('span.cobot-nav-count.cobot-entrance-approval', { hidden: true, 'aria-hidden': 'true', text: '!' });
  modeButton.append(entranceApproval, entranceCount);

  function tint(bot) {
    const color = window.CobotLook.normalizeLook(bot?.look, bot?.id).color;
    return ({ snow: '#91949b', graphite: '#646873' })[color] || window.CobotLook.COLORS[color].fill;
  }

  function enterContent(element) {
    if (window.UI.motionReduced()) return;
    element.classList.remove('cobot-motion-in');
    void element.offsetWidth;
    element.classList.add('cobot-motion-in');
  }

  const pad = (n) => String(n).padStart(2, '0');

  function scheduleText(s) {
    switch (s.type) {
      case 'event': return tr('当 {0} 时执行', [s.event]);
      case 'daily': return tr("每天 {0}", [s.time]);
      case 'weekly': return tr("每周{0} {1}", [(s.weekdays || []).map((d) => WEEKDAYS[d]).join('、'), s.time]);
      case 'interval': return tr("每隔 {0} 小时", [s.hours]);
      case 'once': {
        const d = new Date(s.at);
        return tr("{0}月{1}日 {2}:{3}（一次）", [d.getMonth() + 1, d.getDate(), pad(d.getHours()), pad(d.getMinutes())]);
      }
      default: return '';
    }
  }

  function nextText(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const day = d.toDateString() === now.toDateString() ? tr('今天') : d.toDateString() === tomorrow.toDateString() ? tr('明天') : tr("{0}月{1}日", [d.getMonth() + 1, d.getDate()]);
    return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function label(status) {
    return tr(({ running: '运行中', completed: '已完成', approval: '待审批', review: '待确认', failed: '未完成', interrupted: '已中断',
      scheduled: '已排程', paused: '已暂停', unconfirmed: '未确认' })[status] || '未确认');
  }

  function statusOf(task) {
    if (task.pendingApproval || task.waitingForApproval) return 'approval';
    if (task.running) return 'running';
    return task.runs?.[0]?.status || task.lastStatus || (task.enabled ? 'scheduled' : 'paused');
  }

  // A finished draft still waits for the user's acknowledgement, but only the newest
  // run counts: the task itself is done, so it must not read as unfinished.
  function needsReview(task) {
    return !task.running && task.runs?.[0]?.review === 'pending';
  }

  function action(text, onclick, attrs = {}) {
    return h('button.btn.small.no-drag', { type: 'button', text, onclick, ...attrs });
  }

  function iconAction(label, glyph, onclick, attrs = {}) {
    const title = tr(label);
    return h('button.icon-btn.cobot-icon-action.no-drag', { type: 'button', title, 'aria-label': title, onclick, ...attrs },
      h('span', { 'aria-hidden': 'true', html: icon(glyph) }));
  }

  function disclosure(label, content) {
    const inner = h('div.model-family-body', { inert: true }, h('div.model-family-inner', null, content));
    const header = iconAction(label, 'file', () => {
      const open = group.classList.toggle('open');
      header.setAttribute('aria-expanded', String(open));
      inner.inert = !open;
    }, { 'aria-expanded': 'false' });
    const group = h('div.model-family', null, header, inner);
    return group;
  }

  async function refresh(taskUpdate) {
    if (privateRecord && !surface().hidden) refreshPrivateRecord(privateRecord);
    const version = ++renderVersion;
    try {
      const [tasks, profiles, groups] = await Promise.all([Array.isArray(taskUpdate) ? taskUpdate : api.automations.list(), api.cobot.list(), api.cobot.groups()]);
      if (version !== renderVersion) return;
      list = tasks;
      bots = profiles;
      groupList = groups;
      conversations.observe(conversationRows());
      updateEntrance();
      if (surface().hidden) return;
      const lostSelection = botId && !activeBot();
      if (!activeBot()) botId = bots.find((bot) => bot.id === DEFAULT_BOT)?.id || bots[0]?.id || null;
      if (view === 'groups' && groupId && !activeGroup()) {
        groupId = null;
        selectView('chat');
        return;
      }
      if (lostSelection && view === 'chat') { panelTab = null; resetTaskPanel(); paintBotPanel(); }
      paintNavigation();
      if (view === 'approvals') paintApprovals();
      if (view === 'chat') { if (lostSelection) paintChat(); else refreshChat(); }
      if (view === 'groups') refreshGroup();
      refreshTaskPanel();
      if (panelTab && activeGroup()) {
        const group = activeGroup();
        const face = botPanel().querySelector('[data-avatar-slot="management"]');
        if (face) {
          const shown = [...face.querySelectorAll('[data-face-member]')].map((cell) => cell.dataset.faceMember);
          if (JSON.stringify(shown) !== JSON.stringify(group.members)) face.replaceWith(groupAvatar(group, 'management'));
          else syncGroupAvatar(face, group);
        }
      } else if (panelTab && view === 'chat') {
        syncPanelIdentity(activeBot());
      }
    } catch (err) {
      if (version !== renderVersion || surface().hidden) return;
      body().replaceChildren(h('p.form-error', { role: 'alert', text: err.message }), action(tr('重试'), refresh));
    }
  }

  const body = () => surface().querySelector('.cobot-body');

  function resetTaskPanel() {
    taskPages.splice(0, taskPages.length, 'board');
    editing = null;
    selectedTask = selectedRun = null;
    filter = 'all';
    taskSnapshot = '';
  }

  function showTaskPage(page) {
    window.UI.closePopover();
    if (taskPages.at(-1) !== page) taskPages.push(page);
    paintBotPanel();
  }

  function taskBack() {
    if (taskPages.length < 2) return false;
    window.UI.closePopover();
    if (taskPages.pop() === 'editor') editing = null;
    paintBotPanel();
    return true;
  }

  function refreshTaskPanel() {
    if (panelTab !== 'tasks' || !['board', 'detail'].includes(taskPages.at(-1))) return;
    const snapshot = JSON.stringify([activeGroup()?.topic, panelTasks()]);
    if (taskSnapshot !== snapshot) paintBotPanel();
  }

  function durationText(ms) {
    if (!Number.isFinite(ms) || ms < 0) return null;
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return tr('{0} 秒', [seconds]);
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return seconds % 60 ? tr('{0} 分 {1} 秒', [minutes, seconds % 60]) : tr('{0} 分钟', [minutes]);
    const hours = Math.floor(minutes / 60);
    return minutes % 60 ? tr('{0} 小时 {1} 分', [hours, minutes % 60]) : tr('{0} 小时', [hours]);
  }

  function taskTime(caption, ms) {
    if (!ms) return null;
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return null;
    return h('small.cobot-task-time', null, tr(caption) + ' · ', h('time', { datetime: d.toISOString(), text: d.toLocaleString(), title: d.toLocaleString() }));
  }

  function paintQueue(root) {
    const owned = panelTasks();
    const group = activeGroup();
    const visible = owned.filter((task) => filter === 'all' || (filter === 'review' ? needsReview(task) : statusOf(task) === filter)
      || (filter === 'failed' && statusOf(task) === 'interrupted'));
    const filters = [['all', 'list'], ['running', 'play'], ['approval', 'shield'], ['review', 'file'], ['completed', 'check'], ['failed', 'alert']];
    const controls = h('div.cobot-filters', { role: 'group', 'aria-label': tr('筛选任务') }, filters.map(([value, glyph]) =>
      iconAction(value === 'all' ? '全部' : label(value), glyph, () => { filter = value; paintBotPanel(); },
        { 'aria-pressed': String(filter === value), 'data-cobot-key': `filter-${value}` })));
    const taskRow = (task) => {
      const select = () => { selectedTask = task.id; selectedRun = null; showTaskPage('detail'); };
      const project = window.App.projects().find((entry) => entry.path === task.cwd);
      return h('div.cobot-task-row', null,
        h('div.cobot-task', null,
          h('span', null, h('strong', { text: task.name }), h('small', { text: [project?.name, scheduleText(task.schedule)].filter(Boolean).join(' · ') })),
          h('span.cobot-task-meta', null, h('span.cobot-state', { 'data-status': statusOf(task), text: label(statusOf(task)) }),
            task.running && task.progress ? h('small.cobot-task-activity', { text: window.CobotChat.phrase(task.progress, tr) }) : null,
            needsReview(task) ? h('span.cobot-state', { 'data-status': 'review', text: tr('草稿待确认') }) : null,
            task.nextRunAt ? h('small', { text: nextText(task.nextRunAt) }) : null)),
        h('div.cobot-task-ops', null, taskRunControl(task, `run-${task.id}`),
          iconAction('查看任务详情', 'chevronRight', select, { ...taskActionName('查看任务详情', task), 'data-cobot-key': `task-${task.id}` })));
    };
    const rows = h('div.cobot-rows', null, group ? [
      { id: null, name: tr('全体') }, ...groupMembers(group)
    ].flatMap(({ id, name }) => {
      const scoped = visible.filter((task) => id ? task.taskScope !== 'all' && task.botId === id : task.taskScope === 'all');
      return scoped.length ? [h('h3.cobot-task-scope', { text: name }), ...scoped.map(taskRow)] : [];
    }) : visible.map(taskRow));
    if (!visible.length) rows.appendChild(h('p.cobot-empty', { text: tr(owned.length ? '没有符合条件的任务' : '暂无任务') }));
    if (group) root.append(h('div.cobot-topic', null,
      h('div', null, h('strong', { text: tr('群主题') }), h('p', { text: group.topic || tr('未设置群主题') })),
      iconAction('编辑群主题', 'edit', async () => {
        const updated = await dialog({ title: tr('编辑群主题'), input: { value: group.topic || '' }, body: tr('留空可清除主题。') });
        if (typeof updated !== 'string') return;
        try { await api.cobot.updateGroup(group.id, { topic: updated }); await refresh(); paintBotPanel(); }
        catch (err) { toast(err.message, { kind: 'error' }); }
      })));
    root.append(h('section.cobot-queue', null,
      h('div.cobot-section-head', null, h('h2', { text: tr('任务看板') }), h('div.cobot-actions', null,
        iconAction('新建任务', 'plus', () => edit(newTask()), { 'data-cobot-key': 'new-task' }))), controls, rows));
  }

  function selectView(next) {
    window.UI.closePopover();
    renderVersion++;
    const previous = view;
    view = next;
    resetTaskPanel();
    if (next !== previous || !['chat', 'groups'].includes(next)) panelTab = null;
    paintNavigation();
    if (next === 'chat') paintChat();
    if (next === 'groups') paintGroups();
    if (next === 'permissions') paintPermissions();
    if (next === 'settings') paintCobotSettings();
    if (next === 'approvals') paintApprovals();
    paintBotPanel();
    enterContent(body());
  }

  function conversationRows() {
    return conversations.sorted([
      ...bots.map((entry) => ({ key: `bot:${entry.id}`, entry, cursor: entry.lastIncoming })),
      ...groupList.map((entry) => ({ key: `group:${entry.id}`, entry, group: true, cursor: entry.lastMention }))
    ]);
  }

  function updateEntrance() {
    const total = conversationRows().reduce((n, row) => n + conversations.unread(row.key, row.cursor), 0);
    const pending = approvalCount();
    entranceCount.hidden = !total;
    entranceApproval.hidden = !pending;
    entranceCount.textContent = total > 99 ? '99+' : String(total);
    modeButton.setAttribute('aria-label', pending ? tr('CoBot，{0} 项待审批', [pending]) : total ? tr('CoBot，{0} 条未读消息', [total]) : 'CoBot');
  }

  function approvalCount() {
    return list.filter((task) => task.pendingApproval).length + bots.reduce((sum, bot) => sum + (bot.pendingApprovals?.length || 0), 0);
  }

  function acknowledge(key, cursor) {
    if (document.hidden || !document.hasFocus() || surface().hidden || !conversations.mark(key, cursor)) return;
    updateEntrance(); paintNavigation();
  }

  function reorder(id, target, after) {
    if (conversations.move(conversationRows(), id, target, after)) paintNavigation();
  }

  function conversationMenu(anchor, key, align = 'start') {
    const pinned = conversations.pinned(key);
    const rows = conversationRows();
    const peers = rows.filter((other) => conversations.pinned(other.key) === pinned);
    const index = peers.findIndex((other) => other.key === key);
    const target = rows.find((other) => other.key === key);
    if (!target) return;
    const { entry, group } = target;
    const muted = !group && entry.notifyEnabled === false;
    const popup = window.UI.popover(anchor, { align, items: [
      { label: tr(pinned ? '取消置顶对话' : '置顶对话'), icon: 'pin', onClick: () => { conversations.pin(key); paintNavigation(); } },
      { label: tr('上移对话'), disabled: index < 1, onClick: () => reorder(key, peers[index - 1]?.key, false) },
      { label: tr('下移对话'), disabled: index === peers.length - 1, onClick: () => reorder(key, peers[index + 1]?.key, true) },
      { label: tr('按最近消息排列'), icon: 'clock', onClick: arrangeByRecent },
      'separator',
      ...(group ? [
        { label: tr('群管理'), icon: 'users', onClick: () => openManagement(key, 'members') },
        { label: tr('重命名群聊'), icon: 'pencil', onClick: () => renameGroup(entry) }
      ] : [
        { label: tr('CoBot 资料'), icon: 'user', onClick: () => openManagement(key, 'profile') },
        { label: tr(muted ? '取消静音' : '静音此 CoBot'), icon: 'bell', onClick: () => setMuted(entry, !muted) }
      ]),
      ...(group || entry.id !== DEFAULT_BOT ? ['separator', {
        label: tr(group ? '解散群聊…' : '移除 CoBot…'), icon: 'trash', danger: true,
        onClick: () => archiveConversation(entry, group, anchor)
      }] : [])
    ] });
    if (!popup) return;
    const items = [...popup.querySelectorAll('.menu-item')];
    items.forEach((item) => item.setAttribute('role', 'menuitem'));
    const enabled = items.filter((item) => !item.disabled);
    enabled[0]?.focus({ preventScroll: true });
    popup.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        window.UI.closePopover();
        anchor.focus({ preventScroll: true });
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const current = enabled.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 :
          (current + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
        enabled[next]?.focus({ preventScroll: true });
      }
    });
  }

  function openManagement(key, tab) {
    const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    if (kind === 'group') groupId = id; else botId = id;
    selectView(kind === 'group' ? 'groups' : 'chat');
    panelTab = tab;
    paintBotPanel();
  }

  async function setMuted(bot, muted) {
    try { await api.cobot.save({ id: bot.id, notifyEnabled: !muted }); await refresh(); }
    catch (err) { toast(err.message, { kind: 'error' }); }
  }

  async function renameGroup(group) {
    const name = await dialog({ title: tr('重命名群聊'), input: { value: group.name, placeholder: tr('群聊名称') }, confirmText: tr('保存') });
    if (typeof name !== 'string' || !name.trim() || name.trim() === group.name) return;
    try { await api.cobot.updateGroup(group.id, { name: name.trim() }); await refresh(); }
    catch (err) { toast(err.message, { kind: 'error' }); }
  }

  async function archiveConversation(entry, group, anchor) {
    if (!group && entry.id === DEFAULT_BOT) return;
    const key = `${group ? 'group' : 'bot'}:${entry.id}`;
    if (archiving.has(key)) return;
    archiving.add(key);
    try {
      const confirmed = await dialog({
        title: tr(group ? '解散「{0}」？' : '移除「{0}」？', [entry.name]),
        body: tr(group ? '群聊会从列表移除，群任务会被归档。聊天记录保留在本机档案里，成员 CoBot 不受影响。' :
          '此 CoBot 会从列表和所在群聊移除，任务将归档，聊天记录保留在本机。'),
        confirmText: tr(group ? '解散群聊' : '移除 CoBot'), danger: true
      });
      if (!confirmed) { anchor.focus({ preventScroll: true }); return; }
      if (group) await api.cobot.archiveGroup(entry.id);
      else await api.cobot.remove(entry.id);
      await refresh();
      toast(tr(group ? '已解散群聊' : '已移除 CoBot'));
    } catch (err) {
      toast(err.message, { kind: 'error' });
      anchor.focus({ preventScroll: true });
    } finally {
      archiving.delete(key);
    }
  }

  /** One-off: put the unpinned and pinned rows each in order of their latest message. */
  function arrangeByRecent() {
    const rows = conversationRows();
    const recent = (row) => row.entry.lastMessage?.at || 0;
    conversations.arrange([...rows].sort((a, b) => recent(b) - recent(a)).map((row) => row.key));
    paintNavigation();
  }

  function sidebarFilter() {
    let box = document.getElementById('cobot-filter');
    if (box) return box;
    const input = h('input.text-input', { type: 'search', placeholder: tr('搜索 CoBot 和群聊'), 'aria-label': tr('搜索 CoBot 和群聊') });
    input.addEventListener('input', () => { filterQuery = input.value.trim().toLowerCase(); applyFilter(); });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !input.value) return;
      event.stopPropagation();
      input.value = ''; filterQuery = ''; applyFilter();
    });
    box = h('div.cobot-filter', { id: 'cobot-filter', hidden: true }, input,
      h('span.cobot-filter-count', { hidden: true, 'aria-live': 'polite' }),
      h('p.cobot-filter-empty', { hidden: true, role: 'status', text: tr('没有匹配的 CoBot 或群聊') }));
    const list = document.getElementById('cobot-bot-list');
    list.parentElement.insertBefore(box, list);
    return box;
  }

  function applyFilter() {
    const rows = [...document.getElementById('cobot-bot-list').children];
    let shown = 0;
    for (const row of rows) {
      row.hidden = Boolean(filterQuery) && !String(row.dataset.search || '').includes(filterQuery);
      if (!row.hidden) shown++;
    }
    const box = sidebarFilter();
    box.querySelector('.cobot-filter-empty').hidden = !filterQuery || shown > 0;
    const count = box.querySelector('.cobot-filter-count');
    if (count) {
      count.hidden = !filterQuery;
      count.textContent = tr('{0} 个匹配', [shown]);
    }
  }

  function groupFaceIdentity(group) {
    return group.members.slice(0, 6).map((id) => {
      const bot = bots.find((b) => b.id === id);
      return [id, bot?.name, bot?.look];
    });
  }

  function groupWaits(groupId, id) {
    return groupWaitCount(groupId, id) > 0;
  }

  function groupWaitCount(groupId, id) {
    return bots.reduce((sum, bot) => sum + ((!id || bot.id === id) ? (bot.pendingApprovals || []).filter((a) => a.groupId === groupId).length : 0), 0) +
      list.filter((task) => task.groupId === groupId && (!id || task.botId === id) && task.pendingApproval).length;
  }

  /** Approvals that belong to a Bot's private chat: its own runs and its private tasks. */
  function privateWaitCount(bot) {
    return (bot.pendingApprovals || []).filter((a) => !a.groupId).length +
      list.filter((task) => !task.groupId && task.botId === bot.id && task.pendingApproval).length;
  }

  function syncGroupAvatar(holder, group) {
    if (!holder || !group) return;
    const live = new Set(group.liveWorkingIds || []);
    for (const cell of holder.querySelectorAll('[data-face-member]')) {
      const id = cell.dataset.faceMember;
      const active = live.has(id) && !groupWaits(group.id, id);
      if (cell.dataset.generating === String(active)) continue;
      cell.dataset.generating = String(active);
      const bot = bots.find((b) => b.id === id) || { id };
      // An idle group member is a still SVG, not an observer of the same bot's
      // private conversation, another room's gaze, or the row's unread pulses.
      cell.replaceChildren(window.CobotAvatar.node(bot, { size: Number(cell.dataset.size), slot: `${holder.dataset.avatarSlot}:${group.id}`,
        animate: active, busy: active }));
    }
  }

  function groupAvatar(group, slot) {
    const members = group.members.slice(0, 6);
    const size = [0, 32, 22, 19, 19, 15, 15][members.length];
    const holder = h('span.cobot-group-face', { 'data-avatar-slot': slot, 'data-member-count': members.length },
      members.map((id) => h('span.cobot-group-cell', { 'data-face-member': id, 'data-size': size, title: bots.find((bot) => bot.id === id)?.name || id })));
    syncGroupAvatar(holder, group);
    return holder;
  }

  const PROXY_CHOICES = [
    ['workspaceRead', '读取工作文件夹'], ['workspaceEdit', '修改工作文件夹中的文件'],
    ['shell', '在工作文件夹运行命令'], ['mail', '读取或起草邮件']
  ];

  function hiddenCoordinator(id) {
    return typeof id === 'string' && id.startsWith('manager-');
  }

  function livePhrase(progress, name) {
    if (!progress) return '';
    return name ? window.CobotChat.activity(progress, name, tr) : window.CobotChat.phrase(progress, tr);
  }

  // A finished run is already visible as its reply; only work in progress and a recent failure
  // stay on the row, and only until the main process's short presence window ends.
  function liveRowProgress(progress, now = Date.now()) {
    if (!progress || progress.phase === 'completed' || (progress.until && progress.until <= now)) return null;
    return progress;
  }

  const toneOf = (progress) => progress.phase === 'failed' ? 'failed' : progress.phase === 'waiting' ? 'waiting' : 'working';

  /** Second line of a sidebar row: what needs the user, what is happening, or the latest message. */
  function rowPreview(entry, group, waiting, working) {
    if (waiting) return { text: waiting > 1 ? tr('{0} 项操作等你审批', [waiting]) : tr('有操作等你审批'), tone: 'waiting' };
    const nameOf = (id) => bots.find((bot) => bot.id === id)?.name || '';
    if (!group) {
      const live = liveRowProgress(entry.liveProgress);
      if (live) return { text: livePhrase(live), tone: toneOf(live) };
    } else {
      const ids = (entry.liveWorkingIds || []).filter((id) => !hiddenCoordinator(id));
      const progress = entry.liveProgress || {};
      const only = ids.length === 1 && liveRowProgress(progress[ids[0]]);
      if (only) return { text: livePhrase(only, nameOf(ids[0])), tone: toneOf(only) };
      if (ids.length) return { text: tr('{0} 位成员工作中…', [ids.length]), tone: 'working' };
      if (entry.routing) return { text: tr('正在安排谁来回复…'), tone: 'working' };
      const failed = Object.entries(progress).map(([id, value]) => [id, liveRowProgress(value)])
        .filter(([, value]) => value?.phase === 'failed').sort((a, b) => (b[1].finishedAt || 0) - (a[1].finishedAt || 0))[0];
      if (failed) return { text: livePhrase(failed[1], nameOf(failed[0])), tone: 'failed' };
    }
    if (working) return { text: group ? tr('{0} 位成员工作中…', [entry.liveWorkingIds?.length || 1]) : tr('工作中…'), tone: 'working' };
    if (!group && !entry.model) return { text: tr('还没有选择模型'), tone: 'waiting' };
    const last = entry.lastMessage;
    if (!last?.text) return { text: group ? tr('{0} 位成员', [entry.members?.length || 0]) : tr('还没有消息') };
    const plain = String(last.text).replace(/```[\s\S]*?(?:```|$)/g, ` ${tr('[代码]')} `)
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_~#>|]/g, '').replace(/\s+/g, ' ').trim();
    const who = group ? (last.senderId ? last.name : tr('我')) : last.role === 'user' ? tr('我') : last.role === 'event' ? tr('任务') : '';
    return { text: who ? tr('{0}：{1}', [who, plain]) : plain };
  }

  function shortTime(at) {
    if (!Number.isFinite(at)) return '';
    const date = new Date(at), today = new Date();
    if (date.toDateString() === today.toDateString()) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return tr('昨天');
    return date.getFullYear() === today.getFullYear() ? `${date.getMonth() + 1}/${date.getDate()}` : date.toLocaleDateString();
  }

  function paintPreview(row, entry, group, waiting, working) {
    const preview = rowPreview(entry, group, waiting, working);
    const node = row.querySelector('.cobot-row-preview');
    if (node.textContent !== preview.text) { node.textContent = preview.text; node.title = preview.text; }
    node.dataset.tone = preview.tone || '';
    if (preview.tone === 'working' || preview.tone === 'failed') rowClock = true;
    return preview;
  }

  /** Refreshes only the preview lines, so the navigation buttons are not rebuilt every second. */
  function tickRows() {
    rowClockTimer = null;
    rowClock = false;
    if (surface().hidden) return;
    const sidebar = document.getElementById('cobot-bot-list');
    for (const { key, entry, group } of conversationRows()) {
      const row = sidebar?.querySelector(`[data-conversation="${CSS.escape(key)}"]`);
      if (!row) continue;
      paintPreview(row, entry, group, group ? groupWaitCount(entry.id) : privateWaitCount(entry),
        group ? Boolean(entry.liveWorkingIds?.length) : entry.isDirectWorking === true);
    }
    if (rowClock) rowClockTimer = setTimeout(tickRows, 1000);
    rowClock = false;
  }

  function paintNavigation() {
    const count = approvalCount();
    const navItems = [
      ['createBot', '创建 CoBot', 'plus', () => createBot()],
      ['groups', '创建群聊', 'users', createGroup],
      ['approvals', '待审批', 'hourglass', () => selectView('approvals')],
      ['permissions', '权限', 'shield', () => selectView('permissions')],
      ['settings', '设置', 'settings', () => selectView('settings')]
    ];
    const current = document.activeElement?.dataset?.botNav;
    botNav().replaceChildren(...navItems.map(([key, title, glyph, onclick]) =>
      h('button.nav-item', { type: 'button', 'data-bot-nav': key, 'aria-current': view === key ? 'page' : null, onclick },
        h('span.cobot-nav-icon', { html: icon(glyph) }), h('span', { text: tr(title) }),
        key === 'approvals' && count ? h('span.cobot-nav-count', { text: String(count) }) : null)));
    if (current) botNav().querySelector(`[data-bot-nav="${CSS.escape(current)}"]`)?.focus({ preventScroll: true });
    const sidebar = document.getElementById('cobot-bot-list');
    const focused = document.activeElement?.dataset?.conversation;
    // Like the conversation list, only rows that were not there before fade in.
    const fresh = (key) => {
      const isNew = botsPrimed && !seenBots.has(key);
      seenBots.add(key);
      return isNew ? 'enter' : null;
    };
    const existing = new Map([...sidebar.children].map((row) => [row.dataset.conversation, row]));
    let anchor = sidebar.firstChild;
    for (const { key, entry, group, cursor } of conversationRows()) {
      let row = existing.get(key);
      const identity = JSON.stringify([entry.name, entry.look, group ? groupFaceIdentity(entry) : null]);
      if (row?.dataset.identity !== identity) {
        if (row === anchor) anchor = row?.nextSibling;
        row?.remove();
        row = h('button.cobot-bot-row', {
          type: 'button', draggable: 'true', 'data-conversation': key, 'data-bot-id': group ? null : entry.id,
          'data-group-id': group ? entry.id : null, 'data-identity': identity, class: fresh(key),
          onclick: () => {
            if (group) {
              if (groupId === entry.id && view === 'groups') return;
              groupId = entry.id; selectView('groups');
            } else {
              window.CobotAvatar.spin(`${entry.id}:sidebar`);
              if (botId === entry.id && view === 'chat') return;
              botId = entry.id; selectView('chat');
            }
          },
          oncontextmenu: (e) => { e.preventDefault(); conversationMenu(row, key); },
          onkeydown: (e) => {
            if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); conversationMenu(row, key); }
          },
          ondragstart: (e) => { draggingKey = key; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', key); },
          ondragend: () => { draggingKey = null; sidebar.querySelectorAll('.drop-before,.drop-after').forEach((el) => el.classList.remove('drop-before','drop-after')); },
          ondragover: (e) => {
            if (!draggingKey || draggingKey === key || conversations.pinned(key) !== conversations.pinned(draggingKey)) return;
            e.preventDefault();
            const after = e.clientY >= row.getBoundingClientRect().top + row.offsetHeight / 2;
            row.classList.toggle('drop-before', !after); row.classList.toggle('drop-after', after);
          },
          ondragleave: () => row.classList.remove('drop-before', 'drop-after'),
          ondrop: (e) => { e.preventDefault(); row.classList.remove('drop-before', 'drop-after');
            if (draggingKey) reorder(draggingKey, key, e.clientY >= row.getBoundingClientRect().top + row.offsetHeight / 2);
          }
        }, h('span.cobot-row-face', null, group ? groupAvatar(entry, 'sidebar') :
          window.CobotAvatar.node(entry, { size: 32, slot: 'sidebar', track: 'row' }), h('i.cobot-presence')),
        h('span.cobot-row-text', null,
          h('span.cobot-row-line', null, h('span.cobot-bot-name', { text: entry.name, title: entry.name }),
            h('span.cobot-muted', { html: icon('bell'), title: tr('已静音'), hidden: true }),
            h('span.cobot-pinned', { html: icon('pin'), title: tr('置顶') }), h('time.cobot-row-time')),
          h('span.cobot-row-line', null, h('span.cobot-row-preview'), h('span.cobot-unread'))));
      }
      existing.delete(key);
      const unread = conversations.unread(key, cursor);
      const badge = row.querySelector('.cobot-unread');
      badge.textContent = unread > 99 ? '99+' : String(unread);
      badge.hidden = !unread;
      const waiting = group ? groupWaitCount(entry.id) : privateWaitCount(entry);
      const working = group ? Boolean(entry.liveWorkingIds?.length) : entry.isDirectWorking === true;
      const presence = row.querySelector('.cobot-presence');
      const preview = paintPreview(row, entry, group, waiting, working);
      presence.hidden = !waiting && !working;
      presence.classList.toggle('waiting', Boolean(waiting));
      presence.title = tr(waiting ? '待审批' : '工作中');
      row.querySelector('.cobot-pinned').hidden = !conversations.pinned(key);
      const muted = !group && entry.notifyEnabled === false;
      row.querySelector('.cobot-muted').hidden = !muted;
      const rowTasks = list.filter((task) => group ? task.groupId === entry.id : (!task.groupId && task.botId === entry.id));
      row.dataset.search = [entry.name, preview.text, ...rowTasks.map((task) => task.name),
        ...(group ? (entry.members || []).map((id) => bots.find((bot) => bot.id === id)?.name) : [])]
        .filter(Boolean).join(' ').toLowerCase();
      const time = row.querySelector('.cobot-row-time');
      const at = entry.lastMessage?.at;
      time.textContent = shortTime(at);
      if (at) time.dateTime = new Date(at).toISOString(); else time.removeAttribute('datetime');
      const taskSignal = !group && list.filter((t) => !t.groupId && t.botId === entry.id && t.runs?.[0]?.status !== 'running')
        .map((t) => t.runs?.[0]?.id).filter(Boolean).join(':');
      const previous = row.chatSignal;
      const finished = previous && ((previous.working && !working && !waiting) || (taskSignal && taskSignal !== previous.taskSignal));
      const notice = previous && ((cursor?.id && previous.incoming !== cursor.id) || (waiting && !previous.waiting));
      row.chatSignal = { taskSignal, working, waiting, incoming: cursor?.id };
      if (group) syncGroupAvatar(row.querySelector('.cobot-group-face'), entry);
      else window.CobotAvatar.expression(row.querySelector('.cobot-row-face .cobot-face'),
        waiting ? 'waiting' : working ? 'focused' : entry.online === false ? 'rest' : 'neutral',
        finished ? 'done' : notice ? 'notice' : null);
      row.setAttribute('aria-label', [entry.name, group ? tr('群聊') : null, muted ? tr('已静音') : null,
        waiting ? (waiting > 1 ? tr('{0} 项操作等你审批', [waiting]) : tr('待审批')) : working ? tr('工作中') : null,
        unread ? tr('{0} 条未读消息', [unread]) : null, preview.text].filter(Boolean).join(' · '));
      const selected = group ? entry.id === groupId && view === 'groups' : entry.id === botId && view === 'chat';
      row.setAttribute('aria-pressed', String(selected));
      row.setAttribute('aria-current', String(selected));
      if (row !== anchor) sidebar.insertBefore(row, anchor || null);
      anchor = row.nextSibling;
    }
    for (const row of existing.values()) row.remove();
    const filter = sidebarFilter();
    filter.hidden = surface().hidden || (sidebar.children.length < 6 && !filterQuery);
    applyFilter();
    // Elapsed seconds and short-lived failure notes change without a main-process event.
    clearTimeout(rowClockTimer);
    rowClockTimer = rowClock ? setTimeout(tickRows, 1000) : null;
    rowClock = false;
    if (focused && document.activeElement === document.body) sidebar.querySelector(`[data-conversation="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    if (bots.length || groupList.length) botsPrimed = true;
    const title = surface().querySelector('.cobot-toolbar-title');
    if (title) {
      const group = view === 'groups' && groupList.find((entry) => entry.id === groupId);
      const bot = group ? null : activeBot();
      surface().style.setProperty('--cobot-color', tint(bot));
      const identity = JSON.stringify([bot?.id, bot?.name, bot?.look, group?.id, group?.name, group && groupFaceIdentity(group)]);
      if (title.dataset.identity !== identity) {
        title.dataset.identity = identity;
        title.replaceChildren(...(group ? [groupAvatar(group, 'title')] : bot ? [window.CobotAvatar.node(bot, { size: 22, animate: false })] : []),
          h('span', { text: group?.name || bot?.name || 'CoBot' }));
      }
      if (group) syncGroupAvatar(title.querySelector('.cobot-group-face'), group);
      if (group && panelTab) syncGroupAvatar(botPanel()?.querySelector('.cobot-group-face'), group);
    }
    const toggle = surface().querySelector('[data-cobot-panel-toggle]');
    if (toggle) {
      toggle.disabled = view === 'groups' ? !activeGroup() : view !== 'chat' || !activeBot();
      toggle.title = tr(view === 'groups' ? '群管理' : 'CoBot 管理');
      toggle.setAttribute('aria-label', toggle.title);
    }
    const menu = surface().querySelector('[data-cobot-conversation-menu]');
    if (menu) menu.hidden = !activeGroup() && !(view === 'chat' && activeBot());
  }

  function createBot() {
    selectView('createBot');
    panelTab = null;
    paintBotPanel();
    body().replaceChildren(botForm(null, 'profile'));
  }

  function listEditor(entries, labels = ['记忆条目', '移除此条记忆', '添加记忆条目']) {
    const rows = h('ol.cobot-memory-list');
    const add = (value = '') => {
      const input = h('textarea.text-input', { rows: 2, 'aria-label': tr(labels[0]) });
      input.value = value;
      const row = h('li.cobot-memory-row', null, input, iconAction(labels[1], 'x', () => {
        const next = row.nextElementSibling || row.previousElementSibling;
        row.remove();
        (next?.querySelector('textarea') || addButton).focus();
      }));
      rows.append(row);
      return input;
    };
    const addButton = iconAction(labels[2], 'plus', () => {
      const input = add();
      enterContent(input.parentElement);
      input.focus();
    });
    for (const entry of entries) add(entry);
    return {
      element: h('div.cobot-memory-editor', null, rows, addButton),
      value: () => Array.from(rows.querySelectorAll('textarea'), (input) => input.value.trim()).filter(Boolean),
      replace(values) { rows.replaceChildren(); for (const value of values) add(value); }
    };
  }

  function memoryHistory(bot, entries) {
    const rows = h('div.cobot-version-list');
    const panel = h('details.cobot-policy-card', { 'data-cobot-memory-history': '' },
      h('summary', { text: tr('记忆版本') }), rows);
    let revision = 0;
    const draw = ({ versions = [] } = {}) => {
      if (!versions.length) {
        rows.replaceChildren(h('p', { text: tr('暂无可恢复的历史版本') }));
        return;
      }
      const sources = { user: '手动编辑', bot: 'CoBot 更新', manager: '管理 CoBot 更新', file: '文件同步', restore: '恢复版本', initial: '初始版本' };
      rows.replaceChildren(...versions.map((version, i) => {
        const date = new Date(version.at);
        const when = Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
        const actor = version.actorId && (bots.find(({ id }) => id === version.actorId)?.name || version.actorId);
        const description = [when, tr(sources[version.source] || '记忆更新'), actor].filter(Boolean).join(' · ');
        return h('div.cobot-policy-row', null, h('span', { text: description }),
          i === 0 ? h('small', { text: tr('当前版本') }) : action(tr('恢复此版本'), async () => {
            if (!(await dialog({ title: tr('恢复此记忆版本？'),
              body: tr('未保存的编辑将被替换；已保存的版本仍保留在历史中。'),
              confirmText: tr('恢复此版本') })) || !panel.isConnected) return;
            const form = panel.closest('form');
            form.inert = true;
            try {
              const history = await api.cobot.restoreMemory(bot.id, version.id);
              const saved = (await api.cobot.list()).find(({ id }) => id === bot.id);
              if (panel.isConnected && saved) {
                entries.replace(saved.memoryEntries ?? (saved.memory || '').split(/\r?\n/).filter(Boolean));
                draw(history);
              }
              toast(tr('已恢复记忆版本'));
              await refresh();
            } catch (err) { toast(err.message, { kind: 'error' }); }
            finally {
              form.inert = false;
              if (panel.isConnected && panel.open) panel.querySelector('summary').focus({ preventScroll: true });
            }
          }));
      }), versions.length === 1 ? h('p', { text: tr('暂无可恢复的历史版本') }) : '');
    };
    panel.refreshVersions = async () => {
      if (!panel.open) return;
      const version = ++revision;
      rows.replaceChildren(h('p', { text: tr('加载中…') }));
      try {
        const history = await api.cobot.memoryHistory(bot.id);
        if (panel.isConnected && version === revision) draw(history);
      } catch (err) {
        if (panel.isConnected && version === revision) rows.replaceChildren(h('p.form-error', { text: err.message }));
      }
    };
    panel.addEventListener('toggle', panel.refreshVersions);
    return panel;
  }

  function runtimePreview(bot) {
    const content = h('div');
    const panel = h('details.cobot-policy-card', { 'data-cobot-runtime-preview': '' },
      h('summary', { text: tr('预览基础指令') }),
      h('p', { text: tr('按已保存配置生成，不含本轮动态历史、任务或附件。') }), content);
    let revision = 0;
    panel.refreshInstructions = async () => {
      if (!panel.open) return;
      const version = ++revision;
      content.replaceChildren(h('p', { text: tr('加载中…') }));
      try {
        const instructions = await api.cobot.runtimeInstructions(bot.id);
        if (panel.isConnected && version === revision) {
          content.replaceChildren(h('pre.cobot-runtime-instructions', { text: instructions }));
        }
      } catch (err) {
        if (panel.isConnected && version === revision) content.replaceChildren(h('p.form-error', { text: err.message }));
      }
    };
    panel.addEventListener('toggle', panel.refreshInstructions);
    return panel;
  }

  function menuPicker(entries, value = '', attrs = {}, openMenu) {
    const text = h('span');
    const button = h('button.text-input.cobot-picker', { type: 'button', 'aria-haspopup': 'menu', ...attrs },
      text, h('span', { 'aria-hidden': 'true', html: icon('chevron') }));
    const selection = (id) => {
      button.value = id || '';
      text.textContent = entries.find(([key]) => key === button.value)?.[1] || button.value || tr('请选择');
    };
    const choose = (id) => {
      selection(id);
      button.dispatchEvent(new Event('change', { bubbles: true }));
    };
    button.setOptions = (options, selected = button.value) => { entries = options; selection(selected); };
    selection(value);
    button.addEventListener('click', () => {
      if (openMenu) return openMenu(button, choose);
      const popup = window.UI.popover(button, { width: Math.min(360, Math.max(180, button.offsetWidth)), items: entries.map(([id, label]) =>
        ({ label, checked: id === button.value, onClick: () => {
          choose(id);
          if (button.isConnected) button.focus({ preventScroll: true });
        } })) });
      if (!popup) return;
      const options = [...popup.querySelectorAll('.menu-item')];
      options.forEach((option, index) => {
        option.setAttribute('role', 'menuitemradio');
        option.setAttribute('aria-checked', String(entries[index][0] === button.value));
      });
      (options.find((option) => option.classList.contains('checked')) || options[0])?.focus({ preventScroll: true });
      popup.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          window.UI.closePopover();
          button.focus({ preventScroll: true });
          return;
        }
        if (!options.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const current = options.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 :
          (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
        options[next].focus();
      });
    });
    return button;
  }

  function modelPicker(value) {
    const picker = menuPicker([['', tr('请选择模型')]], value, { class: 'cobot-model-picker' }, async (button, choose) => {
      button.disabled = true;
      try {
        const models = await botModels();
        if (!button.isConnected) return;
        picker.setOptions([['', tr('请选择模型')], ...models.map(({ id, displayName }) => [id, displayName || id])]);
        window.App.modelMenu(button, { selection: { models, value: button.value, choose } });
      } catch (err) { toast(err.message, { kind: 'error' }); }
      finally { button.disabled = false; }
    });
    if (value) botModels().then((models) => picker.setOptions(models.map(({ id, displayName }) => [id, displayName || id]))).catch(() => {});
    return picker;
  }

  function botForm(bot, tab) {
    const profile = tab === 'profile';
    const form = h('form.cobot-settings', null, h('h2', { text: tr(profile ? (bot ? 'CoBot 人设' : '创建 CoBot') : tab === 'memory' ? '记忆' : '工作规则') }));
    const fields = {};
    let avatarEditor = null;
    let entries = null;
    let managementGranted = bot?.managementGranted === true;
    const add = (key, label, control, hint) => {
      fields[key] = control;
      form.append(field(tr(label), control, hint && tr(hint)));
      control.setAttribute('aria-label', tr(label));
    };
    const input = (key, attrs = {}) => h('input.text-input', { value: bot?.[key] ?? '', ...attrs });
    const textarea = (key, max) => {
      const control = h('textarea.text-input.tall', { maxlength: max });
      control.value = bot?.[key] || '';
      return control;
    };
    if (profile) {
      add('name', 'CoBot 名称', input('name', { required: true, maxlength: 60 }));
      avatarEditor = window.CobotAvatar.editor(bot);
      form.append(field(tr('头像'), avatarEditor.element));
      const projects = window.App.projects().filter((entry) => entry.exists);
      const options = [['', '选择工作文件夹'], ...projects.map((entry) => [entry.path, entry.name])];
      if (bot?.cwd && !options.some(([id]) => id === bot.cwd)) options.push([bot.cwd, bot.cwd]);
      add('persona', '角色指令', textarea('persona', 8000));
      const managementLabel = () => tr(managementGranted ? '撤销管理权限' : '授予管理权限');
      const management = action(managementLabel(), async () => {
        management.disabled = true;
        const grant = !managementGranted;
        try {
          if (grant && !(await dialog({ title: tr('授予 CoBot 管理权限？'),
            body: tr('在你和它的对话里，此 CoBot 可以直接更改其他 CoBot 的任务、记忆和工作规则，也能创建同事、指派工作。文件、系统与工具审批不变；指派工作中的代批需要你另外勾选。'),
            confirmText: tr('授予管理权限') }))) return;
          if (bot) {
            const result = await api.cobot.setManagement(bot.id, grant);
            managementGranted = result.managementGranted === true;
            const current = bots.find(({ id }) => id === bot.id);
            if (current) current.managementGranted = managementGranted;
          } else managementGranted = grant;
          management.textContent = managementLabel();
          syncProxy();
        } catch (err) { toast(err.message, { kind: 'error' }); }
        finally { management.disabled = false; }
      }, { 'data-cobot-management-toggle': '' });
      form.append(field(tr('CoBot 管理权限'), management, tr(bot ? '授权后下一轮可使用管理工具；撤销立即生效。' : '授权将在创建 CoBot 后生效。')));
      const proxyControls = [];
      const syncProxy = () => { for (const control of proxyControls) control.disabled = !managementGranted; };
      if (bot) {
        let proxy = [...(bot.proxyApproval || [])];
        form.append(h('div.cobot-policy-card', { 'data-cobot-proxy': '' }, h('h3', { text: tr('指派工作时可代批') }),
          h('p', { text: tr('此 CoBot 指派给同事的工作中，勾选的类别由它替你批准，不再弹窗；其余仍由你决定。发送、提交、联网和工作文件夹以外的访问始终问你，每次代批都会记在同事的活动里。需要先授予管理权限。') }),
          ...PROXY_CHOICES.map(([key, title]) => {
            const control = h('input', { type: 'checkbox', 'aria-label': tr(title), 'data-proxy-category': key });
            control.checked = proxy.includes(key);
            proxyControls.push(control);
            control.addEventListener('change', async () => {
              const next = control.checked ? [...new Set([...proxy, key])] : proxy.filter((item) => item !== key);
              control.disabled = true;
              try {
                proxy = (await api.cobot.setProxyApproval(bot.id, next)).proxyApproval;
                const current = bots.find(({ id }) => id === bot.id);
                if (current) current.proxyApproval = proxy;
              } catch (err) {
                control.checked = !control.checked;
                toast(err.message, { kind: 'error' });
              } finally { control.disabled = !managementGranted; }
            });
            return h('label.cobot-policy-row', null, h('span', null, h('strong', { text: tr(title) })), control);
          })));
        syncProxy();
      }
      add('model', 'CoBot 模型', modelPicker(bot?.model));
      add('cwd', '工作文件夹', menuPicker(options.map(([id, label]) => [id, tr(label)]), bot?.cwd || ''), '可不选择。文件夹只帮助 CoBot 定位文件，不改变审批规则。');
      form.append(h('div.cobot-policy-card', null, h('h3', { text: tr('对话偏好') }),
        ...[
          ['notifyEnabled', '静音此 CoBot', '立即关闭桌面通知（含审批提醒）；未读角标、聊天记录和待审批项仍然保留。'],
          ['greetOnCreate', '不主动开场', '不在新建 CoBot 或首次配置模型时主动发送问候。']
        ].map(([key, title, hint]) => {
          const control = h('input', { type: 'checkbox', name: key, 'aria-label': tr(title), checked: bot?.[key] === false });
          if (!bot) fields[key] = control;
          else control.addEventListener('change', async () => {
            const checked = control.checked;
            control.disabled = true;
            try { await api.cobot.save({ id: bot.id, [key]: !checked }); }
            catch (err) {
              control.checked = !checked;
              toast(err.message, { kind: 'error' });
            } finally { control.disabled = false; }
          });
          return h('label.cobot-policy-row', null,
            h('span', null, h('strong', { text: tr(title) }), h('p', { text: tr(hint) })), control);
        })));
    } else if (tab === 'memory') {
      entries = listEditor(bot.memoryEntries ?? (bot.memory || '').split(/\r?\n/).filter(Boolean));
      form.append(field(tr('专属记忆'), entries.element, tr('以「私密：」开头的条目只用在你和它的私聊与个人任务里，不会带进群聊和同事私聊。')));
    } else {
      entries = listEditor(bot.guidance || [], ['工作规则', '移除此条规则', '添加工作规则']);
      form.append(field(tr('工作规则'), entries.element, tr('仅影响本 CoBot 的工作方式，不改变审批。')));
    }
    const save = h('button.btn.primary', { type: 'submit', text: tr(bot ? '保存' : '创建 CoBot') });
    form.append(h('div.cobot-actions', null, save));
    if (profile && bot && typeof api.cobot.runtimeInstructions === 'function') form.append(runtimePreview(bot));
    if (tab === 'memory' && api.cobot.memoryHistory && api.cobot.restoreMemory) form.append(memoryHistory(bot, entries));
    if (profile && bot && bot.id !== DEFAULT_BOT) form.append(action(tr('移除 CoBot'),
      (event) => archiveConversation(bot, false, event.currentTarget), { class: 'cobot-remove-profile' }));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        const values = Object.fromEntries(Object.entries(fields).filter(([, control]) => !control.disabled)
          .map(([key, control]) => [key, control.type === 'checkbox' ? !control.checked : control.value]));
        if (profile && !values.model && !bot?.model) throw new Error(tr('请为 CoBot 选择可用的模型'));
        if (entries) values[tab === 'memory' ? 'memoryEntries' : 'guidance'] = entries.value();
        const result = await api.cobot.save({ ...(bot ? { id: bot.id } : {}), ...values, ...avatarEditor?.values() }, !bot && managementGranted);
        if (!bot && !surface().hidden && form.isConnected && view === 'createBot') {
          bots = await api.cobot.list();
          if (surface().hidden || !form.isConnected || view !== 'createBot') return;
          botId = result.id;
          selectView('chat');
        }
        toast(tr('已保存'));
        if (form.isConnected) {
          form.querySelector('[data-cobot-runtime-preview]')?.refreshInstructions();
          form.querySelector('[data-cobot-memory-history]')?.refreshVersions();
        }
        if (!surface().hidden) await refresh();
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        save.disabled = false;
      }
    });
    return form;
  }

  const fileName = (path) => path.split(/[\\/]/).pop();
  const thumbnail = (path) => /\.(?:png|jpe?g|gif|webp)$/i.test(path)
    ? `file://${path.startsWith('/') ? '' : '/'}${path.replace(/\\/g, '/').split('/').map((part, i) =>
      i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/')}` : null;
  const attachment = (path) => ({ path, name: fileName(path), thumbnail: thumbnail(path) });

  function attachmentStrip(files, remove) {
    if (!files?.length) return null;
    return h('div.cobot-attachments', null, files.map((file) => h('div.attachment.file', { title: file.name },
      h('button.cobot-attachment-open', { type: 'button', title: file.name, onclick: () => {
        if (file.thumbnail) window.App.openImageViewer(file.thumbnail, { name: file.name });
        else window.App.openFile(file.path);
      } }, file.thumbnail ? h('img', { src: file.thumbnail, alt: file.name }) :
        h('span.attachment-icon', { html: icon('file') }), h('span.attachment-name', { text: file.name })),
      remove && h('button.attachment-x', { type: 'button', 'aria-label': tr('移除'), html: icon('x'), onclick: () => remove(file.path) }))));
  }

  function chatComposer(input, send, { group = false, blocked = false, onDraft = () => {}, ownerId = null } = {}) {
    const submit = h('button.send-btn', { type: 'submit', 'aria-label': tr('发送'), html: icon('arrowUp') });
    const attachments = h('div');
    const quote = h('div');
    const owner = () => group ? (groupId && `group:${groupId}`) : ownerId;
    const paths = () => attachmentDrafts.get(owner()) || [];
    const add = (added, key = owner()) => {
      if (!key || !added.length) return;
      const unique = [...new Set([...(attachmentDrafts.get(key) || []), ...added])];
      if (unique.length > 8) toast(tr('每条消息最多发送 8 个附件'), { kind: 'error' });
      attachmentDrafts.set(key, unique.slice(0, 8));
      if (key === owner()) draw();
    };
    const attach = iconAction('添加文件或图片', 'plus', async () => {
      const key = owner();
      try { add(await api.pickImages(), key); } catch (err) { toast(err.message, { kind: 'error' }); }
    });
    const form = h(`form.composer.cobot-chat-form${group ? '.cobot-group-form' : ''}`, null, quote, attachments, input,
      h('div.composer-bar', null, attach, h('div.composer-right', null,
        window.Features.voiceInput?.({ input, owner, button: h('button.icon-btn') }) || null, submit)));
    function draw() {
      attachments.replaceChildren(attachmentStrip(paths().map(attachment), (path) => {
        attachmentDrafts.set(owner(), paths().filter((entry) => entry !== path));
        draw();
      }) || '');
      const cited = quoteDrafts.get(owner());
      quote.replaceChildren(...(cited ? [h('div.cobot-quote', null,
        h('span', { text: `${cited.name}: ${cited.text}` }),
        iconAction('取消引用', 'x', () => { quoteDrafts.delete(owner()); draw(); }))] : []));
      update();
    }
    let pending = false;
    let interrupting = false;
    const update = () => {
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 260)}px`;
      submit.title = tr(interrupting ? '打断当前回复并发送补充' : window.App.sendKey() === 'enter' ? '发送 (Enter)' : '⌘/Ctrl+Enter 发送');
      submit.setAttribute('aria-label', tr(interrupting ? '打断当前回复并发送补充' : '发送'));
      submit.disabled = blocked || pending || (!input.value.trim() && !paths().length);
    };
    chatComposers.set(form, (value, busy) => { blocked = value; interrupting = busy; update(); });
    chatAttachments.set(form, { add, draw, quote: (message) => { quoteDrafts.set(owner(), message); draw(); input.focus(); } });
    input.addEventListener('input', () => { onDraft(input.value); update(); });
    window.Features.pasteAttachments({ input, api, attachPaths: add,
      onError: (err) => toast(tr('粘贴附件失败：{0}', [err.message || String(err)]), { kind: 'error' }) });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      if (window.App.sendKey() === 'enter' ? event.shiftKey : !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      if (!submit.disabled) form.requestSubmit();
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      pending = true;
      update();
      try {
        await send(input.value, paths(), quoteDrafts.get(owner()));
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        pending = false;
        update();
      }
    });
    queueMicrotask(draw);
    return form;
  }

  function paintChat() {
    const bot = activeBot();
    if (!bot) {
      body().replaceChildren(action(tr('创建 CoBot'), createBot));
      return;
    }
    const transcript = h('div.cobot-chat-log', { role: 'log', 'data-chat-bot': bot.id, 'aria-label': tr('CoBot 对话') });
    const input = h('textarea', { rows: 1, maxlength: 40000, 'aria-label': tr('消息'), placeholder: tr('给此 CoBot 发消息…') });
    input.value = drafts.get(bot.id) || '';
    const form = chatComposer(input, async (text, files, quoted) => {
      const messageId = crypto.randomUUID();
      const row = { role: 'user', id: `${messageId}:user`, at: Date.now(), text: text.trim(), attachments: files.map(attachment) };
      outgoing.set(bot.id, row);
      drafts.delete(bot.id);
      attachmentDrafts.delete(bot.id);
      input.value = '';
      form.querySelector('.cobot-attachments')?.remove();
      input.dispatchEvent(new Event('input'));
      renderChat(transcript, bot, transcript.chatState || {});
      try {
        await api.cobot.send(bot.id, { messageId, text, attachments: files, replyTo: quoted?.id });
        if (quoteDrafts.get(bot.id) === quoted) quoteDrafts.delete(bot.id);
        chatAttachments.get(form).draw();
        await refreshChat();
      } catch (err) {
        outgoing.delete(bot.id);
        if (!drafts.get(bot.id)) drafts.set(bot.id, text);
        if (files.length) attachmentDrafts.set(bot.id, [...new Set([...files, ...(attachmentDrafts.get(bot.id) || [])])].slice(0, 8));
        if (transcript.isConnected) paintChat();
        throw err;
      }
    }, { blocked: true, ownerId: bot.id, onDraft: (value) => drafts.set(bot.id, value) });
    const setup = !bot.model && action(tr('请为 CoBot 选择可用的模型'), () => { panelTab = 'profile'; paintBotPanel(); });
    body().replaceChildren(h('section.cobot-chat', null, chatSearch(transcript), transcript, setup, form));
    refreshChat();
  }

  function chatSearch(log) {
    const input = h('input.text-input', { type: 'search', 'aria-label': tr('查找聊天记录'), placeholder: tr('搜索已加载的消息…') });
    const status = h('small', { role: 'status' });
    const back = action(tr('上一条'), () => jump(-1));
    const next = action(tr('下一条'), () => jump(1));
    const controls = h('div.cobot-find-controls', { hidden: true }, input, status, back, next, action(tr('关闭查找'), closeSearch));
    const opener = action(tr('查找聊天记录'), openSearch, { 'aria-expanded': 'false' });
    let selected = null;
    let matches = [];
    let channel;
    function setStatus() {
      const text = !window.CobotChat.historyQuery(input.value).length ? '' :
        !matches.length ? tr('未找到匹配消息') : tr('第 {0} 条，共 {1} 条', [matches.indexOf(selected) + 1, matches.length]);
      if (status.textContent !== text) status.textContent = text;
      back.disabled = next.disabled = matches.length < 2;
    }
    function select(node, scroll) {
      selected?.classList.remove('cobot-find-current');
      selected = node;
      if (selected) {
        selected.classList.add('cobot-find-current');
        if (scroll) selected.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      setStatus();
    }
    function draw(scroll, owner = channel) {
      if (owner !== channel) {
        if (channel !== undefined) input.value = '';
        channel = owner;
      }
      if (controls.hidden) return;
      const terms = window.CobotChat.historyQuery(input.value);
      matches = [];
      if (terms.length) {
        const messages = new Map();
        for (const row of log.querySelectorAll('[data-cobot-message]')) {
          const key = row.dataset.cobotMessage;
          if (!messages.has(key)) messages.set(key, []);
          messages.get(key).push(row);
        }
        const text = (row) => [...row.querySelectorAll('.cobot-bubble-text, .cobot-message-name, .cobot-quote, .cobot-attachment-name, .cobot-artifacts')]
          .map((element) => element.textContent).join(' ');
        for (const rows of messages.values()) {
          const content = rows.map(text);
          if (window.CobotChat.historyMatches(content.join(' '), terms)) {
            const best = content.findIndex((part) => window.CobotChat.historyMatches(part, terms));
            matches.push(rows[Math.max(best, 0)]);
          }
        }
      }
      select(!scroll && matches.includes(selected) ? selected : matches.at(-1), scroll);
    }
    function jump(step) {
      if (!matches.length) return;
      select(matches[(matches.indexOf(selected) + step + matches.length) % matches.length], true);
    }
    function closeSearch() {
      controls.hidden = true;
      opener.hidden = false;
      opener.setAttribute('aria-expanded', 'false');
      input.value = '';
      matches = [];
      select(null, false);
      opener.focus();
    }
    function openSearch() {
      controls.hidden = false;
      opener.hidden = true;
      opener.setAttribute('aria-expanded', 'true');
      draw(false);
      input.focus();
      input.select();
    }
    controls.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeSearch();
    });
    input.addEventListener('input', () => draw(true));
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      jump(event.shiftKey ? -1 : 1);
    });
    chatSearches.set(log, { open: openSearch, active: () => !controls.hidden, draw });
    return h('div.cobot-find', { role: 'search' }, opener, controls);
  }

  function artifactStrip(files, iconOnly = false) {
    return files?.length ? h('div.cobot-artifacts', null, files.map((path) => {
      const name = path.split(/[\\/]/).pop();
      const open = () => api.openPath(path).catch((err) => toast(err.message, { kind: 'error' }));
      if (!iconOnly) return action(name, open, { title: path });
      const title = `${tr('打开文件')} · ${name}`;
      return h('span.cobot-task-artifact', null, h('span', { text: name, title: path }),
        iconAction('打开文件', 'external', open, { title, 'aria-label': title }));
    })) : null;
  }

  function chatBubble(role, { bot, name, slot, files, attachments, at } = {}) {
    const color = tint(bot);
    const neutral = ['snow', 'graphite'].includes(window.CobotLook.normalizeLook(bot?.look, bot?.id).color);
    return h('div.cobot-chat-row', { class: neutral ? 'cobot-neutral' : '', 'data-role': role, style: `--cobot-bubble-color:${color}` },
      bot ? window.CobotAvatar.node(bot, { size: 28, slot, track: 'row', click: true }) : null,
      h('div.cobot-chat-message', null, name ? h('strong.cobot-message-name', { text: name }) : null,
        h('div.cobot-bubble-text.md'), attachmentStrip(attachments), artifactStrip(files),
        at ? messageTime(at) : null));
  }

  function messageTime(at) {
    const date = new Date(at);
    return Number.isFinite(date.getTime()) ? h('time.cobot-message-time', { datetime: date.toISOString(),
      title: date.toLocaleString(), text: date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }) : null;
  }

  function stepList(items) {
    return h('ul.cobot-steps', null, items.map((item) => h('li', { 'data-status': item.status },
      h('span.cobot-step-mark', { 'aria-hidden': 'true' }), h('span', { text: item.text, title: item.text }))));
  }

  // A finished run has no step still in progress, even if its last tool never reported back.
  function stepsRecord(progress) {
    const items = window.CobotChat.timeline(progress, tr, 16).map((item) => ({ ...item, status: item.status === 'running' ? 'completed' : item.status }));
    return items.length ? h('details.cobot-steps-record', null,
      h('summary', { text: tr('执行动态 · {0} 步', [items.length]) }), stepList(items)) : null;
  }

  function typingRow(bot, slot) {
    return h('div.cobot-chat-row.cobot-typing-row', { 'data-role': 'assistant' },
      window.CobotAvatar.node(bot, { size: 28, busy: true, slot, track: 'row', click: true }),
      h('div.cobot-progress', { role: 'status' },
        h('div.cobot-status-bubble', { hidden: true, role: 'status' }),
        h('div.cobot-typing', { 'aria-label': tr('正在回复') },
        ...Array.from({ length: 3 }, () => h('span', { 'aria-hidden': 'true' }))), h('small.cobot-activity'), h('ul.cobot-steps', { hidden: true })));
  }

  // Running statuses carry a clock, so the visible lines repaint once a second.
  const liveActivities = new Map();
  let activityTicker = null;
  function drawActivity(line, progress, name) {
    // While the Bot's own words are shown in the bubble, the line below only keeps the kind of work and its clock.
    const bubbled = line.parentElement?.querySelector('.cobot-status-bubble:not([hidden])');
    const text = window.CobotChat.activity(bubbled ? { ...progress, summary: '' } : progress, name, tr);
    if (line.textContent !== text) line.replaceChildren(h('span', { text, title: text }));
  }
  function tickActivities() {
    for (const [line, [progress, name]] of liveActivities) {
      if (line.isConnected) {
        paintStatusBubble(line.closest('.cobot-progress') || line.parentElement, progress);
        drawActivity(line, progress, name);
      } else liveActivities.delete(line);
    }
    if (!liveActivities.size) { clearInterval(activityTicker); activityTicker = null; }
  }

  // The roster only marks who is busy; the details are in the typing row and the sidebar.
  function paintMemberActivity(roster, group) {
    if (!roster || !group) return;
    for (const node of roster.querySelectorAll('.cobot-group-member')) {
      const id = node.dataset.member;
      if (!id || hiddenCoordinator(id)) { node.remove(); continue; }
      const progress = liveRowProgress(group.liveProgress?.[id]);
      const waiting = groupWaits(group.id, id);
      const name = bots.find((bot) => bot.id === id)?.name || id;
      const text = waiting ? tr('正在等待审批') : livePhrase(progress);
      const state = waiting ? 'waiting' : progress ? toneOf(progress) : '';
      if ((node.dataset.state || '') !== state) node.dataset.state = state;
      node.title = text ? `${name} · ${text}` : name;
      node.setAttribute('aria-label', node.title);
    }
  }

  function paintStatusBubble(node, progress) {
    const bubble = node.querySelector('.cobot-status-bubble');
    if (!bubble) return;
    const text = progress?.bubble?.text;
    const fresh = text && progress.bubble.at && Date.now() - progress.bubble.at < 12000;
    bubble.hidden = !fresh;
    if (fresh && bubble.textContent !== text) bubble.textContent = text;
  }

  function paintActivity(node, progress, name) {
    const line = node.querySelector('.cobot-activity');
    paintStatusBubble(node, progress);
    drawActivity(line, progress, name);
    liveActivities.set(line, [progress, name]);
    activityTicker ??= setInterval(tickActivities, 1000);
    const list = node.querySelector('.cobot-steps');
    const items = window.CobotChat.timeline(progress, tr, 4);
    const key = JSON.stringify(items);
    if (list.dataset.key === key) return;
    list.dataset.key = key;
    list.replaceChildren(...Array.from(stepList(items).children));
    list.hidden = items.length < 2;
  }

  function messageRows(message, role, options) {
    const parts = window.CobotChat.bubbles(message, role === 'assistant');
    return parts.map((text, index) => {
      const tail = index === parts.length - 1;
      const key = `${role}:${message.id}:${index}`;
      return { key, text, enter: true, render: () => {
        const node = chatBubble(role, { bot: options.bot, name: !index && options.name,
          slot: options.slot + key, at: tail && message.at, files: tail && message.files, attachments: tail && message.attachments });
        node.dataset.cobotMessage = `${role}:${message.id}`;
        if (typeof message.lang === 'string') node.lang = message.lang;
        if (options.steps && tail) {
          const record = stepsRecord(message.progress);
          const holder = node.querySelector('.cobot-chat-message');
          if (record) holder.insertBefore(record, holder.querySelector('.cobot-message-time'));
        }
        if (message.replyTo && options.quoted) node.querySelector('.cobot-chat-message').prepend(
          h('div.cobot-quote', { text: options.quoted }));
        if (role === 'assistant' && options.quote) node.querySelector('.cobot-chat-message').addEventListener('contextmenu', (event) => {
          event.preventDefault(); event.stopPropagation();
          window.UI.contextMenu(event.clientX, event.clientY, [{ label: tr('引用消息'), onClick: () => options.quote(message) }]);
        });
        if (options.mention) node.querySelector('.cobot-face')?.addEventListener('contextmenu', (event) => {
          event.preventDefault(); event.stopPropagation();
          window.UI.contextMenu(event.clientX, event.clientY, [{ label: tr('提及 {0}', [options.bot.name]), onClick: options.mention }]);
        });
        return node;
      } };
    });
  }

  function paintChatLog(log, channel, rows) {
    const previous = chatLogs.get(log);
    const sameChannel = previous?.channel === channel;
    const search = chatSearches.get(log);
    const follow = !sameChannel || (!search?.active() && log.scrollHeight - log.scrollTop - log.clientHeight < 36);
    const current = sameChannel ? previous.nodes : new Map();
    if (!sameChannel) log.replaceChildren();
    const keys = new Set(rows.map(({ key }) => key));
    for (const [key, node] of current) {
      if (!keys.has(key)) { node.remove(); current.delete(key); }
    }
    let anchor = log.firstChild;
    let arrivals = 0;
    for (const { key, render, text, enter, update } of rows) {
      let node = current.get(key);
      if (!node) {
        node = render();
        if (!node) continue;
        if (enter && sameChannel && !window.UI.motionReduced()) {
          node.classList.add('cobot-message-enter');
          node.style.setProperty('--cobot-arrival-delay', `${Math.min(3, arrivals++) * 65}ms`);
          node.addEventListener('animationend', (e) => { if (e.target === node) node.classList.remove('cobot-message-enter'); });
        }
        current.set(key, node);
      }
      if (text !== undefined) {
        const content = node.querySelector('.cobot-bubble-text');
        if (renderedText.get(content) !== text) {
          window.CobotChat.markdown(content, text);
          renderedText.set(content, text);
        }
      }
      if (update) update(node);
      if (node !== anchor) log.insertBefore(node, anchor);
      anchor = node.nextSibling;
    }
    chatLogs.set(log, { channel, nodes: current });
    if (follow) log.scrollTop = log.scrollHeight;
    search?.draw(false, channel);
  }

  function timelineEntry(entry, ownerId) {
    if (entry.role !== 'event') return entry.role === 'error' ? h('div.cobot-chat-error', { role: 'status', text: entry.text }) : null;
    let text;
    const owner = bots.find(({ id }) => id === ownerId)?.name || 'CoBot';
    if (entry.kind === 'privateChat') {
      text = tr('「{0}」和「{1}」进行了私聊', [entry.fromName, entry.toName]);
      return h('div.cobot-timeline-event', null, action(text, () => showPrivateRecord(ownerId, entry.chatId)), messageTime(entry.at));
    }
    if (entry.kind === 'task') text = tr(entry.paused ? '{0} 创建了暂停的任务：{1}' : '{0} 创建了任务：{1}', [owner, entry.name]);
    else if (entry.kind === 'taskRun') text = tr(entry.status === 'completed' ? '{0} 完成了任务：{1}' :
      entry.status === 'failed' || entry.status === 'interrupted' ? '{0} 的任务未完成：{1}' : '{0} 正在执行任务：{1}', [owner, entry.name]);
    else if (entry.kind === 'groupInvitation') text = tr('{0} 加入了群聊', [owner]);
    else if (entry.kind === 'memory') text = tr('已更新记忆');
    else if (entry.kind === 'managementGrant') text = tr(entry.granted ? '已授予 CoBot 管理权限' : '已撤销 CoBot 管理权限');
    else if (entry.kind === 'managementChange') text = tr('管理员「{0}」更新了此 CoBot 的资料或任务', [bots.find(({ id }) => id === entry.managerId)?.name || entry.managerId]);
    else if (entry.kind === 'persona') text = tr('{0} 更新了人设', [owner]);
    else if (entry.kind === 'groupFailure') text = tr('{0} 未能在「{1}」完成回复', [entry.name || owner, entry.groupName]);
    else if (entry.kind === 'workAssignment') {
      const assigner = bots.find(({ id }) => id === entry.assignerId)?.name || entry.assignerName || tr('管理员');
      const goal = entry.goal || '';
      text = entry.status === 'completed' ? tr('「{0}」完成了「{1}」指派的工作', [owner, assigner])
        : entry.status === 'failed' ? tr('「{0}」未能完成「{1}」指派的工作', [owner, assigner])
        : entry.status === 'cancelled' ? tr('已停止「{0}」的指派工作', [owner])
        : entry.status === 'running' ? tr('「{0}」正在执行「{1}」指派的工作：{2}', [owner, assigner, goal])
        : tr('「{0}」把工作指派给了「{1}」：{2}', [assigner, owner, goal]);
      if (entry.status === 'running' || entry.status === 'assigned') {
        const stop = action(tr('停止'), async () => {
          stop.disabled = true;
          try { await api.cobot.cancelAssignment(entry.id); }
          catch (err) { stop.disabled = false; toast(err.message, { kind: 'error' }); }
        }, { 'data-cancel-assignment': entry.id });
        return h('div.cobot-timeline-event', { 'data-tone': 'working', 'aria-live': 'polite' }, h('span', { text }), stop, messageTime(entry.at));
      }
      if (entry.status === 'failed' && entry.error) {
        return h('div.cobot-timeline-event', { title: entry.error, 'data-tone': 'failed', 'aria-live': 'polite' },
          h('span', { text: `${text}：${entry.error}` }), messageTime(entry.at));
      }
      return h('div.cobot-timeline-event', { 'data-tone': entry.status === 'completed' ? 'done' : 'muted', 'aria-live': 'polite' },
        h('span', { text }), messageTime(entry.at));
    }
    else if (entry.kind === 'proxyApproval') text = tr('管理员「{0}」替「{1}」批准了：{2}', [entry.adminName || tr('管理员'), owner, tr(PROXY_CHOICES.find(([id]) => id === entry.category)?.[1] || entry.category || '')]);
    else if (entry.kind === 'rules') text = tr('{0} 更新了工作规则', [owner]);
    else if (entry.kind === 'compact') text = tr('已压缩上下文');
    else return null;
    return h('div.cobot-timeline-event', null, h('span', { text }), messageTime(entry.at));
  }

  async function refreshPrivateRecord(record) {
    const version = ++record.version;
    try {
      const chat = await api.cobot.privateChat(record.ownerId, record.chatId);
      if (privateRecord !== record || version !== record.version || !record.log.isConnected) return;
      const rows = chat.messages.flatMap((message, index) => {
        const participant = index % 2 === 0 ? chat.from : chat.to;
        const sender = bots.find((item) => item.id === (message.senderId || participant?.id));
        return messageRows({ ...message, id: index }, 'assistant', { bot: sender, name: message.name, slot: `private-${record.chatId}-` });
      });
      if (chat.status === 'pending') rows.push({ key: 'pending', render: () =>
        h('p.cobot-empty', { role: 'status', text: tr('正在等待另一位 CoBot 的回复') }) });
      if (chat.noReply) rows.push({ key: 'no-reply', render: () =>
        h('p.cobot-empty', { role: 'status', text: tr('接收方选择不回复') }) });
      if (chat.error) rows.push({ key: `error:${chat.error}`, render: () => h('p.form-error', { text: chat.error }) });
      paintChatLog(record.log, record.chatId, rows);
    } catch (err) {
      if (privateRecord === record && version === record.version && record.log.isConnected) {
        chatLogs.delete(record.log);
        record.log.replaceChildren(h('p.form-error', { role: 'alert', text: err.message }));
      }
    }
  }

  async function showPrivateRecord(ownerId, chatId) {
    if (privateRecord) return;
    const trigger = document.activeElement;
    const log = h('div.cobot-chat-log.cobot-private-record', { role: 'log', 'aria-label': tr('私聊记录') },
      h('p.cobot-empty', { text: tr('加载中…') }));
    const record = { ownerId, chatId, log, version: 0 };
    privateRecord = record;
    const closed = dialog({ title: tr('私聊记录'), body: tr('此记录仅供查看，不可回复。'), content: log,
      choices: [{ label: tr('关闭'), value: 'close', primary: true }] });
    refreshPrivateRecord(record);
    await closed;
    if (privateRecord === record) privateRecord = null;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  }

  function paintGroups() {
    const log = h('div.cobot-chat-log.cobot-group-log', { role: 'log', 'aria-label': tr('群聊记录') });
    const input = h('textarea', { rows: 1, maxlength: 8000, 'aria-label': tr('消息'), placeholder: tr('发送群消息…') });
    input.value = groupDrafts.get(groupId)?.text || '';
    const form = chatComposer(input, async (text, files, quoted) => {
      const target = groupId;
      if (!target) return;
      const draft = groupDrafts.get(target);
      const mentions = picker.snapshot();
      const messageId = draft?.messageId || crypto.randomUUID();
      await api.cobot.postGroup(target, text, mentions, messageId, { attachments: files, replyTo: quoted?.id });
      if (quoteDrafts.get(`group:${target}`) === quoted) quoteDrafts.delete(`group:${target}`);
      attachmentDrafts.set(`group:${target}`, (attachmentDrafts.get(`group:${target}`) || []).filter((path) => !files.includes(path)));
      if (groupDrafts.get(target) === draft) groupDrafts.delete(target);
      if (view === 'groups' && groupId === target) {
        const currentForm = body().querySelector('.cobot-group-form');
        const currentInput = currentForm?.querySelector('textarea');
        chatAttachments.get(currentForm)?.draw();
        if (currentInput?.value === text) {
          currentInput.value = '';
          currentInput.dispatchEvent(new Event('input'));
        }
      }
      if (form.isConnected) refreshGroup();
    }, { group: true, onDraft: (text) => {
      if (!groupId) return;
      if (!text) { groupDrafts.delete(groupId); return; }
      const old = groupDrafts.get(groupId), mentions = picker.snapshot();
      if (old?.text !== text || JSON.stringify(old.mentions) !== JSON.stringify(mentions)) {
        groupDrafts.set(groupId, { text, mentions, messageId: crypto.randomUUID() });
      }
    } });
    const picker = window.CobotMentions.attach(input, () => {
      const memberIds = groupList.find((g) => g.id === groupId)?.members || [];
      return [...memberIds.map((id) => bots.find((bot) => bot.id === id)).filter(Boolean),
        ...(memberIds.length ? [{ id: '@all', name: tr('全体'), broadcast: true }] : [])];
    }, groupDrafts.get(groupId)?.mentions);
    form.mentionPicker = picker;
    form.hidden = true;
    body().replaceChildren(h('section.cobot-chat', null,
      h('header.cobot-group-head', null, h('div.cobot-group-roster')),
      h('p.cobot-empty', { text: tr('输入 @成员名 可点名回复；只有成员明确 @用户 时才提醒你。') }), chatSearch(log), log, form));
    refreshGroup();
  }

  async function createGroup() {
    const members = bots.map((bot) => [bot.id, h('input', { type: 'checkbox' }), bot.name, bot]);
    const topic = h('input.text-input', { type: 'text', maxlength: 500, placeholder: tr('群主题（可选）') });
    const model = await managerPicker();
    const name = await dialog({
      title: tr('创建群聊'), body: tr('请选择 2 到 6 个 CoBot'), input: { placeholder: tr('群聊名称') },
      content: h('div', null, field(tr('群主题'), topic), field(tr('群管理 AI 模型'), model, tr('这是后台协调模型，对你保持静默，不会出现在成员列表或时间线里。仅在没有精确点名时协调谁来接话。默认使用 DeepSeek，可以自己切换；不登录而用 API 时，列表以你当前 API 能用的模型为准。内置路由不调用模型、更省成本，但判断更粗，体验较弱。')),
        h('div.cobot-group-members', null, members.map(([, control, label, bot]) =>
          h('label', null, control, window.CobotAvatar.node(bot, { size: 22, animate: false }), h('span', { text: label })))))
    });
    if (!name) return;
    try {
      const group = await api.cobot.createGroup(name, members.filter(([, control]) => control.checked).map(([id]) => id),
        { topic: topic.value, managerModel: model.value });
      if (surface().hidden) return;
      groupList = await api.cobot.groups();
      if (surface().hidden) return;
      groupId = group.id;
      selectView('groups');
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  const DEFAULT_MANAGER = 'Deepseek-v4.1-flash';
  async function managerPicker(selected) {
    const models = await botModels().catch(() => []);
    const cheap = (id) => !/reasoner|thinking|r1/i.test(id);
    // The group default is always a DeepSeek coordinator; built-in routing is an
    // explicit opt-in. Keep the DeepSeek fallback even when the model list has
    // not loaded yet, so a new group never silently starts on built-in routing.
    const preferred = models.find(({ id }) => /deepseek/i.test(id) && cheap(id))?.id ||
      models.find(({ id }) => /deepseek/i.test(id))?.id || models[0]?.id || DEFAULT_MANAGER;
    const fallback = selected === undefined
      ? (await Promise.resolve().then(() => api.cobot.defaultManager()).catch(() => '')) || preferred
      : '';
    const value = selected === undefined ? (fallback || '') : (selected ?? '');
    const choices = [...models.map(({ id, displayName }) => [id, displayName || id]),
      ['', tr('内置路由（不调用模型，体验较弱）')]];
    if (value && !choices.some(([id]) => id === value)) {
      choices.unshift([value, value === DEFAULT_MANAGER ? tr('DeepSeek V4.1 Flash（默认）') : value]);
    }
    return menuPicker(choices, value, { 'aria-label': tr('群管理 AI 模型') });
  }

  async function refreshGroup() {
    const version = ++groupVersion;
    const log = body()?.querySelector('.cobot-group-log');
    if (!log) return;
    try {
      const chosen = groupList.find((entry) => entry.id === groupId) || groupList[0];
      const changedGroup = groupId !== (chosen?.id || null);
      groupId = chosen?.id || null;
      const form = body().querySelector('.cobot-group-form');
      const roster = body().querySelector('.cobot-group-roster');
      form.hidden = !chosen;
      if (changedGroup) {
        panelTab = null;
        paintNavigation();
        paintBotPanel();
        const input = form.querySelector('textarea');
        const draft = groupDrafts.get(groupId);
        input.value = draft?.text || '';
        form.mentionPicker.restore(draft?.mentions || []);
        input.dispatchEvent(new Event('input'));
        chatAttachments.get(form)?.draw();
      }
      if (!chosen) {
        delete log.dataset.group;
        delete roster.dataset.members;
        roster.replaceChildren();
        chatLogs.delete(log);
        log.replaceChildren(h('p.cobot-empty', { text: tr('还没有群聊') }));
        chatSearches.get(log)?.draw(false, null);
        return;
      }
      if (log.dataset.group !== chosen.id) {
        log.dataset.group = chosen.id;
        delete roster.dataset.members;
        roster.replaceChildren();
        chatLogs.delete(log);
        log.replaceChildren(h('p.cobot-empty', { text: tr('加载中…') }));
      }
      const group = await api.cobot.group(chosen.id);
      if (version !== groupVersion || !log.isConnected) return;
      const members = group.members.map((id) => bots.find((bot) => bot.id === id)).filter(Boolean);
      const rosterKey = JSON.stringify(members.map(({ id, name, look }) => [id, name, look]));
      if (roster.dataset.members !== rosterKey) {
        roster.dataset.members = rosterKey;
        roster.dataset.avatarSlot = 'roster';
        form.mentionPicker.draw();
        roster.replaceChildren(...members.filter((member) => !hiddenCoordinator(member.id)).map((member) => h('span.cobot-group-member', { title: member.name, 'data-member': member.id },
          h('span.cobot-group-cell', { 'data-face-member': member.id, 'data-size': 18 }),
          h('span', { text: member.name }), h('i.cobot-member-dot', { 'aria-hidden': 'true' }))));
      }
      syncGroupAvatar(roster, group);
      paintMemberActivity(roster, group);
      const entries = [...group.messages.slice(-100), ...(group.notices || [])].filter((row) => !hiddenCoordinator(row.botId) && !hiddenCoordinator(row.senderId)).sort((a, b) => a.at - b.at).slice(-100);
      const messages = new Map(group.messages.map((row) => [row.id, row]));
      const rows = entries.flatMap((message) => {
          if (message.kind) return [{ key: `notice:${message.id}:${message.status || ''}`, render: () =>
            timelineEntry({ ...message, role: 'event' }, message.botId) }];
          const sender = bots.find((bot) => bot.id === message.senderId);
          const quoted = !message.senderId && messages.get(message.replyTo);
          return messageRows(message, message.senderId ? 'assistant' : 'user', { bot: sender, name: message.senderId ? message.name : null,
            slot: `group-${group.id}-`, quoted: quoted && `${quoted.name || tr('用户')}: ${quoted.text.slice(0, 120)}`,
            quote: (row) => { if (groupId === group.id) chatAttachments.get(form)?.quote({ id: row.id, name: row.name, text: row.text.slice(0, 120) }); },
            mention: sender && (() => { if (groupId === group.id) form.mentionPicker.insert(sender); }) });
        });
      for (const bot of bots) for (const approval of bot.pendingApprovals || []) {
        if (approval.groupId === chosen.id) rows.push({ key: `approval:${bot.id}:${approval.id}`, render: () => approvalCard(bot, approval) });
      }
      for (const task of list) if (task.groupId === chosen.id && task.pendingApproval) {
        rows.push({ key: `task-approval:${task.id}:${task.pendingApproval.id}`, render: () => taskApprovalCard(task) });
      }
      for (const id of group.liveWorkingIds || []) {
        if (hiddenCoordinator(id)) continue;
        const member = bots.find((bot) => bot.id === id);
        if (member) rows.push({ key: `typing:${id}`, render: () => typingRow(member, `group-${group.id}-typing-${id}`),
          update: (node) => paintActivity(node, group.liveProgress?.[id], member.name) });
      }
      if (group.routing && !(group.liveWorkingIds || []).length) {
        rows.push({ key: 'routing', render: () => h('div.cobot-timeline-event', { role: 'status' }, h('span', { text: tr('正在安排谁来回复…') })) });
      }
      paintChatLog(log, chosen.id, rows.length ? rows : [{ key: 'empty', render: () => h('p.cobot-empty', { text: tr('还没有群消息') }) }]);
      acknowledge(`group:${chosen.id}`, group.lastMention);
      if (changedGroup) enterContent(log);
    } catch (err) {
      if (version === groupVersion && log.isConnected) {
        chatLogs.delete(log);
        log.replaceChildren(h('p.form-error', { text: err.message }));
      }
    }
  }

  async function refreshChat() {
    if (view !== 'chat' || surface().hidden) return;
    const bot = activeBot();
    const transcript = body()?.querySelector('.cobot-chat-log');
    if (!bot || !transcript) {
      if (!transcript) paintChat();
      return;
    }
    const version = ++chatVersion;
    try {
      const state = await api.cobot.history(bot.id);
      if (version !== chatVersion || !transcript.isConnected) return;
      transcript.chatState = state;
      if (state.messages.some((entry) => entry.id === outgoing.get(bot.id)?.id)) outgoing.delete(bot.id);
      renderChat(transcript, bot, state);
      acknowledge(`bot:${bot.id}`, state.lastIncoming);
      chatComposers.get(body().querySelector('.cobot-chat-form'))?.(!bot.model || outgoing.has(bot.id), state.busy);
    } catch (err) {
      if (version === chatVersion && transcript.isConnected) {
        chatLogs.delete(transcript);
        transcript.replaceChildren(h('p.form-error', { text: err.message }));
      }
    }
  }

  function renderChat(log, bot, { messages = [], busy, busySince, greeting, pending = [], progress }) {
    clearTimeout(typingTimer);
    const local = outgoing.get(bot.id);
    const entries = local && !messages.some((entry) => entry.id === local.id) ? [...messages, local] : messages;
    const rows = entries.flatMap((entry, index) => {
      const key = `${entry.role}:${entry.id ?? index}`;
      if (entry.role === 'user' || entry.role === 'assistant') {
        const cited = entry.replyTo && messages.find(({ id }) => id === entry.replyTo);
        const isReply = entry.role === 'assistant';
        return messageRows({ ...entry, id: entry.id ?? index }, entry.role, { bot: isReply ? bot : null,
          steps: isReply && !entry.taskId && !entry.proactive,
          slot: `chat-${bot.id}-`, quoted: cited && `${bot.name}: ${cited.text.slice(0, 120)}`,
          quote: (row) => {
            if (view === 'chat' && botId === bot.id) chatAttachments.get(body().querySelector('.cobot-chat-form'))?.quote({
              id: row.id, name: bot.name, text: String(row.text || '').slice(0, 120)
            });
          } });
      }
      if (entry.kind === 'taskAssignment' && !entry.decision) return [{ key: `assignment:${entry.id}`, render: () =>
        h('section.cobot-policy-card', null, h('h3', { text: tr('要接下这个任务吗？') }),
          h('p', { text: `${entry.from} · ${entry.name}` }), h('p', { text: entry.assignment?.prompt }),
          h('div.cobot-actions', null, [true, false].map((allow) => action(tr(allow ? '接下任务' : '拒绝任务'), async (event) => {
            const card = event.currentTarget.closest('section');
            card.inert = true;
            try { await api.cobot.resolveAssignment(bot.id, entry.id, allow); await refreshChat(); }
            catch (err) { card.inert = false; toast(err.message, { kind: 'error' }); }
          })))) }];
      if (entry.kind === 'taskAssignment') return [];
      return { key: `${key}:${entry.status || ''}`, render: () => timelineEntry(entry, bot.id) };
    });
    if (busy && !pending.length) {
      let timing = typingWindows.get(bot.id);
      if (!timing || timing.since !== busySince) {
        timing = { since: busySince, showAt: (busySince || Date.now()) + (greeting ? 0 : 1000 + Math.random() * 2000) };
        typingWindows.set(bot.id, timing);
      }
      const delay = timing.showAt - Date.now();
      if (delay > 0) typingTimer = setTimeout(() => { if (log.isConnected && !surface().hidden) renderChat(log, bot, log.chatState); }, delay);
      else rows.push({ key: 'typing', render: () => typingRow(bot, 'typing'),
        update: (node) => paintActivity(node, progress, bot.name) });
    } else if (!busy) typingWindows.delete(bot.id);
    for (const approval of pending) if (!approval.groupId) rows.push({ key: `approval:${approval.id}`, render: () => approvalCard(bot, approval) });
    // Private tasks wait in the same place the sidebar row points to.
    for (const task of list.filter((entry) => !entry.groupId && entry.botId === bot.id && entry.pendingApproval)) {
      rows.push({ key: `task-approval:${task.id}:${task.pendingApproval.id}`, render: () => taskApprovalCard(task) });
    }
    paintChatLog(log, bot.id, rows);
  }

  function paintBotPanel() {
    const panel = botPanel();
    const dock = panel.parentElement;
    const group = activeGroup();
    const owner = group || (view === 'chat' && activeBot());
    const ownerKey = group ? `group:${group.id}` : `bot:${owner?.id}`;
    const panelName = tr(group ? '群管理' : 'CoBot 管理');
    const toggle = surface().querySelector('[data-cobot-panel-toggle]');
    const shown = Boolean(panelTab && owner);
    panel.setAttribute('aria-label', panelName);
    dock.querySelector('[role="separator"]').setAttribute('aria-label', panelName);
    if (!shown && dock.contains(document.activeElement)) toggle.focus({ preventScroll: true });
    dock.inert = !shown;
    dock.setAttribute('aria-hidden', String(!shown));
    dock.classList.toggle('is-open', shown);
    toggle.setAttribute('aria-expanded', String(shown));
    if (!shown) {
      resetTaskPanel();
      return;
    }
    if (panelTab !== 'tasks' || panel.dataset.owner !== ownerKey) resetTaskPanel();
    const owned = panelTab === 'tasks' ? panelTasks() : [];
    const task = owned.find((entry) => entry.id === selectedTask);
    if (taskPages.at(-1) === 'detail' && !task) resetTaskPanel();
    const page = panelTab === 'tasks' ? taskPages.at(-1) : '';
    const tabs = group ? [['tasks', '任务', 'clock'], ['members', '群成员', 'users'], ['rules', '群规则', 'book']] :
      [['profile', '人设', 'user'], ['permissions', '审批', 'shield'], ['tasks', '任务', 'clock'],
      ['memory', '记忆', 'brain'], ['guidance', '规则', 'book']];
    const focused = document.activeElement?.dataset?.cobotTab;
    const focusedKey = document.activeElement?.dataset?.cobotKey;
    const hadPanelFocus = panel.contains(document.activeElement);
    const previous = panel.dataset.tab;
    const switching = !panel.querySelector('.cobot-panel-view') || previous !== panelTab || panel.dataset.owner !== ownerKey || panel.dataset.page !== page;
    const content = h('div.cobot-panel-view', { id: 'cobot-panel-view' });
    const chrome = h('div.cobot-panel-chrome', null,
      h('header.cobot-panel-header', null,
        group ? groupAvatar(group, 'management') : window.CobotAvatar.node(owner, { size: 30, slot: 'management', track: 'hover', click: true }),
        h('div.cobot-panel-identity', null, h('span', { text: panelName }), h('strong', { text: owner.name, title: owner.name })),
        iconAction(group ? '收起群管理' : '收起 CoBot 管理', 'x', togglePanel)),
      h('div.cobot-panel-tabs', { role: 'group', 'aria-label': panelName, class: group ? 'cobot-group-tabs' : '' }, tabs.map(([key, label, glyph]) =>
        h('button.cobot-panel-tab', {
          type: 'button', title: tr(label), 'aria-controls': content.id, 'aria-pressed': String(panelTab === key),
          'data-cobot-tab': key, onclick: () => {
            if (panelTab !== key) { panelTab = key; paintBotPanel(); }
          }
        }, h('span', { 'aria-hidden': 'true', html: icon(glyph) }), h('span', { text: tr(label) })))));
    const previousScroll = !switching ? panel.querySelector('.cobot-panel-view')?.scrollTop || 0 : 0;
    panel.dataset.tab = panelTab;
    panel.dataset.owner = ownerKey;
    panel.dataset.page = page;
    panel.replaceChildren(chrome, content);
    if (!group) syncPanelIdentity(owner);
    if (switching) enterContent(content);
    if (previousScroll) requestAnimationFrame(() => { if (content.isConnected) content.scrollTop = previousScroll; });
    if (focused) panel.querySelector(`[data-cobot-tab="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    if (panelTab === 'tasks') {
      taskSnapshot = JSON.stringify([group?.topic, owned]);
      if (page !== 'board') content.append(iconAction('返回上一级', 'chevronLeft', taskBack, { 'data-cobot-key': 'back', class: 'cobot-panel-back' }));
      if (page === 'detail') content.append(renderDetails(task));
      else if (page === 'editor') renderEditor(content, window.Settings);
      else paintQueue(content);
      if (!focused && hadPanelFocus && page !== 'editor') {
        const fallback = page === 'board' ? `task-${selectedTask}` : 'back';
        (focusedKey && content.querySelector(`[data-cobot-key="${CSS.escape(focusedKey)}"]`) ||
          content.querySelector(`[data-cobot-key="${CSS.escape(fallback)}"]`) ||
          content.querySelector('[data-cobot-key]'))?.focus({ preventScroll: true });
      }
      return;
    }
    if (group) renderGroupManagement(content, group.id, panelTab);
    else if (panelTab !== 'permissions') content.append(botForm(owner, panelTab));
    else {
      const slot = h('div.cobot-settings');
      content.append(slot);
      api.automations.policy().then((global) => {
        if (slot.isConnected) {
          slot.append(accessForm(global, owner));
          if (api.cobot.grants && api.cobot.revokeGrant) slot.append(grantList(owner));
          enterContent(slot);
        }
      }).catch((err) => { if (slot.isConnected) slot.append(h('p.form-error', { text: err.message })); });
    }
  }

  function syncPanelIdentity(bot) {
    if (!bot) return;
    const panel = botPanel();
    if (panel.dataset.owner !== `bot:${bot.id}`) return;
    const name = panel.querySelector('.cobot-panel-identity strong');
    if (name && name.textContent !== bot.name) {
      name.textContent = bot.name;
      name.title = bot.name;
    }
    const face = panel.querySelector('.cobot-panel-header > .cobot-face');
    const look = JSON.stringify(bot.look || null);
    if (!face || face.dataset.look === look) return;
    if (face.dataset.look === undefined) face.dataset.look = look;
    else {
      const updated = window.CobotAvatar.node(bot, { size: 30, slot: 'management', track: 'hover', click: true });
      updated.dataset.look = look;
      face.replaceWith(updated);
    }
  }

  async function renderGroupManagement(root, id, tab) {
    const current = () => root.isConnected && !surface().hidden && view === 'groups' && groupId === id && panelTab === tab;
    const status = h('p.form-error', { role: 'alert', hidden: true });
    root.append(h('p.cobot-empty', { text: tr('加载中…') }));
    try {
      const group = await api.cobot.group(id);
      if (!current()) return;
      const section = h('section.cobot-settings', null, h('h2', { text: tr(tab === 'members' ? '群成员' : '群规则') }));
      const save = async (patch) => {
        if (section.inert || !current()) return;
        status.hidden = true;
        const focusKey = document.activeElement?.dataset.groupAction;
        section.inert = true;
        try {
          if (patch.members) {
            // Apply only this click's addition/removal to the latest membership.
            const { members } = await api.cobot.group(id);
            const additions = patch.members.filter((member) => !group.members.includes(member));
            patch.members = [...new Set([...members.filter((member) => !group.members.includes(member) || patch.members.includes(member)), ...additions])];
          }
          await api.cobot.updateGroup(id, patch);
          await refresh();
          if (current()) {
            await renderGroupManagement(root, id, tab);
            (focusKey && root.querySelector(`[data-group-action="${CSS.escape(focusKey)}"]`) ||
              root.querySelector('button:not(:disabled), textarea'))?.focus({ preventScroll: true });
            toast(tr('已保存'));
          }
        } catch (err) {
          if (current()) {
            section.inert = false;
            status.textContent = err.message;
            status.hidden = false;
            if (focusKey) section.querySelector(`[data-group-action="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
          }
        }
      };
      if (tab === 'members') {
        const ids = group.members;
        const people = groupMembers(group);
        section.append(h('small.cobot-empty', { text: tr('每个群需要 2 至 6 名成员。') }),
          h('ul.cobot-managed-members', null, people.map((person) => {
            const who = memberLabel(person);
            const remove = iconAction('移出成员', 'x', async () => {
              if (await dialog({ title: tr('移出成员：{0}', [who]), body: tr('确定要将此 CoBot 移出群聊？'), confirmText: tr('移出成员'), danger: true })) {
                await save({ members: ids.filter((memberId) => memberId !== person.id) });
              }
            },
              { disabled: ids.length <= 2, 'data-group-action': `remove-${person.id}` });
            remove.title = tr('移出成员：{0}', [who]); remove.setAttribute('aria-label', remove.title);
            const waiting = groupWaits(group.id, person.id);
            const working = (group.liveWorkingIds || []).includes(person.id);
            const state = waiting ? tr('待审批') : working ? tr('工作中') : null;
            return h('li', null, h('span.cobot-member-name', null, window.CobotAvatar.node(person, { size: 25, animate: false }),
              h('span.cobot-member-text', null, h('span', { text: who }),
                state ? h('small.cobot-member-state', { 'data-tone': waiting ? 'waiting' : 'working', text: state }) : null)), remove);
          })));
        const available = bots.filter((bot) => !ids.includes(bot.id));
        if (available.length && ids.length < 6) {
          const picker = menuPicker(available.map((bot) => [bot.id, memberLabel(bot)]), available[0].id, { 'aria-label': tr('选择要添加的成员') });
          section.append(h('div.cobot-group-add', null, picker, iconAction('添加成员', 'userPlus', async () => {
            const member = available.find(({ id }) => id === picker.value);
            if (member && await dialog({ title: tr('添加成员'), body: tr('确定邀请 {0} 加入群聊？', [memberLabel(member)]), confirmText: tr('添加成员') })) {
              await save({ members: [...ids, member.id] });
            }
          },
            { 'data-group-action': 'add' })));
        }
        const model = await managerPicker(group.managerModel);
        if (!current()) return;
        section.append(h('div.cobot-group-manager', null,
          h('strong', { text: tr('群管理 AI') }),
          field(tr('群管理 AI 模型'), model, tr('这是后台协调模型，对你保持静默，不会出现在成员列表或时间线里。仅在没有精确点名时协调谁来接话。默认使用 DeepSeek，可以自己切换；不登录而用 API 时，列表以你当前 API 能用的模型为准。内置路由不调用模型、更省成本，但判断更粗，体验较弱。')),
          h('small.cobot-empty', { text: group.managerModel === ''
            ? tr('当前生效：内置路由（不调用模型）')
            : tr('当前生效：{0}', [group.managerModel || tr('默认 DeepSeek 模型')]) }),
          iconAction('保存群管理模型', 'check', () => save({ managerModel: model.value }), { 'data-group-action': 'save-manager' })));
      } else {
        const rules = listEditor(group.ruleEntries ?? (group.rules || '').split(/\r?\n/).filter(Boolean),
          ['群规则条目', '移除此条规则', '添加规则条目']);
        section.append(rules.element, h('small.cobot-empty', { text: tr('这些规则仅适用于本群，不改变成员的审批权限。') }),
          h('div.cobot-actions', null, iconAction('保存群规则', 'check', () => save({ ruleEntries: rules.value() }), { 'data-group-action': 'save-rules' })));
      }
      section.append(status);
      root.replaceChildren(section);
    } catch (err) {
      if (current()) root.replaceChildren(h('p.form-error', { role: 'alert', text: err.message }));
    }
  }

  function approvalCard(bot, approval) {
    const task = list.find(({ id }) => id === approval.taskId);
    const scoped = Boolean(approval.capability && approval.target);
    const choices = scoped ? [[true, approval.singleUse ? '仅允许此次' : '仅本次工作'], ...(approval.persistable !== false ? [['always', '以后允许']] : []), [false, '拒绝']] :
      [[true, '仅允许此次'], [false, '拒绝此次操作']];
    const card = h('section.cobot-policy-card', { 'data-cobot-approval': approval.id, tabindex: -1 },
      h('h3', { text: task ? tr('任务「{0}」正在等待审批', [task.name]) : tr(scoped ? '授权 CoBot 能力' : '确认此次操作') }),
      approval.assignedBy ? h('p', { text: tr('来自「{0}」指派的工作', [bots.find(({ id }) => id === approval.assignedBy)?.name || tr('管理员')]) }) : null,
      scoped ? h('p.cobot-approval-path', null, h('strong', { text: bot.name }), ` · ${scopeLabel(approval.capability)} · ${scopeTarget(approval)}`) :
        h('p', { text: `${bot.name} · ${approval.summary}` }),
      approval.preview ? h('pre', { text: approval.preview, style: 'white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: plaintext' }) : null,
      scoped ? h('p', { text: tr(approval.singleUse ? '此批准只适用于上面这一次操作。' : approval.persistable === false ?
        '此范围只能授权本次工作。' : '授权只覆盖此 CoBot、能力和目标；同范围内不再逐条询问。') }) : null,
      h('div.cobot-actions', null, ...choices.map(([decision, label]) => action(tr(label), async () => {
        card.inert = true;
        try {
          await api.cobot.resolveApproval(bot.id, approval.id, decision);
          await refresh();
          if (decision === 'always' && view === 'chat' && botId === bot.id) botPanel().querySelector('[data-cobot-grants]')?.refreshGrants();
        }
        catch (err) { toast(err.message, { kind: 'error' }); }
        finally { card.inert = false; }
      }, { class: decision === true ? 'cobot-approve' : '' }))));
    return card;
  }

  function scopeLabel(capability) {
    return tr(botScopes[capability] || desktopScopes[capability] || capability);
  }

  function scopeTarget({ capability, target }) {
    if (capability === 'network' && target === '公开网页搜索') return tr('公开网页搜索');
    if (/^(?:calendar|reminders|contacts)/.test(capability)) return tr(target);
    if (!['botRead', 'botState', 'communication'].includes(capability)) return target;
    const owner = bots.find(({ id }) => id === target) || groupList.find(({ id }) => id === target);
    return owner ? `${owner.name} (${target})` : target;
  }

  function grantList(bot) {
    const rows = h('div.cobot-version-list', null, h('p', { text: tr('加载中…') }));
    const section = h('section.cobot-policy-card', { 'data-cobot-grants': '' },
      h('h3', { text: tr('已授权的能力和目标') }),
      h('p', { text: tr('这里仅显示选择了「以后允许」的范围。禁止规则会暂停相应授权；若不想在解除禁止后恢复授权，请在此撤销。') }), rows);
    async function draw() {
      try {
        const grants = await api.cobot.grants(bot.id);
        if (!section.isConnected) return;
        if (!grants.length) {
          rows.replaceChildren(h('p', { text: tr('尚未永久授权任何范围') }));
          return;
        }
        rows.replaceChildren(...grants.map((grant) => {
          const name = `${scopeLabel(grant.capability)} · ${scopeTarget(grant)}`;
          const button = action(tr('撤销授权'), async () => {
            button.disabled = true;
            try { await api.cobot.revokeGrant(bot.id, grant.id); await draw(); }
            catch (err) { toast(err.message, { kind: 'error' }); }
            finally { button.disabled = false; }
          }, { 'aria-label': tr('撤销「{0}」授权', [name]) });
          return h('div.cobot-policy-row', null, h('strong', { text: name }), button);
        }));
      } catch (err) {
        if (section.isConnected) rows.replaceChildren(h('p.form-error', { text: err.message }),
          action(tr('重试'), draw));
      }
    }
    section.refreshGrants = draw;
    queueMicrotask(draw);
    return section;
  }

  function paintApprovals() {
    const pending = list.filter((task) => task.pendingApproval);
    const entries = bots.flatMap((bot) => (bot.pendingApprovals || []).map((approval) => [bot, approval]));
    const snapshot = JSON.stringify([pending.map(({ id, pendingApproval }) => [id, pendingApproval.id]),
      entries.map(([bot, approval]) => [bot.name, approval.id, approval.summary, approval.capability, approval.target, approval.persistable])]);
    if (body().firstElementChild?.hasAttribute('data-cobot-approval-list') && approvalSnapshot === snapshot) return;
    approvalSnapshot = snapshot;
    const panel = h('section.cobot-settings', { 'data-cobot-approval-list': '' }, h('h2', { text: tr('待审批') }));
    const live = entries.map(([bot, approval]) => approvalCard(bot, approval));
    panel.append(...live);
    for (const task of pending) panel.append(taskApprovalCard(task));
    if (!pending.length && !live.length) panel.append(h('p.cobot-empty', { text: tr('没有待审批的运行') }));
    body().replaceChildren(panel);
  }

  function taskApprovalCard(task) {
    const approval = task.pendingApproval;
    const decide = async (decision, event) => {
      const card = event.currentTarget.closest('.cobot-policy-card');
      card.inert = true;
      try {
        await api.automations.resolveApproval(task.id, approval.id, decision);
        await refresh();
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally { card.inert = false; }
    };
    return h('article.cobot-policy-card', { 'data-approval-task': task.id, 'data-cobot-approval': approval.id, tabindex: -1 }, h('h3', { text: task.name }),
      h('p', { text: [tr(approval.trigger === 'scheduled' ? '计划触发' : '手动触发'), ...approval.scopes.map((scope) => tr(scopes[scope]))].join(' · ') }),
      h('p.cobot-approval-path', { text: task.cwd }),
      disclosure('查看任务内容', h('p.cobot-approval-prompt', { text: task.prompt })),
      h('div.cobot-actions', null,
        action(tr('仅批准此次运行'), (event) => decide('approve', event), { class: 'cobot-approve' }),
        action(tr('拒绝此次运行'), (event) => decide('reject', event))));
  }

  function accessForm(global, bot = null) {
    const form = h('form.cobot-settings', null, h('h2', { text: tr(bot ? 'CoBot 审批' : 'CoBot 全局审批') }));
    const picker = (entries, value, label) => menuPicker(entries.map(([key, text]) => [key, tr(text)]), value, { 'aria-label': tr(label) });
    const modes = [['review', '自动审核'], ['ask', '询问']];
    if (bot) modes.unshift(['inherit', '跟随全局']);
    const mode = picker(modes, bot ? bot.accessMode || 'inherit' : global.mode, '审批方式');
    const rules = Object.fromEntries(Object.entries(botScopes).map(([key, label]) => [key, picker([], '', label)]));
    const status = h('p.cobot-empty');
    const live = h('p.cobot-policy-effective');
    const outcomes = Object.fromEntries(Object.keys(rules).map((key) => [key, h('small.cobot-rule-effective')]));
    const initialValues = (settings) => Object.fromEntries(Object.keys(rules).map((key) => [key, settings?.[key] || (bot ? 'inherit' : 'ask')]));
    let applied = { mode: mode.value, values: initialValues(bot ? bot.accessOverrides : global.rules) };
    const effectiveMode = (value) => value === 'inherit' ? global.mode : value;
    const shownRules = () => Object.fromEntries(Object.entries(rules).map(([key, control]) => [key, control.value]));
    const blockedGlobally = (key) => Boolean(bot && global.rules?.[key] === 'deny');
    const configureRules = (values) => {
      const review = effectiveMode(mode.value) === 'review';
      for (const [key, control] of Object.entries(rules)) {
        const value = values[key];
        const choices = bot ? [['inherit', '跟随全局']] : [];
        if (targetRules.has(key)) choices.push(['ask', '按能力和目标授权']);
        else if (!review || key === 'taskAssignment') choices.push(['ask', '必须询问'], ['allow', '无需询问直接执行']);
        // Keep a saved manual choice when presenting it as automatic in this mode.
        else if (!bot || ['ask', 'allow'].includes(value)) choices.push([value === 'allow' ? 'allow' : 'ask', '按自动审核处理']);
        choices.push(['deny', '禁止']);
        control.setOptions(choices.map(([id, label]) => [id, tr(label)]), value);
        control.disabled = blockedGlobally(key);
      }
    };
    const reset = bot && h('button.btn.small', { type: 'button', text: tr('重置为全局规则'), onclick: () => {
      mode.setOptions(modes.map(([id, label]) => [id, tr(label)]), 'inherit');
      configureRules(initialValues());
      update();
    } });
    const update = () => {
      const review = effectiveMode(mode.value) === 'review';
      status.textContent = tr(review ? '自动审核：未禁止的普通文件读写免询问，Shell 只读。应用、日历和提醒事项仍按能力和目标授权；发送、提交或确认类桌面操作需切换为询问模式。' :
        '已有同范围授权时不再询问；新的范围会在「待审批」中出现。');
      live.textContent = tr('当前生效：{0}', [tr(effectiveMode(applied.mode) === 'review' ? '自动审核' : '询问')]);
      form.classList.toggle('cobot-policy-unsaved', mode.value !== applied.mode ||
        Object.entries(shownRules()).some(([key, value]) => value !== applied.values[key]));
      const appliedRule = (key) => blockedGlobally(key) ? 'deny' : applied.values[key] === 'inherit' ? global.rules?.[key] || 'ask' : applied.values[key];
      for (const [key, result] of Object.entries(outcomes)) {
        const value = appliedRule(key);
        result.textContent = tr(blockedGlobally(key) ? '当前：全局禁止' : value === 'deny' ? '当前：已禁止' :
          ((key === 'workspaceWrite' || key === 'shell') && appliedRule('workspaceRead') === 'deny') ||
            (key === 'shell' && appliedRule('workspaceWrite') === 'deny') ? '当前：受文件权限限制' :
          targetRules.has(key) ? '当前：按能力和目标授权' :
          effectiveMode(applied.mode) === 'review' && key !== 'taskAssignment' ? (key === 'shell' ? '当前：只读' : '当前：平台自动审核') :
          value === 'allow' ? '当前：无需询问' : '当前：需要授权');
      }
    };
    mode.addEventListener('change', () => { configureRules(shownRules()); update(); });
    for (const control of Object.values(rules)) control.addEventListener('change', update);
    const save = h('button.btn.primary', { type: 'submit', text: tr('保存') });
    form.append(field(tr('审批方式'), mode, tr('全局禁止高于单个 CoBot 的设置和已有授权。切换审批方式或收紧规则会停止受影响的运行，但不能撤回已完成的操作。')), live,
      h('p.cobot-policy-draft', { text: tr('有未保存的审批设置') }),
      h('div.cobot-policy-card', null, h('h3', { text: tr('审批规则') }), status,
      h('p.cobot-empty', { text: tr('仅当「访问其他目录」设为禁止时，文件工具才限于本次运行的工作文件夹。系统权限仍然独立生效。') }),
      Object.entries(rules).map(([key, control]) => h('label.cobot-policy-row', null,
        h('span.cobot-rule-title', null, h('span', { text: tr(botScopes[key]) }), outcomes[key]), control)), reset),
    h('div.cobot-actions', null, save));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        const draft = { mode: mode.value, values: shownRules() };
        if (bot) {
          const saved = await api.cobot.save({ id: bot.id, accessMode: draft.mode, accessOverrides: draft.values,
            resetRules: draft.mode === 'inherit' && Object.values(draft.values).every((value) => value === 'inherit') });
          applied = { mode: saved?.accessMode || draft.mode, values: saved?.accessOverrides ? initialValues(saved.accessOverrides) : draft.values };
        } else {
          const saved = await api.automations.savePolicy({ mode: draft.mode, rules: draft.values });
          applied = { mode: saved?.mode || draft.mode, values: saved?.rules ? initialValues(saved.rules) : draft.values };
        }
        mode.setOptions(modes.map(([id, label]) => [id, tr(label)]), applied.mode);
        configureRules(applied.values);
        update();
        toast(tr('已保存'));
        if (!surface().hidden) refresh();
      } catch (err) { toast(err.message, { kind: 'error' }); }
      finally { save.disabled = false; }
    });
    configureRules(applied.values);
    update();
    return form;
  }

  async function renderGlobalAccess(root, { quickOpen = true } = {}) {
    const slot = h('div.cobot-access-settings', null, h('p.cobot-empty', { text: tr('加载中…') }));
    root.append(slot);
    if (quickOpen) renderQuickOpen(root);
    try {
      const settings = await api.automations.policy();
      if (slot.isConnected) {
        slot.replaceChildren(accessForm(settings));
        enterContent(slot);
      }
    } catch (err) {
      if (slot.isConnected) slot.replaceChildren(h('p.form-error', { text: err.message }));
    }
  }

  async function renderQuickOpen(root) {
    if (typeof api.cobot.quickOpen !== 'function' || typeof api.cobot.setQuickOpen !== 'function') return;
    const toggle = h('input', { type: 'checkbox', disabled: true, 'aria-label': tr('启用 CoBot 全局快捷键') });
    const status = h('p', { role: 'status', text: tr('加载中…') });
    const error = h('p.form-error', { role: 'alert', hidden: true });
    const section = h('section.cobot-policy-card', { 'data-cobot-quick-open': '' },
      h('h3', { text: tr('快捷呼出 CoBot') }),
      h('label.cobot-policy-row', null, h('span', null, h('strong', { text: tr('启用 CoBot 全局快捷键') }),
        h('p', { text: tr('可在其他应用中打开 CoBot 对话并聚焦输入框，不会发送消息。') })), toggle),
      status, error);
    root.append(section);
    let current;
    const apply = (config) => {
      current = config;
      toggle.checked = config.enabled;
      const description = !config.enabled ? '未开启' : config.active ? '已开启' : '已开启，但快捷键未生效';
      status.textContent = [tr(description), config.shortcut].filter(Boolean).join(' · ');
    };
    const showError = (err) => { error.hidden = false; error.textContent = err.message || String(err); };
    toggle.addEventListener('change', async () => {
      toggle.disabled = true;
      error.hidden = true;
      try { apply(await api.cobot.setQuickOpen(toggle.checked)); }
      catch (err) { apply(current); showError(err); }
      finally { toggle.disabled = false; }
    });
    try {
      apply(await api.cobot.quickOpen());
      toggle.disabled = false;
    } catch (err) { status.textContent = ''; showError(err); }
  }

  async function renderWakeSettings(root) {
    const slot = h('div.cobot-access-settings', null, h('p.cobot-empty', { text: tr('加载中…') }));
    root.append(slot);
    try {
      const current = await api.cobot.wakeSettings();
      if (!slot.isConnected) return;
      const enabled = h('input', { type: 'checkbox', checked: current.enabled });
      const lan = h('input', { type: 'checkbox', checked: current.lan });
      const port = h('input.text-input', { type: 'number', min: 1024, max: 65535, value: current.port, required: true, 'aria-label': tr('监听端口') });
      const status = h('p.cobot-empty');
      const show = (config) => {
        status.textContent = config.running ? tr('正在监听 {0}:{1}/cobot/events', [config.lan ? '0.0.0.0' : '127.0.0.1', config.port]) : tr('事件唤醒未开启');
      };
      show(current);
      const secret = h('input.text-input.mono', { type: 'text', readonly: true, hidden: true, 'aria-label': tr('签名密钥') });
      const reveal = action(tr('显示签名密钥'), async () => {
        if (!secret.hidden) { secret.value = ''; secret.hidden = true; return; }
        try {
          secret.value = await api.cobot.wakeKey();
          secret.hidden = false;
          secret.select();
        } catch (err) { toast(err.message, { kind: 'error' }); }
      });
      const form = h('form.cobot-settings', null, h('h2', { text: tr('事件唤醒') }), status,
        h('label.cobot-policy-row', null, tr('启用事件接口'), enabled),
        h('label.cobot-policy-row', null, tr('允许局域网连接'), lan),
        field(tr('监听端口'), port),
        h('p.cobot-empty', { text: tr('向 /cobot/events 发 POST，请求正文为 event 和唯一 id。X-CoBot-Time 是毫秒时间戳；X-CoBot-Signature 是用密钥对“时间戳.原始正文”生成的 HMAC-SHA256 十六进制签名。') }),
        secret, h('div.cobot-actions', null, reveal, h('button.btn.primary', { type: 'submit', text: tr('保存') })));
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        try { show(await api.cobot.saveWakeSettings({ enabled: enabled.checked, lan: lan.checked, port: Number(port.value) })); }
        catch (err) { toast(err.message, { kind: 'error' }); }
      });
      slot.replaceChildren(form);
      enterContent(slot);
    } catch (err) {
      if (slot.isConnected) slot.replaceChildren(h('p.form-error', { text: err.message }));
    }
  }

  function paintPermissions() {
    const root = h('section.cobot-permissions-page.cobot-page');
    body().replaceChildren(root);
    root.append(h('header.cobot-page-head', null, h('h2', { text: tr('CoBot 权限') }),
      h('p', { text: tr('Bot 和自动化共享全局规则；只有明确设置的单个 Bot 例外才会覆盖。') })));
    renderGlobalAccess(root, { quickOpen: false });
  }

  function paintCobotSettings() {
    const root = h('section.cobot-settings-page.cobot-page');
    body().replaceChildren(root);
    root.append(h('header.cobot-page-head', null, h('h2', { text: tr('CoBot 设置') }),
      h('p', { text: tr('快捷呼出与外部事件唤醒，对所有 CoBot 生效。单个 Bot 的人设、记忆和规则在聊天右侧的管理面板里修改。') })));
    renderQuickOpen(root);
    renderWakeSettings(root);
  }

  /** Open a CoBot page (approvals, permissions, settings) from elsewhere in the app. */
  async function openPage(page) {
    if (!['approvals', 'permissions', 'settings'].includes(page)) return;
    open();
    selectView(page);
    await refresh();
  }

  function newTask() {
    const group = activeGroup();
    const bot = group ? groupMembers(group)[0] : activeBot();
    const p = window.App.activeProject() || window.App.projects()[0];
    return {
      botId: bot?.id,
      ...(group ? { groupId: group.id } : {}),
      name: '',
      prompt: '',
      cwd: group ? '' : bot?.cwd || p?.path || '',
      schedule: { type: 'daily', time: '09:00' },
      enabled: true
    };
  }

  function edit(task) {
    editing = JSON.parse(JSON.stringify(task));
    showTaskPage('editor');
  }

  function seeTaskApproval(task) {
    const approval = bots.flatMap((bot) => bot.pendingApprovals || []).find((entry) => entry.taskId === task.id);
    return openApprovals(approval?.id || task.pendingApproval?.id);
  }

  function taskActionName(label, task) {
    const name = `${tr(label)} · ${task.name}`;
    return { title: name, 'aria-label': name };
  }

  function taskRunControl(task, key) {
    const waiting = task.pendingApproval || task.waitingForApproval;
    const caption = waiting ? '查看审批' : '立即执行';
    const activate = async (event) => {
      if (waiting) return seeTaskApproval(task);
      if (launchingTasks.has(task.id)) return;
      const button = event.currentTarget;
      launchingTasks.add(task.id);
      button.disabled = true;
      try {
        const result = await api.automations.run(task.id);
        if (result?.approvalRequired) await seeTaskApproval(task);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        launchingTasks.delete(task.id);
        await refresh();
        if (button.isConnected) button.disabled = list.some((entry) => entry.id === task.id && entry.running);
      }
    };
    return iconAction(caption, waiting ? 'shield' : 'play', activate, {
      ...taskActionName(caption, task), disabled: !waiting && (task.running || launchingTasks.has(task.id)), 'data-cobot-key': key
    });
  }

  function renderDetails(task) {
    const details = h('section.cobot-details', null, h('h2', { text: tr('运行详情') }));
    if (!task) return details;
    const runs = task.runs || [];
    const run = runs.find((entry) => entry.id === selectedRun) || (filter === 'review' && runs.find((entry) => entry.review === 'pending')) || runs[0];
    const open = (id) => window.App.openThreadAnywhere(id).catch((err) => toast(err.message, { kind: 'error' }));
    const commit = async (operation) => {
      try {
        await operation();
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
      refresh();
    };
    const executor = bots.find((bot) => bot.id === task.botId);
    details.append(h('h3', { text: task.name }),
      ...(task.groupId ? [h('small.cobot-empty', { text: tr('执行成员：{0}', [executor ? memberLabel(executor) : task.botId]) })] : []),
      h('div.cobot-task-summary', null, h('span', { text: scheduleText(task.schedule) }), taskTime('创建时间', task.createdAt),
        taskTime('下次运行', task.nextRunAt)), disclosure('查看任务内容', h('p.cobot-approval-prompt', { text: task.prompt })),
      h('div.cobot-actions', null,
      taskRunControl(task, 'run'),
      iconAction('编辑', 'edit', () => edit(task), { 'data-cobot-key': 'edit' }),
      iconAction(task.enabled ? '暂停计划' : '启用计划', task.enabled ? 'pause' : 'clock', () => commit(() => api.automations.setEnabled(task.id, !task.enabled)), { 'data-cobot-key': 'toggle' }),
      task.groupId ? iconAction('归档任务', 'archive', async () => {
        if (!(await dialog({ title: tr('归档任务「{0}」？', [task.name]), body: tr('若任务还在运行，将停止本次执行。任务停止排程，已有运行记录会保留。'), confirmText: tr('归档任务') }))) return;
        commit(() => api.automations.archive(task.id));
      }, { 'data-cobot-key': 'archive' }) : iconAction('删除', 'trash', async () => {
        if (!(await dialog({ title: tr('删除任务「{0}」？', [task.name]), body: tr('若任务还在运行，将停止本次执行。已执行的操作不会撤销，已有会话会保留。'), confirmText: tr('删除'), danger: true }))) return;
        commit(() => api.automations.remove(task.id));
      }, { 'data-cobot-key': 'remove' })));
    if (runs.length) {
      const picker = menuPicker(runs.map((entry) => [entry.id,
        `${new Date(entry.startedAt).toLocaleString()} · ${label(entry.status)}${entry.review === 'pending' ? ` · ${tr('草稿待确认')}` : ''}`]), run?.id,
      { 'aria-label': tr('运行记录'), 'data-cobot-key': 'history', onchange: (event) => { selectedRun = event.target.value; paintBotPanel(); } });
      details.append(h('label.cobot-log', null, h('span', { text: tr('运行记录') }), picker));
    }
    if (run) {
      const trigger = { event: '事件触发', scheduled: '计划触发', bot: 'CoBot 触发', manual: '手动触发' };
      details.append(h('p.cobot-run-meta', { text: `${label(run.status)} · ${tr(trigger[run.trigger] || trigger.manual)}` }));
      details.append(h('div.cobot-task-summary', null, taskTime('开始时间', run.startedAt), taskTime('结束时间', run.finishedAt),
        run.finishedAt && run.startedAt ? h('small.cobot-task-time', { text: tr('耗时') + ' · ' + durationText(run.finishedAt - run.startedAt) }) : null));
      if (run.error) details.append(h('p.form-error', { text: run.error }));
      if (task.running && task.progress && run.id === runs[0]?.id) {
        const live = window.CobotChat.timeline(task.progress, tr, 8);
        details.append(h('p.cobot-run-meta', { role: 'status', text: window.CobotChat.phrase(task.progress, tr) }));
        if (live.length) details.append(stepList(live));
      } else {
        const record = stepsRecord(run.progress);
        if (record) details.append(record);
      }
      if (run.workers?.length) {
        details.append(h('div.cobot-cluster', null, h('div.cobot-coordinator', { text: tr('主 CoBot') }),
          h('ul', null, run.workers.map((worker, index) =>
            h('li', null, h('span', { text: tr('子智能体 {0}', [index + 1]) }),
              h('span.cobot-state', { 'data-status': worker.status, text: label(worker.status) }),
              iconAction(tr('子智能体 {0}', [index + 1]), 'external', () => open(worker.id), { 'data-cobot-key': `worker-${index}` }))))));
      }
    } else {
      details.append(h('p.cobot-empty', { text: tr(task.lastThreadId ? '可查看最近一次旧版运行会话。' : '暂无运行记录') }));
    }
    const threadId = run ? run.threadId : task.lastThreadId;
    if (run?.result) {
      if (run.result.text) details.append(h('div.cobot-bubble-text', { text: run.result.text }));
      const files = artifactStrip(run.result.files, true);
      if (files) details.append(files);
    } else if (threadId && run?.status !== 'running' && !run?.error) details.append(iconAction('查看运行会话', 'external', () => open(threadId), { 'data-cobot-key': 'result' }));
    if (run?.review === 'pending') details.append(iconAction('标记草稿已确认', 'check', () => commit(() => api.automations.confirmReview(task.id, run.id)), {
      'aria-description': tr('只记录确认，不会发送或执行外部操作。'), 'data-cobot-key': 'review'
    }));
    if (run?.review === 'confirmed') details.append(h('p.cobot-run-meta', { text: tr('草稿已确认') }));
    return details;
  }

  // ---- Editor --------------------------------------------------------------

  function timePicker(time, change) {
    const part = (label, max, value) => {
      const control = h('select.text-input', { 'aria-label': tr(label), title: tr(label) },
        Array.from({ length: max }, (_, n) => h('option', { value: pad(n), text: pad(n) })));
      control.value = value;
      return control;
    };
    const [hours, minutes] = time.split(':');
    const hour = part('小时', 24, hours), minute = part('分钟', 60, minutes);
    return h('div.cobot-time-picker', { role: 'group', 'aria-label': tr('运行时间'),
      onchange: () => change(`${hour.value}:${minute.value}`) }, hour, h('span', { 'aria-hidden': 'true', text: ':' }), minute);
  }

  function renderEditor(root, ui) {
    const t = editing;
    const back = () => {
      if (editing !== t) return;
      taskBack();
    };
    const s = ui.section(t.id ? tr('编辑任务') : tr('新建任务'));
    const form = h('div.auto-form');
    let executor = null;
    let taskScope = null;
    if (t.groupId) {
      const people = groupMembers(activeGroup());
      taskScope = menuPicker([['member', tr('成员任务')], ['all', tr('全体任务')]], t.taskScope || 'member', { 'aria-label': tr('任务归属') });
      form.appendChild(field(tr('任务归属'), taskScope));
      executor = menuPicker(people.map((bot) => [bot.id, memberLabel(bot)]), people.some((bot) => bot.id === t.botId) ? t.botId : '',
        { 'aria-label': tr('执行成员'), 'data-cobot-key': 'executor' });
      form.appendChild(field(tr('执行成员'), executor));
    }

    const name = h('input.text-input', { type: 'text', value: t.name, placeholder: tr('例如：每日资讯简报'), maxlength: '60' });
    form.appendChild(field(tr('任务名称'), name));

    const prompt = h('textarea.text-input.tall', { placeholder: tr('像平时聊天一样，写清楚要做什么、结果保存到哪里。') });
    prompt.value = t.prompt;
    form.appendChild(field(tr('要做的事'), prompt, tr('运行时没有人在电脑前，智能体不会提问，所以尽量一次说清楚。')));

    // Workspace folder: pick a project, create one under Documents, or add an
    // existing folder. The last two also put the folder on the sidebar.
    let projectList = (window.App.projects() || []).filter((p) => p.exists);
    const folder = menuPicker([], '', { 'aria-label': tr('工作文件夹') });
    const drawFolders = (selected) => {
      const options = [['', tr('不指定工作文件夹')], ...projectList.map((p) => [p.path, `${p.name}（${p.path}）`])];
      // A task whose folder left the project list must not silently point at
      // the first project instead.
      if (selected && !projectList.some((p) => p.path === selected)) {
        options.push([selected, tr('{0}（已不在项目列表）', [selected])]);
      }
      folder.setOptions(options, selected);
    };
    drawFolders(t.cwd);
    const afterProjectChange = async (path) => {
      projectList = await api.projects.list();
      if (window.App.refreshProjects) await window.App.refreshProjects();
      drawFolders(path);
    };
    const newFolder = iconAction('新建文件夹', 'plus', async () => {
      const name = await dialog({
        title: tr('新建工作文件夹'),
        body: tr('会在「文稿」里创建这个文件夹，并作为一个项目加入侧边栏。'),
        confirmText: tr('创建'),
        input: { value: '', placeholder: tr('例如：课程作业') }
      });
      if (!name || !name.trim()) return;
      try {
        const p = await api.projects.create(name.trim());
        await afterProjectChange(p.path);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
    });
    const pickFolder = iconAction('添加文件夹路径…', 'folderOpen', async () => {
      try {
        const dir = await dialog({ title: tr('添加文件夹路径…'), input: { placeholder: tr('请输入文件夹的完整路径') } });
        if (!dir?.trim()) return;
        const p = await api.projects.add(dir.trim());
        await afterProjectChange(p.path);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
    });
    form.appendChild(field(tr('工作文件夹'), h('div.auto-folder-row', null, folder, newFolder, pickFolder), tr('可不选择。文件夹只帮助 CoBot 定位文件，不改变审批规则。')));

    // Frequency
    const freqBox = h('div.auto-freq');
    const kinds = [['daily', tr('每天')], ['weekly', tr('每周')], ['interval', tr('每隔')], ['once', tr('仅一次')], ['event', tr('当事件发生时')]];
    const seg = h('div.segmented');
    kinds.forEach(([k, label]) => seg.appendChild(h('button', {
      type: 'button',
      text: label,
      class: t.schedule.type === k ? 'active' : '',
      onclick: () => {
        if (t.schedule.type === k) return;
        t.schedule = defaults(k, t.schedule);
        seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.textContent === label));
        drawFreq();
      }
    })));
    const freqDetail = h('div.row');
    freqBox.appendChild(seg);
    freqBox.appendChild(freqDetail);
    function drawFreq() {
      freqDetail.innerHTML = '';
      const sc = t.schedule;
      if (sc.type === 'weekly') {
        const days = h('div.auto-days');
        [1, 2, 3, 4, 5, 6, 0].forEach((d) => days.appendChild(h('button.day-chip', {
          type: 'button',
          text: WEEKDAYS[d],
          class: sc.weekdays.includes(d) ? 'active' : '',
          onclick: (e) => {
            sc.weekdays = sc.weekdays.includes(d) ? sc.weekdays.filter((x) => x !== d) : [...sc.weekdays, d];
            e.currentTarget.classList.toggle('active', sc.weekdays.includes(d));
          }
        })));
        freqDetail.appendChild(days);
      }
      if (sc.type === 'event') {
        const input = h('input.text-input', { value: sc.event, maxlength: 80, placeholder: 'inbox.updated', 'aria-label': tr('事件名称') });
        input.addEventListener('input', () => { sc.event = input.value.trim(); });
        freqDetail.append(field(tr('当此事件到达时执行'), input, tr('事件名称须与唤醒接口收到的 event 一致。')));
      } else if (sc.type === 'daily' || sc.type === 'weekly') {
        // Older tasks may have a one-digit hour, which the scheduler also accepts.
        sc.time = sc.time.padStart(5, '0');
        freqDetail.appendChild(timePicker(sc.time, (value) => { sc.time = value; }));
      } else if (sc.type === 'interval') {
        const sel = menuPicker(INTERVALS.map(([n, label]) => [String(n), label]), String(sc.hours), { class: 'compact-select' });
        sel.addEventListener('change', () => { sc.hours = Number(sel.value); });
        freqDetail.appendChild(sel);
      } else if (sc.type === 'once') {
        const d = new Date(sc.at);
        let time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
        const date = h('input.text-input.cobot-task-date', { type: 'date', 'aria-label': tr('日期'),
          value: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` });
        const update = () => {
          const local = new Date(`${date.value}T${time}`);
          sc.at = `${pad(local.getHours())}:${pad(local.getMinutes())}` === time ? local.getTime() : NaN;
        };
        date.addEventListener('change', update);
        freqDetail.append(date, timePicker(time, (value) => { time = value; update(); }));
      }
      enterContent(freqDetail);
    }
    drawFreq();
    form.appendChild(field(tr('任务触发方式'), freqBox));

    form.appendChild(h('p.cobot-empty', { text: tr('任务使用所属 CoBot 的模型和审批规则。') }));
    form.appendChild(ui.settingRow(tr('草稿需确认'), tr('仅生成供确认的草稿，不执行外部操作。'),
      window.Settings.toggle(t.reviewDraft === true, (on) => { t.reviewDraft = on; })));

    const error = h('div.form-error', { hidden: true });
    form.appendChild(error);
    const save = iconAction('保存', 'check', async () => {
      if (t.groupId) {
        if (activeGroup()?.id !== t.groupId || !activeGroup().members.includes(executor.value)) {
          error.hidden = false; error.textContent = tr('请选择当前群中的执行成员'); return;
        }
        t.botId = executor.value;
        t.taskScope = taskScope.value;
      }
      Object.assign(t, { name: name.value, prompt: prompt.value, cwd: folder.value });
      if (t.schedule.type === 'weekly' && !t.schedule.weekdays.length) {
        error.hidden = false;
        error.textContent = tr('请至少选择一天');
        return;
      }
      save.disabled = true;
      try {
        const result = await api.automations.save(t);
        toast(t.id ? tr('已保存') : tr('任务已创建'));
        if (editing !== t) return;
        editing = null;
        taskPages.splice(1);
        if (result?.id) {
          list = [...list.filter((entry) => entry.id !== result.id), result];
          selectedTask = result.id;
          selectedRun = null;
          taskPages.push('detail');
        }
        paintBotPanel();
        refresh();
      } catch (err) {
        error.hidden = false;
        error.textContent = err.message;
        save.disabled = false;
      }
    }, { 'data-cobot-key': 'save', class: 'cobot-save-task' });
    form.appendChild(h('div.cobot-actions', null, save, iconAction('取消', 'x', back, { 'data-cobot-key': 'cancel' })));
    s.appendChild(form);
    root.appendChild(s);
    name.focus({ preventScroll: true });
  }

  function defaults(type, prev) {
    const time = prev.time || '09:00';
    if (type === 'weekly') return { type, time, weekdays: [1, 2, 3, 4, 5] };
    if (type === 'interval') return { type, hours: 4 };
    if (type === 'event') return { type, event: '' };
    if (type === 'once') {
      const d = new Date(Date.now() + 3600 * 1000);
      d.setMinutes(0, 0, 0);
      return { type, at: d.getTime() };
    }
    return { type, time };
  }

  function field(label, control, hint) {
    return h('div.field', null, h('span.field-label', { text: label }), control, hint ? h('span.field-hint', { text: hint }) : null);
  }

  function mountBotPanel(content) {
    const key = 'cocode:cobot-panel-width';
    const defaultWidth = 320;
    const minWidth = 240;
    const maxWidth = 640;
    const minChatWidth = 300;
    const label = tr('CoBot 管理');
    const panel = h('aside.cobot-bot-panel', { id: 'cobot-bot-panel', 'aria-label': label });
    const grip = h('div.split-grip.cobot-panel-grip.no-drag', {
      role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': label,
      'aria-controls': panel.id, title: tr('拖动调整面板宽度，双击恢复默认')
    });
    const dock = h('div.cobot-panel-dock', { inert: true, 'aria-hidden': 'true' }, panel, grip);
    content.append(dock);
    let preferredWidth;
    try {
      const stored = Number(localStorage.getItem(key));
      if (Number.isFinite(stored) && stored > 0) preferredWidth = stored;
    } catch (_) { /* Window storage is optional. */ }
    let width = defaultWidth;
    let min = minWidth;
    let max = maxWidth;
    let drag = null;

    const clampWidth = (next) => Math.max(min, Math.min(max, Math.round(next)));

    function applyWidth() {
      width = clampWidth(preferredWidth ?? defaultWidth);
      dock.style.setProperty('--cobot-panel-width', `${width}px`);
      grip.setAttribute('aria-valuenow', width);
    }

    function resize() {
      const available = content.clientWidth;
      const overlay = available < minWidth + minChatWidth;
      dock.classList.toggle('is-overlay', overlay);
      max = Math.min(maxWidth, Math.max(0, available - (overlay ? 24 : minChatWidth)));
      min = Math.min(minWidth, max);
      grip.setAttribute('aria-valuemin', min);
      grip.setAttribute('aria-valuemax', max);
      applyWidth();
    }

    function save() {
      try {
        if (preferredWidth === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, String(preferredWidth));
      } catch (_) { /* Window storage is optional. */ }
    }

    function setWidth(next) {
      preferredWidth = clampWidth(next);
      applyWidth();
    }

    function endDrag() {
      if (!drag) return;
      const { id, moved } = drag;
      drag = null;
      document.body.classList.remove('splitting');
      if (grip.hasPointerCapture(id)) grip.releasePointerCapture(id);
      if (moved) save();
    }

    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || drag) return;
      grip.focus({ preventScroll: true });
      grip.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, width, moved: false };
      document.body.classList.add('splitting');
      event.preventDefault();
    });
    grip.addEventListener('pointermove', (event) => {
      if (drag?.id !== event.pointerId) return;
      const next = drag.width + drag.x - event.clientX;
      if (!drag.moved && next === width) return;
      drag.moved = true;
      setWidth(next);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      grip.addEventListener(type, (event) => { if (drag?.id === event.pointerId) endDrag(); });
    }
    grip.addEventListener('dblclick', () => {
      preferredWidth = undefined;
      applyWidth();
      save();
    });
    grip.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 32 : 8;
      const next = ({ ArrowLeft: width + step, ArrowRight: width - step, Home: min, End: max })[event.key];
      if (typeof next !== 'number') return;
      event.preventDefault();
      setWidth(next);
      save();
    });
    dock.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (window.UI.closePopover()) return;
      endDrag();
      if (panelTab === 'tasks' && taskBack()) return;
      togglePanel();
    });

    const observer = new ResizeObserver(resize);
    observer.observe(content);
    return () => { endDrag(); observer.disconnect(); };
  }

  function open() {
    if (!surface().hidden) return;
    window.Settings.close();
    const toolbar = h('header.topbar.cobot-toolbar.drag', null,
      iconAction('切换左侧栏', 'panelLeft', () => window.App.toggleSidebar(), {
        'aria-controls': 'sidebar',
        'aria-expanded': String(!document.getElementById('app').classList.contains('sidebar-hidden'))
      }),
      h('span.cobot-toolbar-title', { text: 'CoBot' }),
      h('div.topbar-actions.cobot-toolbar-actions.no-drag', null,
        iconAction('对话操作', 'more', (event) => {
          const group = activeGroup();
          if (group) conversationMenu(event.currentTarget, `group:${group.id}`, 'end');
          else if (view === 'chat' && activeBot()) conversationMenu(event.currentTarget, `bot:${botId}`, 'end');
        }, { 'data-cobot-conversation-menu': '', 'aria-haspopup': 'menu', hidden: true }),
        iconAction('CoBot 管理', 'panelRight', togglePanel,
          { 'data-cobot-panel-toggle': '', class: 'panel-toggle-btn', 'aria-controls': 'cobot-bot-panel', 'aria-expanded': 'false' })));
    const content = h('div.cobot-content', null, h('div.cobot-body', null, h('p.cobot-empty', { text: tr('加载中…') })));
    surface().replaceChildren(toolbar, content);
    disposeBotPanel = mountBotPanel(content);
    conversation().hidden = true;
    window.UI.showView(surface());
    enterContent(content);
    view = 'chat';
    panelTab = null;
    document.getElementById('app').classList.add('cobot-mode');
    document.getElementById('conversation-nav').hidden = true;
    botNav().hidden = false;
    document.getElementById('cobot-bot-list').hidden = false;
    paintNavigation();
    nav().setAttribute('aria-pressed', 'true');
    nav().title = tr('返回 CoCode');
    refresh();
  }

  function close(restoreFocus = false) {
    if (surface().hidden) return;
    renderVersion++;
    clearTimeout(typingTimer);
    window.UI.closePopover();
    editing = null;
    disposeBotPanel();
    disposeBotPanel = null;
    surface().hidden = true;
    conversation().hidden = false;
    document.getElementById('app').classList.remove('cobot-mode');
    document.getElementById('conversation-nav').hidden = false;
    botNav().hidden = true;
    document.getElementById('cobot-bot-list').hidden = true;
    document.getElementById('cobot-filter')?.setAttribute('hidden', '');
    nav().setAttribute('aria-pressed', 'false');
    nav().title = 'CoBot';
    if (restoreFocus) nav().focus({ preventScroll: true });
  }

  function togglePanel() {
    if (surface().hidden || (!activeGroup() && !(view === 'chat' && activeBot()))) return;
    panelTab = panelTab ? null : activeGroup() ? 'tasks' : 'profile';
    paintBotPanel();
  }

  async function openConversation(id) {
    open();
    await refresh();
    if (surface().hidden || !bots.some((bot) => bot.id === id)) return;
    botId = id;
    panelTab = null;
    selectView('chat');
  }

  async function openApprovals(id) {
    open();
    selectView('approvals');
    await refresh();
    if (id && view === 'approvals' && !surface().hidden) body().querySelector(`[data-cobot-approval="${CSS.escape(id)}"]`)?.focus();
  }

  async function openSettings(id, tab = 'profile') {
    open();
    await refresh();
    if (surface().hidden || (id && !bots.some((bot) => bot.id === id)) || !bots.length) return false;
    if (id) botId = id;
    if (view !== 'chat' || body().querySelector('.cobot-chat-log')?.dataset.chatBot !== botId) selectView('chat');
    panelTab = ['profile', 'permissions', 'tasks', 'memory', 'guidance'].includes(tab) ? tab : 'profile';
    if (botPanel().dataset.tab !== panelTab || botPanel().dataset.owner !== `bot:${botId}` || !botPanel().parentElement.classList.contains('is-open')) paintBotPanel();
    botPanel().querySelector(`[data-cobot-tab="${panelTab}"]`)?.focus({ preventScroll: true });
    return true;
  }

  async function openQuickChat() {
    open();
    await refresh();
    if (surface().hidden || !activeBot()) return false;
    if (view !== 'chat' || body().querySelector('.cobot-chat-log')?.dataset.chatBot !== botId) selectView('chat');
    const input = body().querySelector('.cobot-chat-form textarea');
    input?.focus({ preventScroll: true });
    return Boolean(input);
  }

  function findInConversation() {
    if (surface().hidden || !['chat', 'groups'].includes(view)) return false;
    const search = chatSearches.get(body().querySelector('.cobot-chat-log'));
    if (!search) return false;
    search.open();
    return true;
  }

  window.Automations = { open, openConversation, openApprovals, openSettings, openPage, openQuickChat, findInConversation, close, changed: refresh,
    isOpen: () => !surface().hidden, create: createBot, togglePanel, renderGlobalAccess, renderWakeSettings,
    attachPaths(paths) {
      const form = body()?.querySelector('.cobot-chat-form:not([hidden])');
      if (!surface().hidden && form) chatAttachments.get(form)?.add(paths);
    } };
  window.addEventListener('focus', refresh);
  document.addEventListener('DOMContentLoaded', refresh, { once: true });
})();

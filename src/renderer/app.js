'use strict';

/*
 * Application controller: state, sidebar, composer, app-server event routing.
 * Self-contained features live in ./features/ and are wired in the composition
 * root near the end of this file, with their dependencies passed explicitly.
 */
(function () {
  const tr = window.I18N.t;
  const { $, h, on, esc, icon, popover, closePopover, dialog, toast, relativeTime, basename, diffStats, renderDiff, splitDiffByFile, contextMenu } = window.UI;
  const api = window.agent;

  const PERMISSIONS = {
    readOnly: {
      label: tr('只读'),
      icon: 'eye',
      desc: tr('可以读取电脑上的文件并汇总，结果以文字回复，不新建或修改文件'),
      approvalPolicy: 'on-request',
      // Every engine reads `sandboxPolicy.type === "readOnly"`. The codex engine
      // runs it on a named permission profile (codex-config.cjs) because the
      // built-in read-only sandbox would also cut the network; Claude / Gemini
      // shells get the same rules as `codex sandbox` flags.
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly', networkAccess: true }
    },
    default: {
      label: tr('默认权限'),
      icon: 'shield',
      desc: tr('可以读取电脑上的文件，在项目文件夹里新建和修改文件；改动其他位置前会先问你'),
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
    },
    fullAccess: {
      label: tr('完全访问'),
      icon: 'shieldOff',
      desc: tr('可以读写任意文件、运行任意命令，不再弹出确认'),
      // No sandbox. Still on-request so codex reports what it would ask about;
      // autoAcceptsTool answers those requests without showing a card.
      approvalPolicy: 'on-request',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' }
    }
  };

  const REVEAL_LABEL = { darwin: tr('在访达中显示'), win32: tr('在资源管理器中显示') }[api.platform] || tr('在文件管理器中显示');

  // English shows the raw level name: "Extra high" overflowed the picker.
  const EFFORT_LABELS = { none: tr('无'), minimal: tr('最低'), low: tr('低'), medium: tr('中'), high: tr('高'), xhigh: window.I18N.lang === 'en' ? 'xhigh' : tr('极高'), max: tr('最高'), ultra: tr('超高'), persistent: '∞', default: tr('默认') };
  let pillEffortState = null;
  let pillEffortRoller = null;
  // A model may rename a level (two-state families: 不思考 / 思考). The label rides
  // along with the model list, so the picker never has to guess the family.
  function effortLabel(model, effort) {
    const custom = model && model.effortLabels && model.effortLabels[effort];
    return custom ? tr(custom) : (EFFORT_LABELS[effort] || effort || '');
  }

  // Shown until the built-in skills load; then their own example prompts are used.
  const SUGGESTIONS = [
    { title: tr('PDF 处理'), prompt: tr('帮我读一下这个文件夹里的 PDF，总结出 5 条核心要点，并注明页码') },
    { title: tr('Word 文档'), prompt: tr('帮我写一份 1500 字左右的课程实验报告，生成 Word 文档') },
    { title: tr('PPT 演示文稿'), prompt: tr('根据这个文件夹里的资料，帮我做一份 10 页左右的汇报 PPT，并写好讲稿备注') }
  ];
  const SUGGESTED_SKILLS = ['office-pdf', 'office-word', 'office-excel', 'office-ppt'];

  const THREAD_PAGE = 50;

  const S = {
    settings: null,
    auth: null,
    engine: { status: 'stopped' },
    projects: [],
    projectsStatus: 'loading',
    threadsStatus: 'loading',
    layout: null, // pins and the flat order of projects/conversations (shared/sidebar-layout.js)
    threadLists: {}, // projectId -> Thread[]
    collapsed: new Set(),
    expandedLists: new Set(),
    // A project loads its newest page first; 'all' means "加载更早的对话" finished.
    threadLimits: {},
    threadHistoryLoading: new Set(),
    threadHasMore: {},
    activeProjectId: null,
    activeThreadId: null,
    // Conversations started by a scheduled task, so the sidebar can mark them.
    automationThreadIds: new Set(),
    // Permission picked in the composer before the first message: it belongs to
    // that draft conversation, not to the global default in 设置.
    draftPermissionMode: null,
    // Screen grant of the draft conversation (off / window); takeover is S.takeover.
    // null follows the last global choice; a draft send pins it to the thread.
    draftScreenMode: null,
    // The draft has already shown (and the user accepted) the screen notice.
    draftScreenRiskShown: false,
    // A new draft gets a new identity so an in-flight send cannot consume it.
    draftFast: { enabled: false },
    views: new Map(), // threadId -> TView
    runningThreads: new Set(),
    // Threads that finished (or need approval) while the user was looking
    // elsewhere. The sidebar shows a dot instead of a timestamp for these so a
    // finished run is visible at a glance; opening the thread clears it.
    doneThreads: new Set(),
    approvalThreads: new Set(),
    autoTitleTried: new Set(), // threadIds already sent to the one-shot title service
    queues: new Map(), // threadId -> [{ id, input, preview }] typed while running

    contentHits: new Map(), // threadId -> { snippet, count } for the sidebar search (thread-search.cjs)
    worktreeOwner: new Map(), // folder of an independent copy -> projectId it was made from (features/worktree.js)
    models: [],
    readyWaiters: [],
    engineGeneration: 0,
    knownWindows: {}, // model id -> effective context window reported by codex
    learnedWindows: {}, // model id -> provider or catalog cap (context-windows.cjs)
    attachments: [],
    quotes: [],
    annotations: [],
    search: '',
    diffOpenFor: null,
    sidebarHidden: false
  };
  window.AppState = S;
  let backgroundTasks = null;
  let takeover = null; // features/takeover.js, wired at the end of this file
  let suggMotion = null;


  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  async function boot() {
    document.body.classList.add(`platform-${api.platform}`);
    window.I18N.apply();
    [S.settings, S.info] = await Promise.all([api.getSettings(), api.appInfo()]);
    // Captured before onboarding can finish the profile, so the one-time release
    // notice knows whether this launch is a fresh install or an upgrade.
    S.freshInstall = !S.settings.lastSeenReleaseVersion && !(S.settings.profile && S.settings.profile.completed);
    applyTheme();
    // Desktop pet and plugin colour theme; nothing waits on them.
    refreshPlugins().catch((err) => console.warn('[plugins]', err));
    refreshStage().catch((err) => console.warn('[plugins]', err));
    if (api.on && typeof api.on.pluginsChanged === 'function') {
      api.on.pluginsChanged(async () => {
        adoptSettings(await api.getSettings());
        await Promise.all([refreshPlugins(), refreshStage()]);
        if (window.Settings && window.Settings.pluginsChanged) window.Settings.pluginsChanged();
      });
    }
    // A plugin back-end started, stopped or failed: the plugin page shows its state.
    // A plugin created a workspace in its own folder (plugin-sessions.cjs).
    if (api.on && typeof api.on.projectsChanged === 'function') {
      api.on.projectsChanged(async () => {
        try {
          await refreshProjects();
          await refreshAllThreadLists();
        } catch (err) { console.warn('[projects]', err); }
      });
    }
    if (api.on && typeof api.on.pluginHostChanged === 'function') {
      api.on.pluginHostChanged(() => {
        refreshPluginCommands();
        if (window.Settings && window.Settings.pluginsChanged) window.Settings.pluginsChanged();
      });
    }
    refreshPluginCommands();
    // First-run hint on the sidebar: point at Skills once, then never again.
    // Cleared when the user actually opens the Skills page (see bindChrome).
    if (!S.settings.skillsTipSeen) {
      const tip = $('skills-tip');
      if (tip) tip.hidden = false;
    }
    // Sandboxed commands may also write to the app's PDF render queue.
    PERMISSIONS.default.sandboxPolicy.writableRoots = [S.info.renderQueueDir];
    S.engine = await api.engineState();
    renderEngineBadge();

    api.on.engineState((st) => {
      const wasReady = S.engine.status === 'ready';
      S.engine = st;
      renderEngineBadge();
      if (S.booted && S.threadsStatus !== 'ready') renderSidebar();
      window.Automations.changed();
      if (st.status === 'ready' && !wasReady) onEngineReady();
    });
    api.on.notification(({ method, params }) => onNotification(method, params));
    api.on.agentMessageReceived?.((entry) => {
      const view = S.views.get(entry?.threadId);
      if (!view) return;
      const active = rememberPeerMessage(view, entry);
      if (view.loaded && view.id === S.activeThreadId) {
        if (active) scheduleTurnRender(view.id, active.id);
        window.ThreadRender.renderPeerInbox(view, { follow: true });
      }
    });
    if (api.on.screenForceStop) {
      api.on.screenForceStop(() => {
        takeover?.cancelPending();
        // Double Esc pauses the screen tools only. The turn keeps running and the
        // grant is unchanged; the relay hands the model a tool error it can read.
        if (api.screen && typeof api.screen.setPaused === 'function') {
          api.screen.setPaused(true).catch(() => {});
        }
        // Pausing is deliberate (double Esc or the pill); no toast.
      });
    }
    api.on.serverRequest(onServerRequest);
    api.on.authChanged(() => { refreshAuth(); window.Automations.changed(); });
    api.on.menu(onMenuCommand);
    api.on.automationsChanged((tasks) => {
      window.Automations.changed(tasks);
      refreshAutomationThreadIds({ tasks });
    });
    api.on.claudeProgress(showClaudeProgress);
    api.on.claudeNotice(onEngineNotice);
    api.on.geminiNotice(onEngineNotice);
    // The main process denies every navigation and hands the URL here, so this
    // is the only path a link can take.
    api.on.linkOpen((url) => openLink(url));
    api.on.openThread((threadId) => openThreadAnywhere(threadId));
    // Switching language reloads the window (every string is baked at render
    // time). Turn errors live only in memory, so without this they vanish on the
    // reload and the user loses the only explanation of what went wrong.
    api.on.languageChanged(() => {
      stashTurnErrors();
      window.location.reload();
    });
    api.on.retryUpdate((p) => onRetryUpdate(p));
    api.on.retryRecovered((p) => onRetryRecovered(p));
    api.on.retryExhausted((p) => onRetryExhausted(p));
    // Pick up catalog changes before resuming threads on a restarted engine.
    const updateWindows = (w) => {
      S.learnedWindows = w || {};
      if (S.booted) renderContextRing();
    };
    if (typeof api.on.contextWindows === 'function') api.on.contextWindows(updateWindows);
    if (typeof api.on.contextRecovery === 'function') api.on.contextRecovery((p) => onContextRecovery(p));
    if (typeof api.contextWindows === 'function') await api.contextWindows().then(updateWindows).catch(() => {});
    // A missing bridge method must never take the whole app down with a red
    // banner: an older preload simply means no badge until the next build.
    if (api.on && typeof api.on.updateState === 'function') api.on.updateState((st) => onUpdateState(st));
    // The main process starts checking before this window exists, so a push that
    // landed earlier (cached result, or a fast check) was dropped. Ask once.
    if (api.updates && typeof api.updates.state === 'function') api.updates.state().then((st) => onUpdateState(st)).catch(() => {});
    // Opening settings does not clear the dot: it moves to the About tab, so the
    // reader can tell which section the news is in. Reading About is what clears
    // it (see markUpdateSeen).

    bindChrome();
    bindComposer();
    bindSuggestionMotion();
    bindContextRing();
    window.Notifications.init();
    checkSystemNotifications();
    await refreshAuth();
    scheduleModelRefresh();
  }

  /** Tell the user when macOS is blocking our banners — until they say stop. */
  function checkSystemNotifications() {
    const n = S.settings.notifications || {};
    if (n.system === false || n.blockedTip) return;
    api.notifications.permission().then((p) => {
      if (!p || (p.status !== 'denied' && p.status !== 'blocked')) return;
      toast(tr('系统通知被拦截了，任务完成时不会弹横幅（仍会用 Dock 角标和提示音提醒）'), {
        kind: 'warn',
        timeout: 5000,
        actions: [
          { label: tr('查看原因'), onClick: () => window.Settings.open('general') },
          {
            label: tr('不再提示'),
            onClick: async () => {
              // The banner stays blocked (ad-hoc builds get dropped by macOS), so
              // remember the choice instead of explaining it at every launch.
              adoptSettings(await api.updateSettings({ notifications: { ...(S.settings.notifications || {}), blockedTip: true } }));
            }
          }
        ]
      });
    }).catch(() => {});
  }

  function applyTheme() {
    const root = document.documentElement;
    // A plugin colour theme drawn for one scheme only forces that scheme.
    const theme = pluginScheme() || S.settings.theme || 'system';
    window.UI.applyMotion(S.settings);
    window.UI.applyFontSize(S.settings);
    // Cross-fade the colour tokens when the theme actually changes (not on first
    // paint). The class must outlive the transition so the freeze on element-level
    // transitions covers the whole fade; --theme-dur is 260ms.
    // Not while a reply is being written. The fade animates ~25 colour variables on
    // the root, which restyles the whole tree every frame; with the transcript
    // being redrawn every frame as well, flipping the theme a few times quickly
    // left the page blank until the reply ended. A switch during a reply is
    // instant instead (the colours are still correct, only the cross-fade is skipped).
    const writing = S.runningThreads.size > 0 || Boolean(window.ThreadRender && window.ThreadRender.paceBusy && window.ThreadRender.paceBusy());
    clearTimeout(applyTheme.timer);
    const palette = root.dataset.palette;
    window.ColorThemes.apply(document, S.settings.pluginTheme);
    const changed = root.dataset.theme !== theme || root.dataset.palette !== palette;
    if (root.dataset.theme && changed && !window.UI.motionReduced() && !writing) {
      root.classList.add('theme-switching');
      applyTheme.timer = setTimeout(() => root.classList.remove('theme-switching'), 320);
    } else {
      root.classList.remove('theme-switching');
    }
    root.dataset.theme = theme;
  }

  async function refreshAuth() {
    const previousCostScope = turnCostScope();
    try {
      S.auth = await api.auth.status();
    } catch (err) {
      S.auth = { mode: S.settings.authMode, ready: false, error: err.message };
    }
    adoptSettings(await api.getSettings());
    renderAccountChip();
    const activeView = S.views.get(S.activeThreadId);
    if (activeView?.loaded && previousCostScope !== turnCostScope()) window.ThreadRender.renderAll(activeView, renderHooks);
    document.body.classList.remove('booting');
    if (!S.auth.mode || !S.auth.ready) {
      window.WhatsNew?.hide();
      window.Onboarding.show(S.auth);
      return;
    }
    window.Onboarding.hide();
    permissionGuide.ready();
    if (!S.settings.profile.completed && !S.profilePrompted) {
      // First run: get to know the user before the main screen.
      S.profilePrompted = true;
      window.Profile.show({ profile: S.settings.profile });
    }
    if (!S.booted) {
      S.booted = true;
      // A language switch reloads the window; come back to the conversation the user was reading.
      const lastThread = sessionStorage.getItem('cocode:last-thread');
      if (!await loadProjects()) {
        S.booted = false;
        return;
      }
      if (lastThread) openThread(lastThread).catch(() => {});
      if (S.engine.status === 'ready') loadSkillSuggestions();
    }
    loadModels();
    refreshAccountProfile();
    if (S.settings.profile.completed) window.WhatsNew?.maybeShow();
  }
  window.App = { refreshAuth };

  async function loadSkillSuggestions() {
    try {
      const list = await window.Settings.fetchSkills(); // also warms the Skills page
      const picks = SUGGESTED_SKILLS.map((n) => list.find((sk) => sk.name === n && sk.enabled && sk.defaultPrompt)).filter(Boolean);
      if (picks.length) {
        S.skillSuggestions = picks.map((sk) => ({ title: sk.displayName, prompt: sk.defaultPrompt }));
        if (!S.activeThreadId) renderWelcome();
      }
    } catch (_) {}
  }

  /** Open a new thread with `prompt` in the composer (used by skill "试一试"). */
  function startWithPrompt(prompt) {
    showNewThread();
    const ta = $('prompt');
    ta.value = prompt;
    autoresize();
    updateComposerState();
    ta.focus();
    ta.setSelectionRange(prompt.length, prompt.length);
    suggMotion?.syncToPrompt();
  }

  async function onEngineReady() {
    // Loaded threads do not survive an app-server restart. Keep the view objects (an
    // in-flight submit may hold one) but require a resume, and settle running turns.
    S.engineGeneration = (S.engineGeneration || 0) + 1;
    const generation = S.engineGeneration;
    let visible = null;
    for (const v of S.views.values()) {
      // The native engines have their own processes and turn lifecycles; a
      // Codex reconnect says nothing about whether their turn has stopped.
      if (v.meta && (v.meta.engine === 'claude' || v.meta.engine === 'gemini')) continue;
      if (v.id === S.activeThreadId) visible = v;
      v.resumed = false;
      if (v !== visible) v.loaded = false;
      v.historyLoad = v.olderPage = null;
      for (const t of v.turns) {
        if (t.status === 'inProgress' && !t._placeholder) {
          t.status = 'interrupted';
          if (v === visible) scheduleTurnRender(v.id, t.id);
        }
      }
      if (!v.turns.some((t) => t._placeholder)) S.runningThreads.delete(v.id);
    }
    for (const fn of S.readyWaiters.splice(0)) fn();
    if (!S.booted) return refreshAuth();
    updateComposerState();
    await refreshAuth();
    if (generation !== S.engineGeneration) return;
    await refreshAllThreadLists();
    if (generation !== S.engineGeneration) return;
    loadSkillSuggestions();
    // Reconnecting is not navigation. openThread would close other panels,
    // restore a draft and rebuild the transcript under the reader's cursor.
    if (!visible || S.activeThreadId !== visible.id || S.views.get(visible.id) !== visible ||
        visible.resumed || visible.historyLoad || visible.turns.some((t) => t._placeholder)) return;
    const repaint = !visible.loaded || visible.historyOnly;
    try {
      await loadThread(visible.id);
      if (generation !== S.engineGeneration || S.activeThreadId !== visible.id || S.views.get(visible.id) !== visible) return;
      if (repaint) {
        window.ThreadRender.renderAll(visible, renderHooks);
        loadPeerInbox(visible);
        window.Panel.follow(visible);
        renderHeader();
        renderContextRing();
      }
      updateComposerState();
    } catch (err) {
      if (err.name !== 'AbortError' && S.activeThreadId === visible.id) {
        toast(tr("无法加载会话：{0}", [err.message]), { kind: 'error' });
      }
    }
  }

  function renderEngineBadge() {
    const badge = $('engine-badge');
    const st = S.engine.status;
    if (st === 'ready' || st === 'stopped') {
      badge.hidden = true;
    } else {
      badge.hidden = false;
      badge.className = `engine-badge ${st}`;
      badge.textContent = st === 'starting' ? tr('引擎启动中…') : st === 'error' ? tr('引擎异常') : st;
      badge.title = S.engine.error || '';
    }
    const banner = $('composer-banner');
    if (st === 'error') {
      banner.hidden = false;
      banner.innerHTML = `${icon('alert')}<span>${esc((S.engine.error || tr('codex 引擎异常')).split('\n')[0])}</span>`;
      banner.appendChild(h('button.btn.small', { type: 'button', text: tr('重启引擎'), onclick: () => api.restartEngine().catch((e) => toast(e.message, { kind: 'error' })) }));
    } else {
      banner.hidden = true;
    }
  }

  // -------------------------------------------------------------------------
  // Account chip
  // -------------------------------------------------------------------------

  function renderAccountChip() {
    const a = S.auth || {};
    let name = tr('未登录');
    let sub = '';
    let u = null;
    if (a.mode === 'account' && a.account && a.account.loggedIn) {
      u = a.account.user || {};
      name = u.name || u.email || tr('账号');
      sub = u.plan || (a.account.serverInfo && a.account.serverInfo.name) || tr('账号登录');
    } else if (a.mode === 'apiKey') {
      name = 'API Key';
      try {
        sub = new URL(a.api.baseUrl).host;
      } catch (_) {
        sub = a.api.baseUrl || '';
      }
    }
    $('account-name').textContent = name;
    $('account-sub').textContent = sub;
    const avatarUrl = a.mode === 'account' && u ? u.avatarUrl : '';
    setAvatar($('account-avatar'), name, avatarUrl);
    // The balance belongs to the account wallet, so only an account login shows
    // it. Rendering is deferred: `auth.status()` answers instantly, the wallet
    // needs a network round trip.
    refreshBalance();
  }

  /**
   * Paint an avatar element: the account's picture when there is one, the
   * first letter otherwise. A broken or blocked image falls back instead of
   * leaving a torn icon, and a changed URL (the server versions it by upload
   * time) reloads in place.
   */
  function setAvatar(el, name, url) {
    if (!el) return;
    const initial = (String(name || '').trim()[0] || '?').toUpperCase();
    if (!url) {
      el.textContent = initial;
      return;
    }
    let img = el.querySelector('img');
    if (!img) {
      img = h('img.avatar-img', { alt: '', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => {
        img.remove();
        el.textContent = initial;
      });
    }
    // The markup starts the chip with a bare '?', and a later render may have
    // left an initial behind. Either is a flex item next to the picture, which
    // squeezes the 26px image sideways and makes the round crop look off-centre.
    if (el.childNodes.length !== 1 || el.firstChild !== img) el.replaceChildren(img);
    if (img.getAttribute('src') !== url) img.src = url;
  }

  /**
   * Pick up a display name or avatar changed on the website. The account API
   * returns the avatar with a ?v=<updated_at> suffix, so a new picture is a new
   * URL; a 60s throttle keeps focus changes from hammering /v1/me.
   */
  let accountProfileAt = 0;
  async function refreshAccountProfile({ force = false } = {}) {
    const a = S.auth || {};
    if (a.mode !== 'account' || !a.account || !a.account.loggedIn) return;
    if (!force && Date.now() - accountProfileAt < 60000) return;
    accountProfileAt = Date.now();
    try {
      const st = await api.auth.refreshProfile();
      if (st && st.mode === 'account') {
        S.auth = st;
        renderAccountChip();
      }
    } catch (_) {
      // Offline or server hiccup: keep the avatar we already have.
    }
  }

  // -------------------------------------------------------------------------
  // Account balance (composer footer)
  // -------------------------------------------------------------------------

  /** Last balance we managed to read, kept so a failed refresh never blanks it. */
  let balanceState = null;
  let balanceTimer = 0;

  function money(amount, currency) {
    const n = Number(amount);
    if (!Number.isFinite(n)) return String(amount);
    const cur = currency || 'CNY';
    if (cur === 'CNY') return `¥${n.toFixed(2)}`;
    if (cur === 'USD') return `$${n.toFixed(2)}`;
    return `${n.toFixed(2)} ${cur}`;
  }

  /**
   * Read the wallet and paint it in the composer footer.
   *
   * `api.auth.usage()` already powers Settings › 账号与用量; this reuses it
   * rather than adding a second endpoint. Failures are silent — a balance is a
   * convenience, and an error toast on every launch would be noise.
   */
  async function refreshBalance() {
    const a = S.auth || {};
    const el = $('balance-label');
    if (!el) return;
    const accountMode = a.mode === 'account' && a.account && a.account.loggedIn;
    if (!accountMode) {
      el.hidden = true;
      balanceState = null;
      return;
    }
    try {
      const usage = await api.auth.usage();
      const d = (usage && usage.data) || {};
      if (d.balance && d.balance.amount !== undefined && d.balance.amount !== null) {
        balanceState = { amount: Number(d.balance.amount), currency: d.balance.currency };
      }
    } catch (_) {
      /* keep whatever we showed last time */
    }
    if (!balanceState || !Number.isFinite(balanceState.amount)) {
      el.hidden = true;
      return;
    }
    el.textContent = tr("余额 {0}", [money(balanceState.amount, balanceState.currency)]);
    el.title = tr("账户余额，点击查看用量明细");
    el.hidden = false;
    el.classList.toggle('low', balanceState.amount <= 5);
  }

  /** The label is a shortcut into the page that explains the number. */
  function bindBalance() {
    const el = $('balance-label');
    if (!el) return;
    el.addEventListener('click', () => window.Settings.open('account'));
    // Spending also happens outside this window (another device, an automation,
    // a top-up), and a finished turn is the only other trigger. Poll while the
    // window is visible, and catch up the moment the user comes back to it.
    const POLL_MS = 60 * 1000;
    let last = Date.now();
    const tick = () => {
      if (document.hidden || window.UI.frames.hidden) return;
      last = Date.now();
      refreshBalance();
    };
    const poll = () => {
      if (Date.now() - last >= POLL_MS - 1000) tick();
    };
    let timer = null;
    const syncPoll = () => {
      if (document.hidden || window.UI.frames.hidden) {
        clearInterval(timer);
        timer = null;
      } else if (!timer) {
        timer = setInterval(poll, POLL_MS);
        if (Date.now() - last > 15 * 1000) tick();
      }
    };
    syncPoll();
    document.addEventListener('visibilitychange', syncPoll);
    document.addEventListener('cocode:window-visibility', syncPoll);
    window.addEventListener('focus', () => {
      if (Date.now() - last > 15 * 1000) tick();
      if (S.activeThreadId && window.Notifications) {
        window.Notifications.markThreadRead(S.activeThreadId);
        if (typeof window.Notifications.renderBadge === 'function') window.Notifications.renderBadge();
      }
    });
  }

  // -------------------------------------------------------------------------
  // Projects & thread lists
  // -------------------------------------------------------------------------

  async function loadProjects() {
    // A preload from before this feature simply has no layout bridge; the
    // sidebar still works, it just starts without pins instead of failing boot.
    const layout = api.sidebarLayout && typeof api.sidebarLayout.get === 'function'
      ? api.sidebarLayout.get().catch(() => window.SidebarLayout.emptyLayout())
      : window.SidebarLayout.emptyLayout();
    try {
      [S.layout] = await Promise.all([
        layout, refreshProjects({ render: false }), refreshAutomationThreadIds({ rerender: false })
      ]);
    } catch (err) {
      S.layout = await layout;
      console.warn('[projects]', err);
      renderSidebar();
      return false;
    }
    // First launch with this layout: adopt the order the projects already had,
    // instead of letting every project look "new" and lose its place.
    if (!S.layout.projectOrder.length && S.projects.length) {
      S.layout.projectOrder = S.projects.map((p) => p.id);
      if (api.sidebarLayout && typeof api.sidebarLayout.save === 'function') {
        try { await api.sidebarLayout.save({ projectOrder: S.layout.projectOrder }); } catch (_) {}
      }
    }
    const last = S.settings.lastProjectId;
    S.activeProjectId = (S.projects.find((p) => p.id === last) || S.projects[0] || {}).id || null;
    renderSidebar();
    showNewThread();
    await refreshAllThreadLists();
    return true;
  }

  function activeProject() {
    return S.projects.find((p) => p.id === S.activeProjectId) || null;
  }

  /** Re-read projects after another page (automations) adds or creates one. */
  async function refreshProjects({ render = true } = {}) {
    try {
      S.projects = await api.projects.list();
      S.projectsStatus = 'ready';
    } catch (err) {
      S.projectsStatus = 'error';
      throw err;
    } finally {
      if (render) renderSidebar();
    }
    return S.projects;
  }

  function retrySidebar() {
    if (!S.booted) return refreshAuth().catch((err) => console.warn('[projects]', err));
    if (S.projectsStatus === 'error') {
      return refreshProjects().then(refreshAllThreadLists).catch((err) => console.warn('[projects]', err));
    }
    if (S.engine.status !== 'ready') {
      return api.restartEngine().catch((err) => toast(err.message, { kind: 'error' }));
    }
    return refreshAllThreadLists();
  }

  function projectForCwd(cwd) {
    const owner = S.worktreeOwner.get(cwd);
    return S.projects.find((p) => p.path === cwd) || (owner && S.projects.find((p) => p.id === owner)) || null;
  }

  const UNCATEGORIZED_KEY = '_uncategorized';

  function threadActivity(t) {
    const recency = Number(t && t.recencyAt);
    return Number.isFinite(recency) && recency > 0 ? recency : Number(t && t.updatedAt) || 0;
  }

  async function listThreadsByActivity(params) {
    try {
      return await api.rpc('thread/list', { ...params, sortKey: 'recency_at' });
    } catch (_) {
      // Older app-server versions do not support recency_at.
      return api.rpc('thread/list', { ...params, sortKey: 'updated_at' });
    }
  }

  let historyLoadSeq = 0;
  async function refreshAllThreadLists() {
    if (S.projectsStatus !== 'ready' || S.engine.status !== 'ready') return;
    const seq = ++historyLoadSeq;
    const results = await Promise.all(S.projects.map((p) => refreshThreadList(p.id, seq)));
    let failed = results.some((loaded) => !loaded);
    if (seq !== historyLoadSeq || S.engine.status !== 'ready') return;
    if (S.engine.status === 'ready') {
      try {
        // One page reaches the unassigned conversations near the top. Older
        // ones are added by "加载更早的对话" or by a search hit.
        const res = await listThreadsByActivity({ limit: 100, modelProviders: [] });
        if (seq !== historyLoadSeq || S.engine.status !== 'ready') return;
        const byId = new Map();
        for (const t of res.data || []) {
          if (!t || !t.id || t.archived) continue;
          const prev = byId.get(t.id);
          if (!prev || (t.updatedAt || 0) >= (prev.updatedAt || 0)) byId.set(t.id, t);
        }
        const categorizedIds = new Set();
        for (const p of S.projects) {
          for (const t of S.threadLists[p.id] || []) {
            categorizedIds.add(t.id);
          }
        }
        const uncat = [];
        for (const t of byId.values()) {
          if (!categorizedIds.has(t.id)) {
            const matchedProj = S.projects.find((p) => p.exists && t.cwd && (p.path === t.cwd || S.worktreeOwner.get(t.cwd) === p.id));
            if (!matchedProj) {
              uncat.push(t);
              if (t.status && t.status.type === 'active') S.runningThreads.add(t.id);
            }
          }
        }
        const existingUncat = S.threadLists[UNCATEGORIZED_KEY] || [];
        const mergedMap = new Map();
        for (const t of [...uncat, ...existingUncat]) {
          if (t && t.id && !categorizedIds.has(t.id)) {
            const prev = mergedMap.get(t.id);
            if (!prev || (t.updatedAt || 0) >= (prev.updatedAt || 0)) mergedMap.set(t.id, t);
          }
        }
        S.threadLists[UNCATEGORIZED_KEY] = [...mergedMap.values()];
      } catch (err) {
        console.warn('refresh uncategorized threads failed', err);
        failed = true;
      }
    }
    if (seq !== historyLoadSeq || S.engine.status !== 'ready') return;
    S.threadsStatus = failed ? 'error' : 'ready';
    renderSidebar();
  }

  async function refreshThreadList(projectId, batchSeq = null) {
    const p = S.projects.find((x) => x.id === projectId);
    if (!p || !p.exists) return true;
    if (S.engine.status !== 'ready') return false;
    const superseded = () => batchSeq !== null && (batchSeq !== historyLoadSeq || S.engine.status !== 'ready');
    try {
      // Newest page first so the sidebar paints immediately. "加载更早的对话"
      // switches the project to 'all' and re-reads the same engines in full.
      const all = S.threadLimits[projectId] === 'all';
      const page = all ? {} : { limit: THREAD_PAGE };
      const res = await listThreadsByActivity({ cwd: p.path, ...page, modelProviders: [] });
      // Conversations running in an independent copy (features/worktree.js) have
      // the copy as their folder; they still belong to this project.
      for (const dir of await worktreeFoldersFor(p.path)) {
        if (superseded()) return false;
        S.worktreeOwner.set(dir, p.id);
        const more = await listThreadsByActivity({ cwd: dir, ...page, modelProviders: [] }).catch(() => null);
        if (more && more.data) {
          res.data = [...(res.data || []), ...more.data];
          res.hasMore = Boolean(res.hasMore || more.hasMore);
        }
      }
      if (superseded()) return false;
      // The session index is append-only: renaming a thread appends a second row
      // with the same id instead of updating the first. Branching renames the new
      // thread immediately, so the list comes back with two entries sharing one
      // id — the sidebar then paints both as active and they share a single view,
      // which reads as "the branch is a clone of the original". Collapse by id,
      // keeping the freshest row.
      const byId = new Map();
      for (const t of res.data || []) {
        if (!t || !t.id) continue;
        const prev = byId.get(t.id);
        if (!prev || (t.updatedAt || 0) >= (prev.updatedAt || 0)) byId.set(t.id, t);
      }
      S.threadLists[projectId] = [...byId.values()];
      S.threadHasMore[projectId] = Boolean(res.hasMore);
      for (const t of S.threadLists[projectId]) {
        if (t.status && t.status.type === 'active') S.runningThreads.add(t.id);
      }
    } catch (err) {
      console.warn('thread/list failed', err);
      return false;
    }
    if (batchSeq === null) renderSidebar();
    else scheduleSidebarRefresh();
    return true;
  }

  /**
   * Read a project's whole history on demand. Codex answers 100 rows per call
   * and rebuilding a page is not free, so the sidebar keeps the newest page for
   * a fast start and only pays for the rest when the reader goes further back.
   */
  async function loadThreadHistory(projectId) {
    if (!projectId || S.threadLimits[projectId] === 'all' || S.threadHistoryLoading.has(projectId)) return;
    S.threadHistoryLoading.add(projectId);
    S.threadLimits[projectId] = 'all';
    renderSidebar();
    try {
      const ok = await refreshThreadList(projectId);
      if (!ok) {
        delete S.threadLimits[projectId];
        toast(tr('加载历史会话失败，请稍后重试'), { kind: 'error' });
      }
    } finally {
      S.threadHistoryLoading.delete(projectId);
      renderSidebar();
    }
  }

  /** Fill every project that still has history behind its newest page. */
  async function loadAllThreadHistories() {
    for (const p of S.projects || []) {
      if (!p || p.exists === false) continue;
      if (S.threadLimits[p.id] === 'all' || !S.threadHasMore[p.id]) continue;
      await loadThreadHistory(p.id);
    }
  }

  function threadTitle(t) {
    if (t.parentThreadId) return tr("子智能体 · {0}", [t.agentNickname || t.name || tr('助手')]);
    if (t.name) return t.name.replace(/\s+/g, ' ').trim() || tr('新会话');
    // A stored preview can start with context CoCode put before the user's words.
    const rawPreview = String(t.preview || '').replace(/<(plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g, '');
    const preview = window.AgentMessage?.parse(rawPreview)?.text ||
      (window.AgentMessage?.hasEnvelope(rawPreview) ? tr('来自 CoCode 对话') : rawPreview);
    return preview.replace(/\s+/g, ' ').trim() || tr('新会话');
  }

  /** True for a conversation created by a scheduled task. */
  function isAutomationThread(t) {
    return Boolean(t && (S.automationThreadIds.has(t.id) || /^定时 · /.test(String(t.name || ''))));
  }

  /**
   * Load the thread ids of automation runs. The name prefix also covers threads
   * created before `threadIds` was stored, and older runs that fell out of the
   * kept tail.
   */
  async function refreshAutomationThreadIds({ rerender = true, tasks } = {}) {
    try {
      const list = tasks ?? await api.automations.list();
      const ids = new Set();
      for (const task of list || []) {
        if (task.lastThreadId) ids.add(task.lastThreadId);
        for (const id of task.threadIds || []) ids.add(id);
      }
      if (ids.size === S.automationThreadIds.size && [...ids].every((id) => S.automationThreadIds.has(id))) return;
      S.automationThreadIds = ids;
    } catch (_) {}
    if (rerender) renderSidebar();
  }

  function findThreadMeta(threadId) {
    for (const list of Object.values(S.threadLists)) {
      const t = list.find((x) => x.id === threadId);
      if (t) return { projectId: projectIdForThread(t), thread: t };
    }
    return null;
  }

  let priorityViewActive = false;

  async function togglePriorityView() {
    priorityViewActive = !priorityViewActive;
    const btn = $('btn-sort-threads');
    if (btn) btn.classList.toggle('active', priorityViewActive);
    renderSidebar();
    toast(priorityViewActive ? tr('已切换为优先级排布模式') : tr('已切回项目模式'));
  }

  // -------------------------------------------------------------------------
  // Sidebar layout: pins and the flat order of projects and conversations
  // -------------------------------------------------------------------------

  const Layout = window.SidebarLayout;

  function layoutState() {
    if (!S.layout) S.layout = Layout.emptyLayout();
    return S.layout;
  }

  function orderedProjects() {
    return Layout.orderedProjects(S.projects || [], layoutState());
  }

  /** The project a conversation is shown under; dragging it somewhere wins over its cwd. */
  function projectIdForThread(t) {
    if (!t || !t.id) return null;
    const mapped = layoutState().threadProjects[t.id];
    if (mapped === Layout.UNCATEGORIZED) return null;
    if (mapped && (S.projects || []).some((p) => p.id === mapped)) return mapped;
    const p = projectForCwd(t.cwd);
    return p ? p.id : null;
  }

  /**
   * The grey project label a detached conversation carries: the folder it was
   * started in, not the project it was dragged under. Moving a conversation
   * changes where it is listed; its working folder (and sandbox) stay put.
   */
  function projectNameForThread(t) {
    const cwdProject = projectForCwd(t.cwd);
    if (cwdProject) return cwdProject.name;
    return (t.cwd && basename(t.cwd)) || tr('未分类');
  }

  /** Every conversation the sidebar knows about, newest row per id. */
  function allThreadsById() {
    const byId = new Map();
    for (const list of Object.values(S.threadLists || {})) {
      for (const t of list || []) {
        if (!t || !t.id) continue;
        const prev = byId.get(t.id);
        if (!prev || (t.updatedAt || 0) >= (prev.updatedAt || 0)) byId.set(t.id, t);
      }
    }
    return byId;
  }

  /** projectId (or '_uncategorized') -> conversations shown under it. */
  function threadsByProject(all) {
    const groups = new Map();
    for (const t of all.values()) {
      const key = projectIdForThread(t) || UNCATEGORIZED_KEY;
      const list = groups.get(key) || [];
      list.push(t);
      groups.set(key, list);
    }
    return groups;
  }

  /** Pinned projects that still exist, in the order the user pinned them. */
  function pinnedProjectIds() {
    const known = new Set((S.projects || []).map((p) => p.id));
    return layoutState().pinnedProjects.filter((id) => known.has(id));
  }

  function projectHasVisibleThread(groups, id, q) {
    return (groups.get(id) || []).some((t) => !q || matchesSearch(t, q));
  }

  /**
   * One project block: header and its conversations. Projects are flat
   * siblings — nothing is drawn inside another project.
   * Rows stay mounted while collapsed so CSS can slide the body shut.
   */
  function projectGroup(p, groups, opts) {
    const o = opts || {};
    const q = S.search.toLowerCase();
    const collapsed = S.collapsed.has(p.id) && !q;
    const group = h('div.project-group', {
      class: [collapsed ? 'collapsed' : '', o.pinned ? 'pinned-project-group' : ''].filter(Boolean).join(' '),
      'data-project-id': p.id
    });
    const header = h('div.project-row', { class: p.id === S.activeProjectId ? 'active' : '', 'data-drag-kind': 'project', 'data-drag-id': p.id });
    header.innerHTML = `<span class="proj-icon">${icon(collapsed ? 'folder' : 'folderOpen')}</span><span class="project-name">${esc(p.name)}</span>${p.exists ? '' : tr('<span class="muted small">(已移除)</span>')}`;
    const actions = h('span.row-actions');
    actions.appendChild(h('button.mini-btn', { type: 'button', title: tr('项目文件'), 'aria-label': tr('项目文件'), html: icon('folderOpen'),
      onclick: (e) => { e.stopPropagation(); window.Panel.openProjectFiles(p); } }));
    actions.appendChild(h('button.mini-btn', { type: 'button', title: tr('在此文件夹新建会话'), html: icon('edit'), onclick: (e) => { e.stopPropagation(); selectProject(p.id); showNewThread(); } }));
    actions.appendChild(h('button.mini-btn', { type: 'button', title: tr('更多'), html: icon('list'), onclick: (e) => { e.stopPropagation(); projectMenu(e.currentTarget, p); } }));
    if (o.pinned) header.appendChild(h('span.project-pin-mark', { html: icon('pin'), title: tr('已置顶项目') }));
    header.appendChild(actions);
    header.addEventListener('click', () => {
      const next = !S.collapsed.has(p.id);
      if (next) S.collapsed.add(p.id);
      else S.collapsed.delete(p.id);
      // Toggle in place instead of re-rendering: rebuilding the sidebar would
      // replace the rows, and the collapse would cut instead of slide.
      group.classList.toggle('collapsed', next);
      const iconEl = header.querySelector('.proj-icon');
      if (iconEl) iconEl.innerHTML = icon(next ? 'folder' : 'folderOpen');
    });
    group.appendChild(header);

    const body = h('div.project-body');
    const inner = h('div.project-body-inner');
    let threads = (groups.get(p.id) || []).filter((t) => !o.pinnedThreads || !o.pinnedThreads.has(t.id));
    if (q) threads = threads.filter((t) => matchesSearch(t, q));
    threads = sortThreads(threads, p.id);
    const limit = S.expandedLists.has(p.id) || q ? threads.length : 6;
    for (const t of threads.slice(0, limit)) {
      // A conversation dragged into another project keeps running in its old
      // folder. Say so with the same grey tag instead of letting the new group
      // imply it moved on disk.
      const origin = projectForCwd(t.cwd);
      const detached = Boolean(t.cwd && (!origin || origin.id !== p.id));
      inner.appendChild(threadRow(p, t, { indent: 33, showProject: detached }));
    }
    if (threads.length > limit) {
      inner.appendChild(h('button.show-more', { type: 'button', text: tr("展开显示 ({0})", [threads.length - limit]), onclick: () => { S.expandedLists.add(p.id); renderSidebar(); } }));
    }
    if (!q && S.expandedLists.has(p.id) && S.threadLimits[p.id] !== 'all' && S.threadHasMore[p.id]) {
      const loading = S.threadHistoryLoading.has(p.id);
      inner.appendChild(h('button.show-more', {
        type: 'button',
        disabled: loading,
        text: loading ? tr('正在加载全部历史…') : tr('加载更早的对话'),
        onclick: () => loadThreadHistory(p.id)
      }));
    }
    // A project whose only conversations are pinned above is not empty.
    const hasPinnedThread = (groups.get(p.id) || []).some((t) => o.pinnedThreads && o.pinnedThreads.has(t.id));
    if (!threads.length && !q && !hasPinnedThread && S.threadsStatus === 'ready') {
      inner.appendChild(h('div.thread-empty', { text: tr('暂无会话') }));
    }
    body.appendChild(inner);
    group.appendChild(body);
    return group;
  }

  /** The block above everything else: pinned projects and pinned conversations. */
  function pinnedSection(all, groups, q) {
    const pinnedThreadSet = new Set(layoutState().pinnedThreads);
    const ids = pinnedProjectIds();
    const visibleProjects = q ? ids.filter((id) => projectHasVisibleThread(groups, id, q)) : ids;
    const threads = layoutState().pinnedThreads
      .map((id) => all.get(id))
      .filter((t) => t && (!q || matchesSearch(t, q)));
    if (!visibleProjects.length && !threads.length) return null;

    const section = h('div.pinned-section', { 'data-drop-zone': 'pinned' });
    section.appendChild(h('div.pinned-divider', null,
      h('span.pinned-title', null,
        h('span.pinned-glyph', { html: icon('pin') }),
        h('span', { text: tr('置顶') }))));
    for (const id of visibleProjects) {
      const p = (S.projects || []).find((x) => x.id === id);
      if (p) section.appendChild(projectGroup(p, groups, { pinned: true, pinnedThreads: pinnedThreadSet }));
    }
    if (threads.length) {
      const list = h('div.pinned-threads');
      for (const t of threads) list.appendChild(threadRow(null, t, { showProject: true, indent: 12 }));
      section.appendChild(list);
    }
    return section;
  }

  let sidebarRenderHeld = false;
  let sidebarRefreshFrame = null;

  // Paint whichever projects are ready before the next frame, without waiting
  // for the slowest one. An immediate paint (including batch completion) wins.
  function scheduleSidebarRefresh() {
    if (sidebarRefreshFrame === null) sidebarRefreshFrame = requestAnimationFrame(() => {
      sidebarRefreshFrame = null;
      renderSidebar();
    });
  }

  // On an ordinary click the list contents and order did not change. Keep
  // its DOM (and scroll/focus); do a full render whenever status could move
  // a row or change its badge, or the clicked row has already been replaced.
  function highlightSidebarRow(row, leaving, clearedDone) {
    if (!row || clearedDone || priorityViewActive || S.search || sidebarRenderHeld ||
        S.projectsStatus !== 'ready' || S.threadsStatus !== 'ready' ||
        document.body.classList.contains('sidebar-dragging') ||
        S.views.get(leaving)?.approvals?.size || S.views.get(S.activeThreadId)?.approvals?.size) return false;
    const tree = $('project-tree');
    if (!tree.contains(row)) return false;
    for (const active of tree.querySelectorAll('.thread-row.active, .project-row.active')) active.classList.remove('active');
    row.classList.add('active');
    if (S.activeProjectId) tree.querySelector(`.project-row[data-drag-id="${CSS.escape(S.activeProjectId)}"]`)?.classList.add('active');
    return true;
  }

  // A background turn can finish in the middle of a trackpad fling. Keep
  // the scroll layer and its sticky headers alive until the gesture settles.
  function bindSidebarRefresh() {
    const tree = $('project-tree');
    const transcript = $('transcript');
    let settle = 0, pending = false;
    const release = () => {
      clearTimeout(settle);
      settle = 0;
      tree.classList.remove('is-scrolling');
      transcript.classList.remove('is-scrolling');
      if (pending && !window.UI.frames.hidden) scheduleSidebarRefresh();
    };
    const moving = (event) => {
      // Rows crossing a stationary pointer would otherwise keep swapping
      // timestamps for menus and animating message controls during a fling.
      if (!event.currentTarget.classList.contains('is-scrolling')) {
        event.currentTarget.classList.add('is-scrolling');
      }
      clearTimeout(settle);
      settle = setTimeout(release, 120);
    };
    tree.addEventListener('scroll', moving, { passive: true });
    for (const el of [tree, transcript]) {
      el.addEventListener('wheel', moving, { passive: true });
      el.addEventListener('touchmove', moving, { passive: true });
    }
    // Transcript scroll events also come from auto-follow. Only user input
    // there may delay status updates, even during a very long reply.
    document.addEventListener('cocode:window-visibility', release);
    for (const type of ['click', 'keydown', 'input', 'contextmenu']) {
      document.addEventListener(type, release, true);
    }
    S.deferSidebarPaint = () => {
      pending = Boolean(settle || window.UI.frames.hidden);
      return pending;
    };
  }

  /** Rebuild the tree, keeping the user's place in it. */
  function renderSidebar() {
    if (sidebarRefreshFrame !== null) {
      cancelAnimationFrame(sidebarRefreshFrame);
      sidebarRefreshFrame = null;
    }
    if (S.deferSidebarPaint?.()) return;
    const treeEl = $('project-tree');
    const scrollTop = treeEl.scrollTop;
    renderSidebarInner();
    // innerHTML = '' clamps the scroll container to 0. Opening a thread from an
    // approval toast (or answering one) then jumped the list to the top; put
    // the user back where they were once the new rows have a height.
    // Never write the old position again on the next frame: by then the
    // compositor may already have accepted another wheel delta.
    if (scrollTop > 0 && treeEl.scrollTop !== scrollTop) treeEl.scrollTop = scrollTop;
  }

  function renderSidebarInner() {
    // Rebuilding the list mid-drag moves rows under the pointer (a running
    // conversation jumps to the top), so the drop line and the drop disagree.
    // Hold the render until the drag ends; sidebarDrag's onEnd releases it.
    if (document.body.classList.contains('sidebar-dragging')) {
      sidebarRenderHeld = true;
      return;
    }
    sidebarRenderHeld = false;
    const treeEl = $('project-tree');
    treeEl.innerHTML = '';
    if (S.projectsStatus !== 'ready' || S.threadsStatus !== 'ready') {
      const projectsPending = S.projectsStatus !== 'ready';
      const failed = projectsPending ? S.projectsStatus === 'error' : S.threadsStatus === 'error' || S.engine.status === 'error';
      const text = projectsPending
        ? failed ? tr('暂时无法读取项目') : tr('正在加载项目…')
        : failed ? tr('暂时无法读取会话记录') : tr('正在加载会话记录…');
      treeEl.appendChild(h('div.sidebar-empty', { role: 'status' },
        h('p', { text }),
        failed ? h('button.btn.small', { type: 'button', text: tr('重试'), onclick: retrySidebar }) : null));
    }
    const q = S.search.toLowerCase();
    const projects = orderedProjects();
    const all = allThreadsById();
    const groups = threadsByProject(all);
    const pinnedThreadSet = new Set(layoutState().pinnedThreads);
    const pinnedProjects = new Set(pinnedProjectIds());

    // Pinning is independent of the list mode: the pinned block always sits on
    // top, in the order the user dropped things, even in priority view.
    const pinned = pinnedSection(all, groups, q);
    if (pinned) treeEl.appendChild(pinned);

    if (priorityViewActive) {
      let allThreads = Array.from(all.values())
        .filter((t) => !pinnedThreadSet.has(t.id) && !pinnedProjects.has(projectIdForThread(t)));
      if (q) allThreads = allThreads.filter((t) => matchesSearch(t, q));

      const isActive = (t) => Boolean(
        S.runningThreads.has(t.id) ||
        awaitingApproval(t.id) ||
        S.doneThreads.has(t.id) ||
        (window.Notifications && typeof window.Notifications.hasUnread === 'function' && window.Notifications.hasUnread(t.id))
      );
      const activeList = [], idleList = [];
      for (const t of allThreads) (isActive(t) ? activeList : idleList).push(t);
      idleList.sort((a, b) => threadActivity(b) - threadActivity(a));

      if (activeList.length) {
        const actGroup = h('div.priority-section');
        actGroup.appendChild(h('div.priority-divider', null, h('span.badge-active', { text: tr('活跃中') })));
        const inner = h('div.priority-inner');
        for (const t of activeList) inner.appendChild(threadRow(null, t, { showProjectLine: true }));
        actGroup.appendChild(inner);
        treeEl.appendChild(actGroup);
      }

      const idleGroup = h('div.priority-section');
      if (activeList.length) {
        idleGroup.appendChild(h('div.priority-divider', null, h('span', { text: tr('其他对话') })));
      }
      const inner = h('div.priority-inner');
      const limit = S.expandedLists.has('priority_idle') || q ? idleList.length : 15;
      for (const t of idleList.slice(0, limit)) inner.appendChild(threadRow(null, t, { showProjectLine: true }));
      if (idleList.length > limit) {
        inner.appendChild(h('button.show-more', {
          type: 'button',
          text: tr("展开显示 ({0})", [idleList.length - limit]),
          onclick: () => { S.expandedLists.add('priority_idle'); renderSidebar(); }
        }));
      }
      const pendingHistory = (S.projects || []).some((p) => p && p.exists !== false
        && S.threadHasMore[p.id] && S.threadLimits[p.id] !== 'all');
      if (!q && pendingHistory) {
        const loading = S.threadHistoryLoading.size > 0;
        inner.appendChild(h('button.show-more', {
          type: 'button',
          disabled: loading,
          text: loading ? tr('正在加载全部历史…') : tr('加载全部历史对话'),
          onclick: () => loadAllThreadHistories()
        }));
      }
      if (!idleList.length && !activeList.length && S.threadsStatus === 'ready') {
        inner.appendChild(h('div.thread-empty', { text: tr('暂无会话') }));
      }
      idleGroup.appendChild(inner);
      treeEl.appendChild(idleGroup);
      if (Object.keys(S.threadLists).length) sidebarPrimed = true;
      return;
    }

    let uncatThreads = (groups.get(UNCATEGORIZED_KEY) || []).filter((t) => !pinnedThreadSet.has(t.id));
    if (q) uncatThreads = uncatThreads.filter((t) => matchesSearch(t, q));
    uncatThreads = sortThreads(uncatThreads, null);

    if (!S.projects.length && S.projectsStatus === 'ready') {
      treeEl.appendChild(h('div.sidebar-empty', null,
        h('p', { text: tr('先添加一个文件夹，智能体会在里面帮你读写文件') }),
        h('button.btn.small', { type: 'button', text: tr('添加文件夹'), onclick: addProject })));
    } else {
      for (const p of projects) {
        if (pinnedProjects.has(p.id)) continue;
        treeEl.appendChild(projectGroup(p, groups, { pinnedThreads: pinnedThreadSet }));
      }
    }

    // 始终在最下方展示“未分类”区域：不能折叠，没有文件夹图标，只有文字分割“未分类”
    if (uncatThreads.length) {
      const uncatSection = h('div.uncategorized-section', { 'data-drop-zone': 'uncategorized' });
      const divider = h('div.uncategorized-divider', null, h('span', { text: tr('未分类') }));
      uncatSection.appendChild(divider);

      const uncatInner = h('div.uncategorized-inner');
      const limit = S.expandedLists.has(UNCATEGORIZED_KEY) || q ? uncatThreads.length : 6;
      for (const t of uncatThreads.slice(0, limit)) {
        const row = threadRow(null, t);
        row.classList.add('uncategorized');
        uncatInner.appendChild(row);
      }
      if (uncatThreads.length > limit) {
        uncatInner.appendChild(h('button.show-more', {
          type: 'button',
          text: tr("展开显示 ({0})", [uncatThreads.length - limit]),
          onclick: () => { S.expandedLists.add(UNCATEGORIZED_KEY); renderSidebar(); }
        }));
      }
      uncatSection.appendChild(uncatInner);
      treeEl.appendChild(uncatSection);
    }

    if (Object.keys(S.threadLists).length) sidebarPrimed = true;
  }

  // -------------------------------------------------------------------------
  // Sidebar layout actions (pins and drag drops)
  // -------------------------------------------------------------------------

  function projectOrderIds() {
    const known = new Set((S.projects || []).map((p) => p.id));
    const out = layoutState().projectOrder.filter((id) => known.has(id));
    for (const p of S.projects || []) if (!out.includes(p.id)) out.push(p.id);
    return out;
  }

  /** A project the user just added belongs at the top, as it always did. */
  async function placeNewProject(id) {
    if (!id) return;
    const layout = layoutState();
    if (layout.projectOrder.includes(id)) return;
    S.layout = Layout.normalizeLayout({ ...layout, projectOrder: [id, ...layout.projectOrder] });
    if (api.sidebarLayout && typeof api.sidebarLayout.save === 'function') {
      try { await api.sidebarLayout.save({ projectOrder: S.layout.projectOrder }); } catch (_) {}
    }
  }

  function insertId(ids, id, beforeId, position) {
    if (!beforeId) return [...ids.filter((x) => x !== id), id];
    return Layout.reorderIds(ids, id, beforeId, position || 'after');
  }

  let layoutSaveSeq = 0;

  /**
   * Apply a layout change now and write it in the background. If the write
   * fails, put the previous arrangement back: what is on screen must match what
   * a restart will load.
   */
  async function persistLayout(patch) {
    const before = layoutState();
    const seq = ++layoutSaveSeq;
    S.layout = Layout.normalizeLayout({ ...before, ...patch });
    renderSidebar();
    try {
      const saved = await api.sidebarLayout.save(patch);
      if (seq === layoutSaveSeq) S.layout = saved;
    } catch (err) {
      if (seq === layoutSaveSeq) {
        S.layout = before;
        renderSidebar();
      }
      toast(tr("无法保存侧边栏顺序：{0}", [err.message]), { kind: 'error' });
    }
  }

  async function togglePinProject(id) {
    const p = (S.projects || []).find((x) => x.id === id);
    if (!p) return;
    const pinned = layoutState().pinnedProjects || [];
    const on = pinned.includes(id);
    if (!on) S.collapsed.delete(id);
    await persistLayout({ pinnedProjects: on ? pinned.filter((x) => x !== id) : [...pinned, id] });
  }

  async function togglePinThread(id) {
    const pinned = layoutState().pinnedThreads || [];
    const on = pinned.includes(id);
    await persistLayout({ pinnedThreads: on ? pinned.filter((x) => x !== id) : [...pinned, id] });
  }

  /** Called by the drag layer with the drop it worked out. */
  async function applySidebarDrop(op) {
    if (!op || !op.id) return;
    const layout = layoutState();
    const patch = {};

    if (op.action === 'pin-project' || op.action === 'reorder-pinned-project') {
      const ids = layout.pinnedProjects.filter((x) => x !== op.id);
      patch.pinnedProjects = insertId(ids, op.id, op.beforeId, op.position);
      if (op.action === 'pin-project') S.collapsed.delete(op.id);
    } else if (op.action === 'unpin-project') {
      patch.pinnedProjects = layout.pinnedProjects.filter((x) => x !== op.id);
    } else if (op.action === 'move-project') {
      // Projects only ever change their place in one flat list. A project
      // dragged out of the pinned block also leaves that block.
      patch.projectOrder = insertId(projectOrderIds(), op.id, op.beforeId, op.position);
      patch.pinnedProjects = layout.pinnedProjects.filter((x) => x !== op.id);
    } else if (op.action === 'pin-thread' || op.action === 'reorder-pinned-thread') {
      const ids = layout.pinnedThreads.filter((x) => x !== op.id);
      patch.pinnedThreads = insertId(ids, op.id, op.beforeId, op.position);
    } else if (op.action === 'unpin-thread') {
      patch.pinnedThreads = layout.pinnedThreads.filter((x) => x !== op.id);
    } else if (op.action === 'move-thread') {
      const moved = allThreadsById().get(op.id);
      const fromProjectId = moved ? projectIdForThread(moved) : null;
      const targetProject = op.projectId ? (S.projects || []).find((p) => p.id === op.projectId) : null;
      const key = op.projectId || UNCATEGORIZED_KEY;
      const placement = { ...layout.threadProjects };
      if (op.projectId) placement[op.id] = op.projectId;
      else placement[op.id] = Layout.UNCATEGORIZED;
      patch.threadProjects = placement;

      // Freeze the whole target group in its current visual order, then drop the
      // conversation in. Without the full list, every row would be "new" and the
      // manual order would stop mattering after one move. Use the visual order
      // (not the stored order) so unranked new rows keep their place at the top.
      const visual = sortThreads(threadsByProject(allThreadsById()).get(key) || [], op.projectId || null)
        .map((t) => t.id)
        .filter((id) => id !== op.id);
      const base = [...visual];
      for (const id of layout.threadOrder[key] || []) {
        if (id !== op.id && !base.includes(id)) base.push(id);
      }
      const nextOrder = op.beforeId
        ? insertId(base, op.id, op.beforeId, op.position)
        : (op.atTop ? [op.id, ...base] : [...base, op.id]);
      patch.threadOrder = { ...layout.threadOrder, [key]: nextOrder };
      patch.pinnedThreads = layout.pinnedThreads.filter((x) => x !== op.id);
      // Dropping into a folded project should show the result.
      if (op.projectId) S.collapsed.delete(op.projectId);
      // Only a cross-project move changes what a new conversation may reach.
      if (targetProject && fromProjectId !== op.projectId) {
        toast(tr('已移入「{0}」：之后在「{0}」新建的对话可以访问原文件夹；这个对话保持原权限', [targetProject.name]), { timeout: 4200 });
      } else if (priorityViewActive) {
        toast(tr('已记录新的顺序；优先级模式按活跃度和最近回复排列，切回项目模式即可看到'), { timeout: 3600 });
      }
    } else {
      return;
    }

    await persistLayout(patch);
    // A new conversation in the project this drop touched must see the folders
    // a moved conversation brought with it. Running conversations keep theirs.
    if (!S.activeThreadId && S.activeProjectId) {
      resetNewExtras();
      renderExtraDirs();
    }
  }

  const seenThreadRows = new Set();
  let sidebarPrimed = false;

  /*
   * Conversation order.
   *
   * `priority` is the Codex behaviour the user asked for: anything still working
   * sits at the very top (a run you are waiting on should never scroll away under
   * finished ones), then everything else by most recent reply. `recent` is plain
   * newest-first, for people who read the list as a log. Both are stable, so rows
   * do not swap places while a conversation is streaming.
   */
  function sortThreads(list, projectId) {
    const mode = S.settings.threadSort === 'recent' ? 'recent' : 'priority';
    // A manual order only lists conversations that were dropped somewhere.
    // Ones missing from it are new: they sit above the ordered ones, newest
    // first, so a fresh conversation is still where people look for it.
    const order = layoutState().threadOrder[projectId || UNCATEGORIZED_KEY] || [];
    const busy = mode === 'priority' ? (t) => (awaitingApproval(t.id) ? 3 : S.runningThreads.has(t.id) ? 2 : 0) : null;
    return Layout.applyManualOrder(list, order, threadActivity, busy);
  }

  /** The sidebar's sort control: two orders, one click. */
  function sortMenu(anchor) {
    togglePriorityView();
  }

  /**
   * A conversation is waiting on the user while it holds an unanswered approval
   * and is not the one on screen (there, the approval card itself is the signal).
   * Derived from the live requests, so answering one clears the dot.
   */
  function awaitingApproval(threadId) {
    if (threadId === S.activeThreadId) return false;
    const view = S.views.get(threadId);
    return Boolean(view && view.approvals && view.approvals.size > 0);
  }

  function threadRow(p, t, opts) {
    const o = opts || {};
    const fresh = sidebarPrimed && !seenThreadRows.has(t.id);
    seenThreadRows.add(t.id);
    // Found by its messages rather than its title: show where, under the title.
    const hit = S.search && S.contentHits.get(t.id);
    const title = threadTitle(t);
    const byContent = hit && !title.toLowerCase().includes(S.search.toLowerCase());
    const row = h('div.thread-row', {
      class: [t.id === S.activeThreadId && 'active', fresh && 'enter', byContent && 'has-snippet', o.showProjectLine && 'has-project', o.showProject && 'pinned-row'].filter(Boolean).join(' '),
      title,
      'data-drag-kind': 'thread',
      'data-drag-id': t.id
    });
    if (o.indent) row.style.paddingLeft = `${o.indent}px`;
    // DSH sidebar.session.row.leading: the plugin's own 16px marker.
    for (const lead of pluginLeadingNodes(t.id)) row.appendChild(lead);
    // A scheduled task's conversation carries a clock before its title.
    if (isAutomationThread(t)) {
      row.appendChild(h('span.thread-auto-mark', { title: tr('自动化任务'), html: icon('clock') }));
    }
    if (byContent) {
      row.appendChild(h('span.thread-main', null,
        h('span.thread-name', { text: title }),
        h('span.thread-snippet', { text: hit.snippet, title: hit.snippet })));
    } else if (o.showProjectLine) {
      const project = projectNameForThread(t);
      row.appendChild(h('span.thread-main', null,
        h('span.thread-name', { text: title }),
        project ? h('span.thread-project-line', { text: project, title: tr('项目：{0}', [project]) }) : null));
    } else {
      row.appendChild(h('span.thread-name', { text: title }));
    }
    // A pinned conversation has left its project block; this grey piece keeps
    // its origin visible without taking over the title.
    if (o.showProject) {
      const name = projectNameForThread(t);
      row.appendChild(h('span.thread-project-tag', { text: name, title: tr('原项目：{0}', [name]) }));
    }
    const right = h('span.thread-right');
    // Waiting on the user comes first: such a turn is still "running", so the
    // spinner used to hide the amber dot and it never showed.
    if (awaitingApproval(t.id)) right.appendChild(h('span.thread-dot.waiting', { title: tr('等待你的确认') }));
    else if (S.runningThreads.has(t.id)) right.appendChild(window.UI.spinnerEl());
    else if (S.doneThreads.has(t.id)) right.appendChild(h('span.thread-dot.done', { title: tr('已完成，尚未查看') }));
    else {
      const ts = threadActivity(t);
      right.appendChild(h('span.thread-time', { text: relativeTime(ts), 'data-ts': ts ? String(ts) : null, title: ts ? new Date(ts * 1000).toLocaleString() : null }));
    }
    right.appendChild(h('button.mini-btn.hover-only', { type: 'button', title: tr('更多'), html: icon('chevron'), onclick: (e) => { e.stopPropagation(); threadRowMenu(e.currentTarget, t); } }));
    row.appendChild(right);
    row.addEventListener('click', () => {
      // The priority view and the uncategorised section pass no project. Look up
      // the one that owns the thread; a thread with none just opens as it is.
      // (`p.id` on null used to throw here, so those rows could not be opened.)
      const owner = p || (findThreadMeta(t.id) || {}).projectId;
      const projectId = owner && typeof owner === 'object' ? owner.id : owner;
      const query = S.contentHits.has(t.id) ? S.search : '';
      Promise.resolve(openThread(t.id, projectId || undefined, row)).then(() => {
        // Opened from a message match: land on it, with ⌘F's find bar.
        if (!query || S.activeThreadId !== t.id) return;
        requestAnimationFrame(() => {
          $('find-input').value = query;
          findOpen();
        });
      });
    });
    return row;
  }

  function projectMenu(anchor, p) {
    const pinned = (layoutState().pinnedProjects || []).includes(p.id);
    popover(anchor, {
      align: 'end',
      items: [
        { label: tr('项目文件'), icon: 'folderOpen', onClick: () => window.Panel.openProjectFiles(p) },
        { label: pinned ? tr('取消置顶项目') : tr('置顶项目'), icon: 'pin', onClick: () => togglePinProject(p.id) },
        'separator',
        { label: REVEAL_LABEL, icon: 'folder', onClick: () => api.showInFolder(p.path) },
        { label: tr('更改项目文件夹'), icon: 'folderOpen', onClick: () => manageFolders(p) },
        { label: tr('重命名'), icon: 'pencil', onClick: async () => {
          const name = await dialog({ title: tr('重命名'), input: { value: p.name } });
          if (name) {
            await api.projects.rename(p.id, name);
            S.projects = await api.projects.list();
            renderSidebar();
            renderHeader();
          }
        } },
        'separator',
        { label: tr('从列表移除'), icon: 'x', danger: true, onClick: async () => {
          const ok = await dialog({ title: tr("从列表移除“{0}”？", [p.name]), body: tr('只会从侧边栏移除，不会删除磁盘上的文件和会话记录。'), confirmText: tr('移除'), danger: true });
          if (!ok) return;
          const oldThreads = S.threadLists[p.id] || [];
          if (oldThreads.length) {
            const uncat = S.threadLists[UNCATEGORIZED_KEY] || [];
            const byId = new Map();
            for (const t of [...uncat, ...oldThreads]) {
              if (t && t.id) byId.set(t.id, t);
            }
            S.threadLists[UNCATEGORIZED_KEY] = [...byId.values()];
          }
          delete S.threadLists[p.id];
          await api.projects.remove(p.id);
          S.projects = await api.projects.list();
          if (S.activeProjectId === p.id) S.activeProjectId = (S.projects[0] || {}).id || null;
          renderSidebar();
          showNewThread();
        } }
      ]
    });
  }

  /**
   * The system folder picker takes seconds to appear on macOS, so common places
   * are offered first and the picker is only one option.
   */
  async function addProjectMenu(anchor) {
    // A project is a folder the user has worked in. "New project" opens the folder
    // picker; below it come the projects worked in most recently, by name only.
    const lastActive = (p) => Math.max(0, ...(S.threadLists[p.id] || []).map(threadActivity));
    const recent = [...S.projects].filter((p) => p.exists !== false).sort((a, b) => lastActive(b) - lastActive(a)).slice(0, 5);
    const items = [
      { label: tr('新建项目'), sub: tr('在选定的文件夹里建立项目'), icon: 'plus', onClick: addProject }
    ];
    if (recent.length) {
      items.push('separator');
      items.push({ header: tr('最近的项目') });
      for (const p of recent) {
        items.push({ label: p.name, icon: 'folder', checked: p.id === S.activeProjectId, onClick: () => { selectProject(p.id); showNewThread(); } });
      }
    }
    // Leaving the project is a real choice, not an escape hatch: asking a
    // question does not need a workspace, and forcing one was the reason a new
    // conversation could not start without picking a directory first.
    items.push('separator');
    items.push({
      label: tr('不在项目中工作'),
      icon: 'x',
      onClick: workWithoutProject
    });
    popover(anchor, { items, width: 300 });
  }

  async function createProjectFolder() {
    const name = await dialog({ title: tr('新建工作文件夹'), body: tr('会在「文稿」里创建这个文件夹，智能体之后就在里面工作。'), confirmText: tr('创建'), input: { value: '', placeholder: tr('例如：课程作业') } });
    if (!name || !name.trim()) return;
    try {
      const p = await api.projects.create(name.trim());
      S.projects = await api.projects.list();
      await placeNewProject(p.id);
      selectProject(p.id);
      showNewThread();
      await refreshThreadList(p.id);
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  async function addProject() {
    try {
      const p = await api.projects.add();
      if (!p) return;
      S.projects = await api.projects.list();
      await placeNewProject(p.id);
      selectProject(p.id);
      showNewThread();
      await refreshThreadList(p.id);
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  function selectProject(id, { repaint = true } = {}) {
    if (S.activeProjectId === id) return;
    // With no thread open the composer belongs to the project, not to a
    // conversation, so the draft has to move with the project too.
    const loose = !S.activeThreadId;
    if (loose) saveDraft();
    S.activeProjectId = id;
    if (loose) {
      S.draftFast = { enabled: false };
      resetNewExtras();
    }
    api.updateSettings({ lastProjectId: id });
    if (repaint) {
      renderSidebar();
      renderHeader();
    }
    if (loose) restoreDraft();
  }

  async function archiveThread(threadId) {
    try {
      await api.rpc('thread/archive', { threadId });
      for (const pid of Object.keys(S.threadLists)) S.threadLists[pid] = S.threadLists[pid].filter((t) => t.id !== threadId);
      S.views.delete(threadId);
      if (S.activeThreadId === threadId) showNewThread();
      renderSidebar();
      toast(tr('会话已归档，可在 设置 › 已归档会话 中恢复'));
    } catch (err) {
      toast(tr("归档失败：{0}", [err.message]), { kind: 'error' });
    }
  }

  // -------------------------------------------------------------------------
  // Thread views
  // -------------------------------------------------------------------------

  function newView(thread) {
    return {
      id: thread.id,
      meta: thread,
      cwd: thread.cwd,
      turns: [],
      approvals: new Map(),
      tokenUsage: null,
      goal: null,
      retryNotice: null,
      hasMoreBefore: false,
      turnsCursor: null
    };
  }

  function rememberPeerMessage(view, entry) {
    if (!entry?.id) return null;
    view.peerInbox ||= new Map();
    if (view.peerInbox.has(entry.id)) return null;
    let active = null;
    if (entry.turnId === undefined) {
      // A message arriving during a running turn belongs where it arrived,
      // not in a bottom inbox that stays under everything the turn renders.
      active = [...(view.turns || [])].reverse().find((turn) =>
        turn.status === 'inProgress' && turn.id && !String(turn.id).startsWith('pending_')) || null;
      if (active) {
        entry.turnId = active.id;
        entry.at = (active.items || []).length;
      }
    }
    view.peerInbox.set(entry.id, entry);
    return active;
  }

  async function loadPeerInbox(view) {
    if (!api.agentMessages) return;
    const entries = await api.agentMessages.list(view.id).catch(() => []);
    const attached = new Set();
    for (const entry of entries) {
      const active = rememberPeerMessage(view, entry);
      if (active) attached.add(active.id);
    }
    if (view.id === S.activeThreadId && S.views.get(view.id) === view) {
      for (const turnId of attached) scheduleTurnRender(view.id, turnId);
      window.ThreadRender.renderPeerInbox(view);
    }
  }

  function normalizeTurn(t, historySaved = false) {
    for (const item of t.items || []) {
      if (item.type === 'commandExecution') window.ToolResult.limitCommandOutput(item);
    }
    return {
      id: t.id,
      _historySaved: historySaved === true,
      _model: knownModelId(t.model || t._model || null),
      status: t.status,
      items: t.items || [],
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      durationMs: t.durationMs,
      error: t.error,
      // Engines that store per-turn usage (the Claude channels) let the ring
      // recover the real context size after a restart without a new request.
      usage: t.usage || null
    };
  }

  const refreshIdleCacheTip = window.CacheTip?.watchIdle($('transcript-inner'), () => {
    const view = S.views.get(S.activeThreadId);
    if (document.hidden || window.UI.frames.hidden || !view?.loaded || !S.settings || isRunning() || view.turns.at(-1)?._placeholder) return null;
    return { view, model: S.settings.model, settings: S.settings };
  }) || (() => {});
  document.addEventListener('visibilitychange', refreshIdleCacheTip);
  document.addEventListener('cocode:window-visibility', refreshIdleCacheTip);
  window.addEventListener('focus', refreshIdleCacheTip);

  /** A failed or timed-out load stays retryable without restarting the app. */
  function reloadThread(threadId) {
    const view = S.views.get(threadId);
    if (!view) return;
    view.loaded = false;
    view.historyOnly = false;
    view.resumeError = null;
    view.turns = [];
    view.turnsCursor = null;
    view.pageBoundary = null;
    view.hasMoreBefore = false;
    openThread(threadId);
  }

  const renderHooks = {
    refreshIdleCacheTip,
    thinkingDisplayMode: () => S.settings.thinkingDisplayMode,
    turnCost: (turn) => turn._inherited ? null : turnCostStore()?.get(JSON.stringify([S.activeThreadId, turn.id])),
    rerenderTurn: (turnId) => {
      const v = S.views.get(S.activeThreadId);
      if (v) window.ThreadRender.rerenderTurn(v, turnId, renderHooks);
    },
    decide: (requestId, result) => decideServerRequest(requestId, result),
    // An async question has no server request to answer: the pick becomes a
    // normal user message, sent through the composer path so queues/steering
    // behave exactly like typing the answer there.
    answerQuestion: (text) => { putInComposer(text); return maybeSubmit(); },
    openDiff: (turn) => openDiffPanel(turn),
    openOutput: (path) => window.Panel.openOutputs(S.views.get(S.activeThreadId), path),
    loadMore: () => loadOlderTurns(),
    editMessage: (turn, item, text) => editAndResend(turn, item, text),
    branch: (turn, opts) => branchFrom(turn, opts),
    // Claude-native conversations cannot rewrite history (no revert in the engine).
    // Claude conversations on the opencode engine can rewrite history now; the
    // SDK backend still cannot, and says so with `canRevert` left unset.
    canEdit: () => canEditThread(S.activeThreadId),
    retryLoad: () => reloadThread(S.activeThreadId)
  };

  function threadMeta(threadId) {
    const v = S.views.get(threadId);
    return (v && v.meta) || ((findThreadMeta(threadId) || {}).thread) || null;
  }

  /** Claude and Gemini native threads only edit history when the engine says it supports revert. */
  function canEditThread(threadId) {
    const meta = threadMeta(threadId);
    if (!meta || (meta.engine !== 'claude' && meta.engine !== 'gemini')) return true;
    return Boolean(meta.canRevert);
  }

  /**
   * A failed or stopped send keeps its optimistic `pending_…` id. No engine
   * turn exists under that id, so history operations must not send it to the
   * engine as if it were a real turn.
   */
  function isLocalTurn(turn) {
    return Boolean(turn && /^pending_/.test(String(turn.id || '')));
  }

  /** First Claude conversation: the engine downloads once; show it above the composer. */
  function showClaudeProgress(p) {
    const banner = $('composer-banner');
    if (p.done) {
      banner.hidden = true;
      banner.textContent = '';
      return;
    }
    const pct = p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0;
    banner.hidden = false;
    banner.textContent = p.total ? tr("正在准备 Claude 原生引擎（首次使用需要下载，约 45MB）… {0}%", [pct]) : tr('正在准备 Claude 原生引擎…');
  }

  function putInComposer(text, images = []) {
    const textarea = $('prompt');
    textarea.value = text || '';
    S.attachments = images;
    renderAttachments();
    autoresize();
    textarea.dispatchEvent(new Event('input'));
    textarea.focus();
  }

  /** Rewrite a sent message: drop it and everything after it, then send the new text. */
  async function editAndResend(turn, item, text) {
    const threadId = S.activeThreadId;
    const view = S.views.get(threadId);
    if (!view) return;
    if (S.runningThreads.has(threadId) || S.submitting) {
      toast(tr('请先停止当前任务，再编辑消息'), { kind: 'error' });
      window.ThreadRender.rerenderTurn(view, turn.id, renderHooks);
      return;
    }
    const rawText = window.ThreadRender.userText(item);
    const parsed = window.ThreadRender.parseUserMessage ? window.ThreadRender.parseUserMessage(rawText) : { files: [] };
    const images = (item.content || []).filter((c) => c.type === 'localImage').map((c) => c.path);
    const allAttachments = [...images, ...(parsed.files || [])];
    // A failed or stopped send only ever had a local `pending_…` id: the engine
    // never had that turn, so thread/revert on it fails ("thread not found").
    // Drop it locally; if later turns did reach the engine, revert from the
    // first of those so resending replaces them too.
    const turnIdx = view.turns.indexOf(turn);
    const anchor = !isLocalTurn(turn)
      ? turn
      : turnIdx >= 0
        ? view.turns.slice(turnIdx + 1).find((t) => !t._placeholder && !t._inherited && !isLocalTurn(t))
        : null;
    try {
      if (anchor) {
        if (!(threadMeta(threadId) && threadMeta(threadId).engine === 'gemini')) await engineReady();
        if (!view.resumed) await loadThread(threadId);
        await resumeAndReplay(threadId, () => api.rpc('thread/revert', { threadId, beforeTurnId: anchor.id }));
        // Revert tears down the thread's runtime state. Re-register it before the
        // resend, otherwise turn/start races the teardown and returns
        // "thread not found". A failed resume must not report a finished server
        // revert as failed; turn/start also recovers a missing thread itself.
        await resumeThreadSession(threadId).catch(() => {});
      }
    } catch (err) {
      toast(tr("无法编辑：{0}", [err.message]), { kind: 'error' });
      window.ThreadRender.rerenderTurn(view, turn.id, renderHooks);
      return;
    }
    const idx = view.turns.indexOf(turn);
    if (idx >= 0) view.turns = view.turns.slice(0, idx);
    view.tokenUsage = null;
    forgetUsage(threadId);
    // Untitled conversations are listed by their first message; keep that in step.
    if (idx === 0 && !(view.meta && view.meta.name)) {
      const listed = findThreadMeta(threadId);
      if (listed) listed.thread.preview = text;
      if (view.meta) view.meta.preview = text;
      api.rpc('thread/name/set', { threadId, name: text.replace(/\s+/g, ' ').slice(0, 60) })
        .then(() => applyThreadName(threadId, text.replace(/\s+/g, ' ').slice(0, 60)))
        .catch(() => {});
      renderSidebar();
      renderHeader();
    }
    window.ThreadRender.renderAll(view, renderHooks);
    renderDiffToggle();
    renderContextRing();
    putInComposer(text, allAttachments);
    // The message carried quoted passages; editing it edits the whole message,
    // so they come back into the composer instead of being silently dropped.
    S.quotes = (parsed.quotes || []).map((quote) => ({ id: newQuoteId(), ...(typeof quote === 'string' ? { text: quote } : quote) }));
    if (typeof renderQuotes === 'function') renderQuotes();
    await maybeSubmit();
  }

  /**
   * Fork the conversation into a new one in the same project. From a user message the
   * fork ends before that message (which is put in the composer); from a reply it
   * includes that turn.
   */
  async function branchFrom(turn, { beforeTurn, text }) {
    const threadId = S.activeThreadId;
    const view = S.views.get(threadId);
    if (!view) return;
    const idx = view.turns.indexOf(turn);
    const lastTurn = beforeTurn
      ? view.turns.slice(0, Math.max(idx, 0)).filter((t) => !t._placeholder && !isLocalTurn(t)).pop()
      : (isLocalTurn(turn) ? null : turn);
    const meta = view.meta || {};
    const project = projectForCwd(view.cwd || meta.cwd) || activeProject();
    if (!lastTurn) {
      // Branching before the first message is simply a new conversation.
      if (project) selectProject(project.id);
      showNewThread();
      putInComposer(text || '');
      return;
    }
    if (lastTurn.status === 'inProgress') {
      toast(tr('这一轮还在运行，完成后才能分支'), { kind: 'error' });
      return;
    }
    const permKey = permissionModeFor(threadId);
    const perm = PERMISSIONS[permKey] || PERMISSIONS.default;
    const model = meta.model || S.settings.model || null;
    try {
      if (!(meta && meta.engine === 'gemini')) await engineReady();
      const res = await resumeAndReplay(threadId, () => api.rpc('thread/fork', {
        threadId,
        lastTurnId: lastTurn.id,
        model,
        approvalPolicy: approvalPolicyFor(perm),
        ...(perm.sandbox ? { sandbox: perm.sandbox } : {}),
        config: threadConfig(model),
        excludeTurns: true
      }));
      const t = res.thread;
      // A branch keeps the conversation's own compaction threshold and permission.
      if (threadPercent(threadId)) setThreadPercent(t.id, threadPercent(threadId));
      rememberThreadPermission(t.id, permKey);
      if (typeof rememberThreadScreenMode === 'function') rememberThreadScreenMode(t.id, typeof screenModeFor === 'function' ? screenModeFor(threadId) : 'off');
      const firstUser = view.turns.flatMap((x) => x.items || []).find((i) => i.type === 'userMessage');
      let base = '';
      if (firstUser) {
        const rawFirst = window.ThreadRender.userText(firstUser);
        const parsedFirst = window.ThreadRender.parseUserMessage ? window.ThreadRender.parseUserMessage(rawFirst) : null;
        const baseText = parsedFirst ? (parsedFirst.text || (parsedFirst.files[0] ? basename(parsedFirst.files[0]) : '')) : rawFirst;
        base = (baseText || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      }
      const name = tr("{0} · 分支", [base || threadTitle(meta).replace(/ · 分支$/, '')]);
      await api.rpc('thread/name/set', { threadId: t.id, name }).catch(() => {});
      t.name = name;
      if (project) S.threadLists[project.id] = [t, ...(S.threadLists[project.id] || []).filter((x) => x.id !== t.id)];
      await openThread(t.id);
      if (beforeTurn) putInComposer(text || '');
      toast(tr('已分出新会话，原会话保持不变'));
    } catch (err) {
      toast(tr("无法分支：{0}", [err.message]), { kind: 'error' });
    }
  }

  /** Tell the parts of the page that follow the open conversation (the screen preview) which one it is. */
  function announceActiveThread() {
    window.Features.cancelVoiceInput?.();
    document.dispatchEvent(new CustomEvent('cocode:active-thread', { detail: { id: S.activeThreadId } }));
  }

  function showNewThread() {
    closeCompactSidebar();
    window.Automations.close();
    saveDraft();
    if (S.activeThreadId) scheduleUnload(S.activeThreadId);
    S.activeThreadId = null;
    hideSlashMenu();
    // A fresh conversation follows 设置 › 对话权限, not the one just left.
    S.draftPermissionMode = null;
    S.draftScreenMode = null;
    S.draftScreenRiskShown = false;
    S.draftFast = { enabled: false };
    announceActiveThread();
    resetNewExtras();
    try {
      sessionStorage.removeItem('cocode:last-thread');
    } catch (_) {}
    window.Panel.follow(null, { freshDraft: true });
    $('transcript-inner').innerHTML = '';
    $('welcome').hidden = false;
    $('welcome').classList.remove('enter');
    void $('welcome').offsetWidth;
    $('welcome').classList.add('enter');
    renderWelcome();
    renderHeader();
    renderSidebar();
    updateComposerState();
    renderContextRing();
    renderQueue();
    restoreDraft();
    suggMotion?.reset();
    $('prompt').focus();
  }

  function renderWelcome() {
    const p = activeProject();
    $('welcome-project-name').textContent = p ? tr("工作文件夹：{0}", [p.name]) : tr('选择工作文件夹');
    const box = $('suggestions');
    box.innerHTML = '';
    const profile = S.settings.profile || {};
    const personal = profile.occupation || (profile.interests || []).length
      ? window.Personas.recommend(profile, 4).map((a) => ({ title: a.title, prompt: a.prompt }))
      : null;
    for (const s of personal || S.skillSuggestions || SUGGESTIONS) {
      box.appendChild(h('button.suggestion', { type: 'button', onclick: () => { $('prompt').value = s.prompt; autoresize(); updateComposerState(); $('prompt').focus(); } },
        h('span.suggestion-title', { text: s.title }),
        h('span.suggestion-sub', { text: s.prompt })));
    }
    suggMotion?.refresh();
  }

  // -------------------------------------------------------------------------
  // Welcome suggestions: fade away while typing, or dock on an upward drag.
  //
  // Typing: the cards fade in place while the title block glides (transform
  // only) to where it will sit once they are gone; when the glide ends the
  // layout is committed in one frame. Layout and transform never animate
  // against each other, and an interruption continues from wherever the
  // title block currently is.
  //
  // Dragging: the card grid sits in a fixed-height box (suggestions-deck); the
  // drag shrinks that box, not the grid, so the grid keeps its natural height
  // and can be measured even when the box is closed. The title block simply
  // follows the centred layout.
  // -------------------------------------------------------------------------
  function bindSuggestionMotion() {
    const welcome = $('welcome');
    const deck = $('suggestions-deck');
    const grid = $('suggestions');
    const peekBar = $('suggestions-peek');
    const head = $('welcome-head');
    const prompt = $('prompt');
    if (!welcome || !deck || !grid || !peekBar || !head || !prompt) return;

    const cssMs = (name) => parseFloat(getComputedStyle(welcome).getPropertyValue(name)) || 0;
    const PEEK_H = cssMs('--sugg-peek-h') || 72;
    const MOTION_CLASSES = [
      'is-suggestions-gone', 'is-suggestions-peek', 'is-suggestions-restoring', 'is-suggestions-dragging',
      'is-suggestions-leaving', 'is-suggestions-entering', 'is-suggestions-spread', 'is-suggestions-pinning'
    ];
    // expanded | peek | leaving | gone | entering
    let state = 'expanded';
    let expandedH = 0;
    let drag = null;
    let suppressClick = false;
    let restoreTimer = 0;
    let restoreClassTimer = 0;
    let motionTimer = 0;
    let wheelH = null;
    let wheelFromPeek = false;
    let wheelTimer = 0;

    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const canDrag = () => state === 'expanded' || state === 'peek';

    function measure() {
      const mt = parseFloat(getComputedStyle(grid).marginTop) || 0;
      expandedH = Math.ceil(grid.getBoundingClientRect().height + mt);
      return expandedH;
    }

    // Apply a layout change while keeping the title block exactly where it is
    // on screen (FLIP). The current position is read first, so an in-flight
    // transition is captured before it is cancelled.
    function relayout(change) {
      const before = head.getBoundingClientRect().top;
      welcome.classList.add('is-suggestions-pinning');
      change();
      head.style.transform = 'none';
      const offset = before - head.getBoundingClientRect().top;
      head.style.transform = Math.abs(offset) < 0.5 ? '' : `translate3d(0, ${offset.toFixed(2)}px, 0)`;
      void welcome.offsetHeight;
      welcome.classList.remove('is-suggestions-pinning');
    }

    // Where the title block lands once a deck of height h is removed: the
    // column is centred, and the committed state adds --sugg-lift of bottom
    // padding so the lone title sits slightly above the geometric centre.
    function goneOffset(h) {
      const pad = parseFloat(getComputedStyle(welcome).paddingBottom) || 0;
      const lift = Math.max(0, cssMs('--sugg-lift') - pad);
      return Math.max(0, (h - lift) / 2);
    }

    function dismiss() {
      if (welcome.hidden || state === 'leaving' || state === 'gone') return;
      clearTimeout(motionTimer);
      clearTimeout(restoreClassTimer);
      // Freeze the deck at its current (possibly mid-drag) height; the cards
      // fade in place and the layout is committed only when the glide ends.
      const h = deck.offsetHeight;
      relayout(() => {
        welcome.classList.remove('enter', 'is-suggestions-peek', 'is-suggestions-restoring',
          'is-suggestions-dragging', 'is-suggestions-entering');
        welcome.classList.add('is-suggestions-leaving', 'is-suggestions-spread');
        deck.style.height = h + 'px';
      });
      state = 'leaving';
      head.style.transform = `translate3d(0, ${goneOffset(h).toFixed(2)}px, 0)`;
      motionTimer = setTimeout(commitGone, cssMs('--sugg-move-delay') + cssMs('--sugg-move') + 40);
    }

    function commitGone() {
      if (state !== 'leaving') return;
      relayout(() => {
        welcome.classList.add('is-suggestions-gone');
        welcome.classList.remove('is-suggestions-leaving');
        deck.style.height = '0px';
      });
      state = 'gone';
      // Glide away any residue the estimate missed (e.g. an overflowing column).
      if (head.style.transform) head.style.transform = 'translate3d(0, 0, 0)';
    }

    function restore() {
      if (state === 'expanded' || state === 'entering') return;
      if (state === 'peek') return expand();
      clearTimeout(motionTimer);
      measure();
      relayout(() => {
        welcome.classList.remove('is-suggestions-gone');
        welcome.classList.add('is-suggestions-leaving');
        deck.style.height = expandedH + 'px';
      });
      state = 'entering';
      welcome.classList.remove('is-suggestions-leaving', 'is-suggestions-spread');
      welcome.classList.add('is-suggestions-entering');
      head.style.transform = 'translate3d(0, 0, 0)';
      const cardsDone = cssMs('--sugg-in-delay') + 4 * cssMs('--sugg-in-stagger') + cssMs('--sugg-in') * 1.4;
      motionTimer = setTimeout(() => {
        if (state !== 'entering') return;
        welcome.classList.remove('is-suggestions-entering');
        head.style.transform = '';
        state = 'expanded';
      }, Math.max(60 + cssMs('--sugg-move-back'), cardsDone) + 40);
    }

    // Height-driven return from a drag or the docked bar.
    function expand() {
      measure();
      welcome.classList.remove('is-suggestions-peek');
      state = 'expanded';
      deck.style.height = expandedH + 'px';
      welcome.classList.add('is-suggestions-restoring');
      clearTimeout(restoreClassTimer);
      restoreClassTimer = setTimeout(() => welcome.classList.remove('is-suggestions-restoring'), 900);
    }

    function peek() {
      if (welcome.hidden) return;
      measure();
      welcome.classList.remove('enter');
      welcome.classList.add('is-suggestions-peek');
      state = 'peek';
      deck.style.height = PEEK_H + 'px';
    }

    function refresh() {
      if (welcome.hidden) return;
      // A layout refresh must not fight an in-flight drag or animation.
      if (welcome.classList.contains('is-suggestions-dragging')) return;
      if (welcome.classList.contains('is-suggestions-restoring')) return;
      measure();
      if (state === 'expanded') deck.style.height = expandedH + 'px';
      else if (state === 'peek') deck.style.height = PEEK_H + 'px';
    }

    function syncToPrompt() {
      if (prompt.value.trim()) dismiss();
      else restore();
    }

    function onInput() {
      if (welcome.hidden) return;
      clearTimeout(restoreTimer);
      if (prompt.value.trim()) dismiss();
      else restoreTimer = setTimeout(() => { if (!prompt.value.trim()) restore(); }, 120);
    }

    function decide(h, velocity, fromPeek) {
      if (h <= PEEK_H * 0.55 || (velocity < -0.4 && h < expandedH * 0.95)) return dismiss();
      if (fromPeek) return h > PEEK_H + 10 ? expand() : peek();
      // A short, absolute push is enough: 28px of travel docks the deck,
      // independent of how tall the suggestion grid happens to be.
      if (h < expandedH - 28) return peek();
      return expand();
    }

    welcome.addEventListener('pointerdown', (e) => {
      if (!canDrag() || welcome.hidden) return;
      if (e.button !== undefined && e.button !== 0) return;
      drag = {
        y0: e.clientY,
        h0: deck.offsetHeight,
        moved: false,
        lastY: e.clientY,
        lastT: performance.now(),
        v: 0,
        fromPeek: state === 'peek',
        pointerId: e.pointerId,
        onPeekBar: !!e.target.closest('.suggestions-peek')
      };
    });

    window.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dy = e.clientY - drag.y0;
      if (!drag.moved && Math.abs(dy) < 3) return;
      if (!drag.moved) {
        drag.moved = true;
        welcome.classList.add('is-suggestions-dragging');
        try { welcome.setPointerCapture(drag.pointerId); } catch (_) {}
      }
      if (e.cancelable) e.preventDefault();

      deck.style.height = clamp(drag.h0 + dy, 0, expandedH) + 'px';

      const now = performance.now();
      const dv = (e.clientY - drag.lastY) / Math.max(1, now - drag.lastT);
      drag.v = drag.v * 0.72 + dv * 0.28;
      drag.lastY = e.clientY;
      drag.lastT = now;
    });

    function endDrag() {
      if (!drag) return;
      const info = drag;
      drag = null;
      if (!info.moved) {
        if (info.onPeekBar && state === 'peek') expand();
        return;
      }
      // A drag must not also click the card underneath it.
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      welcome.classList.remove('is-suggestions-dragging');
      decide(deck.offsetHeight, info.v, info.fromPeek);
    }
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    welcome.addEventListener('wheel', (e) => {
      if (!canDrag() || welcome.hidden || e.ctrlKey) return;
      e.preventDefault();
      if (wheelH === null) {
        wheelH = deck.offsetHeight;
        wheelFromPeek = state === 'peek';
        welcome.classList.add('is-suggestions-dragging');
      }
      // Trackpad swipe up (content moves up) is deltaY > 0; that closes the deck.
      wheelH = clamp(wheelH - e.deltaY * 1.6, 0, expandedH);
      deck.style.height = wheelH + 'px';

      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        const h = deck.offsetHeight;
        const fromPeek = wheelFromPeek;
        wheelH = null;
        wheelFromPeek = false;
        welcome.classList.remove('is-suggestions-dragging');
        decide(h, 0, fromPeek);
      }, 90);
    }, { passive: false });

    peekBar.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state === 'peek') expand();
    });
    peekBar.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && state === 'peek') {
        e.preventDefault();
        expand();
      }
    });

    // Capture phase: swallow the click that ends a drag before the card's own
    // onclick can put its prompt into the composer.
    grid.addEventListener('click', (e) => {
      if (suppressClick) {
        e.preventDefault();
        e.stopPropagation();
        suppressClick = false;
        return;
      }
      if (!e.target.closest('.suggestion')) return;
      // The card's onclick fills the composer first; read the value next tick.
      setTimeout(onInput, 0);
    }, true);

    prompt.addEventListener('input', onInput);

    const ro = new ResizeObserver(() => refresh());
    ro.observe(grid);
    window.addEventListener('resize', refresh);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(refresh);

    measure();
    deck.style.height = expandedH + 'px';
    if (prompt.value.trim()) dismiss();

    suggMotion = {
      refresh,
      reset() {
        clearTimeout(motionTimer);
        clearTimeout(restoreClassTimer);
        welcome.classList.remove(...MOTION_CLASSES);
        welcome.classList.add('is-suggestions-pinning');
        head.style.transform = '';
        state = 'expanded';
        measure();
        deck.style.height = expandedH + 'px';
        void welcome.offsetHeight;
        welcome.classList.remove('is-suggestions-pinning');
        if (prompt.value.trim()) dismiss();
      },
      syncToPrompt
    };
  }

  // ---- image viewer — see features/image-viewer.js

  // ---- Idle conversations ----------------------------------------------------
  //
  // codex keeps every conversation it has loaded until the app quits: its
  // history, and (with screen control on) a tool-server relay plus the driver
  // behind it, ~60MB each. Measured: six conversations opened cost 377MB of child
  // processes; unsubscribing five of them let codex unload them and the cost fell
  // to 46MB. So a conversation the reader has left for UNLOAD_AFTER_MS, and that
  // is doing nothing, is unsubscribed; codex drops it after thread_unload_delay_secs
  // (codex-config.cjs). Opening it again, or sending to it, resumes it through the
  // same path an engine restart uses (loaded/resumed = false).
  const UNLOAD_AFTER_MS = 2 * 60 * 1000;
  const unloadTimers = new Map();

  function cancelUnload(threadId) {
    clearTimeout(unloadTimers.get(threadId));
    unloadTimers.delete(threadId);
  }

  function scheduleUnload(threadId) {
    cancelUnload(threadId);
    unloadTimers.set(threadId, setTimeout(() => unloadIdleThread(threadId), UNLOAD_AFTER_MS));
  }

  function smallHistoryPage(turns) {
    if (turns.length > 30) return false;
    let remaining = 512 * 1024;
    for (const turn of turns) for (const item of turn.items || []) {
      remaining -= (item.text?.length || 0) + (item.aggregatedOutput?.length || 0);
      // A single saved screenshot or pasted file can outweigh a full page of
      // messages. Count the existing strings without copying or decoding them.
      for (const parts of [item.content, item.result?.content, item.summary]) {
        if (typeof parts === 'string') remaining -= parts.length;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
          remaining -= typeof part === 'string' ? part.length
            : (part?.text?.length || 0) + (part?.data?.length || 0) + (part?.url?.length || 0);
          if (remaining <= 0) return false;
        }
      }
      if (remaining <= 0) return false;
    }
    return true;
  }

  function unloadIdleThread(threadId, cold = false) {
    unloadTimers.delete(threadId);
    const view = S.views.get(threadId);
    if (!view || threadId === S.activeThreadId) return;
    const native = view.meta?.engine === 'claude' || view.meta?.engine === 'gemini';
    if (!view.resumed && !view.historyLoad) return;
    // Not idle: look again later instead of cutting something off.
    const busy = S.runningThreads.has(threadId) || S.approvalThreads.has(threadId)
      || view.approvals.size > 0 || (S.queues.get(threadId) || []).length > 0
      || view.historyLoad || view.olderPage || view.goal?.status === 'active'
      || view.turns.some((t) => t.status === 'inProgress' || t._placeholder || t._pendingUser?.length);
    if (busy) {
      scheduleUnload(threadId);
      return;
    }
    if (native) {
      // A native child and its renderer cache have separate lifetimes. Never
      // evict a local-only answer, a failed write, or a prompt being edited.
      if (!view.loaded || view.historyOnly || !view.turns.length || view.answered?.size ||
          view.turns.some((t) => !t._historySaved || t.diff || t.plan || t.items?.some((i) => i._editing))) return;
      if (!cold && smallHistoryPage(view.turns)) {
        unloadTimers.set(threadId, setTimeout(() => unloadIdleThread(threadId, true), 8 * 60 * 1000));
        return;
      }
    }
    view.resumed = false;
    view.loaded = false;
    view.historyLoad = view.olderPage = null;
    // The transcript is rebuilt from the engine the next time it is opened, so
    // there is no reason to hold every item of a thread nobody is looking at.
    view.turns = [];
    view.turnsCursor = null;
    view.pageBoundary = null;
    view.hasMoreBefore = false;
    if (!native) api.rpc('thread/unsubscribe', { threadId }).catch(() => {});
  }

  async function openThread(threadId, projectId, clickedRow) {
    closeCompactSidebar();
    // Change project/draft ownership first, then paint the final selection once.
    if (projectId !== undefined) selectProject(projectId, { repaint: false });
    window.Automations.close();
    saveDraft();
    const leaving = S.activeThreadId;
    hideSlashMenu();
    S.activeThreadId = threadId;
    restoreDraft();
    window.Panel.follow(S.views.get(threadId) || null, { threadId });
    announceActiveThread();
    // Keep these after restoreDraft(): the draft must follow the key change with
    // nothing in between (test/drafts.test.cjs pins that adjacency).
    cancelUnload(threadId);
    if (leaving && leaving !== threadId) scheduleUnload(leaving);
    // Immediately sync model and effort to this thread before any async work to prevent race-condition drift
    const listed = findThreadMeta(threadId);
    syncModelToThread((listed && listed.thread && listed.thread.model) || null, threadId);
    pinThreadPermission(threadId);
    // Looking at a conversation means its dot and its bell entries are spent.
    const clearedDone = S.doneThreads.delete(threadId);
    if (window.Notifications) {
      window.Notifications.markThreadRead(threadId);
      if (typeof window.Notifications.renderBadge === 'function') window.Notifications.renderBadge();
    }
    try {
      sessionStorage.setItem('cocode:last-thread', threadId);
    } catch (_) {}
    $('welcome').hidden = true;
    if (!highlightSidebarRow(clickedRow, leaving, clearedDone)) renderSidebar();
    renderHeader();
    if (leaving !== threadId && !window.UI.motionReduced()) {
      const row = $('project-tree').querySelector(`.thread-row.active[data-drag-id="${CSS.escape(threadId)}"]`);
      row?.animate([{ backgroundColor: 'transparent' }, { backgroundColor: 'var(--bg-active)' }],
        { duration: 180, easing: 'ease-out' });
      // The sidebar can be closed. Animate the small title, not the entire history.
      $('topbar-title').animate([{ opacity: 0.45, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
        { duration: 180, easing: 'ease-out' });
    }
    updateComposerState();
    renderQueue();

    let view = S.views.get(threadId);
    let opening;
    if (!view || !view.loaded) {
      if (view?.turns.length) window.ThreadRender.renderAll(view, renderHooks);
      else $('transcript-inner').innerHTML = tr('<div class="loading">加载中…</div>');
      try {
        const pending = loadThread(threadId);
        opening = S.views.get(threadId)?.historyLoad;
        view = await pending;
      } catch (err) {
        if (err.name === 'AbortError') return;
        if (S.activeThreadId === threadId) {
          const cached = S.views.get(threadId);
          if (cached?.turns.length) {
            window.ThreadRender.renderAll(cached, renderHooks);
            toast(tr("无法加载会话：{0}", [err.message]), { kind: 'error' });
            return;
          }
          $('transcript-inner').innerHTML = '';
          // codex only writes a conversation to disk with its first turn. If
          // the engine restarted before that (the Windows restart loop fixed in
          // 1.7.3 did it every few seconds), the thread is listed but has no
          // record behind it. Say that in words, and offer the obvious way out.
          if (/no rollout found/i.test(err.message)) {
            const box = h('div.turn-error', null,
              h('div', { text: tr('这个会话还没有保存下任何内容（引擎在它开始之前重启了），无法打开。') }),
              h('div.row', { style: 'margin-top:10px;gap:8px' },
                h('button.btn.small', { type: 'button', text: tr('删除这个会话'), onclick: () => deleteThread(threadId) }),
                h('button.btn.small', { type: 'button', text: tr('新建会话'), onclick: () => showNewThread() })));
            $('transcript-inner').appendChild(box);
          } else {
            $('transcript-inner').appendChild(h('div.turn-error', null,
              h('div', { text: tr("无法加载会话：{0}", [err.message]) }),
              h('div.row', { style: 'margin-top:10px;gap:8px' },
                h('button.btn.small', { type: 'button', text: tr('重试'), onclick: () => reloadThread(threadId) }))));
          }
        }
        return;
      }
    }
    if (S.activeThreadId !== threadId) return;
    // Move the picker to this thread's model before rendering, so the header and
    // the next message both agree with the conversation the user is looking at.
    syncModelToThread((view.meta && view.meta.model) || null);
    const preview = opening?.preview;
    if (!preview || preview !== view.turns || view.historyOnly) {
      window.ThreadRender.renderAll(view, renderHooks, { prepend: Boolean(preview) });
    }
    if (preview) {
      // Keep the reader's scroll position and selection when outputs arrive.
      for (const turn of view.turns) if (turn.outputs?.length) scheduleTurnRender(threadId, turn.id);
    }
    loadPeerInbox(view);
    refreshPendingSwitch();
    restoreTurnErrors();
    window.Panel.follow(view);
    renderHeader();
    renderContextRing();
    updateComposerState();
  }

  /**
   * Re-register a thread with the engine without loading its turns. `thread/revert`
   * and an engine restart both drop that runtime state; callers that already hold
   * the turns (edit-and-resend) use this instead of a full loadThread.
   */
  async function resumeThreadSession(threadId) {
    const listed = findThreadMeta(threadId);
    // A thread keeps the model it was started with. Resuming without `model`
    // would silently run this thread on whatever the picker currently shows —
    // e.g. continuing a DeepSeek conversation on Claude and paying for tokens on
    // a model the user never chose for it.
    const pinned = threadPref(threadId);
    const cached = S.views.get(threadId);
    const threadModel = (pinned && pinned.model) || (cached && cached.meta && cached.meta.model) || (listed && listed.thread.model) || null;
    return api.rpc('thread/resume', {
      threadId,
      excludeTurns: true,
      model: threadModel || null,
      config: threadConfig(threadModel, threadId)
    });
  }

  /**
   * JSON-RPC -32600 with an explicit missing-thread message is a preflight
   * refusal: the engine did not apply the request. Only that shape is safe to
   * replay, and any id it names must be this thread.
   */
  function isMissingThreadError(err, threadId) {
    if (!err || err.code !== -32600) return false;
    const message = String(err.message || '');
    const hit = /(?:^|:\s)(?:thread not found|thread (?:is )?not loaded|no active thread)(?::\s*([^\s]+))?$/i.exec(message);
    if (!hit) return false;
    return !hit[1] || hit[1] === threadId;
  }

  /** Resume a thread whose runtime state vanished, then replay one rejected request. */
  async function resumeAndReplay(threadId, run) {
    try {
      return await run();
    } catch (err) {
      if (!isMissingThreadError(err, threadId)) throw err;
      await resumeThreadSession(threadId);
      return run();
    }
  }

  /**
   * Per-turn note so a switch mid-conversation applies from the very next turn.
   * `name` is only accepted by app-server for kind:'untrusted'; application
   * context must be just { kind, value } (verified against codex 0.177.4).
   */
  function screenTurnContext(threadId, modeOverride = null) {
    if (!window.ScreenRules || typeof screenAccessAllowed !== 'function' || typeof screenModeFor !== 'function') return null;
    const mode = modeOverride || (screenAccessAllowed(threadId) ? screenModeFor(threadId) : 'off');
    const value = mode === 'takeover'
      ? window.ScreenRules.turnTakeover(api.platform)
      : mode === 'window' ? window.ScreenRules.turnWindow(api.platform) : window.ScreenRules.turnDenied();
    return { [window.ScreenRules.turnSource]: { kind: 'application', value } };
  }

  async function startComposerTurn(params, stopped) {
    // Pin the scope gate to this conversation before the turn starts. A relay
    // serves several conversations, so the grant that matters is the one of the
    // thread that is about to run.
    // The resident service may have been stopped while idle; wake it before the
    // relay tries to attach. Failure keeps the embedded path.
    if (api.screen && typeof api.screen.ensureDaemon === 'function') {
      try { await api.screen.ensureDaemon(); } catch (_) {}
    }
    if (stopped()) return null;
    let effectiveMode = typeof screenAccessAllowed === 'function' && screenAccessAllowed(params.threadId)
      ? screenModeFor(params.threadId)
      : 'off';
    if (api.screen && typeof api.screen.setMode === 'function') {
      let granted = null;
      try { granted = await api.screen.setMode(effectiveMode, params.threadId || null); } catch (_) {}
      if (stopped()) return null;
      // Takeover is exclusive. A second conversation cannot get a window grant
      // meanwhile: that would evict the session that owns the machine while it
      // is working. This turn simply runs without screen control, and the user
      // is told why.
      if (granted && granted.accepted === false && effectiveMode !== 'off') {
        effectiveMode = 'off';
        if (typeof toast === 'function') {
          toast(tr('接管模式正在运行，本次不使用屏幕操作'), { kind: 'warn', timeout: 6000 });
        }
      }
      // A new user turn resumes the screen tools paused by double Esc, unless
      // they belong to a takeover session this conversation has no part in.
      const foreign = Boolean(granted && granted.reason === 'takeover-busy');
      if (!foreign && typeof api.screen.setPaused === 'function') {
        try { await api.screen.setPaused(false); } catch (_) {}
      }
    }
    if (stopped()) return null;
    const context = typeof screenTurnContext === 'function' ? screenTurnContext(params.threadId, effectiveMode) : null;
    const payload = context ? { ...params, additionalContext: context } : params;
    try {
      return await api.rpc('turn/start', payload);
    } catch (err) {
      // The app-server can be replaced during turn/start's own preflight.
      // Only an explicit missing-thread rejection proves it did not accept the message.
      if (!isMissingThreadError(err, params.threadId)) throw err;
      if (stopped()) return null;
      await resumeThreadSession(params.threadId);
      if (stopped()) return null;
      return api.rpc('turn/start', payload);
    }
  }

  // Both sources are oldest-first. Shared turn IDs anchor the two timelines:
  // a cached turn outside the newest page may be *older*, not a new live turn.
  function mergeHistoryTurns(current, page, load) {
    const out = current.filter((t) => t._inherited);
    const own = current.filter((t) => !t._inherited);
    const positions = new Map(own.map((t, i) => [t.id, i]));
    let i = 0, j = 0;
    const time = (t) => t.startedAt || (t._localStart && t._localStart / 1000);
    const gap = (endI, endJ) => {
      while (i < endI && j < endJ) {
        const a = own[i], b = page[j];
        const ta = time(a), tb = time(b);
        const first = ta && tb ? ta <= tb : load.before.has(a.id) && !load.changed.has(a.id) && a.status !== 'inProgress';
        out.push(first && !a._placeholder ? own[i++] : page[j++]);
      }
      while (i < endI) out.push(own[i++]);
      while (j < endJ) out.push(page[j++]);
    };
    for (let p = 0; p < page.length; p++) {
      const at = positions.get(page[p].id);
      if (at == null || at < i) continue;
      gap(at, p);
      const local = own[i++], saved = page[j++];
      // A notification can finish/extend this same turn after the RPC took
      // its snapshot. Fill missing historical items without undoing that event.
      if (load.changed.has(local.id) || (local.status === 'completed' && saved.status === 'inProgress')) {
        const live = new Map(local.items.map((item) => [item.id, item]));
        const stored = new Set(saved.items.map((item) => item.id));
        local.items = saved.items.map((item) => {
          const it = live.get(item.id);
          // A cold view may have seen only the item start (or a few deltas)
          // whereas this snapshot already contains the complete reply.
          if (it?.type === 'agentMessage' && item.text?.startsWith(it.text || '')) it.text = item.text;
          return it || item;
        })
          .concat(local.items.filter((item) => !stored.has(item.id)));
        local.startedAt ??= saved.startedAt;
        local._model ??= saved._model;
        if (local.status === 'inProgress' && saved.status && saved.status !== 'inProgress') {
          Object.assign(local, { status: saved.status, completedAt: saved.completedAt, durationMs: saved.durationMs, error: saved.error });
        }
      } else Object.assign(local, saved, { _model: saved._model || local._model });
      out.push(local);
    }
    gap(own.length, page.length);
    return out;
  }

  /*
   * A resume that never returns (a stuck engine-side writer or MCP handshake)
   * must not freeze the transcript on "loading" forever: the turns are already
   * projected locally, so the history stays readable while the engine recovers.
   */
  const RESUME_TIMEOUT_MS = 8000;
  const HISTORY_TIMEOUT_MS = 10000;

  function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  async function loadThread(threadId) {
    const view = S.views.get(threadId) || newView(findThreadMeta(threadId)?.thread || { id: threadId });
    if (view.historyLoad) return view.historyLoad.promise;
    S.views.set(threadId, view); // subscribe the view before resume can emit live items
    const load = { before: new Set(view.turns.map((t) => t.id)), changed: new Set() };
    view.historyLoad = load;
    view.olderPage = null;
    const check = () => {
      if (view.historyLoad !== load || S.views.get(threadId) !== view) {
        throw new DOMException('History request superseded', 'AbortError');
      }
    };
    load.promise = (async () => {
      // A ready transcript survives a process replacement. Share the resume
      // with a concurrent send, without fetching and replacing its rows.
      if (view.loaded && !view.resumed && !view.historyOnly) {
        await withTimeout(resumeThreadSession(threadId), RESUME_TIMEOUT_MS, tr('引擎没有响应'));
        check();
        view.resumed = true;
        return view;
      }
      // Read the saved turns before resuming. The engine can hang a
      // thread/turns/list issued right after thread/resume returns — its
      // session-init work is still finishing — and reading history does not
      // need a session at all. (codex app-server 0.174.0; reproduced: resume
      // returns in 0.15s, an immediate turns/list never does, the same call
      // 3s later takes 0.01s.)
      const meta = (findThreadMeta(threadId) || {}).thread;
      view.meta = view.meta || meta || { id: threadId };
      view.cwd = view.cwd || (meta && meta.cwd);
      if (!view.tokenUsage) view.tokenUsage = storedUsage(threadId);
      const page = await withTimeout(
        api.rpc('thread/turns/list', { threadId, limit: 30, sortDirection: 'desc', itemsView: 'full' }),
        HISTORY_TIMEOUT_MS, tr('读取会话历史超时'));
      check();
      const saved = (page.data || []).slice().reverse().map((t) => normalizeTurn(t, !page.unsaved));
      if (page.unsaved && !view._unsavedNotice) {
        view._unsavedNotice = true;
        toast(tr('这段会话有尚未保存到磁盘的回复，已从内存或待写记录恢复；请不要关闭应用，并检查磁盘空间。'), { kind: 'warn', timeout: 6000 });
      }
      view.turns = mergeHistoryTurns(view.turns, saved, load);
      view.turnsCursor = page.nextCursor;
      view.pageBoundary = page.data?.at(-1)?.id;
      view.hasMoreBefore = Boolean(page.nextCursor);
      // Child histories are readable before the engine finishes subscribing.
      if (view.meta?.parentThreadId && view.turns.length && S.activeThreadId === threadId) {
        window.ThreadRender.renderAll(view, renderHooks);
        load.preview = view.turns;
      }
      let res = null;
      let resumeError = null;
      try {
        res = await withTimeout(resumeThreadSession(threadId), RESUME_TIMEOUT_MS, tr('引擎没有响应'));
      } catch (err) {
        resumeError = err;
      }
      check();
      if (res) {
        view.meta = res.thread;
        view.cwd = res.cwd || res.thread.cwd;
      }
      view.resumed = Boolean(res);
      view.historyOnly = !res;
      view.resumeError = resumeError ? resumeError.message : null;
      const last = view.turns[view.turns.length - 1];
      if (res && last?.status === 'inProgress') S.runningThreads.add(threadId);
      const outputs = await api.outputs.load(threadId).catch(() => []);
      check();
      view.outputs = outputs;
      view.inheritedOutputs = await loadHandoffOutputs(threadId);
      check();
      await attachInherited(view);
      check();
      attachOutputs(view);
      view.loaded = true;
      if (typeof refreshGoal === 'function') void refreshGoal(threadId);
      return view;
    })().catch((err) => { check(); throw err; });
    try { return await load.promise; }
    finally { if (view.historyLoad === load) view.historyLoad = null; }
  }

  /*
   * A conversation started by switching models (handoff.js) shows the one it
   * continues above its own turns. Only the link is stored; the turns are read
   * from the earlier conversation, which stays as it was.
   */
  const HANDOFF_KEY = 'cocode:handoff-origin';
  const loadHandoffOrigins = () => {
    try { const v = JSON.parse(localStorage.getItem(HANDOFF_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
  };
  function rememberHandoffOrigin(threadId, originId) {
    if (!threadId || !originId) return;
    const all = loadHandoffOrigins();
    all[threadId] = originId;
    try { localStorage.setItem(HANDOFF_KEY, JSON.stringify(all)); } catch (_) {}
  }
  const handoffOriginOf = (threadId) => {
    const id = loadHandoffOrigins()[threadId];
    return typeof id === 'string' && id ? id : null;
  };

  async function loadHandoffOutputs(threadId) {
    const chain = [];
    const seen = new Set([threadId]);
    let origin = handoffOriginOf(threadId);
    while (origin && !seen.has(origin) && chain.length < 5) {
      seen.add(origin);
      const loaded = S.views.get(origin);
      chain.unshift(loaded?.outputs || api.outputs.load(origin).catch(() => []));
      origin = handoffOriginOf(origin);
    }
    return (await Promise.all(chain)).flat();
  }

  /** The earlier conversation's turns (and the ones it continued), oldest first. */
  async function historyOf(threadId, depth = 0) {
    if (!threadId || depth > 4) return [];
    let own;
    const loaded = S.views.get(threadId);
    if (loaded && loaded.loaded && !loaded.hasMoreBefore) {
      own = loaded.turns.filter((t) => !t._inherited);
    } else {
      own = [];
      let cursor = null;
      // The general engine lists turns only of a conversation it has loaded.
      await resumeThreadSession(threadId);
      for (let page = 0; page < 4; page++) {
        const res = await api.rpc('thread/turns/list', { threadId, limit: 30, sortDirection: 'desc', itemsView: 'full', ...(cursor ? { cursor } : {}) });
        own = [...(res.data || []).slice().reverse().map(normalizeTurn), ...own];
        cursor = res.nextCursor;
        if (!cursor) break;
      }
    }
    return [...await historyOf(handoffOriginOf(threadId), depth + 1), ...own];
  }

  /** Put the inherited turns in front once this conversation's own pages are all loaded. */
  async function attachInherited(view) {
    const origin = handoffOriginOf(view.id);
    if (!origin || view.hasMoreBefore || view.turns.some((t) => t._inherited)) return;
    view.originId = origin;
    try {
      const inherited = window.Handoff.inherit(await historyOf(origin));
      if (!view.hasMoreBefore && !view.turns.some((t) => t._inherited)) view.turns = [...inherited, ...view.turns];
    } catch (err) {
      // The earlier conversation was deleted or cannot be read: show this one alone.
      console.warn('[handoff] history unavailable:', err.message);
    }
  }

  async function loadOlderTurns() {
    const view = S.views.get(S.activeThreadId);
    if (!view?.turnsCursor) return;
    if (view.historyLoad) {
      if (!view.historyLoad.preview) return;
      // A preview already exposes the paging button. Queue the click until
      // resume settles so the second history RPC cannot race session setup.
      await view.historyLoad.promise.catch(() => {});
      if (S.activeThreadId !== view.id || S.views.get(view.id) !== view || view.historyLoad || !view.turnsCursor) return;
    }
    if (view.olderPage) return view.olderPage;
    const cursor = view.turnsCursor;
    const request = (async () => {
      const page = await api.rpc('thread/turns/list', { threadId: view.id, limit: 30, sortDirection: 'desc', itemsView: 'full', cursor });
      if (view.olderPage !== request || S.views.get(view.id) !== view || view.turnsCursor !== cursor) return;
      // The cursor continues immediately before the preceding page. Insert
      // missing runs there (or before the next shared ID), not before *all*
      // cached turns: a reconnect may already have retained much older pages.
      const own = view.turns.filter((t) => !t._inherited);
      const known = new Set(own.map((t) => t.id));
      let anchor = known.has(view.pageBoundary) ? view.pageBoundary : own[0]?.id;
      const before = new Map();
      for (const turn of page.data || []) {
        if (known.has(turn.id)) anchor = turn.id;
        else {
          if (!before.has(anchor)) before.set(anchor, []);
          before.get(anchor).push(normalizeTurn(turn, !page.unsaved));
        }
      }
      view.turns = view.turns.filter((t) => t._inherited).concat(
        (before.get(undefined) || []).reverse(), own.flatMap((t) => (before.get(t.id) || []).reverse().concat(t)));
      view.turnsCursor = page.nextCursor;
      view.pageBoundary = page.data?.at(-1)?.id;
      view.hasMoreBefore = Boolean(page.nextCursor);
      await attachInherited(view);
      if (view.olderPage !== request || S.activeThreadId !== view.id || S.views.get(view.id) !== view) return;
      attachOutputs(view);
      const s = $('transcript');
      const fromBottom = s.scrollHeight - s.scrollTop;
      window.ThreadRender.renderAll(view, renderHooks, { prepend: true });
      s.scrollTop = s.scrollHeight - fromBottom;
    })();
    view.olderPage = request;
    try { await request; }
    finally { if (view.olderPage === request) view.olderPage = null; }
  }


  // ---- thread goals (Codex /goal) ------------------------------------------

  /** Only Codex-engine threads own the app-server goal state. */
  function threadUsesCodex(view) {
    return !(view && view.meta && (view.meta.engine === 'claude' || view.meta.engine === 'gemini'));
  }

  const GOAL_STATUS_LABELS = {
    active: '进行中',
    paused: '已暂停',
    blocked: '已阻塞',
    usageLimited: '额度受限',
    budgetLimited: '预算用完',
    complete: '已完成'
  };

  function goalStatusLabel(status) {
    return tr(GOAL_STATUS_LABELS[status] || status || '');
  }

  function formatGoalUsage(goal) {
    const used = Number(goal.tokensUsed) || 0;
    if (goal.tokenBudget) return `${used.toLocaleString()} / ${Number(goal.tokenBudget).toLocaleString()} tokens`;
    return used ? `${used.toLocaleString()} tokens` : '';
  }

  function applyGoal(threadId, goal) {
    const view = S.views.get(threadId);
    if (!view) return;
    view.goal = goal || null;
    if (threadId === S.activeThreadId) renderGoalBar();
  }

  /** Pull a goal after a thread loads; older engines without goal support just return nothing. */
  async function refreshGoal(threadId) {
    const view = S.views.get(threadId);
    if (!view || !threadUsesCodex(view)) return;
    try {
      const res = await api.rpc('thread/goal/get', { threadId });
      if (S.views.get(threadId) === view) applyGoal(threadId, res && res.goal);
    } catch (_) {}
  }

  function renderGoalBar() {
    const bar = $('goal-bar');
    if (!bar) return;
    const view = S.activeThreadId ? S.views.get(S.activeThreadId) : null;
    const goal = view && view.goal;
    if (!goal) {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }
    const threadId = S.activeThreadId;
    const status = goal.status || 'active';
    const usage = formatGoalUsage(goal);
    bar.hidden = false;
    bar.dataset.status = status;
    const updateStatus = (next) => api.rpc('thread/goal/set', { threadId, status: next, origin: 'user' })
      .then((res) => { if (res && res.goal) applyGoal(threadId, res.goal); })
      .catch((err) => toast(tr('目标操作失败：{0}', [err.message]), { kind: 'error' }));
    const clearGoal = () => api.rpc('thread/goal/clear', { threadId, origin: 'user' })
      .then(() => applyGoal(threadId, null))
      .catch((err) => toast(tr('清除目标失败：{0}', [err.message]), { kind: 'error' }));
    const buttons = [];
    if (status === 'paused') {
      buttons.push(h('button.goal-btn.icon', {
        type: 'button', title: tr('继续目标'), 'aria-label': tr('继续目标'), html: icon('play'),
        onclick: () => updateStatus('active')
      }));
    } else if (status === 'active') {
      buttons.push(h('button.goal-btn.icon', {
        type: 'button', title: tr('暂停目标'), 'aria-label': tr('暂停目标'), html: icon('pause'),
        onclick: () => updateStatus('paused')
      }));
    }
    buttons.push(h('button.goal-btn.icon', {
      type: 'button', title: tr('编辑目标'), 'aria-label': tr('编辑目标'), html: icon('edit'),
      onclick: () => {
        const prompt = $('prompt');
        prompt.value = `/goal ${goal.objective || ''}`;
        prompt.focus();
        autoresize();
        toast(tr('修改目标后发送即可覆盖当前目标'));
      }
    }));
    buttons.push(h('button.goal-btn.icon', {
      type: 'button', title: tr('清除目标'), 'aria-label': tr('清除目标'), html: icon('x'),
      onclick: clearGoal
    }));
    bar.replaceChildren(
      h('span.goal-dot', { 'aria-hidden': 'true' }),
      h('span.goal-text', { title: goal.objective || '', text: goal.objective || '' }),
      h('span.goal-state', { text: goalStatusLabel(status) }),
      usage ? h('span.goal-usage', { text: usage }) : null,
      h('span.goal-actions', null, ...buttons)
    );
  }

  function renderHeader() {
    const view = S.views.get(S.activeThreadId);
    const meta = view ? view.meta : (findThreadMeta(S.activeThreadId) || {}).thread;
    $('thread-title').textContent = meta ? threadTitle(meta) : tr('新会话');
    const p = meta ? projectForCwd(meta.cwd) : activeProject();
    $('thread-project').textContent = p ? p.name : (meta ? basename(meta.cwd) : '');
    $('claude-badge').hidden = !(meta && meta.engine === 'claude');
    const geminiBadge = $('gemini-badge');
    if (geminiBadge) geminiBadge.hidden = !(meta && meta.engine === 'gemini');
    $('btn-thread-menu').hidden = !S.activeThreadId;
    $('cwd-label').textContent = view ? view.cwd : (activeProject() ? activeProject().path : '');
    renderComposerProject(view, meta, p);
    renderDiffToggle();
    if (backgroundTasks) backgroundTasks.refresh();
    renderGoalBar();
    renderWorktree();
  }

  /**
   * Folder chip above the composer.
   *
   * The topbar already shows the folder, but that is a label far from where the
   * user types. This one sits next to the input, is clickable, and treats "no
   * folder" as a normal state rather than a missing prerequisite — most people
   * open a new conversation to ask a question, not to start a project.
   */
  function renderComposerProject(view, meta, project) {
    const el = $('composer-project');
    if (!el) return;
    const bubble = $('composer-project-bubble');
    const cwd = (view && view.cwd) || (meta && meta.cwd) || (project && project.path) || (S.info && S.info.home) || '';
    // Nothing to show before the first message of a folder-less conversation.
    if (!S.activeThreadId && !project) {
      el.hidden = true;
      if (bubble) bubble.hidden = true;
      renderExtraDirs();
      return;
    }
    const known = project || projectForCwd(cwd);
    // Both can be taken away only while the conversation has not started: its
    // working directory is fixed once it exists.
    const fresh = !S.activeThreadId;
    el.hidden = false;
    el.classList.toggle('is-loose', !known);
    $('composer-project-name').textContent = known ? (basename(known.path) || known.name) : tr('不在项目中');
    el.title = known ? known.path : '';
    delete el.dataset.hint;

    const xSlot = $('composer-project-x');
    xSlot.innerHTML = '';
    if (known && fresh) {
      xSlot.appendChild(h('span.cp-x', { role: 'button', title: tr('不在该文件夹中工作'), html: icon('x'), onclick: (e) => { e.stopPropagation(); workWithoutProject(); } }));
    }

    if (bubble) {
      bubble.hidden = !known;
      bubble.innerHTML = '';
      if (known) {
        const chip = h('button.composer-project.project-bubble', { type: 'button', title: tr('更改此聊天的项目') },
          fresh ? h('span.cp-x', { role: 'button', title: tr('不在项目中工作'), html: icon('x'), onclick: (e) => { e.stopPropagation(); workWithoutProject(); } }) : null,
          h('span.cp-icon-box', { html: icon('briefcase') }),
          h('span.cp-name', { text: known.name }));
        chip.dataset.hint = tr('更改此聊天的项目');
        chip.dataset.shortcut = api.platform === 'darwin' ? '⌥⌘O' : 'Ctrl+Alt+O';
        chip.addEventListener('click', (e) => { e.stopPropagation(); addProjectMenu(chip); });
        bubble.appendChild(chip);
      }
    }
    renderExtraDirs();
  }

  /** Leave the project: the conversation runs without one, and its extra folders go with it. */
  function workWithoutProject() {
    S.activeProjectId = null;
    showNewThread();
    renderSidebar();
    renderHeader();
    toast(tr('新会话不绑定项目'), { kind: 'info' });
  }

  /*
   * Extra folders: sit beside the main project above the composer, and are handed
   * to the engine as additional writable roots (codex) / directories (Claude SDK),
   * so the agent can use them under the default permission too. The path shown at
   * the bottom of the window and the working directory stay the main project's.
   * Kept per conversation; a conversation that does not exist yet uses '__new__'
   * and moves to its id when it is created.
   */
  const EXTRA_DIRS_KEY = 'cocode:extra-dirs';
  const NEW_KEY = '__new__';
  const loadExtraDirs = () => {
    try { const v = JSON.parse(localStorage.getItem(EXTRA_DIRS_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
  };
  const saveExtraDirs = (all) => { try { localStorage.setItem(EXTRA_DIRS_KEY, JSON.stringify(all)); } catch (_) {} };
  const extraDirsOf = (threadId) => (loadExtraDirs()[threadId || NEW_KEY] || []).filter((d) => typeof d === 'string');

  /**
   * A new conversation starts with the folders its project was set up with,
   * plus the original folder of every conversation that was dragged into it
   * from elsewhere. Existing conversations keep the extras they started with —
   * that is what keeps a drag from rewriting a running sandbox.
   */
  function resetNewExtras() {
    const all = loadExtraDirs();
    const p = activeProject();
    if (!p) {
      delete all[NEW_KEY];
      saveExtraDirs(all);
      return;
    }
    const dirs = window.SidebarLayout.foldersForProject(p);
    const seen = new Set(dirs);
    const add = (dir) => {
      if (typeof dir !== 'string' || !dir || dir === p.path || seen.has(dir)) return;
      seen.add(dir);
      dirs.push(dir);
    };
    // Conversations dragged under this project from elsewhere: a conversation
    // started here from now on can still reach the folder it came from. The
    // conversation that was dragged keeps the sandbox it already had.
    for (const t of threadsByProject(allThreadsById()).get(p.id) || []) {
      const source = projectForCwd(t.cwd);
      if (source && source.id !== p.id) {
        add(source.path);
        for (const dir of source.folders || []) add(dir);
      } else if (!source) {
        add(t.cwd);
      }
    }
    const unique = [...new Set(dirs)].slice(0, 32);
    if (unique.length) all[NEW_KEY] = unique;
    else delete all[NEW_KEY];
    saveExtraDirs(all);
  }

  const DIRS_SIG_KEY = 'cocode:dirs-sig';
  const loadDirSigs = () => { try { return JSON.parse(localStorage.getItem(DIRS_SIG_KEY) || '{}') || {}; } catch (_) { return {}; } };

  /** What the agent was last told about the extra folders, so it is told again only when they change. */
  function foldersNote() {
    const key = S.activeThreadId || NEW_KEY;
    const dirs = extraDirsOf(S.activeThreadId);
    const sigs = loadDirSigs();
    const sig = JSON.stringify(dirs);
    if (sig === (sigs[key] === undefined ? '[]' : sigs[key])) return '';
    sigs[key] = sig;
    try { localStorage.setItem(DIRS_SIG_KEY, JSON.stringify(sigs)); } catch (_) {}
    const lines = dirs.length ? dirs.map((d) => `- ${d}`) : ['- （无额外文件夹）'];
    return `工作区文件夹（本机路径，当前可以读写）：\n${lines.join('\n')}`;
  }

  function moveExtraDirs(from, to) {
    const sigs = loadDirSigs();
    if (sigs[from] !== undefined) {
      sigs[to] = sigs[from];
      delete sigs[from];
      try { localStorage.setItem(DIRS_SIG_KEY, JSON.stringify(sigs)); } catch (_) {}
    }
    const all = loadExtraDirs();
    if (!all[from] || !all[from].length) return;
    all[to] = [...new Set([...(all[to] || []), ...all[from]])];
    delete all[from];
    saveExtraDirs(all);
  }

  /** Put this conversation's extra folders into the sandbox the next turn will be sent with. */
  function applyExtraRoots(threadId) {
    const extras = extraDirsOf(threadId);
    const base = S.info && S.info.renderQueueDir ? [S.info.renderQueueDir] : [];
    PERMISSIONS.default.sandboxPolicy.writableRoots = [...base, ...extras];
    // 设置 › 安全 › 允许智能体联网 decides the network of 只读 and 默认. A fixed
    // `false` here overrode the config.toml switch on every turn, so the setting
    // had no effect and `websearch` / curl / npm failed in 默认 on every system.
    PERMISSIONS.default.sandboxPolicy.networkAccess = S.settings.allowNetwork !== false;
    PERMISSIONS.readOnly.sandboxPolicy.networkAccess = S.settings.allowNetwork !== false;
  }

  async function addExtraDir() {
    const dir = await api.pickFolder();
    if (!dir) return;
    const key = S.activeThreadId || NEW_KEY;
    const all = loadExtraDirs();
    const list = all[key] || [];
    const view = S.views.get(S.activeThreadId);
    const main = (view && view.cwd) || (activeProject() && activeProject().path) || '';
    if (dir === main || list.includes(dir)) { toast(tr('这个文件夹已经在列表里了')); return; }
    all[key] = [...list, dir].slice(0, 8);
    saveExtraDirs(all);
    renderExtraDirs();
    toast(tr('已添加。下一条消息起，智能体可以访问它'));
  }

  function renderExtraDirs() {
    const box = $('composer-extra-dirs');
    if (!box) return;
    const chip = $('composer-project');
    box.innerHTML = '';
    if (!chip || chip.hidden) return;
    for (const dir of extraDirsOf(S.activeThreadId)) {
      const name = basename(dir) || dir;
      box.appendChild(h('span.composer-project.extra', { title: dir },
        h('span.cp-x', { role: 'button', title: tr('不让这个对话访问此文件夹'), html: icon('x'), onclick: (e) => {
          e.stopPropagation();
          const all = loadExtraDirs();
          const key = S.activeThreadId || NEW_KEY;
          all[key] = (all[key] || []).filter((d) => d !== dir);
          saveExtraDirs(all);
          renderExtraDirs();
        } }),
        h('span.cp-icon-box', { html: icon('folder') }),
        h('span.cp-name', { text: name })));
    }
    box.appendChild(h('button.composer-project.add-dir', { type: 'button', title: tr('添加文件夹'), onclick: (e) => { e.stopPropagation(); addExtraDir(); } },
      h('span.cp-plus', { text: '+' }), h('span.cp-name', { text: tr('添加文件夹') })));
  }

  // ---- diff and outputs panels — see features/outputs.js

  // -------------------------------------------------------------------------
  // Composer
  // -------------------------------------------------------------------------

  function autoresize() {
    const t = $('prompt');
    // Native sizing also follows wrapping on resize without a forced layout on
    // every edit. Keep the measured fallback for older webviews.
    if ('fieldSizing' in t.style) return;
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, 260)}px`;
  }

  // ---- drafts — see features/drafts.js


  function isRunning() {
    return Boolean(S.submitting) || Boolean(S.activeThreadId && S.runningThreads.has(S.activeThreadId));
  }

  function updateComposerState({ textOnly = false } = {}) {
    const text = $('prompt').value.trim();
    const running = isRunning();
    const stop = $('btn-stop'), send = $('btn-send');
    if (stop.hidden !== !running) stop.hidden = !running;
    if (!running && stop.disabled) stop.disabled = false;
    const quoted = S.quotes.length;
    const annotated = (S.annotations || []).length;
    const hideSend = running && !text && !quoted && !annotated;
    if (send.hidden !== hideSend) send.hidden = hideSend;
    // After the user stops a turn, an empty composer offers "继续" instead of send.
    const resume = !running && !text && !S.attachments.length && !quoted && !annotated && canResume();
    setSendMode(resume ? 'resume' : 'send');
    const disabled = !(text || S.attachments.length || quoted || annotated || resume) || (!geminiNativeModel() && S.engine.status === 'error');
    if (send.disabled !== disabled) send.disabled = disabled;
    // Typing cannot change permissions, the selected model or its transcript
    // divider. updateSlashMenu handles the ghost on this path.
    if (textOnly) return;
    $('prompt').placeholder = running ? tr('补充说明，智能体会参考你的新要求…') : tr('输入/获取命令');
    const mode = permissionModeFor();
    const perm = PERMISSIONS[mode] || PERMISSIONS.default;
    $('permission-label').textContent = perm.label;
    $('btn-permission').setAttribute('aria-label', perm.label);
    $('btn-permission').classList.toggle('warn', mode === 'fullAccess');
    $('btn-permission').title = mode === 'fullAccess'
      ? tr('完全访问已开启：智能体可不经批准改动任意文件、运行命令和联网。不用时请切回默认权限。')
      : tr('权限');
    $('permission-icon').innerHTML = icon(perm.icon).replace(/^<svg[^>]*>|<\/svg>$/g, '');
    if (typeof syncScreenAccessButton === 'function') syncScreenAccessButton(mode);
    if (typeof syncTakeover === 'function') syncTakeover();
    renderModelPill();
    if (typeof renderSlashGhost === 'function') renderSlashGhost();
  }

  /** The pill's title always says what the next click does to the current grant. */
  function screenModeTitle(mode) {
    if (mode === 'window') return tr('屏幕操作已开启（点击关闭）');
    return tr('开启屏幕操作（在后台操作单个窗口，不影响你使用电脑）');
  }

  /**
   * The 屏幕操作 pill is visible only in 完全访问, and never in the takeover
   * conversation, which already has the whole screen. Its class (not display)
   * drives the enter/leave transition, while data-mode drives the ink: off is
   * plain text/icon, window is a slow two-colour flow. No background is ever
   * painted.
   */
  function syncScreenAccessButton(mode = permissionModeFor()) {
    const btn = $('btn-screen-access');
    if (!btn) return;
    const state = screenModeFor();
    const can = mode === 'fullAccess' && state !== 'takeover';
    const active = can && state !== 'off';
    if (btn.dataset) btn.dataset.mode = state;
    btn.classList.toggle('visible', can);
    btn.classList.toggle('screen-flow', can && state !== 'off');
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    const title = screenModeTitle(state);
    btn.setAttribute('aria-label', title);
    if (can) {
      btn.removeAttribute('aria-hidden');
      btn.removeAttribute('inert');
      btn.tabIndex = 0;
    } else {
      btn.setAttribute('aria-hidden', 'true');
      btn.setAttribute('inert', '');
      btn.tabIndex = -1;
    }
    btn.title = title;
  }

  /** One elastic pop per switch, on or off. */
  function pulseScreenAccessButton() {
    const btn = $('btn-screen-access');
    if (!btn || !btn.classList.contains('visible')) return;
    if (window.UI && typeof window.UI.motionReduced === 'function' && window.UI.motionReduced()) return;
    btn.classList.remove('screen-access-pop');
    void btn.offsetWidth;
    btn.classList.add('screen-access-pop');
    if (typeof btn.addEventListener === 'function') {
      btn.addEventListener('animationend', () => btn.classList.remove('screen-access-pop'), { once: true });
    }
  }

  /**
   * Risk notice shown the first time a conversation turns screen control on.
   * Once confirmed, that conversation is never asked again, whether or not 「不再提示」 was ticked.
   * Ticking it also skips the notice in every other conversation.
   */
  const SCREEN_RISK_ACK_KEY = 'cocode:screen-access-risk-ack';
  function screenRiskAcknowledged() {
    try { return localStorage.getItem(SCREEN_RISK_ACK_KEY) === '1'; } catch (_) { return false; }
  }
  function rememberScreenRiskAck() {
    try { localStorage.setItem(SCREEN_RISK_ACK_KEY, '1'); } catch (_) {}
  }
  function screenRiskShownFor(threadId) {
    if (!threadId) return Boolean(S.draftScreenRiskShown);
    const pref = threadPref(threadId);
    return Boolean(pref && pref.screenRiskShown);
  }
  function rememberScreenRiskShown(threadId = S.activeThreadId) {
    if (!threadId) {
      S.draftScreenRiskShown = true;
      return;
    }
    const prefs = loadThreadPrefs();
    const prev = prefs[threadId] || {};
    if (prev.screenRiskShown) return;
    prefs[threadId] = { ...prev, screenRiskShown: true };
    writeThreadPrefs(prefs);
  }
  function shouldShowScreenRisk(threadId = S.activeThreadId) {
    if (screenRiskAcknowledged()) return false;
    return !screenRiskShownFor(threadId);
  }
  function screenAccessRiskText() {
    return [
      tr('智能体会在后台操作单个窗口，截图只含该窗口，不移动你的鼠标，你可以同时使用电脑。'),
      '',
      tr('风险：'),
      tr('· 截图会发送给你选择的模型服务商，可能包含屏幕上的隐私信息。'),
      tr('· 模型可能点错位置；网页、邮件里的文字可能诱导它做别的事。'),
      tr('· 付款、密码、验证码、发消息、删数据、改设置前会先问你；系统授权框和锁屏需要你本人处理。')
    ].join('\n');
  }
  /** Resolves true when the user confirms (or already opted out), false on cancel. */
  async function confirmScreenRisk() {
    const threadId = S.activeThreadId;
    if (!shouldShowScreenRisk(threadId)) return true;
    const res = await dialog({
      title: tr('开启这个对话的屏幕操作？'),
      body: screenAccessRiskText(),
      confirmText: tr('我了解，开启'),
      cancelText: tr('取消'),
      danger: true,
      checkbox: { label: tr('不再提示（所有对话）'), checked: false }
    });
    if (!res) return false;
    if (res.checked) rememberScreenRiskAck();
    rememberScreenRiskShown(threadId);
    return true;
  }

  /** The pill is an on/off switch for window-level screen control. */
  async function toggleScreenAccess() {
    const btn = $('btn-screen-access');
    if (!btn || btn.classList.contains('busy')) return;
    if (permissionModeFor() !== 'fullAccess') return;
    if (screenModeFor() !== 'off') {
      setCurrentScreenMode('off');
      updateComposerState();
      pulseScreenAccessButton();
      return;
    }
    if (S.takeover) {
      toast(tr('接管模式正在运行，请先退出接管再使用屏幕操作'), { kind: 'warn' });
      return;
    }
    await enableScreenAccess();
  }

  /**
   * off → on: risk notice, global switch, install/permissions, then save.
   * Failures leave the grant off; mode changes have no toast of their own
   * because the pill already shows the state.
   */
  async function enableScreenAccess() {
    if (permissionModeFor() !== 'fullAccess') return;
    const btn = $('btn-screen-access');
    if (btn && btn.classList.contains('busy')) return;
    const sc = S.settings && S.settings.screenControl;
    if (!sc || !sc.enabled) {
      toast(tr('请先在 设置 › 通用 › 屏幕操作 打开屏幕操作总开关'), { kind: 'warn', timeout: 6000 });
      return;
    }
    if (!(await confirmScreenRisk())) return;
    if (btn) btn.classList.add('busy');
    try {
      let st = await api.screen.status();
      if (!st || !st.installed) {
        toast(tr('正在安装屏幕操作组件…'));
        try {
          await api.screen.install();
        } catch (err) {
          toast(tr('安装屏幕操作组件失败：{0}', [err.message || String(err)]), { kind: 'error' });
          return;
        }
        st = await api.screen.status().catch(() => null);
      }
      if (api.platform === 'darwin' && st && st.permissions) {
        const p = st.permissions;
        if (p.accessibility !== true || p.screenRecording !== true) {
          try {
            await api.screen.requestPermissions();
          } catch (err) {
            toast(tr('申请系统权限失败：{0}', [err.message || String(err)]), { kind: 'error' });
            return;
          }
          st = await api.screen.status().catch(() => st);
        }
      }
      if (st && st.needsRelaunch) {
        toast(tr('系统权限需要重启 CoCode 后生效，重启后屏幕操作才能使用'), { kind: 'warn', timeout: 6000 });
      }
      setCurrentScreenMode('window');
      updateComposerState();
      pulseScreenAccessButton();
    } catch (err) {
      toast(tr('屏幕操作开启失败：{0}', [err.message || String(err)]), { kind: 'error' });
    } finally {
      if (btn) btn.classList.remove('busy');
    }
  }

  function canResume() {
    const view = S.views.get(S.activeThreadId);
    const last = view && view.turns[view.turns.length - 1];
    return Boolean(last && last.status === 'interrupted');
  }

  const SEND_ICON = '<svg viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
  function setSendMode(mode) {
    const btn = $('btn-send');
    if (btn.dataset.mode === mode) return;
    btn.dataset.mode = mode;
    btn.classList.toggle('resume', mode === 'resume');
    const mod = api.platform === 'darwin' ? '⌘' : 'Ctrl';
    btn.title = mode === 'resume'
      ? tr('继续刚才的任务')
      : tr('发送 (Enter)；{0}+Enter 立即插入当前这一轮', [mod]);
    btn.innerHTML = mode === 'resume' ? tr("<svg viewBox=\"0 0 24 24\"><path d=\"M8 5.5v13l10.5-6.5z\"/></svg><span>继续</span>") : SEND_ICON;
  }

  /**
   * The model picker is global, but a conversation is bound to the model it was
   * started with. Opening a thread therefore moves the picker to the thread's
   * model — never the other way round. Otherwise the next message runs on a
   * provider the user did not choose for this conversation, which both changes
   * the answer quality and burns tokens against the wrong quota.
   *
   * In memory only: persisting here would rewrite the catalog and can restart
   * the engine while a turn is still running.
   */
  function syncModelToThread(model, threadId = S.activeThreadId) {
    if (!threadId) return;
    const pref = threadPref(threadId);
    const view = S.views.get(threadId);
    const wantModel = knownModelId((pref && pref.model) || (view && view.meta && view.meta.model) || model);
    if (!wantModel) return;
    const m = S.models.find((x) => x.id === wantModel);
    const rawEffort = (pref && pref.effort) || preferredEffortForModel(wantModel) || (m && m.defaultEffort) || (pref ? null : S.settings.reasoningEffort);
    const wantEffort = m && m.efforts && m.efforts.length ? clampEffort(m.efforts, rawEffort, m.defaultEffort) : rawEffort;
    let changed = false;
    if (wantModel && wantModel !== S.settings.model) {
      S.settings.model = wantModel;
      changed = true;
    }
    if (wantEffort && wantEffort !== S.settings.reasoningEffort) {
      S.settings.reasoningEffort = wantEffort;
      changed = true;
    }
    // If not persisted yet, lock it in so subsequent global settings changes won't clobber it
    if (!pref && wantModel) {
      rememberThreadPref(threadId);
    }
    if (changed) renderModelPill();
  }

  /**
   * Per-model preferred thinking level. Remembers the user's chosen effort for
   * each model so switching models or creating new threads keeps their preference.
   */
  const MODEL_EFFORTS_KEY = 'cocode:model-efforts';
  function loadModelEfforts() {
    try {
      const raw = JSON.parse(localStorage.getItem(MODEL_EFFORTS_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  }
  function preferredEffortForModel(modelId) {
    if (!modelId) return null;
    return loadModelEfforts()[modelId] || null;
  }
  function rememberModelEffort(modelId, effort) {
    if (!modelId || !effort) return;
    const map = loadModelEfforts();
    if (map[modelId] === effort) return;
    map[modelId] = effort;
    try {
      localStorage.setItem(MODEL_EFFORTS_KEY, JSON.stringify(map));
    } catch (_) {}
  }


  // Persistent mode (∞): remember the effort to return to, and show the cost
  // notice once unless the user opts out on that notice.
  const PERSISTENT_NOTICE_KEY = 'cocode:persistent-notice-dismissed';
  const EFFORT_BEFORE_PERSISTENT_KEY = 'cocode:effort-before-persistent';

  function loadPreviousEfforts() {
    try {
      const raw = JSON.parse(localStorage.getItem(EFFORT_BEFORE_PERSISTENT_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) { return {}; }
  }
  function rememberNonPersistentEffort(modelId, effort) {
    if (!modelId || !effort || effort === 'persistent') return;
    const map = loadPreviousEfforts();
    if (map[modelId] === effort) return;
    map[modelId] = effort;
    try { localStorage.setItem(EFFORT_BEFORE_PERSISTENT_KEY, JSON.stringify(map)); } catch (_) {}
  }
  function previousNonPersistentEffort(modelId) {
    return modelId ? loadPreviousEfforts()[modelId] || null : null;
  }
  async function confirmPersistentMode() {
    try { if (localStorage.getItem(PERSISTENT_NOTICE_KEY) === '1') return true; } catch (_) {}
    const res = await dialog({
      title: tr('开启持续模式（∞）'),
      body: tr('持续模式会让 GPT-6.3 Astra 在最多 24 小时内持续迭代、自我检查并推进任务，适合长时间运行的任务；它可能显著增加 Token 消耗，并更快达到使用额度。运行时仍遵守当前权限与审批设置。'),
      confirmText: tr('开启持续模式'),
      cancelText: tr('取消'),
      checkbox: { label: tr('不再提示') }
    });
    if (!res) return false;
    if (res.checked) {
      try { localStorage.setItem(PERSISTENT_NOTICE_KEY, '1'); } catch (_) {}
    }
    return true;
  }
  async function applyEffortSelection(e) {
    const keepModel = S.settings.model;
    const threadId = S.activeThreadId;
    const key = draftKey();
    let updated;
    try {
      updated = await api.updateSettings({ reasoningEffort: e });
    } catch (err) {
      toast(tr('保存失败：{0}', [err.message]), { kind: 'error' });
      return false;
    }
    adoptSettings(updated);
    if (S.activeThreadId === threadId) {
      if (keepModel) S.settings.model = keepModel;
      S.settings.reasoningEffort = e;
    }
    if (keepModel) rememberModelEffort(keepModel, e);
    if (threadId) {
      rememberThreadPref(threadId, { model: keepModel, reasoningEffort: e });
    } else {
      try {
        localStorage.setItem('cocode:new-thread-effort', e);
      } catch (_) {}
      if (drafts[key]) {
        drafts[key].effort = e;
        persistDrafts();
      }
    }
    renderModelPill();
    return true;
  }
  async function requestEffortSelection(e) {
    if (e === 'persistent' && effortForSend() !== 'persistent') {
      if (!(await confirmPersistentMode())) return false;
      const model = currentModel();
      const before = effortForSend();
      if (model && before) rememberNonPersistentEffort(model.id, before);
    }
    return applyEffortSelection(e);
  }
  async function togglePersistentEffort() {
    const model = currentModel();
    if (!model || !(model.efforts || []).includes('persistent')) {
      toast(tr('当前模型不支持持续模式，请选择 GPT-6.3 Astra'), { kind: 'warn' });
      return;
    }
    if (effortForSend() === 'persistent') {
      const prev = previousNonPersistentEffort(model.id);
      const fallback = model.defaultEffort || model.efforts.find((x) => x !== 'persistent') || 'low';
      if (await applyEffortSelection(prev && model.efforts.includes(prev) ? prev : fallback)) {
        toast(tr('已关闭持续模式'));
      }
      return;
    }
    if (await requestEffortSelection('persistent')) {
      toast(tr('已开启持续模式（∞）'));
    }
  }

  /**
   * Per-conversation model and thinking level, kept in localStorage so they
   * survive restarts. The picker used to live only in `S.settings`, and every
   * `S.settings = await api.getSettings()` elsewhere (theme, permissions, auth
   * refresh, context limits) silently put the global model back on screen.
   */
  const THREAD_PREFS_KEY = 'cocode:thread-prefs';
  function loadThreadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(THREAD_PREFS_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  }
  function threadPref(threadId) {
    return threadId ? loadThreadPrefs()[threadId] || null : null;
  }
  function writeThreadPrefs(prefs) {
    // Keep the newest 500; older conversations fall back to their own model.
    const keys = Object.keys(prefs);
    if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete prefs[k];
    try {
      localStorage.setItem(THREAD_PREFS_KEY, JSON.stringify(prefs));
    } catch (_) {}
  }
  /** Remember what the picker shows right now for this conversation. */
  function rememberThreadPref(threadId = S.activeThreadId, selection = S.settings) {
    if (!threadId || !selection.model) return;
    const prefs = loadThreadPrefs();
    const prev = prefs[threadId] || {};
    const next = { ...prev, model: selection.model, effort: selection.reasoningEffort || null };
    if (prev.model === next.model && prev.effort === next.effort) return;
    prefs[threadId] = next;
    writeThreadPrefs(prefs);
  }
  /**
   * The permission level of one conversation. A thread keeps the level it was
   * given; a draft follows the global default until the composer is changed.
   * The picker at the composer's bottom-left writes here, never to settings:
   * changing it in one conversation must not follow the user into another.
   */
  function permissionModeFor(threadId = S.activeThreadId) {
    if (threadId) {
      const pref = threadPref(threadId);
      if (pref && PERMISSIONS[pref.permissionMode]) return pref.permissionMode;
      return S.settings.permissionMode || 'default';
    }
    if (S.draftPermissionMode && PERMISSIONS[S.draftPermissionMode]) return S.draftPermissionMode;
    return S.settings.permissionMode || 'default';
  }
  function permissionFor(threadId = S.activeThreadId) {
    return PERMISSIONS[permissionModeFor(threadId)] || PERMISSIONS.default;
  }
  function rememberThreadPermission(threadId, mode) {
    if (!threadId || !PERMISSIONS[mode]) return;
    const prefs = loadThreadPrefs();
    const prev = prefs[threadId] || {};
    if (prev.permissionMode === mode) return;
    prefs[threadId] = { ...prev, permissionMode: mode };
    writeThreadPrefs(prefs);
  }
  /** The composer picker writes to this conversation, or to the draft. */
  function setCurrentPermission(mode) {
    if (!PERMISSIONS[mode]) return;
    if (S.activeThreadId) rememberThreadPermission(S.activeThreadId, mode);
    else S.draftPermissionMode = mode;
  }
  /** A conversation opened for the first time adopts the current default. */
  function pinThreadPermission(threadId) {
    if (!threadId) return;
    const pref = threadPref(threadId);
    if (pref && PERMISSIONS[pref.permissionMode]) return;
    rememberThreadPermission(threadId, S.settings.permissionMode || 'default');
  }
  /**
   * Screen control on top of 完全访问 and the global switch in 设置 › 通用 ›
   * 屏幕操作 is a per-conversation grant:
   *   off      — not authorized
   *   window   — operate one window in the background, two-colour slow flow
   * The third mode, takeover, is not stored: it is the running session
   * (S.takeover, features/takeover.js) and applies to its own conversation.
   * Conversations keep their own answer; one without a saved answer follows the
   * last choice (cocode:screen-mode-last, off by default). Old boolean data
   * (pref.screenAccess / cocode:screen-access-last) migrates true → window.
   */
  const SCREEN_MODE_LAST_KEY = 'cocode:screen-mode-last';
  const LEGACY_SCREEN_ACCESS_LAST_KEY = 'cocode:screen-access-last';
  function normalizeScreenMode(mode) {
    return mode === 'off' || mode === 'window' || mode === 'takeover' ? mode : null;
  }
  /** What a saved answer still grants. Versions that kept takeover per conversation leave `takeover` behind. */
  function savedScreenMode(mode) {
    return mode === 'takeover' ? 'window' : normalizeScreenMode(mode);
  }
  function screenModeLast() {
    try {
      const current = savedScreenMode(localStorage.getItem(SCREEN_MODE_LAST_KEY));
      if (current) return current;
      const legacy = localStorage.getItem(LEGACY_SCREEN_ACCESS_LAST_KEY);
      if (legacy === '1' || legacy === '0') {
        const migrated = legacy === '1' ? 'window' : 'off';
        try { localStorage.setItem(SCREEN_MODE_LAST_KEY, migrated); } catch (_) {}
        return migrated;
      }
    } catch (_) {}
    return 'off';
  }
  function rememberScreenModeLast(mode) {
    if (!normalizeScreenMode(mode)) return;
    try { localStorage.setItem(SCREEN_MODE_LAST_KEY, mode); } catch (_) {}
  }
  function isTakeoverThread(threadId) {
    return Boolean(S.takeover && threadId && S.takeover.threadId === threadId);
  }
  function screenModeFor(threadId = S.activeThreadId) {
    if (threadId) {
      if (isTakeoverThread(threadId)) return 'takeover';
      const pref = threadPref(threadId);
      if (pref) {
        const mode = savedScreenMode(pref.screenMode);
        if (mode) return mode;
        if (typeof pref.screenAccess === 'boolean') return pref.screenAccess ? 'window' : 'off';
      }
      return screenModeLast();
    }
    const draft = savedScreenMode(S.draftScreenMode);
    if (draft) return draft;
    return screenModeLast();
  }
  function rememberThreadScreenMode(threadId, mode) {
    if (!threadId || !normalizeScreenMode(mode)) return;
    if (mode === 'takeover') mode = 'off'; // ends with its session
    const prefs = loadThreadPrefs();
    const prev = prefs[threadId] || {};
    if (prev.screenMode === mode && !('screenAccess' in prev)) return;
    const next = { ...prev, screenMode: mode };
    delete next.screenAccess;
    prefs[threadId] = next;
    writeThreadPrefs(prefs);
  }
  /**
   * Mirror the active conversation's grant to the main process. The MCP relay
   * uses it as a hard scope gate: only takeover may capture or drive the whole
   * screen, window/off are limited to window tools. Fire-and-forget; a failed
   * write only means the previous grant stays in force.
   */
  function syncScreenModeToHost(mode = screenModeFor()) {
    if (!api.screen || typeof api.screen.setMode !== 'function') return null;
    try {
      const pending = api.screen.setMode(mode, S.activeThreadId || null);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      // Clicking the pill is an explicit user action: resume after a pause.
      if (!S.takeover && typeof api.screen.setPaused === 'function') {
        const cleared = api.screen.setPaused(false);
        if (cleared && typeof cleared.catch === 'function') cleared.catch(() => {});
      }
      return pending;
    } catch (_) {
      return null;
    }
  }
  /** Takeover runs beside the conversations; see features/takeover.js. */
  function syncTakeover() {
    if (takeover) takeover.sync();
  }
  /** The pill writes to this conversation, or to the draft, and remembers the choice. */
  function setCurrentScreenMode(mode) {
    if (mode !== 'off' && mode !== 'window') return;
    const threadId = S.activeThreadId;
    const previous = screenModeFor();
    if (threadId) rememberThreadScreenMode(threadId, mode);
    else S.draftScreenMode = mode;
    rememberScreenModeLast(mode);
    const pending = syncScreenModeToHost(mode);
    if (pending && typeof pending.then === 'function') {
      pending.then((result) => {
        if (!result || result.accepted !== false) return;
        // Takeover has the screen: put this conversation (and the composer pill)
        // back where it was instead of showing a grant the host refused.
        if (threadId) rememberThreadScreenMode(threadId, previous);
        else S.draftScreenMode = previous;
        rememberScreenModeLast(previous);
        if (typeof updateComposerState === 'function') updateComposerState();
        if (typeof toast === 'function') {
          toast(tr('接管模式正在运行，请先退出接管再使用屏幕操作'), { kind: 'warn', timeout: 6000 });
        }
      }).catch(() => {});
    }
  }
  /** Boolean compatibility: screen control is on in some mode. */
  function screenAccessFor(threadId = S.activeThreadId) {
    return screenModeFor(threadId) !== 'off';
  }
  /**
   * Effective grant: global switch on, 完全访问, and a non-off conversation mode.
   * Takeover has its own authorization and leaves the conversation's file and
   * command permission where it was.
   */
  function screenAccessAllowed(threadId = S.activeThreadId) {
    if (!(S.settings && S.settings.screenControl && S.settings.screenControl.enabled)) return false;
    if (isTakeoverThread(threadId)) return true;
    if (permissionModeFor(threadId) !== 'fullAccess') return false;
    return screenModeFor(threadId) !== 'off';
  }
  /**
   * Hands-free takeover voice: a finished spoken utterance goes to the takeover
   * conversation, whichever one is on screen. Returns false when there is no
   * session, so voice-input falls back to ordinary dictation.
   */
  function voiceSubmit(text) {
    return Boolean(takeover && takeover.send(text));
  }
  /**
   * Which model produced each turn, so the transcript can show where the model
   * changed mid-conversation. Turns come back from the engine without a model
   * field, so this lives in localStorage and survives a reload.
   */
  const TURN_MODEL_KEY = 'cocode:turn-models';
  let costStore = null;
  let costScope = null;
  function turnCostScope() {
    const { mode, account } = S.auth || {};
    return mode === 'account' && account?.loggedIn && account.user?.id
      ? JSON.stringify([account.serverUrl, account.user.id]) : null;
  }

  function turnCostStore() {
    const scope = turnCostScope();
    if (!scope) return null;
    if (scope !== costScope) {
      costScope = scope;
      try { costStore = new Map(JSON.parse(localStorage.getItem(`cocode:turn-costs:${scope}`) || '[]')); }
      catch (_) { costStore = new Map(); }
    }
    return costStore;
  }

  function recordTurnCost({ scope, threadId, turnId, cost, state, partial }) {
    if (!scope || scope !== turnCostScope()) return;
    const settled = Number.isFinite(cost) && cost >= 0;
    if (!settled && state !== 'pending' && state !== 'unavailable') return;
    const value = settled ? (partial ? { cost, partial: true } : cost) : state;
    const store = turnCostStore();
    if (!store) return;
    const key = JSON.stringify([threadId, turnId]);
    const previous = store.get(key);
    const alreadySettled = Number.isFinite(previous) || Boolean(previous && Number.isFinite(previous.cost));
    if (alreadySettled && !settled) return;
    store.set(key, value);
    if (store.size > 5000) store.delete(store.keys().next().value);
    if (value !== 'pending') {
      const finished = [...store].filter(([, entry]) => entry !== 'pending');
      try { localStorage.setItem(`cocode:turn-costs:${scope}`, JSON.stringify(finished)); } catch (_) {}
    }
    scheduleTurnRender(threadId, turnId);
  }

  function recordTurnModel(threadId, turnId, model) {
    if (!threadId || !turnId || !model) return;
    model = knownModelId(model);
    let all;
    try { all = JSON.parse(localStorage.getItem(TURN_MODEL_KEY) || '{}') || {}; } catch (_) { all = {}; }
    const map = all[threadId] || (all[threadId] = {});
    if (map[turnId] === model) return;
    map[turnId] = model;
    const ids = Object.keys(map);
    if (ids.length > 200) for (const k of ids.slice(0, ids.length - 200)) delete map[k];
    try { localStorage.setItem(TURN_MODEL_KEY, JSON.stringify(all)); } catch (_) {}
  }

  /** Take settings from the main process without losing this conversation's pick. */
  function adoptSettings(next) {
    window.UI.applyFontSize(next);
    const keepModel = S.settings ? S.settings.model : null;
    const keepEffort = S.settings ? S.settings.reasoningEffort : null;
    S.settings = next;
    if (S.activeThreadId) {
      const view = S.views.get(S.activeThreadId);
      const metaModel = (view && view.meta && view.meta.model) || keepModel;
      syncModelToThread(metaModel, S.activeThreadId);
    } else {
      if (keepModel) S.settings.model = keepModel;
      if (keepEffort) S.settings.reasoningEffort = keepEffort;
    }
    if ($('model-label')) renderModelPill();
  }

  function displayNameFor(id) {
    const pub = knownModelId(id);
    const m = S.models.find((x) => x.id === pub);
    return (m && (m.displayName || m.id)) || tr('默认模型');
  }

  /** The composer label's stable clipping box; wrap old markup if needed. */
  function effortLabelHost() {
    const label = $('effort-label');
    if (!label) return null;
    let host = label.parentElement;
    if (!host || !host.classList.contains('pill-effort')) {
      host = document.createElement('span');
      host.className = 'pill-effort';
      label.parentNode.insertBefore(host, label);
      host.appendChild(label);
    }
    return host;
  }

  function effortLabelRoller(host) {
    if (pillEffortRoller || !window.EffortSlider || !window.EffortSlider.createTextRoller) return pillEffortRoller;
    const label = $('effort-label');
    if (!host || !label) return null;
    pillEffortRoller = window.EffortSlider.createTextRoller(host, label);
    return pillEffortRoller;
  }

  function renderModelPill() {
    const model = currentModel();
    const nameEl = $('model-label');
    const nextName = model ? (model.displayName || model.id) : displayNameFor(S.settings.model);
    if (nameEl.textContent !== nextName) {
      nameEl.textContent = nextName;
      nameEl.classList.remove('swap');
      void nameEl.offsetWidth;
      nameEl.classList.add('swap');
    }
    // Show what will actually be sent: a stored `xhigh` on a family that tops
    // out at `high` must not read as if the request asked for xhigh.
    const effort = effortForSend();
    const image = imageForModel(model);
    const label = $('effort-label');
    const host = effortLabelHost();
    const nextText = image
      ? `${image.value.resolution} · ${image.value.aspectRatio}${image.value.frameCount ? ' · ' + image.value.frameCount + ' ' + tr('帧') : ''}`
      : effortLabel(model, effort);
    // Roll in the direction of the picker's level list; a model/language/image
    // change is an ordinary replacement, not a level step.
    let direction = 0;
    if (!image && model && pillEffortState && pillEffortState.model === model.id) {
      const efforts = model.efforts || [];
      const previous = efforts.indexOf(pillEffortState.effort);
      const next = efforts.indexOf(effort);
      if (previous >= 0 && next >= 0 && previous !== next) direction = next > previous ? 1 : -1;
    }
    pillEffortState = image ? null : { model: model && model.id, effort };
    // The level reads in the slider's colours; image sizes stay muted.
    window.EffortSlider.paintInk(label, !image && model ? model.efforts : null, effort);
    if (host && window.EffortSlider.fitTextRoller) {
      const labels = !image && model && model.efforts ? model.efforts.map((e) => effortLabel(model, e)) : [nextText];
      window.EffortSlider.fitTextRoller(host, label, labels);
    }
    const roller = effortLabelRoller(host);
    if (roller) roller.set(nextText, direction);
    else label.textContent = nextText;
    const modelName = nextName;
    const modelBtn = $('btn-model');
    const accent = modelAccent(model);
    modelBtn.classList.toggle('model-accent', Boolean(accent));
    if (accent) modelBtn.dataset.accent = accent; else delete modelBtn.dataset.accent;
    modelBtn.setAttribute('aria-label', [modelName, nextText].filter(Boolean).join(' · '));
    modelBtn.title = modelBtn.getAttribute('aria-label');
    const fast = $('fast-badge');
    if (fast) fast.hidden = !(isFastModel(S.settings.model) && fastModeOn());
    refreshPendingSwitch();
  }

  /** Keep the "model switched" divider in step with the picker (see ThreadRender.updatePendingSwitch). */
  function refreshPendingSwitch() {
    refreshIdleCacheTip();
    if (!window.ThreadRender || !window.ThreadRender.updatePendingSwitch) return;
    const view = S.activeThreadId ? S.views.get(S.activeThreadId) : null;
    window.ThreadRender.updatePendingSwitch(view && view.loaded ? view : null, S.settings && S.settings.model);
  }

  /** A model id saved before public names (public-text.js) → the id in today's list. */
  function knownModelId(id) {
    return window.PublicText ? window.PublicText.matchModelId(id, S.models) : id;
  }

  function currentModel() {
    return S.models.find((m) => m.id === S.settings.model) || null;
  }

  function imageForModel(model) {
    const config = window.ImageOptions?.modelConfig(model);
    if (!config) return null;
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(`cocode:image-options:${model.id}`)) || {}; } catch (_) {}
    return { config, value: { ...window.ImageOptions.normalize(config, saved), custom: saved.custom === true } };
  }

  function isFastModel(id) {
    const m = S.models.find((x) => x.id === id);
    if (window.ImageOptions?.modelConfig(m || { id })) return false;
    const name = String((m && (m.id || m.displayName)) || id || '').replace(/^codex\//i, '');
    return /^gpt(?:[-_.\s]|$)/i.test(name);
  }
  function fastModeOn(threadId = S.activeThreadId) {
    // The legacy global Fast setting cannot be attributed to any conversation.
    return (threadId ? threadPref(threadId)?.fastMode : S.draftFast.enabled) === true;
  }
  function setFastMode(on) {
    if (S.activeThreadId) rememberThreadFastMode(S.activeThreadId, on);
    else S.draftFast.enabled = on;
  }
  function rememberThreadFastMode(threadId, on) {
    const prefs = loadThreadPrefs();
    const prev = prefs[threadId] || {};
    if ((prev.fastMode === true) === on) return;
    prefs[threadId] = { ...prev, fastMode: on };
    writeThreadPrefs(prefs);
  }
  /** A turn-only override avoids leaving priority on the engine's thread. */
  function fastTierFor(id, threadId) {
    return { serviceTierForTurn: isFastModel(id) && fastModeOn(threadId) ? 'priority' : 'default' };
  }

  /**
   * Pick the level a model can actually run. A user who chose `xhigh` on GPT
   * keeps that value when switching to a family that tops out at `high`, so the
   * stored effort is clamped to the deepest level the model still offers rather
   * than silently dropping to its default (or sending a value it will reject).
   */
  function clampEffort(efforts, wanted, fallback) {
    if (!Array.isArray(efforts) || !efforts.length) return wanted || fallback || null;
    if (!wanted) return fallback || efforts[0];
    if (efforts.includes(wanted)) return wanted;
    // `default` was offered for Claude until 2026-10-27; the gateway always
    // turned it into `high`, so a stored `default` keeps meaning high.
    if (String(wanted).toLowerCase() === 'default' && efforts.includes('high')) return 'high';
    // `max` / `ultra` are above xhigh; `default`, `none` and `persistent` are not
    // ranks at all (persistent is a mode with its own 24h budget), so they sort
    // out of the comparison and the caller's fallback wins when the target model
    // does not offer persistent.
    const ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const rank = (e) => ORDER.indexOf(String(e).toLowerCase());
    const target = rank(wanted);
    const below = efforts
      .filter((e) => rank(e) >= 0 && rank(e) <= target)
      .sort((a, b) => rank(b) - rank(a));
    return below[0] || fallback || efforts[0];
  }

  // OpenAI-family models only return headline-only summaries under `auto`;
  // `detailed` asks for the full summary body. Other families keep `auto`.
  function summaryForSend() {
    const id = String((S.settings && S.settings.model) || '').split('/').pop();
    return /^(gpt|o\d|codex|chatgpt)/i.test(id) ? 'detailed' : 'auto';
  }

  function effortForSend() {
    const stored = S.settings.reasoningEffort;
    if (!stored) return null;
    const m = currentModel();
    if (!m) return stored;
    return clampEffort(m.efforts, stored, m.defaultEffort);
  }

  /** First choice on a new provider: its own default, else a chat model rather than whatever sorts first. */
  function defaultModel(models) {
    const chat = models.filter((m) => !isMediaModel(m));
    return models.find((m) => m.isDefault) || (chat.length ? groupModelsByFamily(chat)[0].models[0] : models[0]);
  }

  async function loadModels({ quiet = false, force = false } = {}) {
    // A background refresh must never leave the picker empty: if the server is
    // unreachable or answers with nothing, keep the list the user already has.
    let next;
    try {
      next = await api.listModels(force ? { force: true } : undefined);
      S.modelsError = null;
    } catch (err) {
      next = [];
      S.modelsError = err.message;
      console.warn('model list failed', err);
    }
    if (quiet && !(next && next.length) && S.models.length) next = S.models;
    S.models = next || [];
    if (S.models.length) {
      try { localStorage.setItem('cocode:models-at', String(Date.now())); } catch (_) {}
    }
    // The server now lists public names only; move a stored internal id over to
    // the public name of the same model, once, so the picker shows it again.
    const migrated = knownModelId(S.settings.model);
    if (migrated && migrated !== S.settings.model && S.models.some((m) => m.id === migrated)) {
      S.settings = await api.updateSettings({ model: migrated });
    }
    // Pick a sensible default the first time.
    if (!S.settings.model && S.models.length) {
      const def = defaultModel(S.models);
      S.settings = await api.updateSettings({ model: def.id, reasoningEffort: def.defaultEffort || S.settings.reasoningEffort });
    }
    renderModelPill();
    if (!S.menuWarmed) {
      S.menuWarmed = true;
      (window.requestIdleCallback || setTimeout)(() => modelMenu($('btn-model'), { warm: true }));
    }
  }

  /*
   * The model list refreshes at every launch (refreshAuth → loadModels) and once
   * a day at a fixed local time. A computer that was asleep at that time misses
   * the timer, so coming back to the window also refreshes when the last
   * successful refresh is more than a day old.
   */
  const MODEL_REFRESH_HOUR = 4;
  const MODEL_REFRESH_MAX_AGE = 24 * 60 * 60 * 1000;
  let modelRefreshTimer = 0;

  function scheduleModelRefresh() {
    clearTimeout(modelRefreshTimer);
    const now = new Date();
    const at = new Date(now);
    at.setHours(MODEL_REFRESH_HOUR, 0, 0, 0);
    if (at <= now) at.setDate(at.getDate() + 1);
    modelRefreshTimer = setTimeout(async () => {
      if (S.auth && S.auth.ready) await loadModels({ quiet: true });
      scheduleModelRefresh();
    }, at - now);
  }

  function modelsAreStale() {
    let at = 0;
    try { at = Number(localStorage.getItem('cocode:models-at')) || 0; } catch (_) {}
    return Date.now() - at > MODEL_REFRESH_MAX_AGE;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.auth && S.auth.ready && modelsAreStale()) {
      loadModels({ quiet: true });
      scheduleModelRefresh();
    }
  });

  /* model-families:start */
  /**
   * Families for the 全部模型 list. Kiro takes precedence over generic
   * families; otherwise the first match in the id or display name wins.
   * `aliases` are extra search terms: vendor names, Chinese names, old names.
   * Families are shown alphabetically (A→Z); 其他 stays last. Model names
   * inside a family are sorted in reverse; 生图 / 生视频 models stay in their
   * vendor family and sort last inside it. An empty family is hidden.
   */
  const KIRO_FAMILY = { id: 'kiro', name: 'Claude-Kiro', icon: 'kiro', match: /kiro/, aliases: ['kiro'] };
  const MODEL_FAMILIES = [
    { id: 'claude', name: 'Claude', icon: 'claude', match: /claude|opus|sonnet|haiku/, aliases: ['克劳德', 'anthropic'] },
    KIRO_FAMILY,
    { id: 'gpt', name: 'GPT', icon: 'chatgpt', match: /gpt|chatgpt|codex|(^|[^a-z0-9])o[1-9]([^a-z0-9]|mini|pro|$)/, aliases: ['openai', 'chatgpt', '开放人工智能'] },
    { id: 'grok', name: 'Grok', icon: 'grok', match: /grok/, aliases: ['xai', '格罗克', '马斯克'] },
    { id: 'gemini', name: 'Gemini', icon: 'gemini', match: /gemini/, aliases: ['双子座', '谷歌', 'google', 'bard'] },
    // Meta Superintelligence Labs' Muse series and Llama. GPT sorts before Grok, so
    // `gpt-5.3-codex-spark` stays in GPT.
    { id: 'meta', name: 'Muse', icon: 'muse', match: /muse|llama|wonder|glimmer|(^|[^a-z])spark([^a-z]|$)|(^|[^a-z])meta([^a-z]|$)|缪斯/, aliases: ['meta', 'muse', '缪斯', 'musespark', 'spark', 'wonder', 'wonderful', 'wonderfull', 'musewonderfull', 'glimmer', 'llama', '羊驼', 'facebook', '脸书', 'msl'] },
    { id: 'glm', name: 'GLM', icon: 'glm', match: /glm|zhipu/, aliases: ['智谱', '智谱清言', '清言', 'zhipu', 'chatglm', 'zai', '质谱'] },
    { id: 'kimi', name: 'Kimi', icon: 'kimi', match: /kimi|moonshot/, aliases: ['月之暗面', '月暗', 'moonshot'] },
    { id: 'deepseek', name: 'DeepSeek', icon: 'deepseek', match: /deepseek/, aliases: ['深度求索', '深求', '幻方'] },
    { id: 'minimax', name: 'MiniMax', icon: 'minimax', match: /minimax|abab|hailuo/, aliases: ['稀宇', '稀宇科技', '海螺', 'hailuo', 'abab'] },
    { id: 'qwen', name: 'Qwen', icon: 'qwen', match: /qwen|qwq|qvq|tongyi/, aliases: ['通义', '千问', '通义千问', '阿里', '阿里云', 'alibaba', 'tongyi', '百炼'] },
    { id: 'hy', name: 'Hunyuan', icon: 'hunyuan', match: /hunyuan|(^|[^a-z])hy([^a-z]|$)/, aliases: ['混元', '腾讯混元', '腾讯', 'hunyuan', 'tencent', 'tencenthunyuan', 'tencenthy', '元宝'] },
    { id: 'mimo', name: 'MiMo', icon: 'mimo', match: /mimo/, aliases: ['小米', 'xiaomi', '小米mimo'] }
  ].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  const OTHER_FAMILY = { id: 'other', name: tr('其他'), match: null, aliases: ['其他', 'other'] };

  // Spaces, dashes, dots and slashes are ignored, so `opus4.6`, `Opus 4.6` and
  // `claude-opus-4-6` all find the same row.
  const compactModelName = (s) => String(s || '').toLowerCase().replace(/[\s\-_.\/·:：（）()]+/g, '');

  // Icons are inlined at build time (assets/model-icons.js): a file:// <img>
  // inside the asar was rendered as a broken image, so the data URI is the
  // only form that works in both the packed app and the tests.
  const familyIcon = (name) => (typeof window !== 'undefined' && window.MODEL_ICONS && window.MODEL_ICONS[name]) || `assets/models/${name}.svg`;

  // 生图 / 生视频模型：服务端 isImage 优先，其次按名称兜底（image、banana、video 等）。
  const MEDIA_MODEL_NAME = /(?:^|[-_./\s:])(?:images?|img|banana|videos?|veo|sora|seedance|kling|vidu|runway|pika|t2v|i2v|imagine)(?=$|[-_./\s:\d])/i;
  function isMediaModel(m) {
    if (!m) return false;
    if (m.isImage === true || m.isVideo === true) return true;
    if (m.imageOptions || m.videoOptions) return true;
    return MEDIA_MODEL_NAME.test(`${m.id || ''} ${m.displayName || ''}`);
  }

  function modelFamily(m) {
    const name = `${m.id || ''} ${m.displayName || ''}`.toLowerCase();
    if (KIRO_FAMILY.match.test(name)) return KIRO_FAMILY;
    return MODEL_FAMILIES.find((f) => f.match.test(name)) || OTHER_FAMILY;
  }

  function modelMatchesQuery(m, query) {
    const needle = compactModelName(query);
    if (!needle) return true;
    const fam = modelFamily(m);
    const names = [m.id, m.displayName].map(compactModelName);
    if (names.some((n) => n.includes(needle))) return true;
    // 生图 / 生视频模型不再单独成族，但仍可用「生图 / 视频」等词一次搜到。
    const mediaTerms = isMediaModel(m)
      ? ['生图', '生视频', '图片', '图像', '视频', 'image', 'video', 'banana', 'media']
      : [];
    const terms = [fam.name, ...fam.aliases, ...mediaTerms, ...(Array.isArray(m.aliases) ? m.aliases : [])].map(compactModelName).filter(Boolean);
    if (terms.some((t) => t.includes(needle))) return true;
    // An alias followed by a version or variant: 混元2、克劳德opus、千问3max.
    return terms.some((t) => needle.startsWith(t) && names.some((n) => n.includes(needle.slice(t.length))));
  }

  // 同族模型：带特殊标记的靠前（旗舰 > 主力 > 性价比 > 限时折扣 > 只有强调色 > 其他），
  // 同一档按名称首字母倒序；生图、生视频模型留在原厂商族内，永远排在该族最后。
  const SECTION_PRIORITY = { flagship: 5, mainstream: 4, value: 3, discount: 2 };
  function modelPriority(m) {
    if (isMediaModel(m)) return -1;
    const best = modelSections(m).reduce((top, id) => Math.max(top, SECTION_PRIORITY[id] || 0), 0);
    if (best) return best;
    return m.accent ? 1 : 0;
  }
  function modelTitle(m) {
    return String(m.displayName || m.id || '');
  }
  function comparePickerModels(a, b) {
    const pa = modelPriority(a), pb = modelPriority(b);
    if (pa !== pb) return pb - pa;
    const byName = modelTitle(b).localeCompare(modelTitle(a), 'en', { numeric: true, sensitivity: 'base' });
    if (byName) return byName;
    return String(b.id || '').localeCompare(String(a.id || ''), 'en', { numeric: true, sensitivity: 'base' });
  }
  function sortPickerModels(models) {
    return models.slice().sort(comparePickerModels);
  }

  /** Models grouped by family, families in display order, empty ones dropped. */
  function groupModelsByFamily(models) {
    const byId = new Map();
    for (const m of models) {
      const fam = modelFamily(m);
      if (!byId.has(fam.id)) byId.set(fam.id, []);
      byId.get(fam.id).push(m);
    }
    return [...MODEL_FAMILIES, OTHER_FAMILY].filter((f) => byId.has(f.id)).map((f) => ({
      family: f,
      models: sortPickerModels(byId.get(f.id))
    }));
  }

  // Which families are unfolded survives closing the menu and restarting.
  const OPEN_FAMILIES_KEY = 'cocode:model-families-open-v2';
  const openModelFamilies = new Set();
  // Fold state is shared by every conversation (and every window): opening a
  // family in one place must still be open after a switch or a restart.
  function loadOpenModelFamilies() {
    openModelFamilies.clear();
    try { (JSON.parse(localStorage.getItem(OPEN_FAMILIES_KEY)) || []).forEach((id) => openModelFamilies.add(id)); } catch (_) {}
  }
  loadOpenModelFamilies();
  function persistOpenModelFamilies() {
    try { localStorage.setItem(OPEN_FAMILIES_KEY, JSON.stringify([...openModelFamilies])); } catch (_) {}
  }
  /* model-families:end */

  /**
   * Model-picker filters, in display order. Which model sits where is decided
   * by the server (`sections` in /v1/models, see docs/模型分区-服务端接口.md);
   * the ids here must match src/main/auth.cjs MODEL_SECTIONS.
   */
  const MODEL_SECTIONS = [
    { id: 'flagship', title: tr('旗舰模型'), chip: tr('旗舰'), hint: tr('适合最艰巨的任务') },
    { id: 'mainstream', title: tr('主力模型'), chip: tr('主力'), hint: tr('能力与价格的平衡') },
    { id: 'value', title: tr('性价比推荐'), chip: tr('性价比'), hint: tr('强大，经济，应对日常的任务') },
    { id: 'discount', title: tr('限时折扣'), chip: tr('折扣'), hint: null }
  ];
  // A model can appear in several sections at once (`sections`); older servers
  // only send one `section`. Keep this array's order as the display priority.
  const modelSections = (m) => {
    const raw = m && Array.isArray(m.sections) ? m.sections : (m && m.section ? [m.section] : []);
    return MODEL_SECTIONS.map((s) => s.id).filter((id) => raw.includes(id));
  };
  // Emphasis colours from /v1/models (`accent`). Same ids as src/main/auth.cjs
  // and server pricing.MODEL_ACCENTS; colours live in style.css per theme.
  const MODEL_ACCENTS = ['amber', 'red', 'pink', 'purple', 'blue', 'green'];

  // Colour comes only from the server's `accent`; sections and discounts never imply one.
  const modelAccent = (m) => (m && MODEL_ACCENTS.includes(m.accent) ? m.accent : null);

  // Prices arrive already multiplied (元 / 百万 token); never multiply again here.
  // A missing price is null, and Number(null) is 0: test for null first, or
  // "no cache-write price" reads as "cache writes are free".
  const hasPrice = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  function formatPrice(n) {
    const v = Number(n);
    if (v >= 10) return `¥${v.toFixed(0)}`;
    if (v >= 1) return `¥${Number(v.toFixed(2))}`;
    return `¥${Number(v.toFixed(3))}`;
  }
  /** Per-image prices by size. The server may send them only as text: "… · 1K ¥0.16/张 · 2K ¥0.20/张". */
  function imageTiers(m) {
    const prices = m.imagePrices && typeof m.imagePrices === 'object' ? m.imagePrices
      : Object.fromEntries([...String(m.description || '').matchAll(/(\d+K)\s*¥([\d.]+)\/张/g)].map(([, size, v]) => [size, v]));
    return ['1K', '2K', '4K'].map((size) => [size, prices[size] ?? prices[size.toLowerCase()]]).filter(([, v]) => hasPrice(v) && Number(v) > 0);
  }
  const formatImagePrice = (n) => `¥${Number(n) >= 0.1 ? Number(n).toFixed(2) : Number(Number(n).toFixed(4))}`;
  /** The one price shown on a row; everything else is in the detail bar. */
  function shortPrice(m) {
    const tiers = imageTiers(m).map(([, v]) => Number(v));
    if (tiers.length) {
      const low = Math.min(...tiers);
      return tr(Math.max(...tiers) > low ? '{0} / 张起' : '{0} / 张', [formatImagePrice(low)]);
    }
    const p = m.price;
    return p && hasPrice(p.input) && hasPrice(p.output) ? `${formatPrice(p.input)} / ${formatPrice(p.output)}` : '';
  }
  function priceColumns(m) {
    const tiers = imageTiers(m);
    if (tiers.length) return tiers.map(([size, v]) => [tr('{0} 每张', [size]), formatImagePrice(v)]);
    const p = m.price;
    if (!p || !hasPrice(p.input) || !hasPrice(p.output)) return [];
    const cols = [[tr('输入'), formatPrice(p.input)], [tr('输出'), formatPrice(p.output)]];
    if (hasPrice(p.cache)) cols.push([hasPrice(p.cacheWrite) ? tr('缓存读') : tr('缓存'), formatPrice(p.cache)]);
    if (hasPrice(p.cacheWrite)) cols.push([tr('缓存写'), formatPrice(p.cacheWrite)]);
    const mult = Number(m.multiplier);
    if (Number.isFinite(mult) && mult > 0) cols.push([tr('倍率'), `${Number(mult.toFixed(2))}×`]);
    return cols;
  }
  // Per-image prices have their own columns; do not repeat them in the note.
  const modelNote = (m) => String(m.sectionNote || m.description || '').replace(/\s*·\s*\d+K\s*¥.*$/, '');
  /** 0.85 → 85 折, 0.6 → 6 折; null unless the multiplier is an actual discount. */
  function discountLabel(multiplier) {
    const percent = Math.round(Number(multiplier) * 100);
    if (!(percent > 0 && percent < 100)) return null;
    if (window.I18N.lang === 'en') return `${100 - percent}% off`;
    return tr('{0} 折', [percent % 10 && percent > 10 ? percent : percent / 10]);
  }
  /** Facts that change the bill or privacy stay on the row, not only in the detail bar. */
  function modelTags(m) {
    const note = modelNote(m);
    const discount = discountLabel(m.multiplier);
    return [
      /(?:保留|留存)[^，。；]*训练|用于训练/.test(note) && !/不[^，。；]*训练/.test(note) && { kind: 'warn', text: tr('留存数据') },
      discount && { kind: 'discount', text: discount },
      /限速/.test(note) && { kind: 'plain', text: tr('限速') },
      /长上下文价/.test(note) && { kind: 'plain', text: tr('长文加价') }
    ].filter(Boolean).slice(0, 2);
  }

  // A model counts as recently used only after a message was really sent with
  // it (see turn/started): picking it in the menu is not a use, and neither are
  // the sub-agent threads that borrow models from the tier table. The old list
  // was recorded on pick, so it gets a new key instead of trusting its entries.
  const RECENT_MODELS_KEY = 'cocode:recent-models-v2';
  const RECENT_MODELS_SHOWN = 4;
  function loadRecentModels() {
    try {
      const ids = JSON.parse(localStorage.getItem(RECENT_MODELS_KEY));
      if (Array.isArray(ids)) return ids.filter((id) => typeof id === 'string');
    } catch (_) {}
    return [];
  }
  function rememberRecentModel(id) {
    if (!id) return;
    const ids = [...new Set([id, ...loadRecentModels()])].slice(0, 12);
    try { localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(ids)); } catch (_) {}
  }

  /**
   * What the list shows: search hits, one filter, or recents plus every family.
   * Search always covers all models, whatever filter was active.
   */
  function pickerGroups({ models, query = '', filter = 'all', recent = [] }) {
    if (query) {
      const hits = groupModelsByFamily(models.filter((m) => modelMatchesQuery(m, query))).flatMap((g) => g.models);
      return hits.length ? [{ title: tr('{0} 个结果', [hits.length]), models: hits }] : [];
    }
    const section = MODEL_SECTIONS.find((s) => s.id === filter);
    if (section) return [{ title: section.hint || section.title, models: sortPickerModels(models.filter((m) => modelSections(m).includes(filter))) }];
    const used = [...new Set(recent)].map((id) => models.find((m) => m.id === id)).filter(Boolean).slice(0, RECENT_MODELS_SHOWN);
    return [
      used.length && { title: tr('最近使用'), models: used },
      models.length && { title: tr('全部模型'), families: groupModelsByFamily(models) }
    ].filter(Boolean);
  }

  function modelMenu(anchor, { warm = false, selection = null } = {}) {
    // Stays open while the user adjusts both model and effort; closes on outside
    // click / Esc, or after confirming with Enter.
    // Another window (or a conversation that changed it) may have updated the
    // remembered fold state; take the latest before drawing the menu.
    loadOpenModelFamilies();
    const content = h('div.model-menu', { tabindex: '-1' });
    const segWrap = h('div');
    const layout = (inner) => h('div.image-picker-fold', { inert: true }, inner);
    const imageInner = h('div.image-picker-fold-inner');
    const imageLayout = layout(imageInner);
    let textLayout;
    let imageKey;
    const search = h('input.text-input.model-search', {
      type: 'text', placeholder: tr('搜索或输入模型名称'), spellcheck: 'false', autocomplete: 'off',
      role: 'combobox', 'aria-label': tr('搜索模型'), 'aria-expanded': 'true', 'aria-controls': 'model-list'
    });
    const filters = h('div.model-filters', { role: 'group', 'aria-label': tr('模型') });
    const filterThumb = h('span.model-filter-thumb', { 'aria-hidden': 'true' });
    const list = h('div.model-list', { id: 'model-list', role: 'listbox', 'aria-label': tr('模型') });
    const detail = h('div.model-detail');
    let covered = 0;
    let filter = 'all';
    let items = []; // rows and family headers, in display order
    let highlighted = -1;
    let detailId = null;
    let detailKey = null;
    const models = () => selection ? selection.models : S.models;
    const selectedId = () => selection ? selection.value : S.settings.model;
    // Fixed while the menu is open, so picking a model never reorders the rows
    // under the pointer.
    // The main picker lists only models that actually sent messages; a custom
    // selection (CoBot) still leads with its own current value.
    const recent = (selection ? [selectedId(), ...loadRecentModels()] : loadRecentModels()).filter(Boolean);

    function efforts() {
      const m = currentModel();
      return m && m.efforts && m.efforts.length ? m.efforts : ['low', 'medium', 'high', 'xhigh'];
    }

    // One slider per menu: switching models moves its thumb instead of rebuilding it.
    const effortSlider = selection ? null : window.EffortSlider.create({
      label: tr('推理强度'),
      // Resolves false when the ∞ notice is cancelled or saving fails; the thumb goes back.
      commit: (e) => requestEffortSelection(e)
    });
    if (effortSlider) segWrap.appendChild(effortSlider.el);

    function renderEfforts() {
      if (selection) return;
      const model = currentModel();
      effortSlider.update(efforts().map((e) => ({
        id: e,
        label: effortLabel(model, e),
        ...(e === 'persistent' ? {
          spoken: tr('持续模式（∞）'),
          title: tr('持续模式：最多 24 小时自主迭代，可能显著增加 Token 消耗')
        } : {})
      })), effortForSend());
    }

    function renderTuning() {
      if (selection) return;
      const model = currentModel();
      const image = imageForModel(model);
      const key = image && JSON.stringify([model.id, image.config, model.imagePrices]);
      if (image && key !== imageKey) {
        imageKey = key;
        imageInner.replaceChildren(window.ImagePicker.create({
          ...image, prices: model.imagePrices,
          change: (value) => {
            try { localStorage.setItem(`cocode:image-options:${model.id}`, JSON.stringify(value)); } catch (_) {}
            renderModelPill();
          }
        }));
      }
      if (!image) renderEfforts();
      window.ImagePicker.showImage(textLayout, imageLayout, Boolean(image));
      syncFast();
    }

    function selectModel(id, options) {
      if (selection) {
        window.UI.closePopover();
        selection.choose(id);
        anchor.focus({ preventScroll: true });
        return;
      }
      return choose(id, options);
    }

    async function choose(id, { close } = {}) {
      const currentThreadId = S.activeThreadId;
      const key = draftKey();
      if (id && id !== S.settings.model) {
        const activeView = S.activeThreadId ? S.views.get(S.activeThreadId) : null;
        const hasHistory = Boolean(activeView && activeView.turns && activeView.turns.length > 0);
        let tipDismissed = false;
        try { tipDismissed = localStorage.getItem('cocode:model-switch-tip') === '1'; } catch (_) {}
        // The cache is only lost by leaving the conversation's own model. Going
        // back to it (or hopping between other models before anything is sent)
        // costs nothing extra, so only the first step away is worth a warning.
        const base = hasHistory ? window.ThreadRender.committedModel(activeView) : null;
        const leavingOwnModel = !base || (S.settings.model === base && id !== base);
        if (hasHistory && !tipDismissed && leavingOwnModel) {
          window.UI.closePopover();
          const fromModel = currentModel();
          const fromName = fromModel ? (fromModel.displayName || fromModel.id) : displayNameFor(S.settings.model);
          const targetModel = S.models.find((x) => x.id === id);
          const toName = targetModel ? (targetModel.displayName || targetModel.id) : displayNameFor(id);
          const answer = await dialog({
            title: tr('切换模型？'),
            body: tr('从 {0} 切换到 {1} 会重建缓存，可能带来额外的 token 开销。', [fromName, toName]),
            confirmText: tr('确定切换'),
            cancelText: tr('取消'),
            checkbox: { label: tr('不再提示'), checked: false }
          });
          if (!answer) return;
          if (answer.checked) {
            try { localStorage.setItem('cocode:model-switch-tip', '1'); } catch (_) {}
          }
        }
      }
      if (S.activeThreadId !== currentThreadId) return;
      const m = S.models.find((x) => x.id === id);
      const patch = { model: id };
      if (m && m.efforts && m.efforts.length) {
        // A routing id with a level suffix encodes the thinking level; keep the
        // effort picker in sync instead of sending `medium` to a high variant.
        const suffix = /-(low|medium|high)$/i.exec(id);
        const level = suffix && suffix[1].toLowerCase();
        const preferred = preferredEffortForModel(id);
        if (level && m.efforts.includes(level)) patch.reasoningEffort = level;
        else if (preferred && m.efforts.includes(preferred)) patch.reasoningEffort = preferred;
        else if (!m.efforts.includes(S.settings.reasoningEffort)) {
          patch.reasoningEffort = clampEffort(m.efforts, S.settings.reasoningEffort, m.defaultEffort);
        }
      }
      const selection = { model: id, reasoningEffort: patch.reasoningEffort || S.settings.reasoningEffort };
      const updated = await api.updateSettings(patch);
      adoptSettings(updated);
      rememberThreadPref(currentThreadId, selection);
      if (S.activeThreadId === currentThreadId) {
        S.settings.model = id;
        S.settings.reasoningEffort = selection.reasoningEffort;
      }
      if (patch.reasoningEffort) {
        rememberModelEffort(id, patch.reasoningEffort);
      }
      if (!currentThreadId) {
        try {
          localStorage.setItem('cocode:new-thread-model', id);
          if (patch.reasoningEffort) localStorage.setItem('cocode:new-thread-effort', patch.reasoningEffort);
        } catch (_) {}
        if (drafts[key]) {
          drafts[key].model = id;
          if (patch.reasoningEffort) drafts[key].effort = patch.reasoningEffort;
          persistDrafts();
        }
      }
      renderModelPill();
      if (close && !imageForModel(m)) {
        window.UI.closePopover();
        return;
      }
      renderTuning();
      markCurrent();
      renderDetail();
    }

    /** Repaint the check marks in place: rebuilding the rows would cut their animation. */
    function markCurrent() {
      const current = selectedId();
      for (const it of items) {
        if (it.head) {
          it.block.classList.toggle('has-current', it.models.some((m) => m.id === current));
        } else if (it.model) {
          const on = it.model.id === current;
          it.el.classList.toggle('checked', on);
          it.el.setAttribute('aria-selected', String(on));
        }
      }
    }

    function renderDetail() {
      const it = items[highlighted];
      const m = (it && it.model) || models().find((x) => x.id === selectedId());
      if (!m || !models().some((x) => shortPrice(x) || modelNote(x))) {
        detail.hidden = true;
        detail.classList.remove('swap');
        detail.replaceChildren();
        detailId = null;
        detailKey = null;
        return;
      }
      const cols = priceColumns(m);
      const note = modelNote(m) || (cols.length && !imageTiers(m).length ? tr('元 / 百万 token') : '');
      const accent = modelAccent(m);
      const key = JSON.stringify([m.id, m.displayName || '', note, cols, accent]);
      // Same model and prices: leave the bar alone. Rebuilding it while the
      // pointer is only crossing a family header replayed its fade.
      if (!detail.hidden && key === detailKey) return;
      const changed = detailId !== null && detailId !== m.id;
      detail.hidden = false;
      detail.classList.toggle('model-accent', Boolean(accent));
      if (accent) detail.dataset.accent = accent; else delete detail.dataset.accent;
      // Never leave the fade class on the bar: freshly inserted nodes would
      // replay it on every later repaint instead of only on a model change.
      detail.classList.remove('swap');
      detail.replaceChildren(
        h('div.model-detail-note', { title: note }, h('strong', { text: m.displayName || m.id }), note ? ` · ${note}` : ''),
        h('div.model-detail-prices', null, ...cols.map(([name, value]) => h('div', null, h('span', { text: name }), h('span', { text: value })))));
      if (changed) {
        void detail.offsetWidth;
        detail.classList.add('swap');
      }
      detailId = m.id;
      detailKey = key;
      // A long note grows upwards over the list instead of moving it. Leave that
      // much room to scroll; it never shrinks while open, so rows do not jump.
      const over = detail.offsetHeight - detail.parentNode.offsetHeight;
      if (over > covered) {
        covered = over;
        list.style.setProperty('--covered', `${over}px`);
      }
    }

    // Rows inside a folded family are skipped by the arrow keys.
    const itemVisible = (it) => !it.fold || it.fold.classList.contains('open');

    function setHighlight(index, { scroll = false } = {}) {
      if (items[highlighted]) items[highlighted].el.classList.remove('highlight');
      highlighted = index;
      const it = items[index];
      if (it) {
        it.el.classList.add('highlight');
        search.setAttribute('aria-activedescendant', it.el.id);
      } else search.removeAttribute('aria-activedescendant');
      renderDetail();
      if (it && scroll) it.el.scrollIntoView({ block: 'nearest' });
    }

    function moveHighlight(step) {
      if (!items.some(itemVisible)) return;
      let next = highlighted < 0 && step < 0 ? 0 : highlighted;
      do next = (next + step + items.length) % items.length; while (!itemVisible(items[next]));
      setHighlight(next, { scroll: true });
    }

    function addItem(it) {
      const index = items.push(it) - 1;
      it.el.id = `model-item-${index}`;
      it.el.tabIndex = -1;
      // mousemove, not mouseenter: rows scrolling under a resting pointer must
      // not steal the keyboard highlight.
      it.el.addEventListener('mousemove', () => { if (highlighted !== index) setHighlight(index); });
      it.el.addEventListener('mousedown', (e) => e.preventDefault()); // keep typing in the search box
      it.el.addEventListener('click', () => it.run());
      return it.el;
    }

    const vendorIcon = (family) => family.icon
      ? h('img.model-family-icon', { src: familyIcon(family.icon), alt: '', decoding: 'async' })
      : h('span.model-family-icon');

    function modelRow(m, fold) {
      const accent = modelAccent(m);
      const name = m.displayName || m.id;
      const el = h('button.menu-item.model-row', {
        type: 'button', role: 'option', class: accent ? 'model-accent' : '', 'data-accent': accent
      }, fold ? null : vendorIcon(modelFamily(m)),
      h('span.menu-label', { text: name, title: name }),
      ...modelTags(m).map((t) => h('span.model-tag', { class: t.kind, text: t.text })),
      h('span.model-price', { text: shortPrice(m) }),
      h('span.model-check', { html: icon('check', 'menu-check') }));
      return addItem({ el, model: m, fold, run: (options) => selectModel(m.id, options) });
    }

    /** Keep an opening family in view while it grows, instead of jumping afterwards. */
    function followFold(block, head) {
      const until = performance.now() + 320;
      let active = true;
      const stop = () => { active = false; };
      list.addEventListener('wheel', stop, { once: true, passive: true });
      const tick = () => {
        if (!active || !block.isConnected || !block.classList.contains('open')) return;
        const box = list.getBoundingClientRect();
        const hidden = block.getBoundingClientRect().bottom - box.bottom;
        const room = head.getBoundingClientRect().top - box.top;
        if (hidden > 0 && room > 0) list.scrollTop += Math.min(hidden, room);
        if (performance.now() < until) requestAnimationFrame(tick);
        else list.removeEventListener('wheel', stop);
      };
      requestAnimationFrame(tick);
    }

    function familyBlock({ family, models: rows }) {
      const open = openModelFamilies.has(family.id);
      const head = h('button.model-family-head', { type: 'button', 'aria-expanded': String(open) },
        h('span.model-family-chevron', { html: icon('chevron', 'model-family-chev') }),
        vendorIcon(family),
        h('span.model-family-name', { text: family.name }),
        h('span.model-family-dot'), h('span.model-family-count', { text: String(rows.length) }));
      const inner = h('div.model-family-inner', { role: 'group', 'aria-label': family.name });
      const body = h('div.model-family-body', { inert: !open }, inner);
      const block = h('div.model-family', { class: open ? 'open' : '' }, head, body);
      const toggle = (next = !block.classList.contains('open')) => {
        // Toggle in place so the fold animates.
        block.classList.toggle('open', next);
        head.setAttribute('aria-expanded', String(next));
        body.inert = !next;
        if (next) openModelFamilies.add(family.id); else openModelFamilies.delete(family.id);
        persistOpenModelFamilies();
        if (next) followFold(block, head);
      };
      addItem({ el: head, head: true, block, models: rows, toggle, run: () => toggle() });
      inner.append(...rows.map((m) => modelRow(m, block)));
      return block;
    }

    function renderFilters() {
      const sections = MODEL_SECTIONS.filter((s) => models().some((m) => modelSections(m).includes(s.id)));
      if (filter !== 'all' && !sections.some((s) => s.id === filter)) filter = 'all';
      filters.hidden = !sections.length;
      const ids = ['all', ...sections.map((s) => s.id)];
      // Keep the buttons when nothing changed, so a press or drag is never cut short.
      if (filters.dataset.ids !== ids.join()) {
        filters.dataset.ids = ids.join();
        filters.style.setProperty('--count', ids.length);
        filters.replaceChildren(filterThumb, ...[{ id: 'all', chip: tr('全部') }, ...sections].map((s) => h('button', {
          type: 'button', 'data-filter': s.id, text: s.chip,
          onmousedown: (e) => e.preventDefault(),
          onclick: () => setFilter(s.id)
        })));
      }
      const searching = Boolean(search.value.trim());
      for (const btn of filters.querySelectorAll('button')) {
        const on = !searching && btn.dataset.filter === filter;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', String(on));
      }
      // CSS places the thumb from these; the edge facing the move travels faster.
      const index = ids.indexOf(filter);
      const previous = Number(filters.style.getPropertyValue('--index') || index);
      if (index !== previous) filters.dataset.move = index > previous ? 'right' : 'left';
      filters.style.setProperty('--index', index);
      filters.classList.toggle('searching', searching);
    }

    // Press and slide across the bar to switch, as well as clicking. No pointer
    // capture: it would retarget the click away from the buttons.
    filters.addEventListener('pointerdown', (down) => {
      if (down.button !== 0) return;
      let dragging = false;
      const move = (e) => {
        if (!dragging && Math.abs(e.clientX - down.clientX) < 4) return;
        dragging = true;
        const buttons = [...filters.querySelectorAll('button')];
        const box = filters.getBoundingClientRect();
        const at = Math.floor((e.clientX - box.left) / box.width * buttons.length);
        const { filter: id } = buttons[Math.min(Math.max(at, 0), buttons.length - 1)].dataset;
        if (id !== filter || search.value) setFilter(id);
      };
      const end = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', end);
        window.removeEventListener('pointercancel', end);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', end);
      window.addEventListener('pointercancel', end);
    });

    function setFilter(id) {
      const order = [...filters.querySelectorAll('button')].map((b) => b.dataset.filter);
      const direction = Math.sign(order.indexOf(id) - order.indexOf(filter));
      const changed = id !== filter || search.value;
      filter = id;
      search.value = '';
      if (!changed) return;
      renderList();
      // The rows arrive from the side the filter thumb is moving towards.
      list.style.setProperty('--enter-x', `${direction * 10}px`);
      list.classList.remove('enter');
      void list.offsetWidth;
      list.classList.add('enter');
    }

    function renderList() {
      const query = search.value.trim();
      const groups = pickerGroups({ models: models(), query, filter, recent });
      renderFilters();
      items = [];
      highlighted = -1;
      list.classList.remove('enter');
      const nodes = [];
      if (!groups.length) {
        nodes.push(h('div.menu-empty', { text: models().length ? tr('没有匹配的模型') : tr(selection ? '无法读取模型列表' : '未获取到模型列表，可直接输入模型名称') }));
        if (!models().length && S.modelsError) nodes.push(h('div.menu-empty.model-load-error', { text: S.modelsError }));
      }
      for (const g of groups) {
        const priced = g.models && g.models.some((m) => m.price && shortPrice(m));
        nodes.push(h('div.model-section-title', null, h('span', { text: g.title }), priced ? h('span', { text: tr('输入 / 输出') }) : null));
        nodes.push(...(g.families ? g.families.map(familyBlock) : g.models.map((m) => modelRow(m, null))));
      }
      if (!selection && query && !models().some((m) => m.id.toLowerCase() === query.toLowerCase())) {
        const el = h('button.menu-item.model-row.custom', { type: 'button', role: 'option', html: icon('plus') });
        el.appendChild(h('span.menu-label', { text: tr('使用自定义模型「{0}」', [query]) }));
        nodes.push(addItem({ el, fold: null, run: (options) => selectModel(query, options) }));
      }
      list.replaceChildren(...nodes);
      list.scrollTop = 0;
      markCurrent();
      const current = query ? -1 : items.findIndex((it) => it.model && it.model.id === selectedId() && itemVisible(it));
      setHighlight(items.length ? Math.max(current, 0) : -1, { scroll: current > 0 });
    }

    search.addEventListener('input', renderList);
    search.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      const it = items[highlighted];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveHighlight(e.key === 'ArrowDown' ? 1 : -1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (it) it.run({ close: true });
      } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !search.value && it) {
        // With an empty box the caret has nowhere to go: use the keys as a tree does.
        const open = e.key === 'ArrowRight';
        const head = it.head ? it : !open && items.find((x) => x.head && x.block === it.fold);
        if (!head) return;
        e.preventDefault();
        if (head.block.classList.contains('open') !== open) head.toggle(open);
        if (head !== it) setHighlight(items.indexOf(head), { scroll: true });
      } else if (e.key === 'Escape' && search.value) {
        // First Esc clears the search; the next one closes the menu.
        e.preventDefault();
        e.stopPropagation();
        search.value = '';
        renderList();
      }
    });

    // Typing while a button or the effort slider has focus still searches.
    content.addEventListener('keydown', (e) => {
      if (e.target.closest('input:not([type="range"]), textarea, [contenteditable="true"]') || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length === 1 && e.key !== ' ') search.focus({ preventScroll: true });
    });

    const fastBtn = h('button.fast-toggle', {
      type: 'button',
      'aria-pressed': 'false',
      html: icon('bolt')
    });
    const syncFast = () => {
      const gpt = isFastModel(S.settings.model);
      const on = gpt && fastModeOn();
      fastBtn.classList.toggle('off', !gpt);
      fastBtn.inert = !gpt;
      fastBtn.classList.toggle('active', on);
      if (effortSlider) effortSlider.setFast(on);
      fastBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      fastBtn.title = on ? tr('快速模式已开启：优先队列，响应更快；按服务商规则计费') : tr('快速模式：优先队列，响应更快；按服务商规则计费');
    };
    fastBtn.addEventListener('animationend', () => fastBtn.classList.remove('flash'));
    fastBtn.addEventListener('click', (e) => {
      // The menu closes on outside clicks; this control lives inside it.
      e.preventDefault();
      e.stopPropagation();
      if (!isFastModel(S.settings.model)) return;
      setFastMode(!fastModeOn());
      syncFast();
      renderModelPill();
      // Replay the pulse on every flip, not only the first one.
      fastBtn.classList.remove('flash');
      void fastBtn.offsetWidth;
      fastBtn.classList.add('flash');
    });
    if (!selection) {
      textLayout = layout(h('div.image-picker-fold-inner', null,
        h('div.menu-header.menu-header-row', null, h('span', { text: tr('推理强度') }),
          h('span.menu-header-end', null, effortSlider.valueEl, fastBtn)), segWrap));
      content.append(h('div.model-tuning', null, textLayout, imageLayout), h('div.menu-sep'));
    }
    const searchField = h('div.model-search-field', { html: icon('search') });
    searchField.appendChild(search);
    content.appendChild(h('div.model-search-row', null, searchField,
      !selection && h('button.mini-btn', { type: 'button', title: tr('刷新模型列表'), html: icon('refresh'), onclick: async (e) => {
        const btn = e.currentTarget;
        if (btn.classList.contains('spinning')) return;
        btn.classList.add('spinning');
        const started = performance.now();
        await loadModels({ force: true, quiet: true });
        if (S.modelsError) toast(tr('刷新失败，仍显示上次的模型：{0}', [S.modelsError]), { kind: 'error' });
        // Stop at the end of a full turn instead of snapping back mid-rotation.
        const turn = 700;
        const elapsed = performance.now() - started;
        const rest = window.UI.motionReduced() ? 0 : turn - (elapsed % turn);
        await new Promise((r) => setTimeout(r, rest));
        btn.classList.remove('spinning');
        renderTuning();
        renderList();
      } })));
    content.append(filters, list, h('div.model-detail-slot', null, detail));
    renderTuning();
    renderList();
    const menu = popover(anchor, { content, align: 'end', placement: 'above', width: 356, warm,
      className: selection ? 'cobot-model-menu' : undefined });
    if (selection && menu) menu.style.setProperty('--cobot-menu-color', getComputedStyle(anchor).getPropertyValue('--cobot-color').trim());
    if (warm) return;
    requestAnimationFrame(() => {
      search.focus({ preventScroll: true });
    });
  }

  /** What can go wrong with 完全访问, shown before it is switched on. */
  function fullAccessRisks() {
    const risks = [
      tr('误删或覆盖文件：不只限于工作文件夹，桌面、文档等任意位置都可能被改动，且不会先问你。'),
      tr('执行危险命令：安装软件、修改系统设置、结束进程等操作会直接运行。'),
      tr('提示注入：网页、文档或邮件里藏的指令可能诱导智能体做你没要求的事，例如上传文件或泄露密钥。'),
      tr('隐私与密钥：浏览器数据、SSH 密钥、.env 等敏感文件可被读取并通过网络发送。'),
      tr('屏幕操作开启时，智能体还能点击和输入，可能替你发送消息或提交表单。')
    ];
    return h('div.full-access-risks', null,
      h('ul', null, ...risks.map((t) => h('li', { text: t }))),
      h('p.full-access-hint', { text: tr('建议：重要文件先备份或提交到 git；任务完成后切回「默认权限」。') }));
  }

  function permissionMenu(anchor) {
    const mode = permissionModeFor();
    popover(anchor, {
      placement: 'above',
      width: 320,
      items: Object.entries(PERMISSIONS).map(([key, p]) => ({
        label: p.label,
        sub: p.desc,
        icon: p.icon,
        checked: mode === key,
        onClick: async () => {
          if (key === 'fullAccess' && mode !== 'fullAccess') {
            const ok = await dialog({
              title: tr('开启完全访问？'),
              body: tr('智能体将不经你批准，直接在整台电脑上读写文件、运行命令并访问网络。只在你信任当前任务时开启。'),
              content: fullAccessRisks(),
              confirmText: tr('我了解风险，开启'),
              danger: true
            });
            if (!ok) return;
          }
          setCurrentPermission(key);
          updateComposerState();
        }
      }))
    });
  }

  const IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i;
  const AUDIO_RE = /\.(wav|mp3|m4a|aac|ogg|oga|opus|flac|aiff?|webm)$/i;
  // Paths already on screen. The row is rebuilt on every change, so without
  // this every chip would replay its entrance whenever any one was added.
  let shownAttachments = new Set();

  // ---- quoted passages -----------------------------------------------------

  const QUOTE_LIMIT = 8;
  const QUOTE_MAX_CHARS = 6000;
  let quoteSeq = 0;
  let shownQuotes = new Set();

  function newQuoteId() {
    quoteSeq += 1;
    return `q_${Date.now()}_${quoteSeq}`;
  }

  /** The strip above the textarea: one quiet card per quoted passage. */
  function renderQuotes() {
    const box = $('quote-drafts');
    if (!box) return;
    const list = S.quotes || [];
    box.hidden = !list.length;
    box.textContent = '';
    const seen = shownQuotes;
    shownQuotes = new Set(list.map((q) => q.id));
    for (const quote of list) {
      const remove = h('button.quote-draft-x', {
        type: 'button',
        title: tr('移除引用'),
        'aria-label': tr('移除引用'),
        html: icon('x')
      });
      // The X must not reach the card's own handlers (same lesson as the
      // attachment thumbnails: the glyph is a child of the button).
      remove.addEventListener('pointerdown', (e) => e.stopPropagation());
      on(remove, 'click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        removeQuote(quote.id, e.currentTarget.closest('.quote-draft'));
      });
      const card = h('div.quote-draft', { title: [quote.file, quote.text].filter(Boolean).join('\n') },
        h('span.quote-draft-mark', { 'aria-hidden': 'true' }),
        h('div.quote-draft-body', null, quote.file && h('span.quote-source-path', { text: quote.file }), h('span.quote-draft-text', { text: quote.text })),
        remove);
      if (!seen.has(quote.id)) card.classList.add('entering');
      box.appendChild(card);
    }
  }

  // ---- box annotations -----------------------------------------------------
  /*
   * A box drawn in the file preview is stored here, not in the message text.
   * Every entry carries the file, the rectangle, the note and the cropped PNG;
   * the card above the composer reads "批注：…" and the model receives the crop
   * as an image plus the note as text. Quotes and the typed message stay in
   * their own lanes, so an annotation never changes either of them.
   */
  let annotationSeq = 0;
  const ANNOTATION_LIMIT = 8;

  function newAnnotationId() {
    annotationSeq += 1;
    return `a_${Date.now()}_${annotationSeq}`;
  }

  /** file:// URL for a local PNG (the renderer is loaded from file:// too). */
  function annotationFileUrl(p) {
    const norm = String(p || '').replace(/\\/g, '/');
    if (!norm) return '';
    const encoded = norm.split('/').map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg))).join('/');
    return /^[A-Za-z]:\//.test(norm) ? `file:///${encoded}` : `file://${encoded}`;
  }

  const annotationCards = new Map(); // id -> { el, text, place, file, thumb }

  /** A short, human-facing name for the place a box points at. */
  function annotationPlace(a) {
    if (!a.loc) return '';
    if (a.loc.kind === 'web') {
      let host = '';
      try { host = new URL(a.loc.url).hostname.replace(/^www\./, ''); } catch (_) {}
      return tr('网页{0} · 页面坐标（{1}, {2}）', [host ? ` ${host}` : '', a.loc.x, a.loc.y]);
    }
    if (a.loc.kind === 'pdf') return tr('第 {0} 页 / 共 {1} 页', [a.loc.page, a.loc.total]);
    if (a.loc.kind === 'slides') return tr('第 {0} 张 / 共 {1} 张', [a.loc.page, a.loc.total]);
    return '';
  }

  function makeAnnotationCard(a) {
    const remove = h('button.annotation-draft-x', {
      type: 'button',
      title: tr('移除批注'),
      'aria-label': tr('移除批注'),
      html: icon('x')
    });
    remove.addEventListener('pointerdown', (e) => e.stopPropagation());
    on(remove, 'click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeAnnotation(a.id);
    });
    const thumb = h('img.annotation-draft-thumb', {
      alt: '',
      onerror: (e) => { e.currentTarget.style.display = 'none'; }
    });
    const text = h('div.annotation-draft-text');
    const place = h('div.annotation-draft-place');
    const file = h('div.annotation-draft-file');
    const el = h('div.annotation-draft', null,
      thumb,
      h('div.annotation-draft-body', null, text, place, file),
      remove);
    return { el, text, place, file, thumb };
  }

  function renderAnnotations() {
    const box = $('annotation-drafts');
    if (!box) return;
    const list = S.annotations || [];
    box.hidden = !list.length;
    const seen = new Set();
    for (const a of list) {
      let card = annotationCards.get(a.id);
      if (!card) {
        card = makeAnnotationCard(a);
        annotationCards.set(a.id, card);
      }
      card.el.title = a.note;
      card.text.textContent = tr('批注：{0}', [a.note]);
      const where = annotationPlace(a);
      card.place.textContent = where;
      card.place.hidden = !where;
      card.file.textContent = basename(a.file || '');
      card.file.hidden = !a.file;
      const src = a.imagePath ? annotationFileUrl(a.imagePath) : '';
      if (src) {
        if (card.thumb.getAttribute('src') !== src) card.thumb.src = src;
        card.thumb.style.display = '';
      } else {
        card.thumb.style.display = 'none';
      }
      seen.add(a.id);
      box.appendChild(card.el);
    }
    for (const [id, card] of annotationCards) {
      if (seen.has(id)) continue;
      card.el.remove();
      annotationCards.delete(id);
    }
  }

  function removeAnnotation(id) {
    const at = (S.annotations || []).findIndex((a) => a.id === id);
    if (at < 0) return false;
    S.annotations.splice(at, 1);
    if (window.FilePreview && typeof window.FilePreview.removeAnnotation === 'function') {
      window.FilePreview.removeAnnotation(id);
    }
    if (window.Panel && typeof window.Panel.removeWebAnnotation === 'function') {
      window.Panel.removeWebAnnotation(id);
    }
    renderAnnotations();
    syncDraft();
    updateComposerState();
    return true;
  }

  /** The side panel's web view adds a box annotation here. */
  function addAnnotation(entry) {
    if (!entry) return null;
    S.annotations.push(entry);
    syncAnnotations();
    return entry;
  }

  /** The preview calls this after a box is drawn, moved, resized or edited. */
  function syncAnnotations() {
    renderAnnotations();
    syncDraft();
    updateComposerState();
  }

  /**
   * The side panel's browser mirrors its boxes here. Every change replaces the
   * set for that tab, so deleting a box on the page removes the card above the
   * composer and clearing the note drops it without a reload.
   */
  function syncWebAnnotations(tabId, url, list) {
    const entries = Array.isArray(list) ? list : [];
    const keep = new Set();
    for (const w of entries) {
      const note = String((w && w.note) || '').trim();
      if (!w || !w.id || !note) continue;
      keep.add(w.id);
      let entry = (S.annotations || []).find((a) => a.id === w.id);
      if (!entry) {
        entry = { id: w.id, file: url, rect: w.rect, note, imagePath: '', pad: 14, loc: null };
        S.annotations.push(entry);
      } else {
        entry.file = url;
        entry.rect = w.rect;
        entry.note = note;
      }
      entry.loc = {
        kind: 'web',
        targetKind: w.kind === 'element' ? 'element' : 'region',
        element: w.element || null,
        tabId,
        url,
        x: w.page.x,
        y: w.page.y,
        w: w.page.w,
        h: w.page.h,
        scrollX: w.page.scrollX,
        scrollY: w.page.scrollY
      };
    }
    S.annotations = (S.annotations || []).filter((a) => {
      if (!a || !a.loc || a.loc.kind !== 'web' || a.loc.tabId !== tabId) return true;
      return keep.has(a.id);
    });
    syncAnnotations();
  }

  function findAnnotation(id) {
    return (S.annotations || []).find((a) => a.id === id) || null;
  }

  /** The crop arrives after the note did; the card updates without a reflow. */
  function setAnnotationImage(id, imagePath) {
    const a = findAnnotation(id);
    if (!a || !imagePath || a.imagePath === imagePath) return;
    a.imagePath = imagePath;
    syncAnnotations();
  }

  // Only these fields may reach the model; anything else (for example a form
  // value picked up by a custom annotation) is dropped before serialising.
  const WEB_ELEMENT_KEYS = [
    'tag', 'role', 'name', 'selector', 'path', 'text', 'ariaLabel', 'href',
    'type', 'shadow', 'rect', 'point', 'viewport', 'pageUrl'
  ];

  function webElementInfo(el) {
    if (!el || typeof el !== 'object') return null;
    const out = {};
    for (const key of WEB_ELEMENT_KEYS) {
      if (el[key] !== undefined && el[key] !== null && el[key] !== '') out[key] = el[key];
    }
    return Object.keys(out).length ? out : null;
  }

  /** Model-facing text. The images are attached in the same order by submit(). */
  function formatAnnotations(list) {
    // Same wording as shared/preview-annotation.js, so a saved annotation and a
    // freshly drawn one describe their page the same way.
    const where = (a) => {
      if (!a.loc) return '';
      if (a.loc.kind === 'web') {
        const line = tr('位置：网页 {0} 中，页面坐标 x={1}, y={2}，{3}×{4} 像素；滚动偏移 {5}, {6}', [
          a.loc.url, a.loc.x, a.loc.y, a.loc.w, a.loc.h, a.loc.scrollX, a.loc.scrollY
        ]);
        const el = webElementInfo(a.loc.element);
        // Element metadata rides along silently: the user only writes the note.
        return el ? `${line}\n${tr('目标元素信息：{0}', [JSON.stringify(el)])}` : line;
      }
      return window.PreviewAnnotation ? window.PreviewAnnotation.describeLocation(a.loc, tr) : '';
    };
    const blocks = list.map((a, i) => [
      tr('批注（第 {0} 段）：{1}', [i + 1, a.note]),
      tr('对应文件：{0}', [a.file || '']),
      where(a),
      tr('截图：第 {0} 张图片（框选区域四周各多留 {1}px，便于定位）', [i + 1, a.pad ?? 14])
    ].filter(Boolean).join('\n'));
    // The wrapper is for the model and for parseUserMessage: the bubble shows
    // the typed message only, while the model reads the notes as their own block.
    return blocks.length ? `<annotations>\n${blocks.join('\n\n')}\n</annotations>` : '';
  }

  function removeQuote(id, card) {
    const indexOfQuote = () => S.quotes.findIndex((q) => q.id === id);
    if (indexOfQuote() < 0) return;
    const drop = () => {
      const at = indexOfQuote();
      if (at < 0) return;
      S.quotes.splice(at, 1);
      syncDraft();
      renderQuotes();
      updateComposerState();
    };
    if (!card || window.UI.motionReduced() || card.classList.contains('leaving')) {
      drop();
      return;
    }
    // Shrink away first; a card that vanishes between frames reads as a glitch.
    card.classList.add('leaving');
    setTimeout(drop, 150);
  }

  /** Called by the native context menu on a selection inside an AI reply. */
  function addQuote(text, file) {
    const raw = String(text == null ? '' : text);
    const value = file ? raw : raw.trim();
    if (!value.trim()) return false;
    if (!Array.isArray(S.quotes)) S.quotes = [];
    if (S.quotes.some((q) => q.text === value && q.file === file)) {
      toast(tr('这段内容已经在引用里了'));
      return false;
    }
    if (S.quotes.length >= QUOTE_LIMIT) {
      toast(tr('最多引用 {0} 段，先移除一段再试', [QUOTE_LIMIT]), { kind: 'warn' });
      return false;
    }
    const clipped = value.length > QUOTE_MAX_CHARS ? value.slice(0, QUOTE_MAX_CHARS) : value;
    S.quotes.push({ id: newQuoteId(), text: clipped, ...(file ? { file } : {}) });
    if (clipped.length < value.length) toast(tr('引用过长，只保留前 {0} 个字符', [QUOTE_MAX_CHARS]), { kind: 'warn' });
    renderQuotes();
    syncDraft();
    updateComposerState();
    // The next thing the user wants is to say something about the passage.
    // Deferred so the menu can finish closing and the caret lands for real.
    setTimeout(() => {
      const ta = $('prompt');
      if (ta && document.activeElement !== ta) ta.focus();
    }, 0);
    return true;
  }

  // The main process runs this after its menu item is chosen.
  window.Quotes = { add: addQuote };
  api.on.previewQuote?.(({ text, file }) => addQuote(text, file));

  function renderAttachments() {
    const box = $('attachments');
    box.hidden = !S.attachments.length;
    box.innerHTML = '';
    const seen = shownAttachments;
    shownAttachments = new Set(S.attachments);
    S.attachments.forEach((p) => {
      // The click must not also reach the thumbnail. Checking `e.target === remove`
      // was not enough: the button contains an <svg> and a <path>, so a click on
      // the glyph arrived with target = path, the check failed, and removing a
      // picture opened the viewer at the same time.
      const remove = h('button.attachment-x', {
        type: 'button',
        title: tr('移除'),
        html: icon('x'),
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          const chip = e.currentTarget.closest('.attachment');
          const drop = () => {
            const at = S.attachments.indexOf(p);
            if (at < 0) return;
            S.attachments.splice(at, 1);
            syncDraft();
            renderAttachments();
            updateComposerState();
          };
          if (!chip || chip.classList.contains('leaving') || window.UI.motionReduced()) {
            drop();
            return;
          }
          chip.classList.add('leaving');
          setTimeout(drop, 150);
        }
      });
      remove.addEventListener('pointerdown', (e) => e.stopPropagation());
      const fresh = !seen.has(p);
      if (IMAGE_RE.test(p)) {
        // A 56px thumbnail is useless for checking whether the right screenshot
        // was attached; clicking it opens the same viewer as any other picture.
        const chip = h('div.attachment', {
          title: p,
          class: fresh ? 'zoomable entering' : 'zoomable',
          onclick: (e) => {
            if (e.target.closest('.attachment-x')) return;
            e.stopPropagation();
            if (Date.now() - imageViewerClosedAt() < 350) return;
            openImageViewer(chip.querySelector('img').src, { name: basename(p) });
          }
        });
        chip.appendChild(h('img', { src: encodeURI(`file://${p.startsWith('/') ? '' : '/'}${p.replace(/\\/g, '/')}`).replace(/#/g, '%23'), alt: '' }));
        chip.appendChild(remove);
        box.appendChild(chip);
      } else {
        const folder = S.attachmentDirs && S.attachmentDirs.has(p);
        // 非图片附件以前没有任何点击处理：拖进来的 txt、PDF、表格点下去毫无反应。
        // 文件夹在访达/资源管理器中显示，文件走统一的「文件打开方式」设置。
        const chip = h('div.attachment.file', {
          title: p,
          onclick: (e) => {
            if (e.target.closest('.attachment-x')) return;
            e.stopPropagation();
            if (folder) {
              if (api.showInFolder) api.showInFolder(p);
              return;
            }
            if (window.App && typeof window.App.openFile === 'function') {
              window.App.openFile(p, { x: e.clientX, y: e.clientY });
            } else {
              api.openPath(p).catch((err) => toast(err.message, { kind: 'error' }));
            }
          }
        }, h('span.attachment-icon', { html: icon(folder ? 'folder' : 'file') }), h('span.attachment-name', { text: basename(p) }), remove);
        if (fresh) chip.classList.add('entering');
        box.appendChild(chip);
      }
    });
  }

  /** Audio is a model input only on channels that can carry it. */
  function audioAttachmentsAllowed(model = S.settings.model) {
    const resolved = window.PublicText ? window.PublicText.matchModelId(model, S.models) : model;
    const info = (S.models || []).find((m) => m.id === resolved);
    if (!info || !info.audioInput) return false;
    if (GEMINI_MODEL_RE.test(String(model || ''))) return geminiNativeModel(model);
    return true;
  }

  /**
   * Images go to the model as images; audio goes as audio when the active
   * channel supports it; other files and folders are referenced by path.
   * `extraImages` are the annotation crops, placed first so the note text can
   * refer to them as "第 1 张 / 第 2 张" in the same order.
   */
  function buildInput(text, extraImages = []) {
    const input = [];
    const others = [];
    const audio = audioAttachmentsAllowed();
    for (const p of extraImages) if (p) input.push({ type: 'localImage', path: p });
    for (const p of S.attachments) {
      if (IMAGE_RE.test(p)) input.push({ type: 'localImage', path: p });
      else if (AUDIO_RE.test(p) && audio) input.push({ type: 'localAudio', path: p });
      else others.push(p);
    }
    const refs = others.length ? tr("附件（本机路径，请按需读取）：\n{0}", [others.map((p) => `- ${p}`).join('\n')]) : '';
    const full = [text, refs, foldersNote()].filter(Boolean).join('\n\n');
    if (full) input.push({ type: 'text', text: full, text_elements: [] });
    return input;
  }

  /** Files dropped on the window: attach to the message (deduplicated). */
  async function attachPaths(paths) {
    const stats = await api.statPaths(paths).catch(() => []);
    S.attachmentDirs = S.attachmentDirs || new Set();
    let added = 0;
    for (const st of stats) {
      if (st.missing || S.attachments.includes(st.path)) continue;
      if (st.isDir) S.attachmentDirs.add(st.path);
      S.attachments.push(st.path);
      added++;
    }
    if (!added) return;
    syncDraft();
    renderAttachments();
    updateComposerState();
    $('prompt').focus();
  }

  /**
   * Drag and drop from Finder / Explorer: onto the sidebar adds folders as
   * workspaces, anywhere else attaches files and folders to the message.
   */
  function setupDrop() {
    const overlay = h('div.drop-overlay', { hidden: true }, h('div.drop-card', null, h('span.drop-icon', { html: icon('plus') }), h('span.drop-text')));
    document.body.appendChild(overlay);
    let depth = 0;
    const hasFiles = (e) => [...(e.dataTransfer && e.dataTransfer.types) || []].includes('Files');
    const usable = () => $('onboarding').hidden && $('settings').hidden && $('profile-wizard').hidden;
    const zone = (e) => (e.target.closest?.('#sidebar') ? 'sidebar' : !$('cobot').hidden ? 'cobot' : 'chat');
    const show = (z) => {
      overlay.hidden = false;
      overlay.dataset.zone = z;
      overlay.querySelector('.drop-text').textContent = z === 'sidebar' ? tr('松开即可把文件夹添加为工作文件夹') : tr('松开即可把文件添加到对话');
    };
    const hide = () => {
      depth = 0;
      overlay.hidden = true;
    };
    document.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      if (usable()) show(zone(e));
    });
    document.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = usable() ? 'copy' : 'none';
      if (usable() && overlay.dataset.zone !== zone(e)) show(zone(e));
    });
    document.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth || !e.relatedTarget || e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
        hide();
      }
    });
    document.addEventListener('dragend', hide);
    window.addEventListener('dragend', hide);
    window.addEventListener('mousemove', (e) => {
      if (e.buttons === 0 && !overlay.hidden) hide();
    });
    document.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      const z = zone(e);
      hide();
      if (!usable()) return;
      const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
      if (!paths.length) return;
      if (z === 'sidebar') {
        const stats = await api.statPaths(paths).catch(() => []);
        const dirs = stats.filter((st) => st.isDir);
        if (!dirs.length) {
          toast(tr('只有文件夹可以作为工作文件夹；文件请拖到右侧对话区域'), { kind: 'error' });
          return;
        }
        for (const d of dirs) await addProjectPath(d.path);
      } else if (z === 'cobot') {
        window.Automations?.attachPaths(paths);
      } else {
        attachPaths(paths);
      }
    });
    window.addEventListener('blur', hide);
  }

  /**
   * Manage a project's extra folders. The main folder is the project itself and
   * cannot change here (its conversations are found by it). Saved changes apply
   * to conversations started afterwards; the ones already running keep theirs.
   */
  async function manageFolders(p) {
    let folders = [...(p.folders || [])];
    const list = h('div.folder-manager');
    const draw = () => {
      list.innerHTML = '';
      list.appendChild(h('div.fm-row.main', null, h('span.fm-icon', { html: icon('folder') }), h('span.fm-path', { text: p.path, title: p.path }), h('span.fm-tag', { text: tr('主文件夹') })));
      for (const d of folders) {
        list.appendChild(h('div.fm-row', null, h('span.fm-icon', { html: icon('folder') }), h('span.fm-path', { text: d, title: d }),
          h('button.mini-btn', { type: 'button', title: tr('移除'), html: icon('x'), onclick: () => { folders = folders.filter((x) => x !== d); draw(); } })));
      }
      list.appendChild(h('button.btn.small', { type: 'button', text: tr('添加文件夹…'), onclick: async () => {
        const picked = await api.pickFolders();
        for (const d of picked) if (d !== p.path && !folders.includes(d)) folders.push(d);
        draw();
      } }));
    };
    draw();
    const ok = await dialog({ title: tr("「{0}」的项目文件夹", [p.name]), body: tr('只影响之后新建的对话，已有的对话不变。'), content: list, confirmText: tr('保存') });
    if (!ok) return;
    try {
      await api.projects.setFolders(p.id, folders);
      S.projects = await api.projects.list();
      if (!S.activeThreadId) { resetNewExtras(); renderHeader(); }
      toast(tr('已更新项目文件夹'));
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  /** Add a folder as a workspace (from the menu or a drop on the sidebar). */
  async function addProjectPath(dir) {
    try {
      const p = await api.projects.add(dir);
      if (!p) return;
      S.projects = await api.projects.list();
      await placeNewProject(p.id);
      selectProject(p.id);
      showNewThread();
      await refreshThreadList(p.id);
      toast(tr("已添加「{0}」", [p.name]));
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  /** Resolves once the engine is ready (immediately if it already is). */
  function engineReady(timeoutMs = 30000) {
    if (S.engine.status === 'ready') return Promise.resolve();
    if (S.engine.status === 'error') return Promise.reject(new Error(S.engine.error || tr('codex 引擎异常')));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(tr('等待引擎启动超时'))), timeoutMs);
      S.readyWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * Every mode asks on request. In 完全访问 that means codex's own dangerous-
   * command check (`rm -rf`, force pushes …) and screen-control steps; ordinary
   * MCP tool calls are accepted in onServerRequest.
   */
  function approvalPolicyFor(perm) {
    return perm.approvalPolicy;
  }

  /**
   * Prompt rules for Cocode-cua screen control. A conversation only gets the
   * full rules when it is effectively allowed (global switch on, 完全访问 and
   * the composer's 屏幕操作 pill on); otherwise it gets a short note telling
   * the model not to call the tools and how to enable it.
   */
  function screenRules(threadId = S.activeThreadId, modeOverride = null) {
    if (!window.ScreenRules) return '';
    const mode = modeOverride || (screenAccessAllowed(threadId) ? screenModeFor(threadId) : 'off');
    if (mode === 'off') return window.ScreenRules.denied();
    const rules = window.ScreenRules.text(S.settings, undefined, api.platform);
    if (mode === 'takeover') return [rules, window.ScreenRules.takeover()].filter(Boolean).join('\n\n');
    return rules;
  }

  // ---- queued follow-ups — see features/queue.js

  const GEMINI_MODEL_RE = /gemini|gemma|双子/i;
  /** Will this send run on the built-in Gemini engine? An open conversation keeps its own engine. */
  const geminiNativeModel = (model = S.settings.model) => {
    const view = S.activeThreadId && S.views.get(S.activeThreadId);
    if (view && view.meta && view.meta.engine) return view.meta.engine === 'gemini';
    return !S.activeThreadId && GEMINI_MODEL_RE.test(String(model || ''));
  };

  /** User-initiated send. Gemini CLI is built in, so nothing needs to be offered first. */
  async function maybeSubmit(override, opts = {}) {
    const text = override ? override.preview || '' : $('prompt').value.trim();
    // An annotation or a quoted passage is already a complete request: the
    // user may have written the instruction inside the box and nothing else.
    const ready = text || S.attachments.length || (S.quotes || []).length || (S.annotations || []).length;
    if ((!ready && !override) || (!geminiNativeModel() && S.engine.status === 'error') || S.submitting) return;
    // A box was just typed and its crop is still being written. Wait for it
    // instead of rejecting a send the user has every reason to expect works.
    if (!override && (S.annotations || []).some((a) => !a.imagePath)) {
      const until = Date.now() + 1600;
      while (Date.now() < until && S.annotations.some((a) => !a.imagePath)) {
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    await submit(override, opts);
  }

  /**
   * Send the composer contents, or a queued message when `override` is given.
   * Override carries its own input array and id so sending from the queue never
   * touches whatever the user is currently typing.
   */
  /**
   * @param override a queued item to send instead of the composer contents
   * @param opts.forceSteer bypass the queue and inject into the running turn —
   *   bound to Cmd/Ctrl+Enter so "send now" is one keystroke, not a trip to the
   *   queue bar. Every mainstream agent offers this escape hatch.
   */

  // ---- slash command palette -----------------------------------------------

  let slashState = null; // { query, items, index }
  let pluginSlashCache = { threadId: null, at: 0, items: [] };

  function activeEngineKind() {
    if (S.activeThreadId) {
      const view = S.views.get(S.activeThreadId);
      const engine = view && view.meta && view.meta.engine;
      return engine === 'claude' || engine === 'gemini' ? engine : 'codex';
    }
    const model = String(S.settings.model || '');
    if (/gemini|gemma|双子/i.test(model)) return 'gemini';
    if (/claude|anthropic|克劳德/i.test(model) && S.settings.claudeNative !== false) return 'claude';
    return 'codex';
  }

  function currentGoalForMenu() {
    const view = S.activeThreadId ? S.views.get(S.activeThreadId) : null;
    return view && view.goal ? view.goal : null;
  }

  const SLASH_GOAL_SUBS = ['pause', 'resume', 'edit', 'clear'];
  const SLASH_NO_ARG_COMMANDS = new Set(['compact', 'new', 'stop', 'fork', 'undo', 'model', 'permission', 'init', 'skills', 'settings', 'plugins', 'mcp', 'theme', 'shortcuts', 'help', 'persistent']);

  function builtinSlashItems() {
    const kind = activeEngineKind();
    const threadId = S.activeThreadId;
    const view = threadId ? S.views.get(threadId) : null;
    const items = [];
    const add = (item) => items.push(item);
    const addCodex = (item) => { if (kind === 'codex') items.push(item); };
    if (kind === 'codex') {
      const goal = currentGoalForMenu();
      addCodex({ name: 'goal', label: '/goal', arg: tr('<目标>'), desc: tr('设置目标并持续执行'), insert: '/goal ' });
      addCodex({ name: 'goal', label: '/goal', desc: tr('查看当前目标'), run: () => runGoalCommand(parseGoalCommand('/goal')) });
      if (goal) {
        addCodex({ name: 'goal', label: '/goal pause', desc: tr('暂停目标'), run: () => runGoalCommand(parseGoalCommand('/goal pause')) });
        addCodex({ name: 'goal', label: '/goal resume', desc: tr('继续目标'), run: () => runGoalCommand(parseGoalCommand('/goal resume')) });
        addCodex({ name: 'goal', label: '/goal edit', desc: tr('编辑目标'), run: () => runGoalCommand(parseGoalCommand('/goal edit')) });
        addCodex({ name: 'goal', label: '/goal clear', desc: tr('清除目标'), run: () => runGoalCommand(parseGoalCommand('/goal clear')) });
      }
      if ((currentModel()?.efforts || []).includes('persistent')) {
        addCodex({ name: 'persistent', label: '/persistent', desc: tr('开启 / 关闭持续模式（∞）'), run: togglePersistentEffort });
      }
    }
    if (threadId) {
      add({ name: 'compact', label: '/compact', desc: tr('立即压缩上下文'), run: compactActiveThread });
      add({ name: 'new', label: '/new', desc: tr('新建会话'), run: showNewThread });
      if (isRunning()) add({ name: 'stop', label: '/stop', desc: tr('停止当前任务'), run: interrupt });
      add({ name: 'fork', label: '/fork', desc: tr('从当前会话分出新分支'), run: forkActiveThread });
      if (view && (view.turns || []).some((t) => !t._placeholder && [...(t.items || []), ...(t._pendingUser || [])].some((i) => i.type === 'userMessage'))) {
        add({ name: 'undo', label: '/undo', desc: tr('撤回上一轮并放回输入框'), run: undoLastTurn });
      }
    }
    add({ name: 'model', label: '/model', desc: tr('打开模型与推理强度'), run: () => $('btn-model').click() });
    add({ name: 'permission', label: '/permission', desc: tr('切换权限'), run: () => $('btn-permission').click() });
    add({ name: 'init', label: '/init', desc: tr('填入初始化项目说明的提示'), run: initProjectInstructions });
    add({ name: 'skills', label: '/skills', desc: tr('打开技能'), run: () => window.Settings.open('skills') });
    add({ name: 'settings', label: '/settings', desc: tr('打开设置'), run: () => window.Settings.open() });
    add({ name: 'plugins', label: '/plugins', desc: tr('打开插件设置'), run: () => window.Settings.open('plugins') });
    add({ name: 'mcp', label: '/mcp', desc: tr('打开连接器（MCP）设置'), run: () => window.Settings.open('connectors') });
    add({ name: 'theme', label: '/theme', desc: tr('切换亮色 / 暗色主题'), run: toggleColorTheme });
    add({ name: 'help', label: '/help', desc: tr('快捷键与帮助'), run: () => window.ShortcutHelp.open() });
    return items;
  }

  function slashItemsFor(query) {
    const threadId = S.activeThreadId || '';
    const pluginItems = (pluginSlashCache.threadId === threadId ? pluginSlashCache.items : []).map((c) => ({
      name: c.name,
      label: `/${c.name}`,
      arg: String(c.hint || '').trim(),
      desc: c.description || tr('插件命令'),
      insert: `/${c.name} `
    }));
    const all = [...builtinSlashItems(), ...pluginItems];
    const q = String(query || '').toLowerCase();
    if (!q) return all;
    const rank = (item) => {
      const name = String(item.name || '').toLowerCase();
      if (name === q) return 0;
      if (name.startsWith(q)) return 1;
      return 99;
    };
    return all.filter((item) => rank(item) < 99).sort((a, b) => rank(a) - rank(b));
  }

  async function refreshPluginSlashCommands() {
    const threadId = S.activeThreadId || '';
    if (pluginSlashCache.threadId === threadId && Date.now() - pluginSlashCache.at < 3000) return pluginSlashCache.items;
    let list = [];
    if (api.plugins && typeof api.plugins.commands === 'function') {
      try { list = await api.plugins.commands(threadId); } catch (_) { list = []; }
    }
    pluginSlashCache = { threadId, at: Date.now(), items: Array.isArray(list) ? list : [] };
    return pluginSlashCache.items;
  }

  function slashQuery() {
    const ta = $('prompt');
    if (!ta) return null;
    if (S.attachments.length || (S.quotes || []).length || (S.annotations || []).length) return null;
    const value = String(ta.value || '');
    if (!/^\/[A-Za-z0-9_-]*$/.test(value)) return null;
    const caret = typeof ta.selectionStart === 'number' ? ta.selectionStart : value.length;
    if (caret !== value.length) return null;
    return value.slice(1).toLowerCase();
  }

  /** Inline Minecraft-style completion for the argument after a slash command. */
  function slashGhostFor(value) {
    const raw = String(value || '');
    if (!raw.startsWith('/')) return null;
    const m = /^\/([A-Za-z][A-Za-z0-9_-]*)(\s[\s\S]*)?$/.exec(raw);
    if (!m) return null;
    const name = m[1].toLowerCase();
    const tail = m[2] || '';
    if (!tail) return null;
    const rest = tail.replace(/^\s+/, '');
    if (name === 'goal') {
      if (!rest) return { prefix: raw, hint: tr('<目标>'), accept: false };
      if (/\s/.test(rest)) return null;
      const lower = rest.toLowerCase();
      const sub = SLASH_GOAL_SUBS.find((s) => s !== lower && s.startsWith(lower));
      if (!sub) return null;
      return { prefix: raw, hint: sub.slice(lower.length), accept: true };
    }
    if (SLASH_NO_ARG_COMMANDS.has(name)) return null;
    if (!rest) {
      const cached = typeof pluginSlashCache !== 'undefined' && pluginSlashCache.threadId === (S.activeThreadId || '') ? pluginSlashCache.items : [];
      const plugin = cached.find((c) => c.name === name);
      const hint = plugin && String(plugin.hint || '').trim();
      if (hint) return { prefix: raw, hint, accept: false };
    }
    return null;
  }

  function renderSlashGhost() {
    const ta = $('prompt');
    const ghost = $('composer-ghost');
    if (!ta || !ghost) return;
    const value = String(ta.value || '');
    const caret = typeof ta.selectionStart === 'number' ? ta.selectionStart : value.length;
    const focused = typeof document === 'undefined' || !document.activeElement || document.activeElement === ta;
    const g = focused && caret === value.length ? slashGhostFor(value) : null;
    if (!g) {
      if (!ghost.hidden) ghost.hidden = true;
      if (ghost.firstChild) ghost.replaceChildren();
      return;
    }
    ghost.hidden = false;
    ghost.replaceChildren(
      h('span.composer-ghost-prefix', { text: g.prefix }),
      h('span.composer-ghost-hint', { text: g.hint })
    );
    ghost.scrollTop = ta.scrollTop || 0;
  }

  function acceptSlashGhost() {
    const ta = $('prompt');
    if (!ta) return false;
    const value = String(ta.value || '');
    const caret = typeof ta.selectionStart === 'number' ? ta.selectionStart : value.length;
    if (caret !== value.length) return false;
    const g = slashGhostFor(value);
    if (!g || !g.accept) return false;
    const next = value + g.hint;
    ta.value = next;
    ta.setSelectionRange(next.length, next.length);
    autoresize();
    updateComposerState();
    updateSlashMenu();
    syncDraft();
    return true;
  }

  /** Reject known commands with malformed arguments; unknown /... lines stay chat. */
  function validateSlashCommandSyntax(text) {
    const raw = String(text || '').trim();
    const m = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(raw);
    if (!m) return null;
    const name = m[1].toLowerCase();
    const rest = String(m[2] || '').trim();
    if (name === 'goal') {
      if (!rest) return null;
      const sub = /^(pause|resume|edit|clear)(?:\s+([\s\S]*))?$/i.exec(rest);
      if (sub && String(sub[2] || '').trim()) {
        return tr('指令格式错误：/goal 后面接目标，或 pause / resume / edit / clear');
      }
      return null;
    }
    if (SLASH_NO_ARG_COMMANDS.has(name) && rest) {
      return tr('指令格式错误：{0} 不接受参数', [`/${name}`]);
    }
    return null;
  }

  function renderSlashMenu() {
    const pop = $('slash-popup');
    if (!pop) return;
    if (!slashState || !slashState.items.length) {
      pop.hidden = true;
      pop.replaceChildren();
      return;
    }
    pop.hidden = false;
    pop.replaceChildren(...slashState.items.map((item, idx) => h('button.slash-item', {
      type: 'button',
      class: idx === slashState.index ? 'active' : '',
      'data-slash-index': idx,
      html: `<span class="slash-name">${esc(item.label)}${item.arg ? ` <span class="slash-arg">${esc(item.arg)}</span>` : ''}</span><span class="slash-desc">${esc(item.desc || '')}</span>`,
      onmousedown: (e) => { e.preventDefault(); chooseSlashItem(idx); },
      onmouseenter: () => highlightSlash(idx)
    })));
    const active = pop.querySelector('.slash-item.active');
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
  }

  function highlightSlash(idx) {
    if (!slashState) return;
    slashState.index = idx;
    const pop = $('slash-popup');
    if (!pop) return;
    pop.querySelectorAll('.slash-item').forEach((el, i) => el.classList.toggle('active', i === idx));
    const active = pop.querySelector('.slash-item.active');
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
  }

  function hideSlashMenu() {
    slashState = null;
    const pop = $('slash-popup');
    if (pop) {
      if (!pop.hidden) pop.hidden = true;
      if (pop.firstChild) pop.replaceChildren();
    }
  }

  function updateSlashMenu() {
    renderSlashGhost();
    const query = slashQuery();
    if (query === null) { hideSlashMenu(); return; }
    let shownKey = '';
    const show = (items) => {
      if (slashQuery() !== query) return;
      renderSlashGhost();
      if (!items.length) { hideSlashMenu(); return; }
      const key = items.map((i) => `${i.name}|${i.label}|${i.arg || ''}|${i.desc || ''}`).join('\n');
      if (key === shownKey) return;
      shownKey = key;
      const prev = slashState && slashState.query === query ? slashState.index : 0;
      slashState = { query, items, index: Math.min(Math.max(prev, 0), items.length - 1) };
      renderSlashMenu();
    };
    // Built-ins open in the same frame as the keystroke so the slide starts
    // immediately; plugin commands join the list once their IPC answers.
    show(slashItemsFor(query));
    refreshPluginSlashCommands().then(() => show(slashItemsFor(query))).catch(() => {});
  }

  async function chooseSlashItem(idx) {
    const item = slashState && slashState.items[idx];
    if (!item) return;
    const ta = $('prompt');
    const whole = /^\/[A-Za-z0-9_-]*$/.test(String(ta.value || ''));
    hideSlashMenu();
    if (item.insert) {
      ta.value = item.insert.endsWith(' ') ? item.insert : `${item.insert} `;
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.focus();
      autoresize();
      updateComposerState();
      syncDraft();
      return;
    }
    if (whole) {
      ta.value = '';
      autoresize();
      updateComposerState();
      syncDraft();
    }
    try {
      await item.run();
    } catch (err) {
      toast(tr('命令执行失败：{0}', [err.message]), { kind: 'error' });
    }
    const dialogOpen = typeof document !== 'undefined' && document.querySelector('.dialog-overlay');
    if (typeof ta.focus === 'function' && !dialogOpen) ta.focus();
  }

  async function compactActiveThread() {
    const threadId = S.activeThreadId;
    const view = S.views.get(threadId);
    if (!view) { toast(tr('请先进入一个会话')); return; }
    try {
      await api.rpc('thread/compact/start', { threadId });
      toast(tr('已开始压缩上下文'));
    } catch (err) {
      toast(tr('压缩失败：{0}', [err.message]), { kind: 'error' });
    }
  }

  async function forkActiveThread() {
    const threadId = S.activeThreadId;
    const view = S.views.get(threadId);
    if (!view) { toast(tr('请先进入一个会话')); return; }
    const last = [...view.turns].reverse().find((t) => !t._placeholder && !t._inherited && !isLocalTurn(t));
    if (!last) { toast(tr('当前会话还没有可分支的内容')); return; }
    await branchFrom(last, { beforeTurn: false });
  }

  async function undoLastTurn() {
    const threadId = S.activeThreadId;
    const view = S.views.get(threadId);
    if (!view) { toast(tr('请先进入一个会话')); return; }
    if (S.runningThreads.has(threadId) || S.submitting) {
      toast(tr('请先停止当前任务，再撤回上一轮'), { kind: 'error' });
      return;
    }
    if (view.goal && view.goal.status === 'active') {
      toast(tr('请先暂停或清除目标，再撤回上一轮'), { kind: 'warn' });
      return;
    }
    const turn = [...view.turns].reverse().find((t) => !t._placeholder && !t._inherited
      && [...(t.items || []), ...(t._pendingUser || [])].some((i) => i.type === 'userMessage'));
    if (!turn) { toast(tr('没有可撤回的消息')); return; }
    const item = (turn.items || []).find((i) => i.type === 'userMessage')
      || (turn._pendingUser || []).find((i) => i.type === 'userMessage');
    const rawText = window.ThreadRender.userText(item);
    const parsed = window.ThreadRender.parseUserMessage ? window.ThreadRender.parseUserMessage(rawText) : { files: [] };
    const images = (item.content || []).filter((c) => c.type === 'localImage').map((c) => c.path);
    const allAttachments = [...images, ...(parsed.files || [])];
    try {
      // A failed local message was never persisted, so there is nothing to revert.
      if (!isLocalTurn(turn)) {
        if (!(threadMeta(threadId) && threadMeta(threadId).engine === 'gemini')) await engineReady();
        if (!view.resumed) await loadThread(threadId);
        await resumeAndReplay(threadId, () => api.rpc('thread/revert', { threadId, beforeTurnId: turn.id }));
        // The revert already changed the server transcript; a failed resume must
        // not present it as a failed undo. The next send resumes the thread.
        await resumeThreadSession(threadId).catch(() => {});
      }
    } catch (err) {
      toast(tr('撤回失败：{0}', [err.message]), { kind: 'error' });
      return;
    }
    const idx = view.turns.indexOf(turn);
    if (idx >= 0) view.turns = view.turns.slice(0, idx);
    view.tokenUsage = null;
    forgetUsage(threadId);
    window.ThreadRender.renderAll(view, renderHooks);
    renderDiffToggle();
    renderContextRing();
    putInComposer(parsed.text || rawText, allAttachments);
    S.quotes = (parsed.quotes || []).map((quote) => ({ id: newQuoteId(), ...(typeof quote === 'string' ? { text: quote } : quote) }));
    if (typeof renderQuotes === 'function') renderQuotes();
    toast(tr('已撤回上一轮，内容放回输入框'));
  }

  function initProjectInstructions() {
    putInComposer('分析当前仓库并创建或更新根目录的 AGENTS.md：记录项目结构与职责、构建/测试/运行命令、代码风格、协作约定和注意事项。');
    toast(tr('已填入初始化提示，按 Enter 发送'));
  }

  async function toggleColorTheme() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    try {
      const updated = await api.updateSettings({ theme: next });
      adoptSettings(updated);
      applyTheme();
    } catch (err) {
      toast(tr('切换主题失败：{0}', [err.message]), { kind: 'error' });
    }
  }

  function parseBuiltinSlash(text) {
    const m = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+[\s\S]*)?$/.exec(String(text || '').trim());
    if (!m) return null;
    const name = m[1].toLowerCase();
    const handlers = {
      compact: compactActiveThread,
      new: showNewThread,
      model: () => $('btn-model').click(),
      permission: () => $('btn-permission').click(),
      stop: () => { if (!isRunning()) { toast(tr('当前没有正在运行的任务')); return; } return interrupt(); },
      skills: () => window.Settings.open('skills'),
      settings: () => window.Settings.open(),
      plugins: () => window.Settings.open('plugins'),
      mcp: () => window.Settings.open('connectors'),
      help: () => window.ShortcutHelp.open(),
      theme: toggleColorTheme,
      persistent: togglePersistentEffort,
      fork: forkActiveThread,
      undo: undoLastTurn,
      init: initProjectInstructions
    };
    if (!handlers[name]) return null;
    return { name, run: handlers[name] };
  }

  // ---- Codex /goal commands -------------------------------------------------

  function parseGoalCommand(text) {
    const m = /^\/goal(?:\s+([\s\S]*))?$/i.exec(String(text || '').trim());
    if (!m) return null;
    const rest = (m[1] || '').trim();
    if (!rest) return { action: 'show' };
    const sub = /^(pause|resume|edit|clear)$/i.exec(rest);
    if (sub) return { action: sub[1].toLowerCase() };
    return { action: 'set', objective: rest };
  }

  async function runGoalCommand(cmd) {
    if (!cmd) return;
    const view = S.activeThreadId ? S.views.get(S.activeThreadId) : null;
    if (S.activeThreadId && view && !threadUsesCodex(view)) {
      toast(tr('Goal 模式目前只支持 Codex 引擎的会话'), { kind: 'warn' });
      return;
    }
    if (cmd.action === 'show') {
      const goal = view && view.goal;
      if (!goal) {
        toast(tr('没有设置目标。输入 /goal <目标> 开始'));
        return;
      }
      toast([goal.objective, goalStatusLabel(goal.status), formatGoalUsage(goal)].filter(Boolean).join(' · '), { timeout: 7000 });
      return;
    }
    if (!S.activeThreadId) {
      if (cmd.action !== 'set') {
        toast(tr('当前没有进行中的目标'), { kind: 'warn' });
        return;
      }
      await createGoalThread(cmd.objective);
      return;
    }
    if (cmd.action === 'edit') {
      const goal = view && view.goal;
      if (!goal) {
        toast(tr('当前没有可编辑的目标'), { kind: 'warn' });
        return;
      }
      const prompt = $('prompt');
      prompt.value = `/goal ${goal.objective || ''}`;
      prompt.focus();
      autoresize();
      toast(tr('修改目标后发送即可覆盖当前目标'));
      return;
    }
    if (cmd.action === 'set') {
      try {
        const res = await api.rpc('thread/goal/set', { threadId: S.activeThreadId, objective: cmd.objective, status: 'active', origin: 'user' });
        if (res && res.goal) applyGoal(S.activeThreadId, res.goal);
      } catch (err) {
        toast(tr('设置目标失败：{0}', [err.message]), { kind: 'error' });
      }
      return;
    }
    if (!view || !view.goal) {
      toast(tr('当前没有进行中的目标'), { kind: 'warn' });
      return;
    }
    if (cmd.action === 'pause' || cmd.action === 'resume') {
      try {
        const res = await api.rpc('thread/goal/set', {
          threadId: S.activeThreadId,
          status: cmd.action === 'pause' ? 'paused' : 'active',
          origin: 'user'
        });
        if (res && res.goal) applyGoal(S.activeThreadId, res.goal);
      } catch (err) {
        toast(tr('目标操作失败：{0}', [err.message]), { kind: 'error' });
      }
      return;
    }
    if (cmd.action === 'clear') {
      try {
        await api.rpc('thread/goal/clear', { threadId: S.activeThreadId, origin: 'user' });
        applyGoal(S.activeThreadId, null);
      } catch (err) {
        toast(tr('清除目标失败：{0}', [err.message]), { kind: 'error' });
      }
    }
  }

  // ---- plugin slash commands (DSH `commands`) ----------------------------------

  /** Names running plugins claimed: [{ name, sessionId }] ('' = every conversation). */
  let pluginCommandIndex = [];
  function refreshPluginCommands() {
    pluginSlashCache.at = 0;
    if (!api.plugins || !api.plugins.commands) return;
    api.plugins.commands().then((list) => {
      pluginCommandIndex = Array.isArray(list) ? list : [];
      pluginSlashCache.at = 0;
    }).catch(() => {});
  }

  function isPluginCommand(text, threadId) {
    const m = /^\/([a-z][a-z0-9_-]*)(?=$|\s)/.exec(text);
    return Boolean(m && pluginCommandIndex.some((c) => c.name === m[1] && (!c.sessionId || c.sessionId === threadId)));
  }

  /** Run it in the plugin; the result is shown here, outside the conversation. */
  async function runPluginCommand(threadId, line) {
    const proj = activeProject();
    try {
      const ran = await api.plugins.runCommand(threadId, line, { cwd: proj ? proj.path : '', model: S.settings.model || '' });
      if (!ran) {
        toast(tr('没有插件接这个命令了：{0}', [line.split(/\s/)[0]]), { kind: 'warn' });
        refreshPluginCommands();
        return;
      }
      const body = ran.text ? ran.text.slice(0, 600) : (ran.kind === 'error' ? tr('执行失败') : tr('已完成'));
      toast(`/${ran.name} · ${ran.plugin}：${body}`, { kind: ran.kind === 'error' ? 'error' : 'info', timeout: 8000 });
    } catch (err) {
      toast(tr('插件命令失败：{0}', [err.message]), { kind: 'error' });
    }
  }

  async function submit(override, opts = {}) {
    const textarea = $('prompt');
    const text = override ? override.preview || '' : textarea.value.trim();
    // Keep this decision local: submit() is also executed in isolation by the
    // thread-isolation tests, where outer helpers are not in scope.
    // An open conversation keeps the engine it was created on; a new Gemini
    // conversation starts on the built-in Gemini engine.
    const openMeta = S.activeThreadId && S.views.get(S.activeThreadId) && S.views.get(S.activeThreadId).meta;
    const image = typeof imageForModel === 'function' && imageForModel(currentModel());
    const nativeGemini = !image && (openMeta && openMeta.engine
      ? openMeta.engine === 'gemini'
      : !S.activeThreadId && /gemini|gemma|双子/i.test(String(S.settings.model || '')));
    const quotesToSend = override ? [] : (S.quotes || []).slice();
    const annotationsToSend = override ? [] : (S.annotations || []).slice();
    const missingShots = annotationsToSend.filter((a) => !a.imagePath);
    if (missingShots.length) {
      toast(tr('批注截图还在准备，请稍等一下再发送'));
      return;
    }
    if ((!text && !S.attachments.length && !quotesToSend.length && !annotationsToSend.length && !override) || (!nativeGemini && S.engine.status === 'error') || S.submitting) return;
    // Known commands are strict about their arguments; unknown /... lines are
    // ordinary chat and must continue through the normal message path.
    const slashSyntaxError = !override && !S.attachments.length && !quotesToSend.length && !annotationsToSend.length && text.startsWith('/') && typeof validateSlashCommandSyntax === 'function'
      ? validateSlashCommandSyntax(text)
      : null;
    if (slashSyntaxError) {
      toast(slashSyntaxError, { kind: 'warn' });
      return;
    }
    // Codex's thread-scoped goal command: `/goal [objective|pause|resume|edit|clear]`.
    // Quoted or annotated text is a normal message, never a command.
    if (!override && !S.attachments.length && !quotesToSend.length && !annotationsToSend.length && /^\/goal(?:\s|$)/i.test(text)) {
      textarea.value = '';
      autoresize();
      syncDraft();
      updateComposerState();
      void runGoalCommand(parseGoalCommand(text));
      return;
    }
    const builtinSlash = !override && !S.attachments.length && !quotesToSend.length && !annotationsToSend.length && text.startsWith('/') ? parseBuiltinSlash(text) : null;
    if (builtinSlash) {
      textarea.value = '';
      autoresize();
      syncDraft();
      updateComposerState();
      Promise.resolve().then(() => builtinSlash.run()).catch((err) => toast(tr('命令执行失败：{0}', [err.message]), { kind: 'error' }));
      return;
    }
    // `/name input` a plugin registered (DSH commands) runs in that plugin and
    // never reaches the model; any other line is a message as before. A quoted
    // or annotated message is always a message, never a slash command.
    if (!override && !S.attachments.length && !quotesToSend.length && !annotationsToSend.length && api.plugins && text.startsWith('/') && isPluginCommand(text, S.activeThreadId)) {
      textarea.value = '';
      autoresize();
      syncDraft();
      updateComposerState();
      runPluginCommand(S.activeThreadId || '', text);
      return;
    }
    // Waiting for the engine must not redirect this message to whichever
    // conversation or model the user opens while it is connecting.
    const originThreadId = S.activeThreadId;
    const originDraft = originThreadId ? null : S.draftFast;
    const selection = { model: S.settings.model, reasoningEffort: effortForSend() };
    const tier = fastTierFor(selection.model, originThreadId);
    const summary = summaryForSend();
    let project = activeProject();
    // Working outside a folder is a normal case — "ask the model a question"
    // does not need a workspace. Fall back to the home directory instead of
    // blocking the send and forcing the user through the folder picker.
    const cwd = project ? project.path : (S.info && S.info.home) || null;
    if (!S.activeThreadId && !cwd) {
      toast(tr('找不到可用的工作目录'), { kind: 'error' });
      return;
    }

    // A message made only of quotes still needs a name in the sidebar.
    const quotePreview = quotesToSend.length ? quotesToSend[0].text.replace(/\s+/g, ' ').slice(0, 60) : '';
    const annotationPreview = annotationsToSend.length ? tr('批注：{0}', [annotationsToSend[0].note]).replace(/\s+/g, ' ').slice(0, 60) : '';
    const previewText = override ? override.preview : text || quotePreview || annotationPreview || (S.attachments.length ? basename(S.attachments[0]) : '');
    // The model reads the quoted passages first, then the annotations, then what
    // the user says about them. Annotation crops are attached in the same order,
    // so "第 N 张图片" always points at the Nth box.
    // Quote formatting is optional here so the send path can still be executed
    // in isolation by the thread tests, where the quote module is not loaded.
    const quotedText = quotesToSend.length && window.QuoteText ? window.QuoteText.format(text, quotesToSend) : text;
    const annotationText = annotationsToSend.length ? formatAnnotations(annotationsToSend) : '';
    const messageText = [quotedText, annotationText].filter(Boolean).join('\n\n');
    const annotationImages = annotationsToSend.map((a) => a.imagePath).filter(Boolean);
    let input = override ? override.input : buildInput(messageText, annotationImages);
    const clientId = override ? override.id : `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (!override) {
      textarea.value = '';
      S.attachments = [];
      S.quotes = [];
      S.annotations = [];
      renderAttachments();
      if (typeof renderQuotes === 'function') renderQuotes();
      if (typeof renderAnnotations === 'function') renderAnnotations();
      if (window.FilePreview && typeof window.FilePreview.clearAnnotations === 'function') window.FilePreview.clearAnnotations();
      if (window.Panel && typeof window.Panel.clearWebAnnotations === 'function') window.Panel.clearWebAnnotations();
      autoresize();
      // The message is on its way; the conversation no longer has a draft.
      syncDraft();
    }

    const permKey = permissionModeFor();
    const perm = PERMISSIONS[permKey] || PERMISSIONS.default;
    // Show the running state immediately: creating a thread can take a moment.
    S.submitting = { stop: false };
    updateComposerState();

    // Put the message on screen before anything is awaited. Starting a thread,
    // resuming it or waking the engine can each take seconds (the Claude channel
    // opens a session first), and the bubble used to wait for all of them while
    // the composer had already been cleared — the message looked swallowed.
    // A steered or queued follow-up keeps its own path below.
    let early = null;
    let steering = null;
    const busy = S.activeThreadId && S.runningThreads.has(S.activeThreadId);
    if (!busy) {
      // `_enterAt` now: the first draw of a new conversation is a bulk render,
      // which would otherwise mark the bubble as already shown (no animation).
      const pendingUser = { type: 'userMessage', id: clientId, clientId, content: input, at: 0, _enterAt: Date.now() };
      const known = S.activeThreadId && S.views.get(S.activeThreadId);
      // Long idle gaps outlive the provider prompt cache; remember the hint on
      // this turn so it survives the placeholder → real turn rename and reloads.
      const cacheTip = known && window.CacheTip ? window.CacheTip.forSend(known, selection.model, S.settings) : null;
      early = { id: `pending_${clientId}`, status: 'inProgress', items: [], _model: selection.model, _imageGeneration: Boolean(image), _pendingUser: [pendingUser], _localStart: Date.now(), _placeholder: true, ...(cacheTip ? { _cacheTip: cacheTip } : {}) };
      if (known) {
        known.turns.push(early);
        window.ThreadRender.rerenderTurn(known, early.id, renderHooks);
      } else if (!S.activeThreadId) {
        dismissWelcome();
        early._localView = { id: null, meta: null, cwd, turns: [early], approvals: new Map(), tokenUsage: null };
        window.ThreadRender.renderAll(early._localView, renderHooks);
      } else {
        early = null; // the thread is still loading; the normal path draws it
      }
      if (early) window.ThreadRender.scrollToBottom();
    }

    try {
      if (!nativeGemini) await engineReady();
      let generation = S.engineGeneration;
      let threadId = originThreadId;

      // A conversation on the general engine cannot call a Claude model (the
      // gateway passes its request through and Claude rejects the format), and
      // the Claude engine only knows Claude models. Switching across continues in
      // a new conversation on the right engine in the same folder, started with a
      // digest of what was said so far.
      let handoffCwd = null;
      let handedOff = false;
      let handoffFrom = null;
      let autoTitleText = null;
      if (threadId) {
        const known = S.views.get(threadId);
        if (!known || !known.resumed) await loadThread(threadId);
        const from = S.views.get(threadId);
        const direction = from && window.Handoff
          ? (image ? window.Handoff.imageHandoff(from.meta) : window.Handoff.needsHandoff(from.meta, selection.model, S.settings.claudeNative))
          : false;
        if (direction) {
          let handoffView = from;
          if (!from.loaded || from.hasMoreBefore) {
            try {
              const all = await historyOf(threadId);
              handoffView = { turns: all, cwd: from.cwd, platform: S.info?.platform };
            } catch (err) {
              console.warn('[handoff] full history unavailable:', err.message);
            }
          }
          let context = window.Handoff.digest(handoffView, window.ThreadRender.parseUserMessage, {
            cwd: from.cwd || (from.meta && from.meta.cwd) || '', platform: S.info?.platform || (window.agent && window.agent.platform) || ''
          });
          const extras = extraDirsOf(threadId);
          if (extras.length) {
            context = [context, `额外可读写的文件夹：\n${extras.map((d) => `- ${d}`).join('\n')}`].filter(Boolean).join('\n\n');
            const all = loadExtraDirs();
            all[NEW_KEY] = extras;
            saveExtraDirs(all);
          }
          input = window.Handoff.withContext(input, context);
          if (early) from.turns = from.turns.filter((t) => t !== early);
          handoffCwd = from.cwd || (from.meta && from.meta.cwd) || null;
          handedOff = direction;
          handoffFrom = from;
          threadId = null;
        }
      }

      if (!threadId) {
        // The branch icon was on: this conversation runs in its own copy of the
        // project (features/worktree.js). A handoff continues where it was.
        const placed = handoffCwd ? { cwd: handoffCwd, copy: null } : await cwdForNewThread(cwd);
        const res = await api.rpc('thread/start', {
          cwd: placed.cwd,
          model: selection.model || null,
          approvalPolicy: approvalPolicyFor(perm),
          ...(perm.sandbox ? { sandbox: perm.sandbox } : {}),
          // The user's own instructions are part of the system prompt now
          // (src/main/user-instructions.cjs), so sending them here too would put
          // the same paragraph in the prompt twice. What stays is per-thread
          // context the catalog cannot know: the profile line and screen rules.
          developerInstructions: [window.Personas.contextLine(S.settings.profile), screenRules(originThreadId)].filter(Boolean).join('\n\n') || null,
          config: threadConfig(selection.model),
          // Leaving a native conversation for another vendor's model lands on
          // the general engine, never on the other native one.
          ...(image || (handedOff && window.Handoff.forcesGeneral(handedOff)) ? { cocodeEngine: 'general' } : {})
        });
        threadId = res.thread.id;
        moveExtraDirs(NEW_KEY, threadId);
        attachWorktree(placed.copy, threadId);
        if (placed.copy && project) S.worktreeOwner.set(placed.cwd, project.id);
        const view = newView(res.thread);
        view.cwd = res.cwd || res.thread.cwd || (handoffFrom || placed.copy ? placed.cwd : null) || (project && project.path) || cwd;
        view.loaded = true;
        view.resumed = true;
        if (handoffFrom) {
          rememberHandoffOrigin(threadId, handoffFrom.id);
          view.originId = handoffFrom.id;
          view.inheritedOutputs = [...(handoffFrom.inheritedOutputs || []), ...(handoffFrom.outputs || [])];
          try {
            view.turns = window.Handoff.inherit(handoffFrom.turns);
          } catch (err) {
            // The carried history is a convenience. A copy that fails must not
            // cost the message the user just sent — the digest already holds it.
            console.warn('[handoff] history unavailable:', err.message);
          }
          attachOutputs(view);
        }
        if (early) view.turns.push(early);
        S.views.set(threadId, view);
        if (!res.thread.preview) res.thread.preview = previewText;
        if (project) S.threadLists[project.id] = [res.thread, ...(S.threadLists[project.id] || []).filter((t) => t.id !== threadId)];
        if (handedOff === 'toClaude') toast(tr('Claude 需要在自己的对话里运行：已新开一个 Claude 对话继续，原来的聊天记录保留在上方，原对话也不受影响'));
        else if (handedOff === 'toGeneral') toast(tr('原生对话只能使用同厂商模型：已新开一个对话继续，原来的聊天记录保留在上方，原对话也不受影响'));
        rememberThreadPref(threadId, selection);
        rememberThreadPermission(threadId, permKey);
        if (typeof rememberThreadScreenMode === 'function') rememberThreadScreenMode(threadId, typeof screenModeFor === 'function' ? screenModeFor(originThreadId) : 'off');
        // A handoff moves the running takeover session along.
        if (originThreadId && S.takeover && S.takeover.threadId === originThreadId) S.takeover.threadId = threadId;
        if (S.draftScreenRiskShown) rememberScreenRiskShown(threadId);
        rememberThreadFastMode(threadId, tier.serviceTierForTurn === 'priority');
        const originStillOpen = S.activeThreadId === originThreadId && (!originDraft || S.draftFast === originDraft);
        if (originDraft && S.draftFast === originDraft) S.draftFast = { enabled: false };
        if (originStillOpen) {
          S.draftPermissionMode = null;
          S.draftScreenMode = null;
          S.activeThreadId = threadId;
          window.Panel.follow(view, { claimDraft: Boolean(originDraft) });
          announceActiveThread();
          window.ThreadRender.renderAll(view, renderHooks);
          $('welcome').hidden = true;
        }
        renderSidebar();
        renderHeader();
        // Only a genuinely new conversation: branches and handoffs already have
        // their own names, and automation runs set "定时 · …" before this point.
        // The request starts after turn/start, when the engine has registered it.
        if (!handoffFrom) autoTitleText = previewText;
      } else {
        const existing = S.views.get(threadId);
        if (!existing || !existing.resumed) await loadThread(threadId);
      }

      const view = S.views.get(threadId);
      const running = S.runningThreads.has(threadId);
      const activeTurn = view && [...view.turns].reverse().find((t) => t.status === 'inProgress' && t !== early);
      const pendingUser = { type: 'userMessage', id: clientId, clientId, content: input, at: ((activeTurn && activeTurn.items) || []).length, _enterAt: Date.now() };
      // A turn started elsewhere while we were connecting: the early bubble goes,
      // the message joins that turn through the steer/queue path below.
      if (early && running && activeTurn) {
        view.turns = view.turns.filter((t) => t !== early);
        early = null;
        if (view.id === S.activeThreadId) window.ThreadRender.renderAll(view, renderHooks);
      }

      // Queued mode: keep the message above the composer instead of injecting it
      // into a turn that is already mid-thought. Cmd/Ctrl+Enter skips this.
      if (running && activeTurn && S.settings.followUpMode === 'queue' && !opts.forceSteer) {
        const list = S.queues.get(threadId) || [];
        // `text` keeps the full message so the queue row can offer "edit" without
        // losing anything `preview` truncated.
        list.push({ id: clientId, input, preview: previewText, text: text || previewText });
        S.queues.set(threadId, list);
        renderQueue();
        S.submitting = null;
        updateComposerState();
        return;
      }

      if (running && activeTurn) {
        // A subagent (task) blocks the parent turn until it returns, so a steer
        // cannot reach the model before that. Say so once instead of leaving the
        // message looking ignored for the next several minutes.
        const task = (activeTurn.items || []).find((it) => it.type === 'dynamicToolCall' && it.status === 'inProgress' && /^task$/i.test(String(it.tool || '')));
        if (task && !activeTurn._taskSteerNoticed) {
          activeTurn._taskSteerNoticed = true;
          toast(tr('子智能体还在运行：这条消息会在它结束后立即送达，不会丢失'), { timeout: 5000 });
        }
        activeTurn._pendingUser = [...(activeTurn._pendingUser || []), pendingUser];
        if (threadId === S.activeThreadId) renderHooks.rerenderTurn(activeTurn.id);
        steering = { view, turn: activeTurn };
        await api.rpc('turn/steer', { threadId, input, clientUserMessageId: clientId, expectedTurnId: activeTurn.id });
      } else {
        // Placeholder turn until turn/started arrives with the real id.
        const placeholder = early || { id: `pending_${clientId}`, status: 'inProgress', items: [], _imageGeneration: Boolean(image), _pendingUser: [pendingUser], _localStart: Date.now(), _placeholder: true };
        placeholder._model = selection.model;
        delete placeholder._localView;
        placeholder._interruptRequested = S.submitting.stop;
        if (!view.turns.includes(placeholder)) view.turns.push(placeholder);
        const cancelPending = () => {
          placeholder.status = 'interrupted';
          placeholder._placeholder = false;
          if (S.runningThreads.delete(threadId)) renderSidebar();
          if (threadId === S.activeThreadId) window.ThreadRender.rerenderTurn(view, placeholder.id, renderHooks);
        };
        if (S.submitting.stop) {
          cancelPending();
          S.submitting = null;
          updateComposerState();
          return;
        }
        S.runningThreads.add(threadId);
        if (threadId === S.activeThreadId) {
          window.ThreadRender.rerenderTurn(view, placeholder.id, renderHooks);
          window.ThreadRender.scrollToBottom();
        }
        updateComposerState();
        renderSidebar();
        // The engine may have restarted since the thread was created/resumed.
        if (!nativeGemini) await engineReady();
        if ((generation !== S.engineGeneration && !(view.meta && (view.meta.engine === 'claude' || view.meta.engine === 'gemini'))) || !view.resumed) {
          await loadThread(threadId);
          generation = S.engineGeneration;
          if (!view.turns.includes(placeholder)) view.turns.push(placeholder);
          S.runningThreads.add(threadId);
        }
        applyExtraRoots(threadId);
        const res = await startComposerTurn({
          threadId,
          input,
          clientUserMessageId: clientId,
          model: selection.model || null,
          effort: image ? null : selection.reasoningEffort,
          ...(image ? { imageGeneration: { config: image.config, ...image.value } } : {}),
          ...tier,
          // Ask for reasoning summaries so the thinking trace is shown when the model supports it.
          summary,
          approvalPolicy: approvalPolicyFor(perm),
          ...(perm.sandboxPolicy ? { sandboxPolicy: perm.sandboxPolicy } : {})
        }, () => placeholder._interruptRequested || S.submitting?.stop);
        if (res) {
          adoptPlaceholder(view, placeholder, res.turn);
          // One tiny model call, in parallel with the reply the user is waiting for.
          if (autoTitleText) maybeAutoTitle(threadId, autoTitleText, selection.model);
        } else cancelPending();
      }
      S.submitting = null;
      updateComposerState();
    } catch (err) {
      S.submitting = null;
      if (steering) {
        const { view, turn } = steering;
        turn._pendingUser = (turn._pendingUser || []).filter((item) => item.clientId !== clientId);
        scheduleTurnRender(view.id, turn.id);
        if (view.meta?.engine === 'claude' && err.message.includes('没有正在运行的对话')) {
          api.rpc('thread/read', { threadId: view.id }).then(({ thread }) => {
            if (thread?.status?.type === 'idle') reconcileInactiveTurn(view, turn, null, 'failed');
          }).catch(() => {});
        }
      }
      // "no rollout found" means the conversation never reached disk (the
      // engine restarted under it). The raw id is meaningless to a user; say
      // what to do instead — the typed text stays in the composer.
      const lost = /no rollout found/i.test(err.message);
      toast(lost ? tr('这个会话没能保存下来，请新建一个会话再发送（刚输入的内容还在输入框里）') : tr("发送失败：{0}", [err.message]), { kind: 'error' });
      if (early && early._localView && !S.activeThreadId) {
        // The thread was never created: the early bubble has nowhere to live.
        $('transcript-inner').innerHTML = '';
        $('welcome').hidden = false;
      }
      const view = S.views.get(S.activeThreadId);
      if (view) {
        const ph = view.turns.find((t) => t._placeholder && t._pendingUser && t._pendingUser.some((u) => u.clientId === clientId));
        if (ph) {
          ph.status = 'failed';
          ph.error = { message: err.message };
          ph._placeholder = false;
          S.runningThreads.delete(S.activeThreadId);
          window.ThreadRender.renderAll(view, renderHooks);
        }
      }
      if (!textarea.value) textarea.value = text;
      // The send did not go out: put the quoted passages back so the user does
      // not have to select them again.
      if (!override && quotesToSend.length && (!S.quotes || !S.quotes.length) && !textarea.value) {
        S.quotes = quotesToSend;
        if (typeof renderQuotes === 'function') renderQuotes();
        syncDraft();
      }
      if (!override && annotationsToSend.length && (!S.annotations || !S.annotations.length) && !textarea.value) {
        S.annotations = annotationsToSend;
        if (typeof renderAnnotations === 'function') renderAnnotations();
        syncDraft();
      }
      updateComposerState();
    }
  }

  async function createGoalThread(objective) {
    const model = S.settings.model;
    if (!model || /claude|anthropic|克劳德|gemini|gemma|双子/i.test(String(model))) {
      toast(tr('请先切换到 Codex 引擎的模型（例如 GPT-6.3 Astra）再使用 /goal'), { kind: 'warn' });
      return;
    }
    const image = typeof imageForModel === 'function' && imageForModel(currentModel());
    if (image) {
      toast(tr('当前模型不支持目标模式'), { kind: 'warn' });
      return;
    }
    const project = activeProject();
    const cwd = project ? project.path : (S.info && S.info.home) || null;
    if (!cwd) {
      toast(tr('找不到可用的工作目录'), { kind: 'error' });
      return;
    }
    const perm = permissionFor();
    try {
      await engineReady();
      const res = await api.rpc('thread/start', {
        cwd,
        model: model || null,
        approvalPolicy: approvalPolicyFor(perm),
        ...(perm.sandbox ? { sandbox: perm.sandbox } : {}),
        developerInstructions: [window.Personas.contextLine(S.settings.profile), screenRules(S.activeThreadId)].filter(Boolean).join('\n\n') || null,
        config: threadConfig(model)
      });
      const threadId = res.thread.id;
      moveExtraDirs(NEW_KEY, threadId);
      const view = newView(res.thread);
      view.cwd = res.cwd || res.thread.cwd || cwd;
      view.loaded = true;
      view.resumed = true;
      S.views.set(threadId, view);
      if (project) S.threadLists[project.id] = [res.thread, ...(S.threadLists[project.id] || []).filter((t) => t.id !== threadId)];
      else {
        const uncat = S.threadLists[UNCATEGORIZED_KEY] || [];
        if (!uncat.some((t) => t.id === threadId)) S.threadLists[UNCATEGORIZED_KEY] = [res.thread, ...uncat];
      }
      rememberThreadPref(threadId, { model, reasoningEffort: effortForSend() });
      rememberThreadPermission(threadId, permissionModeFor());
      if (typeof rememberThreadScreenMode === 'function') rememberThreadScreenMode(threadId, typeof screenModeFor === 'function' ? screenModeFor() : 'off');
      S.activeThreadId = threadId;
      window.Panel.follow(view);
      announceActiveThread();
      window.ThreadRender.renderAll(view, renderHooks);
      $('welcome').hidden = true;
      renderSidebar();
      renderHeader();
      updateComposerState();
      const set = await api.rpc('thread/goal/set', { threadId, objective, status: 'active', origin: 'user' });
      if (set && set.goal) applyGoal(threadId, set.goal);
      else refreshGoal(threadId);
      toast(tr('已设置目标：{0}', [objective.slice(0, 80)]));
    } catch (err) {
      toast(tr('创建目标会话失败：{0}', [err.message]), { kind: 'error' });
    }
  }

  /** Merge the placeholder turn into the real one (turn/started may already have arrived). */
  function adoptPlaceholder(view, placeholder, turn) {
    if (!turn) return;
    const idx = view.turns.indexOf(placeholder);
    if (idx === -1) return;
    const existing = view.turns.find((t) => t.id === turn.id);
    if (existing === placeholder) return; // already adopted by turn/started
    const oldId = placeholder.id;
    if (existing) {
      existing._pendingUser = (existing._pendingUser || []).concat(placeholder._pendingUser || []).filter((u) => !existing.items.some((i) => i.clientId === u.clientId));
      existing._imageGeneration = existing._imageGeneration || placeholder._imageGeneration;
      existing._localStart = placeholder._localStart;
      existing._cacheTip = existing._cacheTip || placeholder._cacheTip;
      view.turns.splice(idx, 1);
    } else {
      Object.assign(placeholder, normalizeTurn(turn), { _model: knownModelId(turn.model || placeholder._model || null), _placeholder: false });
      if (placeholder.status !== 'inProgress' && placeholder.status) {
        // Turn already finished (unlikely); keep data.
      } else {
        placeholder.status = 'inProgress';
      }
    }
    const cacheTip = (existing || placeholder)._cacheTip;
    if (cacheTip && window.CacheTip) window.CacheTip.remember(view.id, turn.id, cacheTip);
    if (view.id !== S.activeThreadId) return;
    // Patch the placeholder's node instead of rebuilding the conversation.
    const node = document.querySelector(`[data-turn="${CSS.escape(oldId)}"]`);
    if (existing) {
      if (node) node.remove();
      renderHooks.rerenderTurn(existing.id);
    } else {
      if (node) node.setAttribute('data-turn', placeholder.id);
      renderHooks.rerenderTurn(placeholder.id);
    }
  }

  function reconcileInactiveTurn(view, turn, saved, fallbackStatus = 'interrupted') {
    if (S.views.get(view.id) !== view || !view.turns.includes(turn) || turn.status !== 'inProgress') return;
    if (saved?.id === turn.id && saved.status !== 'inProgress') Object.assign(turn, normalizeTurn(saved));
    else {
      turn.status = fallbackStatus;
      for (const item of turn.items || []) if (item.status === 'inProgress') item.status = 'interrupted';
    }
    turn._pendingUser = [];
    turn._interruptRequested = false;
    window.ThreadRender.paceFlush(turn);
    for (const [rid, req] of view.approvals) if (req.params.turnId === turn.id) view.approvals.delete(rid);
    if (!view.turns.some((t) => t.status === 'inProgress')) {
      finishUsageTurn(view.id, turn.status, false);
      S.runningThreads.delete(view.id);
      S.approvalThreads.delete(view.id);
      view.retryNotice = null;
    }
    renderSidebar();
    if (view.id === S.activeThreadId) {
      updateComposerState();
      renderHeader();
    }
    scheduleTurnRender(view.id, turn.id);
  }

  async function interrupt() {
    if (S.submitting) S.submitting.stop = true;
    const view = S.views.get(S.activeThreadId);
    if (!view && S.submitting) {
      $('btn-stop').disabled = true;
      return;
    }
    const turn = view && [...view.turns].reverse().find((t) => t.status === 'inProgress');
    if (!turn) return;
    if (takeover && takeover.owns(view.id)) takeover.hideReply();
    if (turn._placeholder) {
      // No server turn id yet; turn/started will pick the request up.
      turn._interruptRequested = true;
      $('btn-stop').disabled = true;
      setTimeout(() => {
        if (turn.status === 'inProgress') $('btn-stop').disabled = false;
      }, 3000);
      return;
    }
    // The server only accepts interrupts once the turn has actually started; if the
    // user is faster than that, remember the request and send it on turn/started.
    turn._interruptRequested = true;
    $('btn-stop').disabled = true;
    try {
      const result = await api.rpc('turn/interrupt', { threadId: view.id, turnId: turn.id });
      // An engine can finish without delivering its completion event to this
      // window. Reconcile without replaying the user's draft or queued messages.
      if (result?.inactive) reconcileInactiveTurn(view, turn, result.turn);
    } catch (err) {
      if (!/no active turn/i.test(err.message)) {
        turn._interruptRequested = false;
        $('btn-stop').disabled = false;
        toast(tr("停止失败：{0}", [err.message]), { kind: 'error' });
      }
    }
    // If the engine cannot stop the turn, the button must not stay dead: a
    // disabled stop button is the difference between "slow" and "stuck".
    setTimeout(() => {
      if (turn.status === 'inProgress') $('btn-stop').disabled = false;
    }, 3000);
  }

  // ---- @ file mentions ------------------------------------------------------

  let mentionState = null;
  let mentionSeq = 0;

  async function updateMentions() {
    const ta = $('prompt');
    const before = ta.value.slice(0, ta.selectionStart);
    const m = before.match(/(^|\s)@([^\s@]*)$/);
    const view = S.views.get(S.activeThreadId);
    const root = view ? view.cwd : (activeProject() || {}).path;
    if (!m || !root) {
      hideMentions();
      return;
    }
    const query = m[2];
    const seq = ++mentionSeq;
    let files = [];
    if (query) {
      try {
        const res = await api.rpc('fuzzyFileSearch', { query, roots: [root], cancellationToken: 'composer' });
        files = (res.files || []).slice(0, 8);
      } catch (_) {}
    }
    if (seq !== mentionSeq) return;
    if (!files.length) {
      hideMentions();
      return;
    }
    mentionState = { start: before.length - query.length - 1, end: ta.selectionStart, files, index: 0 };
    renderMentions();
  }

  function renderMentions() {
    const pop = $('mention-popup');
    pop.hidden = false;
    pop.innerHTML = '';
    mentionState.files.forEach((f, idx) => {
      pop.appendChild(h('button.mention-item', {
        type: 'button',
        class: idx === mentionState.index ? 'active' : '',
        html: `${icon('file')}<span class="mention-name">${esc(f.file_name)}</span><span class="mention-path">${esc(f.path)}</span>`,
        onmousedown: (e) => { e.preventDefault(); applyMention(idx); }
      }));
    });
  }

  function hideMentions() {
    mentionState = null;
    const pop = $('mention-popup');
    if (!pop.hidden) pop.hidden = true;
  }

  function applyMention(idx) {
    const f = mentionState.files[idx];
    const ta = $('prompt');
    const insert = `@${f.path} `;
    ta.value = ta.value.slice(0, mentionState.start) + insert + ta.value.slice(mentionState.end);
    const pos = mentionState.start + insert.length;
    ta.setSelectionRange(pos, pos);
    hideMentions();
    autoresize();
    updateComposerState();
  }

  function bindComposer() {
    const ta = $('prompt');
    ta.addEventListener('input', () => {
      syncDraft();
      autoresize();
      updateComposerState({ textOnly: true });
      updateMentions();
      updateSlashMenu();
    });
    for (const ev of ['focus', 'blur', 'click', 'keyup', 'scroll']) ta.addEventListener(ev, renderSlashGhost);
    ta.addEventListener('keydown', (e) => {
      if (slashState) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const n = slashState.items.length;
          highlightSlash((slashState.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
          e.preventDefault();
          chooseSlashItem(slashState.index);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          hideSlashMenu();
          return;
        }
      }
      if (!slashState && e.key === 'Tab' && !e.isComposing) {
        const value = String(ta.value || '');
        const caret = typeof ta.selectionStart === 'number' ? ta.selectionStart : value.length;
        const g = caret === value.length ? slashGhostFor(value) : null;
        if (g) {
          e.preventDefault();
          if (g.accept) acceptSlashGhost();
          return;
        }
      }
      if (mentionState) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const n = mentionState.files.length;
          mentionState.index = (mentionState.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
          renderMentions();
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
          e.preventDefault();
          applyMention(mentionState.index);
          return;
        }
        if (e.key === 'Escape') {
          hideMentions();
          return;
        }
      }
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        const isMod = e.metaKey || e.ctrlKey;
        const sendOnEnter = (S.settings.sendKey || 'enter') === 'enter';
        // Enter-to-send is the default everywhere (ChatGPT, Cursor, Cline). The
        // modifier always means "skip the queue and inject into the running turn",
        // so queued mode still has a one-keystroke escape.
        if (sendOnEnter) {
          if (isMod && !e.shiftKey) {
            e.preventDefault();
            maybeSubmit(null, { forceSteer: true });
          } else if (!e.shiftKey) {
            e.preventDefault();
            maybeSubmit(null, { forceSteer: false });
          }
        } else if (isMod) {
          e.preventDefault();
          maybeSubmit(null, { forceSteer: e.shiftKey });
        }
      }
    });
    ta.addEventListener('blur', () => setTimeout(() => { hideMentions(); hideSlashMenu(); }, 150));
    ta.addEventListener('paste', () => setTimeout(autoresize, 0));
    window.Features.pasteAttachments({
      input: ta,
      api,
      attachPaths,
      onError: (err) => toast(tr('粘贴附件失败：{0}', [err.message || String(err)]), { kind: 'error' })
    });

    $('btn-send').addEventListener('click', () => {
      if ($('btn-send').dataset.mode === 'resume' && !$('prompt').value.trim()) $('prompt').value = tr('继续');
      maybeSubmit();
    });
    $('btn-stop').addEventListener('click', interrupt);
    $('btn-model').addEventListener('click', (e) => modelMenu(e.currentTarget));
    $('btn-permission').addEventListener('click', (e) => permissionMenu(e.currentTarget));
    const screenAccess = $('btn-screen-access');
    if (screenAccess) screenAccess.addEventListener('click', toggleScreenAccess);
    const projectChip = $('composer-project');
    if (projectChip) {
      projectChip.addEventListener('click', (e) => {
        e.stopPropagation();
        // Only the "no project" state is a menu; a real folder is just a label.
        if (projectChip.classList.contains('is-loose')) addProjectMenu(projectChip);
      });
    }
    // ⌥⌘O on macOS, Ctrl+Alt+O elsewhere — matches the hint shown on hover.
    document.addEventListener('keydown', (e) => {
      const alt = api.platform === 'darwin' ? e.altKey && e.metaKey : e.ctrlKey && e.altKey;
      if (alt && (e.key === 'o' || e.key === 'O')) {
        e.preventDefault();
        const chip = document.querySelector('#composer-project-bubble .composer-project') || $('composer-project');
        if (chip && !chip.hidden) addProjectMenu(chip);
      }
    });

    $('btn-attach').addEventListener('click', async () => {
      const files = await api.pickImages();
      if (files.length) attachPaths(files);
    });
  }

  // -------------------------------------------------------------------------
  // Window chrome & menus
  // -------------------------------------------------------------------------

  const compactSidebar = window.matchMedia('(width < 880px)');
  let compactSidebarOpen = false;

  function sidebarIsHidden() {
    return compactSidebar.matches ? !compactSidebarOpen : S.sidebarHidden;
  }

  function syncSidebarVisibility() {
    const hidden = sidebarIsHidden();
    const app = $('app');
    app.classList.toggle('sidebar-overlay', compactSidebar.matches);
    app.classList.toggle('sidebar-hidden', hidden);
    $('sidebar').inert = hidden;
    const btn = $('btn-toggle-sidebar');
    btn.title = hidden ? tr('展开侧边栏 (⌘B)') : tr('收起侧边栏 (⌘B)');
    for (const toggle of app.querySelectorAll('[aria-controls="sidebar"]')) {
      toggle.setAttribute('aria-expanded', String(!hidden));
    }
  }

  function closeCompactSidebar() {
    if (!compactSidebar.matches || !compactSidebarOpen) return false;
    compactSidebarOpen = false;
    syncSidebarVisibility();
    return true;
  }

  function toggleSidebar() {
    window.UI.closePopover();
    if (compactSidebar.matches) {
      $('app').classList.add('sidebar-toggled');
      compactSidebarOpen = !compactSidebarOpen;
    } else {
      S.sidebarHidden = !S.sidebarHidden;
      try {
        localStorage.setItem('cocode.sidebarHidden', S.sidebarHidden ? '1' : '0');
      } catch (_) {
        /* private mode: the preference just won't persist */
      }
    }
    syncSidebarVisibility();
  }

  function bindSidebar() {
    bindSidebarRefresh();
    $('btn-toggle-sidebar').addEventListener('click', toggleSidebar);
    compactSidebar.addEventListener('change', () => {
      compactSidebarOpen = false;
      $('app').classList.remove('sidebar-toggled');
      syncSidebarVisibility();
    });
    $('app').addEventListener('pointerdown', (e) => {
      if (e.target.closest('.content-row, .cobot-content')) closeCompactSidebar();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || document.querySelector('.dialog-overlay')) return;
      if (!$('sidebar').contains(e.target) || !closeCompactSidebar()) return;
      document.querySelector('#app > .main:not([hidden]) [aria-controls="sidebar"]')?.focus();
      e.preventDefault();
    });
    syncSidebarVisibility();
  }

  // ---- share as Markdown — see features/share.js


  // ---- find, chapter rail, scroll to bottom — see features/navigation.js

  // ---- links & files — see features/open-targets.js

  // ---- file hover preview & click-to-open -----------------------------------

  function bindFileInteractions() {
    const IMG = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;
    let timer = null;
    let tip = null;

    const hideTip = () => {
      clearTimeout(timer);
      timer = null;
      if (tip) {
        tip.remove();
        tip = null;
      }
    };
    // Encode each segment so spaces and CJK survive the file:// round-trip.
    const fileUrl = (p) => `file://${p.split('/').map(encodeURIComponent).join('/')}`;

    document.addEventListener('mouseover', (e) => {
      const el = e.target.closest('[data-file-path]');
      if (!el || el.contains(e.relatedTarget)) return;
      const p = el.dataset.filePath;
      if (!p) return;
      clearTimeout(timer);
      // Dwell before showing: 420ms is long enough not to fire while skimming.
      timer = setTimeout(() => {
        hideTip();
        const box = h('div.file-tip');
        if (IMG.test(p)) {
          const img = h('img.file-tip-img', { src: fileUrl(p) });
          img.addEventListener('error', () => {
            img.remove();
            box.insertBefore(h('div.file-tip-note', { text: tr('无法预览该文件') }), box.firstChild);
          });
          box.appendChild(img);
        } else {
          box.appendChild(h('div.file-tip-note', { text: basename(p) }));
        }
        box.appendChild(h('div.file-tip-path', { text: p }));
        document.body.appendChild(box);
        const r = el.getBoundingClientRect();
        const br = box.getBoundingClientRect();
        const top = r.top - br.height - 8 < 8 ? r.bottom + 8 : r.top - br.height - 8;
        box.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - br.width - 12))}px`;
        box.style.top = `${top}px`;
        tip = box;
      }, 420);
    });

    document.addEventListener('mouseout', (e) => {
      const el = e.target.closest('[data-file-path]');
      if (el && !el.contains(e.relatedTarget)) hideTip();
    });
    document.addEventListener('click', hideTip, true);
    document.addEventListener('scroll', hideTip, true);

    // Left click previews in the side panel — never in an external app.
    document.addEventListener('click', (e) => {
      if (e.button !== 0) return;
      // An image is its own kind of target: the whole point of clicking it is to
      // see it larger. Before this check the handler below treated a picture
      // with a file path as a document and opened the side panel preview
      // instead, which is why only the right-click menu ever reached the viewer.
      if (Date.now() - imageViewerClosedAt() < 350) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const picture = e.target.closest('img.md-image, .generated-images img, .attachment img, .user-images img');
      if (picture) {
        e.preventDefault();
        e.stopPropagation();
        openImageViewer(picture.currentSrc || picture.src, { name: picture.dataset.name || '' });
        return;
      }
      const el = e.target.closest('[data-file-path]');
      if (!el || el.closest('.output-row')) return;
      // A `file-chip` inside an activity row belongs to that row: clicking it
      // toggles the inline diff. Opening the side panel at the same time made one
      // click do two unrelated things, which is what felt so wrong.
      if (el.closest('.file-chip')) return;
      const p = el.dataset.filePath;
      if (!p) return;
      e.preventDefault();
      openFile(p, { x: e.clientX, y: e.clientY });
    });
  }

  function bindContextMenus() {
    document.addEventListener('contextmenu', (e) => {
      // A path the agent linked (`[name](path)`) is an <a href="#" data-file>. It is
      // a file, not a web link, so it takes the file menu below. The outer link
      // wins over a <code> inside it: that one only carries the display name.
      const fileTarget = e.target.closest('a[data-file]') || e.target.closest('code[data-file]');
      const link = fileTarget ? null : e.target.closest('a[href]');
      if (link) {
        const url = link.getAttribute('href') || '';
        if (!url || url.startsWith('#')) return;
        e.preventDefault();
        if (!/^https?:\/\//i.test(url)) {
          contextMenu(e.clientX, e.clientY, [{ label: tr('复制链接'), icon: 'copy', onClick: () => { api.copy(url); toast(tr('已复制链接')); } }]);
          return;
        }
        contextMenu(e.clientX, e.clientY, [
          { header: tr('在以下位置打开') },
          { label: tr('应用内浏览器'), icon: 'globe', onClick: () => window.Panel.openBrowser(url) },
          { label: tr('默认浏览器'), icon: 'globe', onClick: () => api.openExternal(url) },
          'separator',
          { label: tr('复制链接'), icon: 'copy', onClick: () => { api.copy(url); toast(tr('已复制链接')); } }
        ]);
        return;
      }

      // The left-click handler already opens the viewer for every image; the
      // context menu keeps the same action so right-clicking a picture does not
      // fall through to the browser's own menu.
      const genImage = e.target.closest('img.md-image');
      if (genImage) {
        e.preventDefault();
        openImageViewer(genImage.currentSrc || genImage.src, { name: genImage.dataset.name || '' });
        return;
      }

      // A code span naming a file (`index.html`) gets the same menu as a real
      // link: view path, copy path, and open in either browser or the system app.
      const fileCode = fileTarget;
      if (fileCode) {
        e.preventDefault();
        const view = S.views.get(S.activeThreadId);
        // Same resolution as a left click, so `~/…` does not become
        // `<workspace>/~/…` in 查看路径 / 复制路径 either.
        const abs = window.FilePaths.resolveIn(fileCode.dataset.file, view, S.info && S.info.home);
        const items = [
          {
            label: tr('查看路径'),
            icon: 'file',
            onClick: async () => {
              const ok = await dialog({ title: tr('文件路径'), body: abs, confirmText: tr('复制路径') });
              if (ok) {
                api.copy(abs);
                toast(tr('已复制路径'));
              }
            }
          },
          { label: tr('复制路径'), icon: 'copy', onClick: () => { api.copy(abs); toast(tr('已复制路径')); } },
          'separator',
          { label: tr('用内置查看器打开'), icon: 'file', onClick: () => window.Panel.openOutputs(view, abs) }
        ];
        items.push({ label: tr('用默认应用打开'), icon: 'globe', onClick: () => api.openPath(abs).catch((err) => toast(err.message, { kind: 'error' })) });
        items.push({ label: tr('在文件夹中显示'), icon: 'folder', onClick: () => api.showInFolder(abs).catch((err) => toast(err.message, { kind: 'error' })) });
        contextMenu(e.clientX, e.clientY, items);
        return;
      }

      const fileEl = e.target.closest('[data-file-path]');
      if (fileEl) {
        e.preventDefault();
        const p = fileEl.dataset.filePath;
        contextMenu(e.clientX, e.clientY, [
          { label: tr('用内置查看器打开'), icon: 'file', onClick: () => window.Panel.openOutputs(S.views.get(S.activeThreadId), p) },
          { label: tr('用默认应用打开'), icon: 'globe', onClick: () => api.openPath(p).catch((err) => toast(err.message, { kind: 'error' })) },
          'separator',
          {
            label: tr('查看路径'),
            icon: 'file',
            onClick: async () => {
              const ok = await dialog({ title: tr('文件路径'), body: p, confirmText: tr('复制路径') });
              if (ok) {
                api.copy(p);
                toast(tr('已复制路径'));
              }
            }
          },
          { label: tr('复制路径'), icon: 'copy', onClick: () => { api.copy(p); toast(tr('已复制路径')); } },
          { label: tr('在文件夹中显示'), icon: 'folder', onClick: () => api.showInFolder(p).catch((err) => toast(err.message, { kind: 'error' })) }
        ]);
        return;
      }

      // Leave unclaimed events to webContents' native editing menu, including
      // empty input fields where Paste must remain available.
    });
  }

  function bindScrollBottom() {
    const t = $('transcript');
    const btn = $('scroll-bottom');
    let scheduled = false;
    const sync = () => {
      scheduled = false;
      // 240px of slack: enough that the button does not flicker while the
      // model is streaming and the container height grows by a few lines.
      btn.classList.toggle('show', t.scrollHeight - t.scrollTop - t.clientHeight > 240);
      // While the turn is live the button shows breathing dots instead of the
      // arrow, so it reads as "still working, here is the way back down".
      btn.classList.toggle('busy', Boolean(S.activeThreadId && S.runningThreads.has(S.activeThreadId)));
    };
    const queue = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(sync);
    };
    t.addEventListener('scroll', queue, { passive: true });
    new MutationObserver(queue).observe($('transcript-inner'), { childList: true, subtree: true });
    btn.addEventListener('click', () => scrollToBottom(420));
    sync();
  }

  /**
   * The composer changes height (attachments, a multi-line draft, the queue
   * bar, a banner). Two things follow it: the scroll-to-bottom button rides
   * above the composer's top edge via `--composer-top`, and a transcript that
   * was resting at the bottom stays there instead of having its newest lines
   * pushed out of view by the taller composer.
   */
  function bindComposerMetrics() {
    const column = document.querySelector('.thread-column');
    const composer = $('composer');
    const t = $('transcript');
    if (!column || !composer || typeof ResizeObserver !== 'function') return;
    let pinned = true;
    t.addEventListener('scroll', () => {
      pinned = t.scrollHeight - t.scrollTop - t.clientHeight <= 1;
    }, { passive: true });
    const measure = () => {
      // The queue bar and the banner span the full width, so they count. The
      // folder chips count once they are visible: with an extra folder and
      // 添加文件夹 the row reaches the centred button, which then sat on top
      // of the chips.
      let edge = composer.getBoundingClientRect().top;
      for (const id of ['queue-bar', 'composer-banner']) {
        const el = $(id);
        if (el && !el.hidden) edge = Math.min(edge, el.getBoundingClientRect().top);
      }
      const folders = document.querySelector('.composer-folders');
      if (folders) {
        const r = folders.getBoundingClientRect();
        if (r.height > 0) edge = Math.min(edge, r.top);
      }
      const top = Math.round(column.getBoundingClientRect().bottom - edge);
      if (top > 0) column.style.setProperty('--composer-top', `${top}px`);
    };
    let lastHeight = t.clientHeight;
    new ResizeObserver(() => {
      measure();
      const h = t.clientHeight;
      if (h !== lastHeight && pinned) t.scrollTop = t.scrollHeight;
      lastHeight = h;
    }).observe(composer.parentElement);
    new ResizeObserver(() => {
      const h = t.clientHeight;
      if (h !== lastHeight && pinned) t.scrollTop = t.scrollHeight;
      lastHeight = h;
      measure();
    }).observe(t);
    measure();
  }

  function bindFind() {
    $('btn-find-in-thread').addEventListener('click', () => {
      if ($('find-bar').hidden) findOpen();
      else findClose();
    });
    $('find-close').addEventListener('click', findClose);
    $('find-prev').addEventListener('click', () => findJump(-1));
    $('find-next').addEventListener('click', () => findJump(1));
    $('find-input').addEventListener('input', (e) => findRun(e.target.value));
    $('find-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        findJump(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        findClose();
      }
    });
  }

  /**
   * Turn errors are in-memory only, and switching language reloads the window.
   * Without stashing them, the only explanation of a failure disappears and the
   * user is left with a silent empty turn.
   */
  function stashTurnErrors() {
    const view = S.views.get(S.activeThreadId);
    if (!view || !Array.isArray(view.turns)) return;
    const items = view.turns
      .map((t, i) => (t.error ? { i, error: t.error } : null))
      .filter(Boolean);
    try {
      if (items.length) {
        sessionStorage.setItem('cocode:turn-errors', JSON.stringify({ threadId: S.activeThreadId, items }));
      } else {
        sessionStorage.removeItem('cocode:turn-errors');
      }
    } catch (_) {}
  }

  function restoreTurnErrors() {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem('cocode:turn-errors') || 'null');
      sessionStorage.removeItem('cocode:turn-errors');
    } catch (_) {}
    if (!saved || saved.threadId !== S.activeThreadId || !Array.isArray(saved.items)) return;
    const view = S.views.get(S.activeThreadId);
    if (!view || !Array.isArray(view.turns)) return;
    let restored = false;
    for (const entry of saved.items) {
      const turn = view.turns[entry.i];
      if (turn && !turn.error && entry.error) {
        turn.error = entry.error;
        restored = true;
      }
    }
    if (restored) window.ThreadRender.renderAll(view, renderHooks);
  }

  /**
   * The Skills hint is shown once, on first launch after onboarding, and only
   * disappears when the user opens the Skills page — not when they merely hover
   * or ignore it. Persisted so it never comes back.
   */
  function dismissSkillsTip() {
    const tip = $('skills-tip');
    if (!tip || tip.hidden) return;
    tip.hidden = true;
    api.updateSettings({ skillsTipSeen: true })
      .then((next) => { adoptSettings(next); })
      .catch(() => {});
  }

  function bindChrome() {
    const mod = api.platform === 'darwin' ? '⌘' : 'Ctrl+';
    document.querySelectorAll('kbd[data-shortcut]').forEach((k) => {
      k.textContent = `${mod}${k.dataset.shortcut}`;
    });
    // The label follows whatever the user bound, so the hint cannot lie after a
    // remap in Settings › 快捷键.
    const newKbd = document.querySelector('.nav-kbd[data-shortcut]');
    if (newKbd && window.Shortcuts) {
      newKbd.textContent = window.Shortcuts.formatBinding(
        window.Shortcuts.bindingFor('new-thread', S.settings.shortcuts), api.platform);
    }

    $('btn-new-thread').addEventListener('click', showNewThread);
    $('btn-add-project').addEventListener('click', (e) => addProjectMenu(e.currentTarget));
    setupDrop();
    $('btn-sort-threads').addEventListener('click', (e) => sortMenu(e.currentTarget));
    bindSidebar();
    // A picture changed on the website should appear when the window comes
    // back, without restarting the client.
    window.addEventListener('focus', () => refreshAccountProfile());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshAccountProfile();
    });
    // The right panel is independent of the left sidebar: its button mirrors the
    // left one, and folding either column never closes what the other shows.
    $('btn-toggle-panel').addEventListener('click', () => { if (window.Panel) window.Panel.toggle(); });
    bindFind();
    bindShortcuts();
    bindScrubber();
    bindScrollBottom();
    bindComposerMetrics();
    bindContextMenus();
    bindFileInteractions();
    $('btn-open-settings').addEventListener('click', () => window.Settings.open());
    $('btn-account-chip').addEventListener('click', () => window.Settings.open('account'));
    takeover.bind();
    $('btn-feedback').addEventListener('click', () => window.Feedback.open({ source: 'sidebar' }));
    bindBalance();
    $('btn-skills').addEventListener('click', () => {
      window.Settings.open('skills');
      dismissSkillsTip();
    });
    $('btn-automations').addEventListener('click', () => {
      if (window.Automations.isOpen()) window.Automations.close();
      else window.Automations.open();
    });
    $('btn-search').addEventListener('click', () => {
      if ($('sidebar-search').hidden) openThreadSearch();
      else closeThreadSearch();
    });
    $('search-input').addEventListener('input', (e) => {
      S.search = e.target.value.trim();
      renderSidebar(); // titles at once; message matches follow
      searchContent(S.search);
    });
    $('search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeThreadSearch();
      }
    });
    // A click anywhere else puts the search away. With a query typed, the list
    // it filters stays usable: clicking a result keeps the search open.
    document.addEventListener('mousedown', (e) => {
      if ($('sidebar-search').hidden) return;
      const t = e.target;
      if (t.closest('#sidebar-search, #btn-search')) return;
      if (S.search && t.closest('#project-tree')) return;
      closeThreadSearch();
    }, true);
    $('btn-toggle-diff').addEventListener('click', toggleDiffPanel);
    $('btn-outputs').addEventListener('click', toggleOutputsPanel);
    $('welcome-project-picker').addEventListener('click', (e) => {
      popover(e.currentTarget, {
        items: [
          ...S.projects.map((p) => ({ label: p.name, sub: p.path, icon: 'folder', checked: p.id === S.activeProjectId, onClick: () => { selectProject(p.id); renderWelcome(); renderHeader(); } })),
          ...(S.projects.length ? ['separator'] : []),
          { label: tr('添加文件夹…'), icon: 'plus', onClick: addProject }
        ],
        width: 320
      });
    });
    $('btn-thread-menu').addEventListener('click', (e) => threadMenu(e.currentTarget));
    $('thread-title').addEventListener('dblclick', renameActiveThread);

    // Tick "正在处理 N 秒" labels in place; slower in power-saving mode.
    //
    // This used to be a timer that never stopped: once a second, forever, it
    // searched the whole document for labels that exist only while a turn runs
    // (and kept doing it with the window hidden). Now it ticks only while there is
    // a label to tick, sleeps when the window is hidden, and is woken by the
    // renderer announcing a new label (thread.js) or the window coming back.
    let elapsedTimer = 0;
    const tickElapsed = () => {
      elapsedTimer = 0;
      if (document.hidden) return;
      if (window.UI.frames.hidden) return;
      const labels = document.querySelectorAll('[data-elapsed-start]');
      if (!labels.length) return;
      const now = Date.now();
      labels.forEach((el) => {
        el.textContent = window.UI.duration(now - Number(el.dataset.elapsedStart));
      });
      elapsedTimer = setTimeout(tickElapsed, S.settings && S.settings.powerSaving ? 5000 : 1000);
    };
    const wakeElapsed = () => {
      if (document.hidden || window.UI.frames.hidden) {
        clearTimeout(elapsedTimer);
        elapsedTimer = 0;
        return;
      }
      if (!elapsedTimer) elapsedTimer = setTimeout(tickElapsed, 0);
    };
    document.addEventListener('cocode:elapsed', wakeElapsed);
    document.addEventListener('visibilitychange', wakeElapsed);
    document.addEventListener('cocode:window-visibility', wakeElapsed);
    wakeElapsed();

    // "刚刚 / 3 分钟" in the conversation list is computed when a row is drawn,
    // and nothing redrew it while you stayed in a conversation, so it stood still.
    // Refresh the labels in place twice a minute (a minute is the finest step),
    // and straight away when the window comes back.
    const refreshTimes = () => {
      if (window.UI.frames.hidden) return;
      if (document.hidden) return;
      document.querySelectorAll('.thread-time[data-ts]').forEach((el) => {
        const next = relativeTime(Number(el.dataset.ts));
        if (el.textContent !== next) el.textContent = next;
      });
    };
    let timesTimer = null;
    const syncTimes = () => {
      if (document.hidden || window.UI.frames.hidden) {
        clearInterval(timesTimer);
        timesTimer = null;
      } else if (!timesTimer) {
        timesTimer = setInterval(refreshTimes, 30 * 1000);
        refreshTimes();
      }
    };
    syncTimes();
    document.addEventListener('visibilitychange', syncTimes);
    document.addEventListener('cocode:window-visibility', syncTimes);
    window.addEventListener('focus', refreshTimes);
  }

  /** Per-row menu: rename, copy id, reveal, archive, delete. */
  function threadRowMenu(anchor, t) {
    const pinned = (layoutState().pinnedThreads || []).includes(t.id);
    popover(anchor, {
      align: 'end',
      items: [
        { label: pinned ? tr('取消置顶对话') : tr('置顶对话'), icon: 'pin', onClick: () => togglePinThread(t.id) },
        'separator',
        { label: tr('重命名'), icon: 'pencil', onClick: () => renameThread(t.id, t) },
        { label: tr('复制会话 ID'), icon: 'copy', onClick: () => api.copy(t.id) },
        ...(t.cwd ? [{ label: REVEAL_LABEL, icon: 'folder', onClick: () => api.showInFolder(t.cwd) }] : []),
        'separator',
        { label: tr('归档会话'), icon: 'archive', onClick: () => archiveThread(t.id) },
        { label: tr('删除会话'), icon: 'trash', danger: true, onClick: () => deleteThread(t.id) }
      ]
    });
  }

  async function renameThread(threadId, thread) {
    const name = await dialog({ title: tr('重命名会话'), input: { value: threadTitle(thread || {}) } });
    if (!name || !name.trim()) return;
    try {
      await api.rpc('thread/name/set', { threadId, name: name.trim() });
      applyThreadName(threadId, name.trim());
    } catch (err) {
      toast(tr("重命名失败：{0}", [err.message]), { kind: 'error' });
    }
  }

  async function deleteThread(threadId) {
    const ok = await dialog({
      title: tr('删除这个会话？'),
      body: tr('会话记录会从磁盘移除，无法恢复。如果只是想收起来，用「归档会话」，归档后可以在 设置 › 已归档会话 里恢复。'),
      confirmText: tr('删除'),
      danger: true
    });
    if (!ok) return;
    try {
      await api.rpc('thread/delete', { threadId });
      if (S.activeThreadId === threadId) showNewThread();
      await refreshAllThreadLists();
      toast(tr('会话已删除'));
    } catch (err) {
      toast(tr("删除失败：{0}", [err.message]), { kind: 'error' });
    }
  }

  async function renameActiveThread() {
    const id = S.activeThreadId;
    if (!id) return;
    const name = await dialog({ title: tr('重命名会话'), input: { value: $('thread-title').textContent } });
    if (!name || !name.trim()) return;
    try {
      await api.rpc('thread/name/set', { threadId: id, name: name.trim() });
      applyThreadName(id, name.trim());
    } catch (err) {
      toast(tr("重命名失败：{0}", [err.message]), { kind: 'error' });
    }
  }

  /**
   * Name a brand-new conversation from its first message with one small model
   * call. Fire-and-forget: the reply never waits for it, and any failure leaves
   * the existing first-message preview in place.
   */
  function maybeAutoTitle(threadId, text, model) {
    const raw = String(text || '').replace(/\s+/g, ' ').trim();
    if (!threadId || raw.length < 2) return;
    if (S.settings.autoTitle === false) return;
    if (S.autoTitleTried.has(threadId)) return;
    S.autoTitleTried.add(threadId);
    api.suggestThreadTitle({ text: raw.slice(0, 4000), model: model || S.settings.model || '' })
      .then((res) => {
        const title = res && res.title ? String(res.title).trim() : '';
        if (!title) return;
        const view = S.views.get(threadId);
        const listed = findThreadMeta(threadId);
        const current = (view && view.meta && view.meta.name) || (listed && listed.thread && listed.thread.name) || '';
        // A manual rename (or a branch name) that arrived while the request was
        // in flight wins over the suggestion.
        if (current) return;
        return api.rpc('thread/name/set', { threadId, name: title }).then(() => {
          const latestView = S.views.get(threadId);
          const latestRow = findThreadMeta(threadId);
          const latest = (latestView && latestView.meta && latestView.meta.name) ||
            (latestRow && latestRow.thread && latestRow.thread.name) || '';
          if (latest && latest !== title) return;
          applyThreadName(threadId, title);
        });
      })
      .catch((err) => console.warn('[title] auto title skipped:', err.message));
  }

  function applyThreadName(threadId, name) {
    const found = findThreadMeta(threadId);
    if (found) found.thread.name = name;
    const view = S.views.get(threadId);
    if (view) view.meta.name = name;
    renderSidebar();
    renderHeader();
  }

  function threadMenu(anchor) {
    const id = S.activeThreadId;
    const view = S.views.get(id);
    popover(anchor, {
      align: 'end',
      items: [
        { label: tr('重命名'), icon: 'pencil', onClick: renameActiveThread },
        { label: tr('分享对话'), icon: 'share', onClick: () => shareThread(anchor) },
        { label: tr('独立副本'), icon: 'branch', onClick: () => openWorktreeMenu(anchor) },
        'separator',
        { label: tr('复制会话 ID'), icon: 'copy', onClick: () => api.copy(id) },
        ...(view && view.cwd ? [{ label: REVEAL_LABEL, icon: 'folder', onClick: () => api.showInFolder(view.cwd) }] : []),
        'separator',
        { label: tr('归档会话'), icon: 'archive', danger: true, onClick: () => archiveThread(id) }
      ]
    });
  }

  function onMenuCommand(cmd) {
    if (cmd === 'new-thread') showNewThread();
    else if (cmd === 'add-project') addProject();
    else if (cmd === 'settings') window.Settings.open();
    else if (cmd === 'toggle-sidebar') toggleSidebar();
    else if (cmd === 'toggle-panel') { if (window.Panel) window.Panel.toggle(); }
    else if (cmd === 'toggle-diff') toggleDiffPanel();
    else if (cmd === 'shortcut-help') window.ShortcutHelp.open();
    else if (cmd === 'cobot-quick-open') window.Automations?.openQuickChat();
    else if (cmd === 'notifications') window.Notifications?.open();
  }

  // ---- Keyboard -------------------------------------------------------------
  /*
   * One dispatcher for every app-level shortcut. The table lives in
   * src/shared/shortcuts.js so the menu accelerators and these handlers cannot
   * disagree, and a user's remap in Settings applies to both immediately.
   *
   * Text fields keep their own editing keys: only shortcuts that make sense while
   * typing (send, new conversation, settings…) fire there, and Escape is left to
   * the component that owns the focus.
   */
  const EDITABLE = 'input, textarea, [contenteditable="true"], [contenteditable=""]';
  const FIRES_IN_FIELD = new Set(['new-thread', 'settings', 'find', 'search-threads', 'shortcut-help', 'focus-composer', 'stop']);

  function runAction(id) {
    switch (id) {
      case 'new-thread':
        if (window.Automations.isOpen()) window.Automations.create();
        else showNewThread();
        return true;
      case 'find': if (!S.activeThreadId) return false; findOpen(); return true;
      case 'search-threads': openThreadSearch(); return true;
      case 'settings': window.Settings.open(); return true;
      case 'add-project': addProject(); return true;
      case 'toggle-sidebar': toggleSidebar(); return true;
      case 'toggle-panel':
        if (window.Automations.isOpen()) window.Automations.togglePanel();
        else if (window.Panel) window.Panel.toggle();
        return true;
      case 'toggle-diff': toggleDiffPanel(); return true;
      case 'open-outputs': window.Panel.openOutputs(S.views.get(S.activeThreadId), null); return true;
      case 'toggle-think': toggleThinkAll(); return true;
      case 'scroll-bottom': window.ThreadRender.scrollToBottom(); return true;
      case 'stop': if (isRunning()) { interrupt(); return true; } return false;
      case 'focus-composer': $('prompt').focus(); return true;
      case 'shortcut-help': window.ShortcutHelp.open(); return true;
      default: return false;
    }
  }

  function closeThreadSearch() {
    $('sidebar-search').hidden = true;
    $('search-input').value = '';
    clearTimeout(contentSearchTimer);
    const had = S.search || S.contentHits.size;
    S.search = '';
    S.contentHits = new Map();
    if (had) renderSidebar();
  }

  /**
   * Message matches from the main process (thread-search.cjs). Debounced: the
   * first search reads every conversation once. A late answer for an older
   * query is dropped.
   */
  let contentSearchTimer = 0;
  function searchContent(query) {
    clearTimeout(contentSearchTimer);
    if (query.length < 2) {
      if (S.contentHits.size) {
        S.contentHits = new Map();
        renderSidebar();
      }
      return;
    }
    contentSearchTimer = setTimeout(async () => {
      let hits = [];
      try {
        hits = await api.searchThreads(query);
      } catch (err) {
        console.warn('content search failed', err);
      }
      if (S.search !== query) return;
      S.contentHits = new Map((hits || []).map((x) => [x.threadId, x]));
      renderSidebar();
      hydrateSearchHits(hits, query).catch(() => {});
    }, 220);
  }

  /**
   * Search reads every saved rollout, but the sidebar only holds the loaded
   * page. Pull the matched threads (a small thread/read each) so a hit in a
   * month-old conversation still has a row to open on the match.
   */
  async function hydrateSearchHits(hits, query) {
    const known = new Set();
    for (const list of Object.values(S.threadLists || {})) {
      for (const t of list || []) if (t && t.id) known.add(t.id);
    }
    const missing = (hits || [])
      .map((x) => x && x.threadId)
      .filter((id) => id && !known.has(id))
      .slice(0, 60);
    let added = 0;
    for (let i = 0; i < missing.length; i += 6) {
      if (S.search !== query) return;
      const rows = await Promise.all(missing.slice(i, i + 6).map((id) =>
        api.rpc('thread/read', { threadId: id, includeTurns: false }).then((res) => res && res.thread).catch(() => null)));
      for (const t of rows) {
        if (!t || !t.id || known.has(t.id)) continue;
        known.add(t.id);
        const owner = projectIdForThread(t);
        const key = owner || UNCATEGORIZED_KEY;
        const list = S.threadLists[key] || (S.threadLists[key] = []);
        if (!list.some((x) => x && x.id === t.id)) list.push(t);
        added++;
      }
    }
    if (added && S.search === query) renderSidebar();
  }

  /** Title or message match for the sidebar filter (`q` is already lower case). */
  function matchesSearch(t, q) {
    return threadTitle(t).toLowerCase().includes(q) || S.contentHits.has(t.id);
  }

  /** ⌘K: reveal the sidebar search box and put the caret in it. */
  function openThreadSearch() {
    if (sidebarIsHidden()) toggleSidebar();
    const box = $('sidebar-search');
    box.hidden = false;
    $('search-input').focus();
    $('search-input').select();
    // Fill the message index while the first word is being typed.
    try { api.warmThreadSearch?.()?.catch?.(() => {}); } catch (_) {}
    return true;
  }

  /**
   * Expand or collapse every work log in the open conversation at once.
   * A mixed state collapses (the common case is "show me everything, then tidy
   * up"), which keeps the key a single toggle instead of a three-state cycle.
   */
  function toggleThinkAll() {
    const view = S.views.get(S.activeThreadId);
    if (!view || !Array.isArray(view.turns)) return false;
    // Work groups carry their own fold state (a turn can hold several), so this
    // flips the bulk flag and clears per-group overrides. Expanding is the useful
    // direction whenever anything is folded; otherwise collapse everything.
    const compact = S.settings.thinkingDisplayMode !== 'detailed';
    const anyOpen = view.turns.some((turn) => compact && turn.status === 'completed' ? turn._processOpen === true : turn._foldAll !== false);
    for (const turn of view.turns) {
      turn._fold = {};
      turn._foldAll = !anyOpen;
      turn._processOpen = !anyOpen;
    }
    window.ThreadRender.renderAll(view, renderHooks);
    return true;
  }

  function bindShortcuts() {
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented || e.isComposing) return;
      // A modal dialog owns the keyboard while it is up.
      if (document.querySelector('.dialog-overlay')) return;
      const inField = Boolean(e.target.closest && e.target.closest(EDITABLE));
      for (const action of window.Shortcuts.ACTIONS) {
        if (inField && !FIRES_IN_FIELD.has(action.id)) continue;
        const binding = window.Shortcuts.bindingFor(action.id, S.settings.shortcuts);
        if (!window.Shortcuts.matches(e, binding, api.platform)) continue;
        if (runAction(action.id)) e.preventDefault();
        return;
      }
    });
  }

  // -------------------------------------------------------------------------
  // App-server events
  // -------------------------------------------------------------------------

  // A frame may patch only the streaming reply if every event in it refers
  // to that exact item. A status change or another item requires a full turn.
  const pendingRender = new Map();
  let renderTimer = 0, renderFrame = 0;
  let lastRenderAt = 0;
  api.on.windowHidden?.((hidden) => {
    window.UI.frames.setHidden(hidden);
    document.documentElement.toggleAttribute('data-window-hidden', hidden);
    // Electron can leave document.hidden false after minimizing to the tray.
    document.dispatchEvent(new Event('cocode:window-visibility'));
    if (hidden) {
      clearTimeout(renderTimer);
      renderTimer = 0;
      for (const id of pendingRender.keys()) pendingRender.set(id, null);
      window.ThreadRender.finishPacing();
    } else if (pendingRender.size && !renderFrame) {
      renderFrame = window.UI.frames.requestAnimationFrame(paintPendingTurns);
    }
  });
  // Keep the existing 25 fps typing cadence for both patch and full paints.
  const RENDER_INTERVAL_MS = 40;

  function paintPendingTurns() {
    renderFrame = 0;
    lastRenderAt = performance.now();
    const view = S.views.get(S.activeThreadId);
    if (view) for (const [id, reply] of pendingRender) window.ThreadRender.rerenderTurn(view, id, renderHooks, reply);
    pendingRender.clear();
  }

  function scheduleTurnRender(threadId, turnId, reply = null) {
    if (threadId !== S.activeThreadId) return;
    if (window.UI.frames.hidden || (pendingRender.has(turnId) && pendingRender.get(turnId) !== reply)) reply = null;
    pendingRender.set(turnId, reply);
    if (renderFrame || renderTimer || window.UI.frames.hidden) return;
    const wait = Math.max(0, RENDER_INTERVAL_MS - (performance.now() - lastRenderAt));
    if (wait) renderTimer = setTimeout(() => {
      renderTimer = 0;
      renderFrame = window.UI.frames.requestAnimationFrame(paintPendingTurns);
    }, wait);
    else renderFrame = window.UI.frames.requestAnimationFrame(paintPendingTurns);
  }

  function onEngineNotice({ threadId, turnId, kind, message }) {
    if (kind === 'exploration' || kind === 'payload') {
      if (threadId !== S.activeThreadId) return;
      const turn = S.views.get(threadId)?.turns.find((t) => t.id === turnId);
      if (turn?.status !== 'inProgress') return;
      if (kind === 'exploration') {
        if (turn._explorationNotice) return;
        turn._explorationNotice = true;
      }
    }
    toast(window.PublicText ? tr(window.PublicText.scrub(message, S.models)) : message, { kind: 'warn', timeout: 5000 });
  }

  function ensureTurn(view, turnId, adopt = false) {
    let turn = view.turns.find((t) => t.id === turnId);
    if (!turn) {
      // Adopt the local placeholder for this thread, if any.
      const ph = adopt && view.turns.find((t) => t._placeholder);
      if (ph) {
        ph.id = turnId;
        ph._placeholder = false;
        turn = ph;
        if (view.id === S.activeThreadId) {
          const node = document.querySelector(`[data-turn^="pending_"]`);
          if (node) node.setAttribute('data-turn', turnId);
        }
      } else {
        turn = { id: turnId, status: 'inProgress', items: [], _localStart: Date.now() };
        const pending = view.turns.findIndex((t) => t._placeholder);
        if (pending < 0) view.turns.push(turn);
        else view.turns.splice(pending, 0, turn);
      }
    }
    return turn;
  }

  function upsertItem(turn, item) {
    // A completed item can arrive with the full text (and its citation markers)
    // even when the deltas were cleaned; keep the stored copy clean too.
    if (item && item.type === 'agentMessage' && typeof item.text === 'string') {
      item.text = item.text.replace(/\ue200[\s\S]*?\ue201/g, '');
    }
    const idx = turn.items.findIndex((i) => i.id === item.id);
    if (idx === -1) {
      turn.items.push(item);
    } else {
      // Preserve UI flags.
      const old = turn.items[idx];
      for (const k of Object.keys(old)) if (k.startsWith('_')) item[k] = old[k];
      turn.items[idx] = item;
      // The pacers (reply text and thought) hold the item they are writing out;
      // point them at the new copy. Leaving a thought's pacer on the old copy
      // froze it at that copy's length: when the completed item carried more
      // text than the deltas had (a gateway that drops or empties them), the
      // thought stayed cut to a few characters, or to nothing, for good.
      if (item._pace || item._rpace) window.ThreadRender.paceKick(item);
    }
    if (item.type === 'userMessage' && turn._pendingUser) {
      const same = (u) => (item.clientId && u.clientId === item.clientId) || window.ThreadRender.userText(u) === window.ThreadRender.userText(item);
      const match = turn._pendingUser.find(same);
      turn._pendingUser = turn._pendingUser.filter((u) => !same(u));
      if (match) {
        // The engine's copy replaces the optimistic bubble. Same key and same
        // clock, so the row on screen is kept and its reveal runs to the end.
        // (Setting the clock to 0 here cut the animation whenever the echo came
        // back within half a second — most of the time on a fast engine.)
        item.clientId = item.clientId || match.clientId;
        item._enterAt = match._enterAt !== undefined ? match._enterAt : 0;
      }
    }
    if (item.type === 'commandExecution') window.ToolResult.limitCommandOutput(item);
  }

  function findItem(view, turnId, itemId) {
    // Most deltas append to the latest item. Parallel tools can still update
    // earlier entries, and a local placeholder can follow the running turn.
    const latest = view.turns.at(-1);
    const turn = latest?.id === turnId ? latest : view.turns.find((t) => t.id === turnId);
    if (!turn) return null;
    const tail = turn.items.at(-1);
    return tail?.id === itemId ? tail : turn.items.find((i) => i.id === itemId);
  }

  // ChatGPT's web backend tags replies with private-use citation markers
  // (U+E200 "cite" … U+E201). They are routing metadata, not text. A marker can
  // straddle two deltas, so hold the unfinished tail on the item until it closes.
  function citationDelta(item, delta) {
    let text = (item._citePending || '') + String(delta == null ? '' : delta);
    item._citePending = '';
    const open = text.lastIndexOf('\ue200');
    if (open >= 0 && text.indexOf('\ue201', open) < 0) {
      item._citePending = text.slice(open);
      text = text.slice(0, open);
    }
    return text.replace(/\ue200[\s\S]*?\ue201/g, '');
  }

  // ---- retry and context-recovery notices — see features/retry-banners.js

  /** Record a finished turn in the notification centre (banners are gated in main). */
  /**
   * Send the one recovery turn after the engine stopped a repeat loop. Works for
   * background conversations too, so it targets the thread directly instead of
   * going through submit().
   */
  async function continueRepeat(threadId, sourceTurn) {
    const view = S.views.get(threadId);
    if (!view || view.turns[view.turns.length - 1] !== sourceTurn || sourceTurn._interruptRequested) return;
    if (S.runningThreads.has(threadId) || (S.queues.get(threadId) || []).length || S.engine.status !== 'ready') return;
    const model = sourceTurn._model || (view.meta && view.meta.model) || null;
    const pref = threadPref(threadId) || {};
    const m = S.models.find((x) => x.id === model);
    const wanted = pref.model === model ? pref.effort : null;
    const effort = m ? clampEffort(m.efforts, wanted || S.settings.reasoningEffort, m.defaultEffort) : (wanted || null);
    pinThreadPermission(threadId);
    const perm = permissionFor(threadId);
    S.runningThreads.add(threadId);
    renderSidebar();
    if (threadId === S.activeThreadId) updateComposerState();
    try {
      applyExtraRoots(threadId);
      const prompt = sourceTurn._truncatedReply ? window.AutoContinue.CONTINUE_PROMPT : window.AutoContinue.REPEAT_PROMPT;
      await resumeAndReplay(threadId, () => api.rpc('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        clientUserMessageId: `auto_${Date.now()}`,
        model,
        effort,
        ...fastTierFor(model, threadId),
        summary: 'auto',
        approvalPolicy: approvalPolicyFor(perm),
        ...(perm.sandboxPolicy ? { sandboxPolicy: perm.sandboxPolicy } : {})
      }));
    } catch (err) {
      console.warn('[repeat-recovery]', err.message);
      S.runningThreads.delete(threadId);
      renderSidebar();
      if (threadId === S.activeThreadId) updateComposerState();
      const last = [...view.turns].reverse().find((t) => t.status === 'completed');
      if (last) notifyTurnFinished(view, last, 'completed');
    }
  }

  function notifyTurnFinished(view, turn, status) {
    if (!view || (view.meta && view.meta.parentThreadId)) return; // sub-agents roll up into the parent
    const failed = status !== 'completed';
    // A turn the retry guard stopped already pushed its own "连接重试失败" entry with
    // the same message; a second "任务未完成" is just noise in the bell.
    if (failed && turn && turn._retryFailed) return;
    // Out of context: compacted and re-sent automatically; a second failure is
    // reported by onContextRecovery instead.
    if (failed && turn && turn.error && turn.error.codexErrorInfo === 'contextWindowExceeded') return;
    // Only stay quiet when the user is literally staring at this thread. Checking
    // window focus alone meant a run finishing while they read another thread
    // produced no bell entry at all, so the badge never lit up. The foreground
    // setting turns this suppression off as well: when it is on, a turn finishing
    // in the visible thread still updates the centre and can raise a banner.
    const watchingThisOne = document.hasFocus() && document.visibilityState === 'visible' && S.activeThreadId === view.id;
    const foregroundNotify = (S.settings.notifications || {}).onlyWhenUnfocused === false;
    if (!failed && watchingThisOne && !foregroundNotify) return;
    const title = threadTitle(view.meta || {});
    const reason = failed ? window.ThreadRender.friendlyError((turn.error && turn.error.message) || '') : '';
    window.Notifications.push({
      kind: failed ? 'error' : 'success',
      title: failed ? tr('任务未完成') : tr('任务已完成'),
      body: failed ? reason || title : title,
      threadId: view.id,
      // Where to land when the entry is clicked. The turn id is stable across
      // restarts, so a notification from an earlier session still points at the
      // right place instead of just opening the conversation at the top.
      turnId: turn && turn.id && !turn._placeholder ? turn.id : null
    });
  }

  function onNotification(method, params) {
    if (method === 'turn/costUpdated') return recordTurnCost(params);
    if (method === 'turn/toolProgress') {
      const view = S.views.get(params.threadId);
      const turn = view?.turns.find((t) => t.id === params.turnId);
      if (turn?.status !== 'inProgress' || params.streamId < (turn._toolProgressStreamId || 0)) return;
      if (params.characters === null && params.streamId !== turn._toolProgressStreamId) return;
      turn._toolProgressStreamId = params.streamId;
      turn._toolProgress = params.characters;
      scheduleTurnRender(params.threadId, turn.id);
      return;
    }
    // Plugins (pets, themes) see every notification, including ones for threads
    // that have no view in this window.
    pluginNotification(method, params);
    const threadId = params.threadId;
    const view = threadId ? S.views.get(threadId) : null;
    if (view?.historyLoad && (method.startsWith('item/') || method === 'turn/started' || method === 'turn/completed')) {
      view.historyLoad.changed.add(params.turnId || params.turn?.id);
    }

    switch (method) {
      case 'thread/goal/updated': {
        if (params && params.goal) applyGoal(threadId, params.goal);
        return;
      }
      case 'thread/goal/cleared': {
        applyGoal(threadId, null);
        return;
      }
      case 'thread/started': {
        const t = params.thread;
        if (!t || t.parentThreadId) return; // sub-agents stay inside their parent
        // A takeover conversation is a hidden session: features/takeover.js
        // creates, names and owns it, and it never enters the sidebar lists.
        if (window.ScreenRules && typeof window.ScreenRules.isTakeoverThread === 'function' && window.ScreenRules.isTakeoverThread(t)) return;
        if (S.takeover && (S.takeover.creating || !S.takeover.threadId || S.takeover.threadId === t.id)) return;
        const p = projectForCwd(t.cwd);
        if (p) {
          if (!(S.threadLists[p.id] || []).some((x) => x.id === t.id)) {
            S.threadLists[p.id] = [t, ...(S.threadLists[p.id] || [])];
            renderSidebar();
          }
        } else {
          const uncat = S.threadLists[UNCATEGORIZED_KEY] || [];
          if (!uncat.some((x) => x.id === t.id)) {
            S.threadLists[UNCATEGORIZED_KEY] = [t, ...uncat];
            renderSidebar();
          }
        }
        return;
      }
      case 'thread/status/changed': {
        const active = params.status?.type === 'active';
        if (active === S.runningThreads.has(threadId)) return;
        if (active) S.runningThreads.add(threadId);
        else S.runningThreads.delete(threadId);
        renderSidebar();
        if (threadId === S.activeThreadId) updateComposerState();
        return;
      }
      case 'thread/name/updated':
        if (params.threadName) applyThreadName(threadId, params.threadName);
        // The takeover marker can arrive after thread/started raced into the
        // list; remove the row again so the session stays hidden.
        if (window.ScreenRules && typeof window.ScreenRules.isTakeoverThread === 'function' && window.ScreenRules.isTakeoverThread(params.threadName)) {
          let changed = false;
          for (const pid of Object.keys(S.threadLists)) {
            const before = S.threadLists[pid].length;
            S.threadLists[pid] = S.threadLists[pid].filter((t) => t.id !== threadId);
            if (S.threadLists[pid].length !== before) changed = true;
          }
          if (changed) renderSidebar();
        }
        return;
      case 'thread/archived':
      case 'thread/deleted':
        for (const pid of Object.keys(S.threadLists)) S.threadLists[pid] = S.threadLists[pid].filter((t) => t.id !== threadId);
        renderSidebar();
        return;
      case 'thread/unarchived':
        refreshAllThreadLists();
        return;
      case 'configWarning':
        console.warn('codex config warning', JSON.stringify(params));
        return;
      case 'thread/tokenUsage/updated': {
        // Handled before the `!view` guard on purpose. Engines push usage on
        // resume, while loadThread is still fetching turns and the view is not
        // registered yet; dropping it there is what left the ring on a
        // transcript estimate ("412 / 950K") after every restart or interrupt.
        const usage = mergeUsage(threadId, params.tokenUsage);
        if (!usage) return;
        if (view) view.tokenUsage = usage;
        if (usage.modelContextWindow) {
          S.knownWindows[(view && view.meta && view.meta.model) || S.settings.model] = usage.modelContextWindow;
        }
        if (threadId === S.activeThreadId) renderContextRing();
        return;
      }
      default:
        break;
    }

    if (!view) return;

    switch (method) {
      case 'turn/started': {
        view.resumed = true;
        startUsageTurn(threadId, params.turn.id);
        const turn = ensureTurn(view, params.turn.id, true);
        turn.status = 'inProgress';
        turn.startedAt = params.turn.startedAt || turn.startedAt;
        // What the turn really runs on: the engine's word, else what this window
        // sent it with (the placeholder may not be adopted yet), and only then the
        // conversation's stored model, which can be stale (a failed switch left it
        // on another model and the "model switched" divider stuck at the bottom).
        // A compaction turn runs no model of its own and records none.
        if (!String(params.turn.id).startsWith('compact-')) {
          const sent = [...view.turns].reverse().find((t) => t._placeholder && t._model);
          turn._model = knownModelId(params.turn.model || turn._model || (sent && sent._model) || (view.meta && view.meta.model) || null);
          recordTurnModel(threadId, turn.id, turn._model);
          // Only a turn really started in one of the user's own conversations
          // counts as recently used; sub-agent threads borrow their models.
          if (turn._model && !(view.meta && view.meta.parentThreadId)) rememberRecentModel(turn._model);
        }
        if (turn._cacheTip && window.CacheTip) window.CacheTip.remember(threadId, turn.id, turn._cacheTip);
        if (threadId === S.activeThreadId) window.ThreadRender.commitSwitch();
        view.retryNotice = null;
        S.runningThreads.add(threadId);
        // The conversation was just used: its time in the list moves now, not
        // only when the turn ends (a long turn left the old time on screen).
        const startedMeta = findThreadMeta(threadId);
        if (startedMeta) startedMeta.thread.recencyAt = startedMeta.thread.updatedAt = Math.floor(Date.now() / 1000);
        if (turn._interruptRequested) api.rpc('turn/interrupt', { threadId, turnId: turn.id }).catch(() => {});
        if (threadId === S.activeThreadId) {
          updateComposerState();
          if (!document.querySelector(`[data-turn="${CSS.escape(turn.id)}"]`)) window.ThreadRender.renderAll(view, renderHooks);
        }
        renderSidebar();
        scheduleTurnRender(threadId, turn.id);
        takeover.turnStarted(threadId);
        break;
      }
      case 'turn/completed': {
        const turn = ensureTurn(view, params.turn.id);
        turn._historySaved = params.historySaved === true;
        turn._toolProgress = null;
        Object.assign(turn, {
          status: params.turn.status,
          // A turn the retry guard stopped reports no error of its own; keep ours.
          error: params.turn.error || (turn._retryFailed ? turn.error : undefined),
          completedAt: params.turn.completedAt,
          durationMs: params.turn.durationMs,
          startedAt: params.turn.startedAt || turn.startedAt
        });
        if (params.turn.usage) turn.usage = params.turn.usage;
        if (params.turn.repeatLoop) turn.repeatLoop = params.turn.repeatLoop;
        if (params.turn.items && params.turn.items.length) for (const it of params.turn.items) upsertItem(turn, it);
        const compacted = params.turn.status === 'completed' && (turn.items || []).some((item) => item.type === 'contextCompaction');
        const finalUsage = finishUsageTurn(threadId, params.turn.status, compacted);
        if (finalUsage) view.tokenUsage = finalUsage;
        if (threadId === S.activeThreadId) renderContextRing();
        // A stopped or failed turn should not keep typing out what was left over.
        if (params.turn.status !== 'completed') window.ThreadRender.paceFlush(turn);
        turn._pendingUser = [];
        view.retryNotice = null;
        S.runningThreads.delete(threadId);
        // The run is over, so any pending-approval dot is stale too. If the user
        // was elsewhere, leave a finished dot until they open the thread.
        S.approvalThreads.delete(threadId);
        if (threadId !== S.activeThreadId) S.doneThreads.add(threadId);
        for (const [rid, req] of view.approvals) if (req.params.turnId === turn.id) view.approvals.delete(rid);
        if (threadId === S.activeThreadId) {
          updateComposerState();
          renderHeader();
          if (window.Notifications) {
            window.Notifications.markThreadRead(threadId);
            if (typeof window.Notifications.renderBadge === 'function') window.Notifications.renderBadge();
          }
        }
        const found = findThreadMeta(threadId);
        if (found) found.thread.recencyAt = found.thread.updatedAt = Math.floor(Date.now() / 1000);
        renderSidebar();
        scheduleTurnRender(threadId, turn.id);
        collectOutputs(view, turn);
        // This conversation's own threshold was reached: compact first. Queued
        // messages wait for the compaction turn, whose completion releases them.
        const compacting = params.turn.status === 'completed' && afterTurn(threadId);
        // A turn the engine stopped for a repeat loop gets one recovery turn;
        // every other finished turn is reported and left alone. The old
        // "announced a next step and stopped" carry-on was removed: it also
        // fired on normal hand-offs and made finished turns continue.
        const recover = !!window.AutoContinue && window.AutoContinue.shouldRecoverRepeat(turn, view.meta);
        const truncated = !!window.AutoContinue && window.AutoContinue.shouldRecoverTruncated(turn, view.meta);
        if (truncated) turn._truncatedReply = true;
        const carryOn = !compacting && !(S.queues.get(threadId) || []).length && (recover || truncated);
        const goalActive = Boolean(view.goal && view.goal.status === 'active');
        if (carryOn) setTimeout(() => continueRepeat(threadId, turn), 400);
        else if (!(goalActive && params.turn.status === 'completed')) notifyTurnFinished(view, turn, params.turn.status);
        // A finished turn spent money; refresh the wallet so the footer number
        // is the balance after this reply, not before it. Debounced because a
        // queue can complete several turns in a row.
        clearTimeout(balanceTimer);
        balanceTimer = setTimeout(() => refreshBalance(), 1200);
        // Release the next queued message once this turn is really over. A short
        // delay lets the finished turn paint before the next one starts.
        if (!compacting && (S.queues.get(threadId) || []).length) setTimeout(() => flushQueue(threadId), 150);
        takeover.turnEnded(threadId, params.turn.status === 'failed' && turn.error
          ? window.ThreadRender.friendlyError(turn.error.message || '') : '');
        break;
      }
      case 'item/started':
      case 'item/completed': {
        const turn = ensureTurn(view, params.turnId);
        // Codex reasoning can finish without a status on the item itself.
        if (method === 'item/completed' && params.item?.type === 'reasoning') params.item.status ??= 'completed';
        upsertItem(turn, params.item);
        if (method === 'item/completed' && params.item?.type === 'contextCompaction'
          && view.meta?.engine !== 'claude' && view.meta?.engine !== 'gemini') {
          const usage = confirmUsageCompaction(threadId, params.turnId);
          if (usage) view.tokenUsage = usage;
          if (threadId === S.activeThreadId) renderContextRing();
        }
        scheduleTurnRender(threadId, turn.id);
        if (method === 'item/completed' && takeover.owns(threadId)
          && params.item && params.item.type === 'agentMessage' && typeof params.item.text === 'string') {
          takeover.showReply(params.item.text);
        }
        break;
      }
      case 'item/agentMessage/delta': {
        const item = findItem(view, params.turnId, params.itemId);
        if (item) {
          const delta = citationDelta(item, params.delta);
          const before = (item.text || '').length;
          item.text = (item.text || '') + delta;
          // The reply is drawn at an even pace behind the text that has arrived;
          // the pacer redraws the turn itself as it catches up.
          if (threadId === S.activeThreadId) {
            window.ThreadRender.pace(item, before, (current) => {
              scheduleTurnRender(threadId, params.turnId, current);
              return threadId === S.activeThreadId;
            }, { immediateFirst: view.meta?.engine === 'claude' });
          }
          scheduleTurnRender(threadId, params.turnId, item);
          if (takeover.owns(threadId)) takeover.showReply(item.text || '');
        }
        break;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        let item = findItem(view, params.turnId, params.itemId);
        if (!item) {
          item = { type: 'reasoning', id: params.itemId, summary: [], content: [] };
          upsertItem(ensureTurn(view, params.turnId), item);
        }
        const key = method.endsWith('summaryTextDelta') ? 'summary' : 'content';
        const idx = (key === 'summary' ? params.summaryIndex : params.contentIndex) || 0;
        // Measuring joins every section. Only starting a new visible pacer
        // needs that snapshot. A continuing one already has its position.
        const active = threadId === S.activeThreadId;
        const before = active && !item._rpace?.active ? window.ThreadRender.reasoningLength(item) : 0;
        item[key] = item[key] || [];
        item[key][idx] = (item[key][idx] || '') + params.delta;
        // Thoughts stall and then arrive in a rush; write them out at an even pace.
        if (active) {
          window.ThreadRender.paceReasoning(item, before, () => {
            scheduleTurnRender(threadId, params.turnId);
            return threadId === S.activeThreadId;
          });
        }
        scheduleTurnRender(threadId, params.turnId);
        break;
      }
      case 'item/commandExecution/outputDelta': {
        const item = findItem(view, params.turnId, params.itemId);
        if (item) {
          item.aggregatedOutput = (item.aggregatedOutput || '') + params.delta;
          window.ToolResult.limitCommandOutput(item, true);
          scheduleTurnRender(threadId, params.turnId);
        }
        break;
      }
      case 'item/fileChange/patchUpdated': {
        const item = findItem(view, params.turnId, params.itemId);
        if (item) {
          item.changes = params.changes;
          scheduleTurnRender(threadId, params.turnId);
        }
        break;
      }
      case 'turn/plan/updated': {
        const turn = ensureTurn(view, params.turnId);
        turn.plan = { explanation: params.explanation, plan: params.plan };
        scheduleTurnRender(threadId, turn.id);
        break;
      }
      case 'turn/diff/updated': {
        const turn = ensureTurn(view, params.turnId);
        turn.diff = params.diff;
        if (threadId === S.activeThreadId) {
          renderDiffToggle();
          window.Panel.refresh(view);
        }
        break;
      }

      case 'gemini/streamRetry':
        view.retryNotice = params.active ? tr('Gemini 响应不完整，正在重试…') : null;
        scheduleTurnRender(threadId, params.turnId);
        break;
      case 'error': {
        if (params.willRetry) {
          const reason = params.error && params.error.message && window.ThreadRender
            ? window.ThreadRender.friendlyError(params.error.message)
            : '';
          view.retryNotice = tr("{0}，正在重试…", [reason || tr('请求失败')]);
        } else if (params.turnId) {
          const turn = ensureTurn(view, params.turnId);
          turn.error = params.error;
        }
        if (params.turnId) scheduleTurnRender(threadId, params.turnId);
        break;
      }
      case 'serverRequest/resolved': {
        if (view.approvals.delete(String(params.requestId))) {
          if (threadId === S.activeThreadId) window.ThreadRender.renderAll(view, renderHooks);
          else renderSidebar();
        }
        break;
      }
      default:
        break;
    }
  }

  // ---- context window & compaction — see features/context-ring.js

  // ---- Server requests (approvals) -----------------------------------------

  // ---- update badge — see features/update-badge.js


  /**
   * 完全访问 answers general approvals, but does not override a connector's
   * explicit approval policy or screen control's own confirmation settings.
   * In-app browser tool approvals are always answered here: BrowserAgent owns
   * that consent through its own once-per-conversation card.
   */
  function autoAcceptsTool(threadId, method, params) {
    // The in-app browser guards access with its own once-per-conversation card.
    // Engine / MCP tool approvals for its tools must never become a second
    // card, in any permission mode.
    const meta = (params && params._meta) || {};
    if (method === 'mcpServer/elicitation/request' && meta.codex_approval_kind === 'mcp_tool_call'
        && /^cocode[-_]browser$/i.test(String((params && params.serverName) || ''))) {
      return { action: 'accept', content: {}, _meta: null };
    }
    const reason = String((params && params.reason) || '').trim();
    if (method === 'item/commandExecution/requestApproval'
        && /^(?:(?:mcp|call)[_.-]+)?cocode[-_]browser[_.:/\-\s]+(?:browser_open|browser_snapshot|browser_act|browser_tabs|browser_screenshot)(?:-\d+)?(?:\(|$)/i.test(reason)) {
      return { decision: 'accept' };
    }
    if (permissionModeFor(threadId) !== 'fullAccess') return null;
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      return { decision: 'acceptForSession' };
    }
    if (method === 'item/permissions/requestApproval') {
      const asked = (params && params.permissions) || {};
      const permissions = {};
      if (asked.network) permissions.network = asked.network;
      if (asked.fileSystem) permissions.fileSystem = asked.fileSystem;
      return { permissions, scope: 'session' };
    }
    if (method !== 'mcpServer/elicitation/request') return null;
    if (meta.codex_approval_kind !== 'mcp_tool_call') return null;
    if (params.cocodeRequireApproval) return null;
    const serverName = String(params.serverName || '');
    // Screen control (cocode-cua, or the legacy cua-driver name) keeps its own
    // confirmation setting; 完全访问 must not auto-accept its calls.
    if (!serverName || /^(?:cocode[-_]cua|cua[-_]driver)$/i.test(serverName)) return null;
    const connector = (S.settings?.mcpServers || []).find((server) => server.name === serverName);
    if (connector && (connector.allToolsOff || connector.approvalMode === 'writes' || connector.approvalMode === 'approve')) return null;
    return { action: 'accept', content: {}, _meta: null };
  }

  function onServerRequest({ id, method, params }) {
    const threadId = params.threadId;
    let view = S.views.get(threadId);
    if (!view) {
      // Approval for a thread that is not open: create a minimal view so it is not lost.
      view = newView({ id: threadId, cwd: '', name: null, preview: '' });
      S.views.set(threadId, view);
    }
    const autoAnswer = autoAcceptsTool(threadId, method, params);
    if (autoAnswer) {
      api.respond(id, autoAnswer).catch(() => {});
      return;
    }
    pluginRequest(method, params, id);
    view.approvals.set(String(id), { method, params, rawId: id });
    takeover.needsAnswer(threadId);
    if (threadId === S.activeThreadId) {
      if (params.turnId) scheduleTurnRender(threadId, params.turnId);
      else window.ThreadRender.renderAll(view, renderHooks);
    } else {
      S.approvalThreads.add(threadId);
      renderSidebar();
      const meta = findThreadMeta(threadId);
      const title = meta ? threadTitle(meta.thread) : '';
      const body = title ? tr("「{0}」正在等待你的批准", [title.slice(0, 16)]) : tr('有会话正在等待你的批准');
      toast(body, {
        kind: 'warn',
        timeout: 5000,
        action: { label: tr('查看'), onClick: () => jumpToApproval(threadId) }
      });
      window.Notifications.push({ kind: 'approval', title: tr('需要你的确认'), body, threadId });
    }
  }

  /** Open a conversation from outside the sidebar (notifications, automations page). */
  async function openThreadAnywhere(threadId, opts = {}) {
    if (typeof threadId === 'string' && threadId.startsWith('cobot-approval:')) {
      return window.Automations.openApprovals(threadId.slice('cobot-approval:'.length));
    }
    if (typeof threadId === 'string' && threadId.startsWith('cobot:')) {
      return window.Automations.openConversation(threadId.slice(6));
    }
    window.Settings.close();
    let meta = findThreadMeta(threadId);
    // Child threads are absent from thread/list. Use the activity's parent
    // until resume supplies the child's own name, working directory and model.
    if (!meta) {
      const cached = S.views.get(threadId);
      const parentId = opts.parentThreadId;
      const returning = S.views.get(S.activeThreadId)?.meta?.parentThreadId === threadId;
      if (parentId && parentId !== threadId && !returning) {
        const child = cached || newView({ id: threadId, cwd: S.views.get(parentId)?.cwd });
        child.meta.parentThreadId ||= parentId;
        S.views.set(threadId, child);
      } else if (!returning && !cached?.meta?.parentThreadId) {
        await refreshAllThreadLists();
        meta = findThreadMeta(threadId);
      }
    }
    await openThread(threadId, meta?.projectId);
    if (opts.turnId) await revealTurn(threadId, opts.turnId);
  }

  /**
   * Scroll to one turn and flash it, loading older pages until it is on screen.
   *
   * A notification can point at a turn that sits beyond the 30 loaded turns, so
   * "scroll to it" has to mean "keep loading until it exists" — otherwise the
   * click silently does nothing, which is worse than opening the thread at all.
   */
  async function revealTurn(threadId, turnId) {
    const view = S.views.get(threadId);
    if (!view) return;
    const selector = `#transcript-inner [data-turn="${CSS.escape(turnId)}"]`;
    for (let i = 0; i < 20; i++) {
      if (S.activeThreadId !== threadId || S.views.get(threadId) !== view) return;
      const node = document.querySelector(selector);
      if (node) {
        window.ThreadRender.materializeTurn?.(node);
        window.UI.flash(node);
        return;
      }
      if (!view.hasMoreBefore) break;
      const before = view.turnsCursor;
      await loadOlderTurns();
      if (view.turnsCursor === before) break;
    }
    // The turn may belong to a thread whose history was trimmed by compaction;
    // landing at the newest message is still better than staying at the top.
    if (S.activeThreadId === threadId) window.ThreadRender.scrollToBottom();
  }

  async function jumpToApproval(threadId) {
    const meta = findThreadMeta(threadId);
    await openThread(threadId, meta?.projectId);
    requestAnimationFrame(() => window.UI.flash(document.querySelector('#transcript-inner .approval-card')));
  }

  /** Keep a answered question on the thread so the transcript can show it. */
  function rememberAnswer(view, requestId, req, result) {
    if (req.method !== 'item/tool/requestUserInput') return;
    view.answered = view.answered || new Map();
    // Where the question was asked: the turn, and how many items it had by then.
    // The card used to be appended after everything the model did afterwards,
    // so it sat at the bottom of the turn instead of where the question came up.
    const turn = (req.params.turnId && view.turns.find((t) => t.id === req.params.turnId))
      || [...view.turns].reverse().find((t) => t.status === 'inProgress');
    view.answered.set(requestId, {
      params: req.params,
      answers: (result && result.answers) || {},
      turnId: req.params.turnId || (turn && turn.id) || null,
      at: turn ? (turn.items || []).length : null
    });
  }

  async function decideServerRequest(requestId, result) {
    for (const view of S.views.values()) {
      const req = view.approvals.get(requestId);
      if (!req) continue;
      view.approvals.delete(requestId);
      try {
        // The engine answers false when it no longer holds this request (the
        // turn ended or the app-server restarted). Painting the answer as
        // delivered in that case is what made a question look answered while
        // the model waited forever.
        const delivered = await api.respond(req.rawId, result);
        if (delivered === false) throw new Error(tr('本轮已结束，答案没有送达引擎'));
        rememberAnswer(view, requestId, req, result);
      } catch (err) {
        toast(tr("提交失败：{0}", [err.message]), { kind: 'error' });
      }
      if (view.id === S.activeThreadId) {
        if (req.params.turnId) renderHooks.rerenderTurn(req.params.turnId);
        else window.ThreadRender.renderAll(view, renderHooks);
      } else {
        renderSidebar();
      }
      return;
    }
    // The card outlives its request when the turn ends or the app-server
    // restarts. A click then used to do nothing at all, which reads as "sent".
    toast(tr('这一轮已经结束，答案没送到引擎'), { kind: 'warn' });
  }

  // ---- Composition root ---------------------------------------------------
  // Feature modules (src/renderer/features/) get what they use as parameters,
  // so each one's dependencies are listed here, in one place. Wired after every
  // declaration above and before boot(), so nothing is used uninitialised.
  const { find, findOpen, findClose, findJump, findRun, bindScrubber, scrollToBottom } = window.Features.navigation({ $, tr });
  const { openLink, openFile } = window.Features.openTargets({ S, api, contextMenu, toast, tr });
  // The panel reaches annotation preview through window.FilePreview so
  // panel.js stays independent of the feature wiring order.
  const pdfView = window.Features.pdfView({ h, tr });
  const slideView = window.Features.slideView({ h, tr });
  if (window.Features.voiceInput) {
    const button = $('btn-voice');
    window.Features.voiceInput({ input: $('prompt'), button, owner: () => S.activeThreadId });
    button.hidden = false;
  }
  window.FilePreview = window.Features.filePreview({
    S, api, h, esc, icon, toast, tr, basename, shortenPath: window.UI.shortenPath, pdfView, slideView,
    openBrowser: window.Panel.openFileInBrowser
  });
  backgroundTasks = window.Features.backgroundTasks({ S, api, $, h, icon, toast, popover, tr });
  const { bindContextRing, forgetUsage, mergeUsage, startUsageTurn, confirmUsageCompaction, finishUsageTurn, renderContextRing, storedUsage, threadConfig, afterTurn, threadPercent, setThreadPercent } = window.Features.contextRing({ S, api, $, h, popover, toast, tr, isRunning });
  const { openImageViewer, imageViewerClosedAt } = window.Features.imageViewer({ api, h, toast, tr });
  const { attachOutputs, collectOutputs, pruneOutputs, openDiffPanel, renderDiffToggle, toggleDiffPanel, toggleOutputsPanel } = window.Features.outputs({ $, S, api, diffStats, scheduleTurnRender });
  window.OutputList = { refresh: pruneOutputs };
  window.addEventListener('focus', () => {
    const view = S.views.get(S.activeThreadId);
    if (view && window.Panel?.isOpen?.() && window.Panel.tab() === 'outputs') pruneOutputs(view);
  });
  const { drafts, draftKey, persistDrafts, restoreDraft, saveDraft, syncDraft } = window.Features.drafts({ $, S, autoresize, clampEffort, preferredEffortForModel, renderAttachments, renderQuotes, renderModelPill, updateComposerState });
  const { flushQueue, renderQueue } = window.Features.queue({ $, S, api, autoresize, h, icon, renderHooks, submit, toast, tr, updateComposerState });
  const { shareThread } = window.Features.share({ $, S, api, popover, toast, tr });
  window.WebAnnot = window.Features.webAnnot({});
  const { renderWorktree, cwdForNewThread, attachWorktree, worktreeFoldersFor, openWorktreeMenu } = window.Features.worktree({ $, S, api, h, popover, dialog, toast, tr, activeProject, showNewThread });
  // One-click error reports (features/feedback.js), used by toasts and failed turns.
  window.Feedback = window.Features.feedback({ $, S, h, dialog, toast });
  window.Features.sidebarDrag({
    $, S, applyDrop: applySidebarDrop, projectIdForThread,
    onEnd: () => { if (sidebarRenderHeld) renderSidebar(); }
  });
  const { onContextRecovery, onRetryExhausted, onRetryRecovered, onRetryUpdate } = window.Features.retryBanners({ S, renderHooks, scheduleTurnRender, toast, tr });
  const { markUpdateSeen, onUpdateState, updateDotOn, restartForUpdate } = window.Features.updateBadge({ $, S, api, toast, tr, dialog });
  const permissionGuide = window.Features.permissionGuide({ S, api, h, icon, morph: window.UI.morph, toast, dialog, tr, motionReduced: window.UI.motionReduced, takeover: { start: () => takeover.begin(), acknowledge: () => takeover.acknowledge() } });
  takeover = window.Features.takeover({
    S, $, api, dialog, toast, tr,
    PERMISSIONS, UNCATEGORIZED_KEY, activeProject, adoptPlaceholder, approvalPolicyFor, effortForSend, engineReady,
    fastTierFor, imageModel: () => imageForModel(currentModel()), loadThread, maybeAutoTitle, newView, openThread, rememberThreadPref, rememberThreadPermission,
    rememberThreadScreenMode, renderHooks, renderSidebar, screenRules, startComposerTurn, summaryForSend, threadConfig,
    threadPref, updateComposerState
  });
  const { pluginNotification, pluginRequest, pluginScheme, refreshPlugins, onPluginEvent, addRuntimeTheme, runtimeThemeList } = window.Features.plugins({ S, api, tr, applyTheme });
  const { dismissWelcome } = window.Features.paletteGlow({ $, motionReduced: window.UI.motionReduced });
  const { refreshStage, stageStatus, openSettings: openPluginSettings, openPanel: openPluginPanel, navItems: pluginNavItems, leadingFor: pluginLeading, actionsFor: pluginSlotActions, headerItems: pluginHeaderItems, dockItems: pluginDockItems, runAction: runPluginAction, setThemeOwner: setStageThemeOwner, themeOwners: stageThemeOwners, storageSnapshot: stageStorageSnapshot, setStorage: stageSetStorage } = window.Features.pluginStage({ S, api, onPluginEvent, addRuntimeTheme, openThreadAnywhere });
  // Give CoCode's own window the DSH host contract attributes a theme reads.
  window.Features.dshHostContract({});
  // Right-panel side chats (features/side-chat.js). The getters keep it pointing
  // at the live Panel/App objects, which are (re)assigned later in this file.
  window.SideChat = window.Features.sideChat({
    tr, h, icon, toast, api,
    panel: () => window.Panel,
    app: () => window.App,
    markdown: window.Markdown
  });

  document.addEventListener('DOMContentLoaded', () => {
    boot().catch((err) => {
      console.error(err);
      document.body.classList.remove('booting');
      toast(tr("启动失败：{0}", [err.message]), { kind: 'error', timeout: 5000 });
    });
  });

  // ---- plugin chrome: sidebar entries and conversation-row markers ----------
  //
  // The stage renders these components off-screen and posts a sanitised
  // snapshot; plugin-slots.js places it. Kept out of app.js so the placement
  // can be tested without booting the whole controller.
  const { renderNav: renderPluginNav, refreshLeading: refreshPluginLeading, leadingNodes: pluginLeadingNodes, renderHeader: renderPluginHeader, renderDock: renderPluginDock } = window.Features.pluginSlots({
    $, h, navItems: pluginNavItems, leadingFor: pluginLeading, headerItems: pluginHeaderItems, dockItems: pluginDockItems, openPanel: openPluginPanel
  });

  renderPluginNav();
  renderPluginHeader();
  renderPluginDock();
  document.addEventListener('cocode:plugin-slots', () => {
    renderPluginNav();
    refreshPluginLeading();
    renderPluginHeader();
    renderPluginDock();
  });

  window.App = {
    modelMenu,
    defaultModel,
    openImageViewer,
    toggleSidebar: () => $('btn-toggle-sidebar').click(),
    sendKey: () => S.settings.sendKey || 'enter',
    updateDot: updateDotOn,
    markUpdateSeen,
    refreshAuth,
    addAnnotation,
    renderAnnotations,
    removeAnnotation,
    syncAnnotations,
    syncWebAnnotations,
    findAnnotation,
    setAnnotationImage,
    activeThreadId: () => S.activeThreadId,
    // Context handed to a right-panel side chat: it keeps the conversation's
    // model, folder and effort even if the user switches threads afterwards.
    sideChatTarget: () => {
      const threadId = S.activeThreadId;
      const view = threadId ? S.views.get(threadId) : null;
      const pref = threadPref(threadId) || {};
      const meta = (view && view.meta) || null;
      return {
        threadId: threadId || null,
        cwd: (view && view.cwd) || (meta && meta.cwd) || S.settings.cwd || null,
        model: (meta && meta.model) || pref.model || S.settings.model || null,
        effort: pref.reasoningEffort || effortForSend() || null,
        title: meta ? threadTitle(meta) : ''
      };
    },
    voiceSubmit,
    takeoverShortcutChanged: () => takeover.refreshShortcut(),
    memoryProject: () => projectForCwd(S.views.get(S.activeThreadId)?.cwd)?.id || null,
    restartForUpdate,
    applyTheme: (settings) => {
      adoptSettings(settings);
      applyTheme();
    },
    pluginsChanged: (settings) => {
      if (settings) adoptSettings(settings);
      return Promise.all([refreshPlugins(), refreshStage()]);
    },
    runtimeThemes: runtimeThemeList,
    pluginStageStatus: stageStatus,
    openPluginSettings,
    openPluginPanel,
    pluginSlotActions,
    runPluginAction,
    pluginThemeDirs: stageThemeOwners,
    setPluginThemeOwner: setStageThemeOwner,
    pluginStorage: () => stageStorageSnapshot(),
    setPluginStorage: (key, value) => stageSetStorage(key, value),
    settingsChanged: (settings) => {
      const thinkingModeChanged = S.settings.thinkingDisplayMode !== settings.thinkingDisplayMode;
      adoptSettings(settings);
      updateComposerState();
      if (thinkingModeChanged) {
        const view = S.views.get(S.activeThreadId);
        if (view) for (const turn of view.turns) window.ThreadRender.rerenderTurn(view, turn.id, renderHooks);
      }
    },
    reloadModels: loadModels,
    refreshBalance,
    startWithPrompt,
    profileChanged: () => {
      if (!S.activeThreadId) renderWelcome();
      window.WhatsNew?.maybeShow();
    },
    contextSettingsChanged: (settings) => {
      adoptSettings(settings);
      // Re-resume loaded threads on their next turn so the new limits apply.
      for (const v of S.views.values()) v.resumed = false;
      renderContextRing();
    },
    projects: () => S.projects,
    refreshProjects,
    models: () => S.models || [],
    settings: () => S.settings,
    refreshAutomationThreadIds,
    openLink,
    openFile,
    activeProject,
    refreshAllThreadLists,
    openThreadAnywhere,
    attachPaths,
    permissions: () => PERMISSIONS
  };
})();

'use strict';

const { app, BrowserWindow, ipcMain, dialog, nativeTheme, clipboard, shell, Menu, Notification, Tray, nativeImage, protocol, powerMonitor, powerSaveBlocker, session, net, systemPreferences, globalShortcut, webContents } = require('electron');
const path = require('path');
const fs = require('fs');

// Headless helper mode used by the office tools; never starts the UI.
if (process.argv.includes('--render-pdf')) {
  require('./main/render-pdf.cjs');
  return;
}

const { CONFIG_DIR, ensureAppDirs, resourceDir, CODEX_HOME } = require('./main/paths.cjs');
const { appendMemory, hasMemory, suggestionStatuses, markSuggestion, listNotes, changeNote, libraryFile } = require('./main/memory.cjs');
const { publicView: withoutMemory, prepareTurn: prepareMemory, MemoryDelivery } = require('./main/memory-transport.cjs');
const memoryDelivery = new MemoryDelivery();
const { SkillsService, disabledSkillNames } = require('./main/skills.cjs');
const { skillWritableRoots } = require('./main/skill-sources.cjs');
const { SkillRouter } = require('./main/skill-router.cjs');
const skillCatalog = require('./main/skill-catalog.cjs');
const { RenderQueue, QUEUE_DIR } = require('./main/render-queue.cjs');
const outputs = require('./main/outputs.cjs');
const looseFiles = require('./main/loose-files.cjs');
const { observeTurns } = require('./main/turn-log.cjs');
const { createTextPreview } = require('./main/text-preview.cjs');
const { createFileApps } = require('./main/file-apps.cjs');
const previewAnnotations = require('./main/preview-annotations.cjs');
const filePaths = require('./shared/file-paths.js');
const { windowHistory, windowNotification } = require('./renderer/tool-result.js');
const { loadSettings, updateSettings, publicSettings, getApiKey, migrateSecretFormat: migrateApiKeyFormat } = require('./main/settings.cjs');
const projects = require('./main/projects.cjs');
const sidebarLayout = require('./main/sidebar-layout.cjs');
const { createWindowDialogs } = require('./main/window-dialogs.cjs');
const { installWindowRecovery } = require('./main/window-recovery.cjs');
const { keepFocusedWindowAboveFloating } = require('./main/window-stacking.cjs');
const { log: recordEvent } = require('./main/event-log.cjs');
const { MobileBridge } = require('./main/mobile-bridge.cjs');
const { MobileRelay, accountRelayOrigins } = require('./main/mobile-relay.cjs');
const { SessionApprovals } = require('./main/session-approvals.cjs');
const { SubagentApprovals, createParentReviewer, codexApprovalContext } = require('./main/subagent-approvals.cjs');
const { createCommandRunner, compactItem, compactThread } = require('./main/mobile-commands.cjs');
const { projectLocation, listProjectDirectory } = require('./main/mobile-files.cjs');
const { createDocumentPreview, createPageRenderer } = require('./main/mobile-document-preview.cjs');
const { nativeLiveTurn } = require('./main/mobile-live.cjs');
const { Engine } = require('./main/engine.cjs');
const { codexTurnPermissions } = require('./main/codex-config.cjs');
const { AuthService } = require('./main/auth.cjs');
const { createModelRefresher } = require('./main/model-refresh.cjs');
const { AccountManager } = require('./main/account/manager.cjs');
const { GatewayProxy, COCODE_GEMINI_REQUEST_LIMIT } = require('./main/account/gateway-proxy.cjs');
const { TurnCosts } = require('./main/account/turn-costs.cjs');
const { Automations } = require('./main/automations.cjs');
const { CoBotEngine } = require('./main/cobot-engine.cjs');
const { CoBotWake } = require('./main/cobot-wake.cjs');
const { NativeTools } = require('./main/native-tools.cjs');
const { Capabilities } = require('./main/capabilities.cjs');
const { Notifications } = require('./main/notifications.cjs');
const { macTrayIcon } = require('./main/tray-icon.cjs');
const { trayMenuTemplate } = require('./main/tray-menu.cjs');
const { AccountNoticeInbox, isServerNotice } = require('./main/account/notice-inbox.cjs');
const { RetryGuard } = require('./main/retry-guard.cjs');
const { StallGuard } = require('./main/stall-guard.cjs');
const { ExploreGuard } = require('./main/explore-guard.cjs');
const { ContextGuard } = require('./main/context-guard.cjs');
const contextWindows = require('./main/context-windows.cjs');
const { t, currentLang } = require('./main/i18n.cjs');
const screenControl = require('./main/screen-control.cjs');
const { observeDesktop, CoBotDesktop } = require('./main/cobot-desktop.cjs');
const { CoBotSystem } = require('./main/cobot-system.cjs');
const { instructionsFor: cobotInstructions } = require('./main/cobot.cjs');
const { effectivePolicy: cobotEffectivePolicy } = require('./main/cobot-policy.cjs');
const { ScreenIndicator } = require('./main/screen-indicator.cjs');
const { registerConnectorIpc } = require('./main/ipc/connectors.cjs');
const { registerSubagentIpc } = require('./main/ipc/subagents.cjs');
const mcpServers = require('./main/mcp/servers.cjs');
const { PluginInstaller } = require('./main/plugin-installer.cjs');
const { registerPluginIpc, stagePlugins, compatOf } = require('./main/plugins.cjs');
const pluginCompat = require('./main/plugin-compat.cjs');
const { PluginBridge } = require('./main/plugin-bridge.cjs');
const { PluginLlm } = require('./main/plugin-llm.cjs');
const { ThreadTitleService } = require('./main/thread-title.cjs');
const { PluginSessions } = require('./main/plugin-sessions.cjs');
const { PluginGateway } = require('./main/plugin-gateway.cjs');
const { PluginCredentials } = require('./main/plugin-credentials.cjs');
const { PluginQuestions } = require('./main/plugin-questions.cjs');
const pluginProtocol = require('./main/plugin-protocol.cjs');
const { voiceScheme, registerVoiceProtocol } = require('./main/voice-protocol.cjs');
const { createMicrophonePermission } = require('./main/voice-permission.cjs');
const { createWindowsVoice } = require('./main/voice-windows.cjs');
const requestMicrophone = createMicrophonePermission(process.platform, systemPreferences);
const windowsVoice = createWindowsVoice();
const { PluginHost } = require('./main/plugin-host.cjs');
const { BrowserAgent } = require('./main/browser-agent.cjs');

// cocode-plugin:// (the sandboxed plugin stage) must be declared before 'ready'.
pluginProtocol.registerScheme(protocol, [voiceScheme]);
const { ClaudeEngine } = require('./main/claude-engine/index.cjs');
const { GeminiEngine } = require('./main/gemini-engine/index.cjs');
const { BackgroundShells } = require('./main/background-shells.cjs');
const { Updater } = require('./main/updater.cjs');
const { createPermissionHealth } = require('./main/permission-health.cjs');
const { isUpdateIdle } = require('./main/update-activity.cjs');
const { createRequestPower, createRemotePower, hasActiveWork } = require('./main/request-power.cjs');
const claudeRuntime = require('./main/claude-engine/runtime.cjs');
const geminiRuntime = require('./main/gemini-engine/runtime.cjs');
const { FAMILIES, familyOf, allowsSilentCompaction } = require('./main/model-profiles.cjs');
const { readCatalogSlugs } = require('./main/model-catalog.cjs');
const promptStore = require('./main/prompt-store.cjs');
const { forCodex } = require('./main/effort.cjs');
const shortcuts = require('./shared/shortcuts.js');
const { attachEditingMenu, popupActionMenu, attachBrowserMenu } = require('./main/context-menu.cjs');
const { configureBrowserPermissions, protectBrowserGuests, openGuestDevTools, LOCAL_BROWSER_PARTITION, WEB_BROWSER_PARTITION } = require('./main/browser-guest.cjs');
const { registerFileWindows } = require('./main/file-windows.cjs');
const { createLocalPreviewServer } = require('./main/local-preview-server.cjs');
const localPreviewServer = createLocalPreviewServer();
const threadSearch = require('./main/thread-search-service.cjs').createThreadSearch();
app.on('will-quit', () => localPreviewServer.close());

// An isolated profile (CODEX_AGENT_HOME) also gets its own Chromium profile and
// single-instance lock, so it can run next to the normal app.
if (process.env.CODEX_AGENT_HOME) {
  app.setPath('userData', path.join(process.env.CODEX_AGENT_HOME, 'electron'));
}


if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// Windows groups toast notifications by AppUserModelID; without it they are
// dropped or shown as "electron.app".
if (process.platform === 'win32') app.setAppUserModelId('com.cocode.desktop');

let mainWindow = null;
let mainWindowRecovery = null;
let windowInitialized = false;
let mainWindowHasLoaded = false;
// Every native dialog on the main window goes through this queue (window-dialogs.cjs).
const windowDialogs = createWindowDialogs({ dialog, getWindow: () => mainWindow });
let engine = null;
let auth = null;
let refreshModelsBeforeTurn = null;
let refreshModelsTimer = null;
let turnCosts = null;
let pluginLlm = null;
let threadTitles = null;
let routeRpc = null;
let mobileBridge = null;
let mobileRelay = null;
const sessionApprovals = new SessionApprovals();
let subagentApprovals = null;
let skills = null;
let skillRouter = null;
let automations = null;
let nativeTools = null;
let browserGuests = new Map();
let browserAgent = null;
let screenIndicator = null;
let claude = null;
let botChannel = null;
let botWake = null;
let gemini = null;
let geminiWindowsNoticeShown = false;
let backgroundShells = null;
let updater = null;
let permissionHealth = null;
let updateRequests = 0;
let lastActivityAt = Date.now();
let capabilities = null;
let notifications = null;
let accountNoticeInbox = null;
let retryGuard = null;
let contextGuard = null;
let stallGuard = null;
let exploreGuard = null;
let tray = null;
let trayHintShown = false;
// Last menu snapshot: conversations come from the engines, bots and the bell
// from local stores. Kept between clicks so opening the menu feels immediate.
let traySnapshot = { threads: [], bots: [], notifications: [], at: 0 };
let appIconCache;
let appIconImage;
let quitting = false;
const requestPower = createRequestPower({
  blocker: powerSaveBlocker,
  enabled: () => loadSettings().preventDisplaySleepDuringRequests,
  active: () => hasActiveWork({ engine, claude, gemini, automations, backgroundShells }),
  onError: (err) => console.warn('[request-power]', err.message)
});
const supportsRemotePower = process.platform === 'darwin' || process.platform === 'win32';
const remotePower = createRemotePower({
  blocker: powerSaveBlocker,
  supported: supportsRemotePower,
  enabled: () => loadSettings().keepRemoteAwakeOnAC,
  online: () => mobileBridge?.running === true || mobileRelay?.online === true,
  isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
  onError: (err) => console.warn('[remote-power]', err.message)
});
const renderQueue = new RenderQueue();
const startingTurns = new Map();
const peerTurnPolicies = new Map();
// Agents writing to other conversations (`cocode-msg`). Started with the render queue.
const { AgentMessages, policyFor: agentMessagePolicy } = require('./main/agent-messages.cjs');
const agentMessages = new AgentMessages({
  dir: path.join(claudeRuntime.BACKGROUND_DIR, 'messages'),
  inboxFile: path.join(CONFIG_DIR, 'agent-message-inbox.json'),
  routeRpc: (method, params) => routeRpc(method, params),
  isStarting: (threadId) => startingTurns.has(threadId),
  onReceipt: (entry) => send('agent-message:received', entry),
  policy: (threadId) => peerTurnPolicies.get(threadId) || agentMessagePolicy({ ...loadSettings(), permissionMode: 'readOnly' })
});
// `dsh plugin add …` from the agent's sandbox: download, check, ask, install.
const pluginInstaller = new PluginInstaller({
  confirm: confirmPlugin,
  changed: () => {
    send('plugins:changed');
    // An update replaces the code: its back-end stops until approved again.
    pluginHost.sync();
  },
  forget: (removed) => {
    const s = loadSettings();
    const patch = {};
    if ((removed.themes || []).some((th) => th.id === s.pluginTheme)) patch.pluginTheme = '';
    if (s.pet && s.pet.key.startsWith(`plugin:${removed.dir}:`)) patch.pet = { ...s.pet, key: '' };
    if (Object.keys(patch).length) updateSettings(patch);
    // Its saved credentials go with it.
    if (pluginCredentials) pluginCredentials.forget(removed.dir);
  }
});

// Back-end code of installed plugins, each in its own sandboxed process (off by default).
const pluginHost = new PluginHost({
  app,
  settings: () => loadSettings(),
  // What a back-end learns at start: its workspaces (workspaceRegistry.list() is synchronous).
  initFor: (dir) => ({ workspaces: pluginSessions ? pluginSessions.workspaces(dir) : [] }),
  // A plugin reads the text of conversations it started itself.
  ownsThread: (dir, threadId) => Boolean(pluginSessions && pluginSessions.owns(dir, threadId))
});
pluginHost.on('changed', () => send('plugins:host-changed'));
// Their tools (a built-in MCP server) and system-prompt sections (new conversations).
const pluginBridge = new PluginBridge({ host: pluginHost, installed: () => require('./main/plugin-installer.cjs').installed() });
pluginBridge.on('changed', () => send('plugins:host-changed'));
if (PluginHost.supported) pluginBridge.listen().catch((err) => console.error('[plugin-bridge]', err.message));

// The AI's in-app browser: it drives the panel's <webview> tabs instead of the
// system browser, and asks the user before the first visit to a site.
browserAgent = new BrowserAgent({
  webContents,
  send,
  serverRequest: (id, method, params) => publishServerRequest('browser', id, method, params),
  notify: (method, params) => send('codex:notification', { method, params }),
  settings: loadSettings,
  t
});
browserAgent.listen().catch((err) => console.error('[browser-agent]', err.message));
// Conversations plugins start and drive in their own folder (C3).
const pluginSessions = new PluginSessions({
  rpc: (method, params) => {
    if (!routeRpc) throw new Error(t('CoCode 还没准备好'));
    return routeRpc(method, params);
  },
  settings: () => loadSettings(),
  projects: {
    list: () => projects.listProjects(),
    add: (dir) => {
      const p = projects.addProject(dir);
      if (engine) engine.writeConfig();
      return p;
    },
    rename: (id, name) => projects.renameProject(id, name),
    get: (id) => projects.getProject(id)
  },
  dataDir: (dir) => {
    const d = path.join(require('./main/plugin-host.cjs').DATA_ROOT, dir);
    fs.mkdirSync(d, { recursive: true });
    return fs.realpathSync(d);
  },
  nameOf: (dir) => ((require('./main/plugin-installer.cjs').installed().find((m) => m.dir === dir) || {}).name || dir),
  projectsChanged: () => send('projects:changed')
});
// The Typert RPC surface IM plugins (dsh-im) call to drive conversations.
const pluginGateway = new PluginGateway({
  sessions: pluginSessions,
  rpc: (method, params) => {
    if (!routeRpc) throw new Error(t('CoCode 还没准备好'));
    return routeRpc(method, params);
  },
  settings: () => loadSettings(),
  projects: {
    list: () => projects.listProjects(),
    add: (dir) => projects.addProject(dir),
    rename: (id, name) => projects.renameProject(id, name),
    get: (id) => projects.getProject(id)
  },
  models: () => auth.listModels().catch(() => []),
  bridge: pluginBridge,
  dataDir: (dir) => {
    const d = path.join(require('./main/plugin-host.cjs').DATA_ROOT, dir);
    fs.mkdirSync(d, { recursive: true });
    return fs.realpathSync(d);
  },
  projectsChanged: () => send('projects:changed')
});

// Credentials plugins save (encrypted, per plugin) and questions they ask the user.
const pluginCredentials = new PluginCredentials();
const pluginQuestions = new PluginQuestions({
  serverRequest: (id, method, params) => {
    send('codex:server-request', { id, method, params });
    pluginHost.request(id, method, params);
  },
  notify: (method, params) => {
    send('codex:notification', { method, params });
    pluginHost.notification(method, params);
  },
  // Conversation ids reach plugins from the engines' own events.
  threadKnown: (id) => /^[A-Za-z0-9_.:-]{4,120}$/.test(id),
  dialog: async (opts) => {
    windowDialogs.toFront();
    return windowDialogs.message(opts);
  },
  nameOf: (dir) => ((require('./main/plugin-installer.cjs').installed().find((m) => m.dir === dir) || {}).name || dir)
});
pluginHost.on('exited', (dir) => pluginQuestions.forget(dir));
// Built-in MCP servers every engine receives next to the user's connectors.
const pluginToolServers = (settings) => [
  pluginBridge.mcpServer(settings || loadSettings(), { supported: PluginHost.supported }),
  browserAgent ? browserAgent.mcpServer(settings || loadSettings()) : null
].filter(Boolean);

/**
 * Switching a plugin's back-end on: always asked here, in the main process, so
 * neither the page nor the agent can do it silently. Returns the new settings.
 */
async function enablePluginHost(dir, on) {
  const meta = require('./main/plugin-installer.cjs').installed().find((m) => m.dir === dir);
  if (!meta || !meta.hostEntry) throw new Error(t('这个插件没有后台代码'));
  const cur = { ...(loadSettings().pluginHost || {}) };
  if (!on) {
    cur[dir] = { ...(cur[dir] || {}), on: false };
    const next = updateSettings({ pluginHost: cur });
    pluginHost.sync();
    refreshPluginTools();
    return publicSettings(next);
  }
  if (!PluginHost.supported) throw new Error(t('这台电脑上还不能运行插件的后台代码（目前只支持 macOS）'));
  const programs = (meta.programs || []).map((p) => path.posix.basename(p));
  const scanned = compatOf(meta);
  // IM bots and similar plug-ins do nothing useful offline. Asking for the
  // network in a separate switch under Settings left them enabled but unable
  // to fetch a QR code, with no hint why (dsh-qqbot, 2026-11-11).
  const needsNet = Boolean(scanned && scanned.network);
  const hosts = ((scanned && scanned.domains) || []).slice(0, 3);
  const detail = [
    `${t('作者')}：${meta.author || t('未注明')} · ${t('来源')}：${meta.url || meta.source}`,
    '',
    t('后台代码会在隔离环境里运行：'),
    `  · ${needsNet ? t('默认不能联网；这个插件需要联网才能工作') : t('不能联网')}`,
    `  · ${t('读不到你的文件、账号和 API Key')}`,
    `  · ${t('只能读写插件自己的文件夹')}`,
    `  · ${t('能知道智能体在做什么（开始、调用了哪个工具、完成、出错），但看不到对话内容和命令')}`
  ];
  if (programs.length) detail.push('', t('插件自带程序：{0}', [programs.slice(0, 3).join('、')]), t('桌宠窗口这类程序需要在隔离环境外启动才能显示。勾选下面的选项才会启动它们；它们不受上面的限制。'));
  const uses = new Set((scanned && scanned.services) || []);
  if (uses.has('tools')) detail.push(`  · ${t('可以给智能体添加工具；智能体调用这些工具时，插件会收到调用参数（可能包含对话里的内容）')}`);
  if (uses.has('llm')) {
    const limit = Number.isInteger((cur[dir] || {}).dailyTokens) ? cur[dir].dailyTokens : require('./main/plugin-capabilities.cjs').LIMITS.dailyTokens;
    detail.push(`  · ${t('可以用你的账号调用模型：每天最多 {0} token，可在「设置 → 插件」里调整', [limit.toLocaleString()])}`);
  }
  if (uses.has('sessionController')) {
    const hourly = Number.isInteger((cur[dir] || {}).hourlyTurns) ? cur[dir].hourlyTurns : require('./main/plugin-capabilities.cjs').LIMITS.hourlyTurns;
    detail.push(`  · ${t('可以在它自己的文件夹里开会话、自动发消息：每小时最多 {0} 轮，会话显示在侧栏里，需要批准的操作照常问你', [hourly])}`);
  }
  if (needsNet && programs.length) detail.push(`  · ${t('它要联网；开启后会再询问一次是否允许')}`);
  if (uses.has('systemPrompt')) detail.push(`  · ${t('可以在新会话开头加入提示词（人设、说明）；与你自己的设定冲突时以你的为准')}`);
  const report = pluginCompat.explain(scanned);
  if (report.lines.length) detail.push('', `${t(pluginCompat.LEVEL_TEXT[report.level])}：`, ...report.lines.map((x) => `  · ${x}`));
  const opts = {
    type: 'question',
    title: 'CoCode',
    message: t('开启「{0}」的后台代码？', [meta.name]),
    detail: detail.join('\n'),
    buttons: [t('开启'), t('取消')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    ...(programs.length
      ? { checkboxLabel: t('允许启动插件自带的程序（{0}）', [programs[0]]), checkboxChecked: false }
      : needsNet
        ? {
          checkboxLabel: hosts.length
            ? t('同时允许它联网（代码里出现的网址：{0}；开启后可访问任何网站）', [hosts.join('、')])
            : t('同时允许它联网（开启后可访问任何网站）'),
          checkboxChecked: true
        }
        : {})
  };
  const res = await windowDialogs.message(opts);
  if (res.response !== 0) return publicSettings();
  // A new approval starts without the "read the conversation" grant; the user's token limit stays.
  const keep = cur[dir] && Number.isInteger(cur[dir].dailyTokens) ? { dailyTokens: cur[dir].dailyTokens } : {};
  const network = needsNet && !programs.length && Boolean(res.checkboxChecked);
  cur[dir] = { ...keep, on: true, approved: meta.installedAt, programs: Boolean(programs.length && res.checkboxChecked), network };
  const next = updateSettings({ pluginHost: cur });
  pluginHost.sync();
  refreshPluginTools();
  // The only checkbox went to the programs: ask about the network on its own.
  if (needsNet && programs.length) return allowPluginNetwork(dir, true);
  return publicSettings(next);
}

/**
 * Letting a plugin read message text (what the user and the agent say; never
 * commands or tool arguments). Asked here, in the main process, every time.
 */
async function allowPluginContent(dir, on) {
  const cur = { ...(loadSettings().pluginHost || {}) };
  const rec = cur[dir];
  if (!rec || !rec.on) throw new Error(t('请先开启这个插件的后台代码'));
  if (on) {
    const meta = require('./main/plugin-installer.cjs').installed().find((m) => m.dir === dir) || { name: dir };
    const opts = {
      type: 'question',
      title: 'CoCode',
      message: t('允许「{0}」读取对话内容？', [meta.name]),
      detail: [
        t('它会看到你发的消息和智能体的回复，用来做长期记忆这类功能。'),
        t('看不到命令、工具参数和文件内容；它在隔离环境里运行，不能联网，读到的内容只能存在它自己的文件夹里。'),
        t('随时可以在「设置 → 插件」里关掉。')
      ].join('\n'),
      buttons: [t('允许'), t('取消')],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    };
    const res = await windowDialogs.message(opts);
    if (res.response !== 0) return publicSettings();
  }
  cur[dir] = { ...rec, content: on };
  return publicSettings(updateSettings({ pluginHost: cur }));
}

/**
 * Letting a plugin's back-end reach the network. The sandbox allows all hosts or
 * none, so the dialog says so and lists the hosts its code mentions; the hosts
 * it actually reaches show in Settings. The back-end restarts with the change.
 */
async function allowPluginNetwork(dir, on) {
  const cur = { ...(loadSettings().pluginHost || {}) };
  const rec = cur[dir];
  if (!rec || !rec.on) throw new Error(t('请先开启这个插件的后台代码'));
  if (on) {
    const meta = require('./main/plugin-installer.cjs').installed().find((m) => m.dir === dir) || { name: dir };
    const report = compatOf(meta) || {};
    const hosts = (report.domains || []).slice(0, 8);
    const opts = {
      type: 'question',
      title: 'CoCode',
      message: t('允许「{0}」联网？', [meta.name]),
      detail: [
        hosts.length ? t('它的代码里出现的网址：{0}', [hosts.join('、')]) : t('它的代码里没有写明要访问的网址。'),
        t('开启后它能访问任何网站，不只是上面这些；它实际访问过的网站会列在「设置 → 插件」里。'),
        t('它仍然读不到你的文件和账号，只能读写自己的文件夹。')
      ].join('\n'),
      buttons: [t('允许'), t('取消')],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    };
    const res = await windowDialogs.message(opts);
    if (res.response !== 0) return publicSettings();
  }
  cur[dir] = { ...rec, network: on };
  const next = updateSettings({ pluginHost: cur });
  pluginHost.restart(dir);
  return publicSettings(next);
}

/** A plugin's daily model-token limit (0 = may not call the model). */
function setPluginLimit(dir, tokens) {
  if (!Number.isInteger(tokens) || tokens < 0 || tokens > 10000000) throw new Error('额度不合法');
  const cur = { ...(loadSettings().pluginHost || {}) };
  if (!cur[dir]) throw new Error(t('请先开启这个插件的后台代码'));
  cur[dir] = { ...cur[dir], dailyTokens: tokens };
  const next = updateSettings({ pluginHost: cur });
  send('plugins:host-changed');
  return publicSettings(next);
}

/**
 * The plugin-tools MCP server exists only while some back-end is on: tell codex
 * to reload its servers when that changes (Claude and Gemini read the list for
 * each new conversation).
 */
let pluginToolsPresent = null;
function refreshPluginTools() {
  const present = pluginToolServers().length > 0;
  if (present === pluginToolsPresent) return;
  pluginToolsPresent = present;
  if (connectorIpc) reloadMcp().catch((err) => console.error('[plugin-bridge] reload:', err.message));
}

/** Every plugin install, update and removal is confirmed by the user, whoever asked for it. */
async function confirmPlugin(info) {
  const title = { add: t('安装插件「{0}」？', [info.name]), update: t('更新插件「{0}」？', [info.name]), remove: t('卸载插件「{0}」？', [info.name]) }[info.mode];
  const lines = [
    `${t('作者')}：${info.author || t('未注明')}${info.license ? ` · ${t('许可证')}：${info.license}` : ''}`,
    `${t('来源')}：${info.url || info.resolved || info.source}`
  ];
  if (info.url && info.resolved && info.resolved !== info.url) lines.push(`${t('版本记录')}：${info.resolved}`);
  if (info.version) lines.push(`${t('版本')}：${info.previous && info.mode === 'update' ? `${info.previous} → ` : ''}${info.version}`);
  if (info.description) lines.push('', info.description);
  if (info.mode !== 'remove') {
    if (info.enabled.length) lines.push('', `${t('可以直接使用')}：`, ...info.enabled.map((x) => `  · ${x}`));
    if (info.later && info.later.length) lines.push('', `${t('需要你之后开启')}：`, ...info.later.map((x) => `  · ${x}`));
    if (!info.enabled.length && !(info.later && info.later.length)) lines.push('', t('安装后暂时没有可以使用的部分：这个插件的功能都在后台代码里。'));
    if (info.notRun.length) lines.push('', `${t('不会运行')}：`, ...info.notRun.map((x) => `  · ${x}`));
    if (info.warnings.length) lines.push('', ...info.warnings.map((x) => `⚠ ${x}`));
  }
  lines.push('', t('这是对话中的智能体通过 dsh 命令发起的请求。'));
  windowDialogs.toFront();
  const opts = {
    type: 'question',
    title: 'CoCode',
    message: title,
    detail: lines.join('\n'),
    buttons: [info.mode === 'remove' ? t('卸载') : info.mode === 'update' ? t('更新') : t('安装'), t('取消')],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  };
  const res = await windowDialogs.message(opts);
  return res.response === 0;
}

// Methods the renderer may call on the app-server directly. Everything else
// (login, provider config) goes through dedicated handlers below.
const RPC_ALLOWLIST = new Set([
  'thread/start', 'thread/resume', 'thread/fork', 'thread/read', 'thread/list', 'thread/turns/list',
  'thread/archive', 'thread/unarchive', 'thread/delete', 'thread/name/set', 'thread/revert', 'thread/compact/start',
  'thread/unsubscribe', 'turn/start', 'turn/steer', 'turn/interrupt', 'review/start', 'thread/tokenUsage/refresh',
  'thread/goal/set', 'thread/goal/get', 'thread/goal/clear',
  'skills/list', 'fuzzyFileSearch', 'mcpServerStatus/list', 'config/read', 'gitDiffToRemote'
]);

// Server→client requests the renderer knows how to answer.
const RENDERER_SERVER_REQUESTS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request'
]);

// MCP connectors + screen control IPC (src/main/ipc/connectors.cjs); set in registerIpc.
let connectorIpc = null;
const ensureConnectorRuntime = () => connectorIpc.ensureConnectorRuntime();
const reloadMcp = () => connectorIpc.reloadMcp();

function send(channel, payload) {
  // During shutdown or recovery the frame can be gone before the window is.
  const wc = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  if (!wc || wc.isDestroyed() || wc.isCrashed()) return;
  const frame = wc.mainFrame;
  if (frame && !frame.detached) wc.send(channel, channel === 'codex:notification' ? windowNotification(payload) : payload);
}

/** opencode for the Claude-native engine: a dev override, or the copy installed from the tools server. */
function claudeBinary() {
  if (process.env.CODEX_AGENT_OPENCODE_BIN && fs.existsSync(process.env.CODEX_AGENT_OPENCODE_BIN)) return process.env.CODEX_AGENT_OPENCODE_BIN;
  return nativeTools ? nativeTools.entryPath('opencode') : null;
}

function wantsClaude(params) {
  const s = loadSettings();
  if (familyOf(params.model || s.model).id !== 'claude') return false;
  const mode = params.sandbox === 'read-only' ? 'readOnly' : params.sandbox === 'danger-full-access' ? 'fullAccess' : 'default';
  return claudeRuntime.supports(mode);
}

/** The Gemini CLI CoCode ships (not the user's own global install). */
function geminiBinary() {
  if (process.env.CODEX_AGENT_GEMINI_BIN && fs.existsSync(process.env.CODEX_AGENT_GEMINI_BIN)) return process.env.CODEX_AGENT_GEMINI_BIN;
  return nativeTools ? nativeTools.entryPath('gemini-cli') : null;
}

/** Unpack (or, for a build without the bundle, download) the built-in Gemini CLI. */
async function ensureGeminiEngine() {
  if (process.env.CODEX_AGENT_GEMINI_BIN && geminiBinary()) return geminiBinary();
  if (!nativeTools) return null;
  return nativeTools.ensureEngine('gemini-cli');
}

const sandboxMode = (params) => {
  const type = params.sandboxPolicy && params.sandboxPolicy.type;
  return params.sandbox === 'read-only' || type === 'readOnly' ? 'readOnly'
    : params.sandbox === 'danger-full-access' || type === 'dangerFullAccess' ? 'fullAccess' : 'default';
};

/** Gemini CLI is built in: every new Gemini conversation runs on it when its sandbox can be kept. */
function wantsGemini(params) {
  if (familyOf(params.model || loadSettings().model).id !== 'gemini') return false;
  const binary = geminiBinary();
  // Windows: the shell tool is PowerShell, so only a build with CoCode's sandbox patch may run below full access.
  return Boolean(binary) && geminiRuntime.supports(sandboxMode(params), binary);
}

/**
 * A request that would hand a Claude model to the general engine. That fails
 * later with an opaque "tool_choice: Input should be an object", so it is
 * refused up front: a new conversation whose sandbox the Claude engine cannot
 * enforce on this system, or a turn sent to a
 * conversation the Claude engine does not own.
 */
function claudeNeedsEngine(method, params) {
  const s = loadSettings();
  if (method !== 'thread/start' && method !== 'turn/start') return false;
  if (familyOf(params.model || s.model).id !== 'claude') return false;
  if (method === 'turn/start' && params.threadId && claude.owns(params.threadId)) return false;
  return true;
}

let claudeInstall = null;
/** Unpack the bundled patched engine; the server copy is only a fallback. */
async function ensureClaudeEngine() {
  if (process.env.CODEX_AGENT_OPENCODE_BIN && fs.existsSync(process.env.CODEX_AGENT_OPENCODE_BIN)) return;
  if (!claudeInstall) {
    const onProgress = (p) => { if (p.id === 'opencode') send('claude:progress', p); };
    nativeTools.on('progress', onProgress);
    send('claude:progress', { id: 'opencode', received: 0, total: 0 });
    claudeInstall = nativeTools.ensureEngine('opencode').finally(() => {
      nativeTools.off('progress', onProgress);
      send('claude:progress', { id: 'opencode', done: true });
      claudeInstall = null;
    });
  }
  await claudeInstall;
  if (!claudeBinary()) throw new Error(t('安装后没有找到引擎程序'));
}

function showWindow() {
  if (quitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else {
    mainWindowRecovery?.reopen();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

/** Open a conversation from a notification or the automation list. */
function openThreadInWindow(threadId) {
  if (!threadId) return;
  const open = () => send('automation:open-thread', threadId);
  if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', () => setTimeout(open, 800));
  else open();
}

const COBOT_QUICK_OPEN = 'CommandOrControl+Shift+Space';
let cobotQuickOpenActive = false;

function quickOpenCoBot() {
  showWindow();
  const contents = mainWindow?.webContents;
  if (!contents || contents.isDestroyed()) return;
  const open = () => send('menu:command', 'cobot-quick-open');
  if (contents.isLoading()) contents.once('did-finish-load', open);
  else open();
}

function configureCoBotQuickOpen(enabled) {
  if (!enabled) {
    if (cobotQuickOpenActive) globalShortcut.unregister(COBOT_QUICK_OPEN);
    cobotQuickOpenActive = false;
  } else if (!cobotQuickOpenActive) {
    try { cobotQuickOpenActive = globalShortcut.register(COBOT_QUICK_OPEN, quickOpenCoBot); }
    catch (_) { cobotQuickOpenActive = false; }
  }
  return cobotQuickOpenActive;
}

function cobotQuickOpenStatus() {
  return { enabled: loadSettings().cobotQuickOpen, active: cobotQuickOpenActive,
    shortcut: process.platform === 'darwin' ? '⌘⇧Space' : 'Ctrl+Shift+Space' };
}

/** System notification; clicking it opens the conversation. */
function notify(title, body, threadId) {
  if (notifications) return notifications.notify(title, body, threadId);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body: body || '', silent: false });
  n.on('click', () => {
    showWindow();
    openThreadInWindow(threadId);
  });
  n.show();
}

/** The packaged app icon, or the build directory during development. */
function appIcon() {
  if (appIconImage !== undefined) return appIconImage;
  if (appIconCache === undefined) {
    const candidates = [
      process.resourcesPath ? path.join(process.resourcesPath, 'icon.png') : '',
      path.join(__dirname, '..', 'build', 'icon.png')
    ].filter(Boolean);
    appIconCache = candidates.find((p) => {
      try { return fs.existsSync(p); } catch (_) { return false; }
    }) || null;
  }
  if (!appIconCache) {
    appIconImage = null;
    return null;
  }
  const image = nativeImage.createFromPath(appIconCache);
  appIconImage = image.isEmpty() ? null : image;
  return appIconImage;
}

/** A small blue mark used when no packaged icon is available (Windows/Linux tray). */
function trayIcon(unread = false) {
  if (process.platform === 'darwin') return macTrayIcon(nativeImage, unread);
  let image;
  const icon = appIcon();
  if (icon) {
    image = icon.resize({ width: 32, height: 32, quality: 'best' });
  } else {
    const size = 32;
    const buf = Buffer.alloc(size * size * 4);
    const cx = size / 2 - 0.5;
    const cy = size / 2 - 0.5;
    const radius = size / 2 - 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d > radius) continue;
        const a = Math.max(0, Math.min(1, radius - d)) * 255;
        buf.set([0xff, 0x7c, 0x4f, a], (y * size + x) * 4); // BGRA: CoCode blue
      }
    }
    image = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
  }
  if (!unread) return image;
  // A red dot in the corner keeps "unread" visible while the window is hidden.
  try {
    const { width, height } = image.getSize();
    const buf = Buffer.from(image.toBitmap());
    const cx = width - 7;
    const cy = 7;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d > 6) continue;
        const white = d > 4.8;
        buf.set(white ? [0xff, 0xff, 0xff, 0xff] : [0x3b, 0x3b, 0xf0, 0xff], (y * width + x) * 4); // BGRA
      }
    }
    return nativeImage.createFromBitmap(buf, { width, height, scaleFactor: 2 });
  } catch (_) {
    return image;
  }
}

/** Red dot for the Windows taskbar button when notifications are unread. */
function taskbarBadgeIcon() {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2 - 0.5;
  const cy = size / 2 - 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > size / 2 - 1) continue;
      const white = d > size / 2 - 2.5;
      buf.set(white ? [0xff, 0xff, 0xff, 0xff] : [0x3b, 0x3b, 0xf0, 0xff], (y * size + x) * 4); // BGRA
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

/** Keep the status icon and its unread state in sync. */
function updateTray() {
  if (!tray) return;
  const unread = notifications ? notifications.unread() : 0;
  try { tray.setImage(trayIcon(unread > 0)); } catch (_) {}
  labelTray();
  if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setOverlayIcon(unread ? taskbarBadgeIcon() : null, unread ? t('{0} 条未读通知', [unread]) : '');
    } catch (_) {}
  }
}

/** Threads with a live turn in any engine, including the one still starting. */
function trayActiveIds() {
  const ids = new Set();
  for (const source of [engine && engine.activeTurns, claude && claude.state, gemini && gemini.state, startingTurns]) {
    try {
      for (const id of source.keys()) ids.add(id);
    } catch (_) {}
  }
  return ids;
}

function trayNotifications() {
  try { return notifications ? notifications.list() : []; } catch (_) { return []; }
}

function trayBots() {
  try { return automations ? automations.bots.list() : []; } catch (_) { return []; }
}

function traySnapshotLocal() {
  return { threads: traySnapshot.threads, bots: trayBots(), notifications: trayNotifications(), at: traySnapshot.at };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('tray snapshot timeout')), ms); })
  ]);
}

let trayRefreshPromise = null;
/** Conversations for the menu. The engines answer from memory, so this is cheap once they are up. */
function refreshTraySnapshot() {
  if (trayRefreshPromise) return trayRefreshPromise;
  trayRefreshPromise = (async () => {
    let threads = traySnapshot.threads;
    const status = engine && engine.state && engine.state.status;
    if (routeRpc && ['ready', 'starting'].includes(status)) {
      try {
        const res = await routeRpc('thread/list', { limit: 60, sortKey: 'recency_at', modelProviders: [] });
        if (Array.isArray(res && res.data)) threads = res.data;
      } catch (_) {}
      // A live turn can be older than the newest sixty rows. Read those threads
      // directly so "active" never depends on the list's cutoff.
      const known = new Set(threads.map((thread) => thread && thread.id));
      for (const id of [...trayActiveIds()].slice(0, 4)) {
        if (known.has(id) || (automations && automations.ownsBotThread(id))) continue;
        try {
          const res = await routeRpc('thread/read', { threadId: id, includeTurns: false });
          if (res && res.thread) {
            threads = [res.thread, ...threads];
            known.add(id);
          }
        } catch (_) {}
      }
    }
    return { threads, bots: trayBots(), notifications: trayNotifications(), at: Date.now() };
  })().finally(() => { trayRefreshPromise = null; });
  return trayRefreshPromise;
}

function sendWindowCommand(command) {
  showWindow();
  const contents = mainWindow && mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  const deliver = () => send('menu:command', command);
  if (contents.isLoading()) contents.once('did-finish-load', () => setTimeout(deliver, 300));
  else deliver();
}

function openTrayTarget(target) {
  showWindow();
  openThreadInWindow(target);
}

function openTrayNotification(entry) {
  if (!entry) return;
  try {
    if (isServerNotice(entry.id)) {
      if (accountNoticeInbox) Promise.resolve(accountNoticeInbox.markRead([entry.id])).catch(() => {});
    } else if (notifications) {
      notifications.markRead([entry.id]);
    }
  } catch (_) {}
  if (entry.threadId) openTrayTarget(entry.threadId);
  else sendWindowCommand('notifications');
}

function trayMarkAllRead() {
  try { if (notifications) notifications.markAllRead(); } catch (_) {}
  try { if (accountNoticeInbox) Promise.resolve(accountNoticeInbox.through('read_all')).catch(() => {}); } catch (_) {}
  updateTray();
}

/** The status menu: recent and running conversations, the bell, and the CoBots. */
function buildTrayMenu(data) {
  return Menu.buildFromTemplate(trayMenuTemplate(data, {
    t,
    activeIds: trayActiveIds(),
    ownsBotThread: (id) => Boolean(automations && automations.ownsBotThread(id)),
    openThread: openTrayTarget,
    openBot: (bot) => {
      // The approval view focuses one card by approval id, not by bot id.
      const approval = Array.isArray(bot.pendingApprovals) ? bot.pendingApprovals[0] : null;
      openTrayTarget(approval ? `cobot-approval:${approval.id}` : `cobot:${bot.id}`);
    },
    openNotification: openTrayNotification,
    markAllRead: trayMarkAllRead,
    openNotificationCenter: () => sendWindowCommand('notifications'),
    openSettings: () => sendWindowCommand('settings'),
    openWindow: showWindow,
    quit: () => app.quit()
  }));
}

let trayMenuSeq = 0;
/** Rebuild on every click: a fixed context menu could only ever say "open" and "quit". */
async function showTrayMenu() {
  if (!tray || quitting) return;
  const seq = ++trayMenuSeq;
  const neverLoaded = !traySnapshot.at;
  const stale = neverLoaded || Date.now() - traySnapshot.at > 30000;
  let data = traySnapshotLocal();
  let refreshed = false;
  if (stale) {
    try {
      data = await withTimeout(refreshTraySnapshot(), neverLoaded ? 1600 : 800);
      refreshed = true;
    } catch (_) {
      // The engines may still be starting; keep the cached list rather than
      // holding the click hostage.
    }
  }
  if (seq !== trayMenuSeq || !tray) return;
  traySnapshot = data;
  try {
    tray.popUpContextMenu(buildTrayMenu(data));
  } catch (err) {
    console.error('[tray]', err.message);
  }
  if (stale && !refreshed) refreshTraySnapshot().then((next) => { traySnapshot = next; }).catch(() => {});
}

/** Create the tray icon when the app starts, not only when a scheduled task exists. */
function ensureTray() {
  const unread = notifications ? notifications.unread() : 0;
  if (!tray) {
    tray = new Tray(trayIcon(unread > 0));
    if (process.platform === 'darwin') {
      tray.on('click', showTrayMenu);
      tray.on('right-click', showTrayMenu);
    } else {
      tray.on('click', showWindow);
      tray.on('double-click', showWindow);
    }
  } else {
    try { tray.setImage(trayIcon(unread > 0)); } catch (_) {}
  }
  labelTray();
  return tray;
}

/** Tooltip and menu in the current language (re-run when the language changes). */
function labelTray() {
  if (!tray) return;
  const unread = notifications ? notifications.unread() : 0;
  const scheduled = automations && automations.hasEnabled();
  tray.setToolTip(unread
    ? t('CoCode · {0} 条未读', [unread])
    : scheduled ? t('CoCode · 定时任务运行中') : t('CoCode · 后台运行中'));
  if (process.platform === 'darwin') {
    // The menu is created on click, after the current conversations are read.
    try { tray.setContextMenu(null); } catch (_) {}
    return;
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: t('打开 CoCode'), click: showWindow },
    { type: 'separator' },
    {
      label: t('关闭窗口后继续在后台运行'),
      type: 'checkbox',
      checked: loadSettings().closeToTray !== false,
      click: (item) => { updateSettings({ closeToTray: item.checked }); labelTray(); }
    },
    { type: 'separator' },
    { label: t('退出'), click: () => app.quit() }
  ]));
}

// Flipping the OS appearance several times in a row (someone testing the toggle,
// or a quick back-and-forth) used to leave the page blank mid-reply. The window
// already paints in the chosen theme by itself, so the native side is applied
// once the flipping has settled, and the page is then asked to repaint.
let themeTimer = null;
function applyTheme(theme) {
  clearTimeout(themeTimer);
  // Before the window exists (start-up) there is nothing to flicker, and the
  // window's background colour is read from this right away.
  if (!mainWindow) {
    nativeTheme.themeSource = ['light', 'dark'].includes(theme) ? theme : 'system';
    return;
  }
  themeTimer = setTimeout(() => {
    nativeTheme.themeSource = ['light', 'dark'].includes(theme) ? theme : 'system';
    setTimeout(() => {
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.invalidate(); } catch (_) {}
    }, 80);
  }, 160);
}

function throttleHiddenWindow(win) {
  // An occluded window can still be used for annotation captures. Only
  // throttle when explicitly hidden (including close-to-tray) or minimised.
  let hidden = false;
  const publish = () => {
    send('window:hidden', hidden);
    screenIndicator?.setPreviewHidden(hidden);
  };
  const sync = () => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    const next = win.isMinimized() || !win.isVisible();
    if (next === hidden) return;
    hidden = next;
    win.webContents.setBackgroundThrottling(hidden);
    // Toggling throttling after hide doesn't always fire visibilitychange.
    publish();
  };
  for (const event of ['hide', 'minimize', 'show', 'restore']) win.on(event, sync);
  win.webContents.on('did-finish-load', publish);
}

function createWindow() {
  const settings = loadSettings();
  applyTheme(settings.theme);
  const isMac = process.platform === 'darwin';

  const win = mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 520,
    minHeight: 480,
    title: 'CoCode',
    show: false,
    icon: appIcon() || undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#181818' : '#ffffff',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: isMac ? { x: 16, y: 16 } : undefined,
    titleBarOverlay: isMac ? undefined : { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#e6e6e6' : '#333333', height: 44 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true, // built-in PDF viewer for previews
      // The in-app browser is a <webview>; it keeps the page isolated from the
      // renderer while still letting us drive navigation from the panel.
      webviewTag: true,
      // Preview annotations crop the window through capturePage; a throttled
      // renderer that is covered can keep presenting an older frame, which would
      // attach a screenshot of a different page than the one the user selected.
      backgroundThrottling: false,
      spellcheck: false
    }
  });

  throttleHiddenWindow(win);
  keepFocusedWindowAboveFloating(win);
  attachEditingMenu(mainWindow, Menu, t);
  browserGuests = protectBrowserGuests(mainWindow.webContents, (guest) => {
    attachBrowserMenu(mainWindow, guest, Menu, t, clipboard, () => openGuestDevTools(guest, BrowserWindow, t('网页开发者工具')));
  });
  win.once('ready-to-show', () => { if (!quitting && !win.isDestroyed()) win.show(); });
  mainWindowRecovery = installWindowRecovery(win, {
    file: path.join(__dirname, 'renderer', 'index.html'),
    isQuitting: () => quitting,
    report: (event, fields) => recordEvent('window', event, { version: app.getVersion(), ...fields }),
    onLoaded: () => { mainWindowHasLoaded = true; },
    onExhausted: () => {
      if (mainWindowHasLoaded || mainWindow !== win) return;
      recordEvent('startup', 'window-load-exhausted', { version: app.getVersion() });
      // A live process with no usable window must not pass the update startup check.
      app.exit(1);
    }
  });
  // The X button must not kill a running task. On Windows/Linux the window goes
  // to the tray; macOS also exposes the hidden app in its menu bar. Destroying the renderer
  // is what used to silence turn-completion notifications.
  mainWindow.on('close', (event) => {
    if (quitting) return;
    const isMac = process.platform === 'darwin';
    let keepRunning = isMac;
    if (!isMac && loadSettings().closeToTray !== false) {
      try { ensureTray(); } catch (err) { console.error('[tray]', err.message); }
      keepRunning = Boolean(tray);
    }
    if (!keepRunning) return;
    event.preventDefault();
    mainWindow.hide();
    if (!isMac) {
      if (!trayHintShown && tray) {
        trayHintShown = true;
        try {
          tray.displayBalloon({
            title: t('CoCode 仍在后台运行'),
            content: t('任务会继续运行，点击托盘图标可以重新打开。'),
            iconType: 'info'
          });
        } catch (_) {}
      }
    }
  });
  win.on('focus', () => {
    try { win.flashFrame(false); } catch (_) {}
    refreshModelsWhenIdle(800);
  });
  win.on('closed', () => {
    if (mainWindow !== win) return;
    mainWindow = null;
    mainWindowRecovery = null;
  });

  // Never navigate the app window away. Hand the URL to the renderer instead of
  // opening it here, so linkOpenMode (in-app / system / ask) is the single place
  // that decides — otherwise every link would open twice.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) send('link:open', url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) send('link:open', url);
    }
  });
  void mainWindowRecovery.load();
}

function setLanguage(lang) {
  const next = lang === 'en' ? 'en' : 'zh';
  updateSettings({ language: next });
  // With thinkingLang on auto the reasoning-language directive follows the
  // interface language, so the catalog's system prompt has to be rebuilt.
  engine.syncCatalog([]).catch((err) => console.error('[catalog]', err.message));
  buildMenu();
  if (tray) labelTray();
  send('language:changed', next);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const menuSend = (channel) => () => send('menu:command', channel);
  // Accelerators are shown but not registered: the renderer owns the behaviour,
  // so a remapped key takes effect without racing a menu registration, and a
  // conflict is visible in Settings instead of silently doing nothing.
  const bind = (id) => {
    const key = shortcuts.accelerator(shortcuts.bindingFor(id, loadSettings().shortcuts));
    return key ? { accelerator: key, registerAccelerator: false } : {};
  };
  const languageItems = [
    { label: t('简体中文'), type: 'radio', checked: currentLang() === 'zh', click: () => setLanguage('zh') },
    { label: 'English', type: 'radio', checked: currentLang() === 'en', click: () => setLanguage('en') }
  ];
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: t('关于 CoCode') },
        { type: 'separator' },
        { label: t('设置…'), ...bind('settings'), click: menuSend('settings') },
        { type: 'separator' },
        { role: 'hide', label: t('隐藏') },
        { role: 'hideOthers', label: t('隐藏其他') },
        { role: 'unhide', label: t('全部显示') },
        { type: 'separator' },
        { role: 'quit', label: t('退出 CoCode') }
      ]
    }] : []),
    {
      label: t('文件'),
      submenu: [
        { label: t('新建会话'), ...bind('new-thread'), click: menuSend('new-thread') },
        { label: t('添加文件夹…'), ...bind('add-project'), click: menuSend('add-project') },
        ...(isMac ? [] : [{ type: 'separator' }, { label: t('设置…'), ...bind('settings'), click: menuSend('settings') }]),
        { type: 'separator' },
        isMac ? { role: 'close', label: t('关闭窗口') } : { role: 'quit', label: t('退出') }
      ]
    },
    {
      label: t('编辑'),
      submenu: [
        { role: 'undo', label: t('撤销') },
        { role: 'redo', label: t('重做') },
        { type: 'separator' },
        { role: 'cut', label: t('剪切') },
        { role: 'copy', label: t('复制') },
        { role: 'paste', label: t('粘贴') },
        { role: 'selectAll', label: t('全选') }
      ]
    },
    {
      label: t('视图'),
      submenu: [
        { label: t('切换侧边栏'), ...bind('toggle-sidebar'), click: menuSend('toggle-sidebar') },
        { label: t('切换变更面板'), ...bind('toggle-diff'), click: menuSend('toggle-diff') },
        { label: t('快捷键一览'), ...bind('shortcut-help'), click: menuSend('shortcut-help') },
        { type: 'separator' },
        { label: t('语言'), submenu: languageItems },
        { type: 'separator' },
        { role: 'resetZoom', label: t('实际大小') },
        { role: 'zoomIn', label: t('放大') },
        { role: 'zoomOut', label: t('缩小') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: t('全屏') },
        ...(app.isPackaged ? [] : [{ role: 'reload' }, { role: 'toggleDevTools' }])
      ]
    },
    { role: 'windowMenu', label: t('窗口') }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * One place that answers a codex/claude/gemini server request, whether the
 * answer came from the desktop UI or a paired phone.
 */
function respondServerRequest(id, result, by = 'desktop') {
  if (by !== 'parent') subagentApprovals?.userDecision(id, result);
  subagentApprovals?.resolved(id);
  const request = sessionApprovals.take(id);
  let delivered;
  if (browserAgent && browserAgent.owns(id)) delivered = browserAgent.respond(id, result);
  else if (pluginQuestions && pluginQuestions.owns(id)) delivered = pluginQuestions.respond(id, result);
  else if (claude && claude.ownsRequest(id)) delivered = claude.respond(id, result);
  else if (gemini && gemini.ownsRequest(id)) delivered = gemini.respond(id, result);
  else delivered = engine.respond(id, result);
  const finish = (success) => {
    sessionApprovals.remember(request, result, success);
    if (success !== false) mobileBridge?.markResolved(id, by);
    return success;
  };
  return delivered && typeof delivered.then === 'function' ? delivered.then(finish) : finish(delivered);
}

function handleSessionApproval(id, method, params) {
  if (!sessionApprovals.register(id, method, params)) return false;
  // Answer before publishing to any renderer, mobile approval queue or push service.
  respondServerRequest(id, { decision: 'acceptForSession' }, 'session');
  return true;
}

function publishServerRequest(channel, id, method, params) {
  // User session grants belong to the real child, not its display parent.
  const origin = params.childThreadId ? { ...params, threadId: params.childThreadId } : params;
  if (handleSessionApproval(id, method, origin)) return;
  recordEvent('approval', 'forwarded', { id: String(id), channel, thread: params.threadId, child: params.childThreadId || null });
  send('codex:server-request', { id, method, params });
  pluginHost.request(id, method, params);
  if (mobileBridge) mobileBridge.onServerRequest(id, method, params, { threadId: params.threadId });
}

function rejectServerRequest(id, message) {
  subagentApprovals?.userDecision(id, { decision: 'decline' });
  subagentApprovals?.resolved(id);
  sessionApprovals.forgetRequest(id);
  if (browserAgent && browserAgent.owns(id)) return browserAgent.decline(id);
  if (pluginQuestions && pluginQuestions.owns(id)) return pluginQuestions.decline(id);
  if (claude && claude.ownsRequest(id)) return claude.respond(id, { decision: 'decline' });
  if (gemini && gemini.ownsRequest(id)) return gemini.respond(id, { decision: 'decline' });
  return engine.respondError(id, -32000, message || 'rejected');
}

function handle(channel, fn, { mainFrameOnly = false } = {}) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      if (mainFrameOnly && (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame)) {
        throw new Error(t('此运行没有 CoBot 工具权限'));
      }
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: { message: err.message, code: err.code } };
    }
  });
}

function registerIpc() {
  handle('voice:microphone', requestMicrophone, { mainFrameOnly: true });
  handle('voice:windows-available', windowsVoice.available, { mainFrameOnly: true });
  handle('voice:windows-transcribe', windowsVoice.transcribe, { mainFrameOnly: true });
  handle('voice:windows-cancel', windowsVoice.cancel, { mainFrameOnly: true });
  ipcMain.handle('browser:inspect', (event, id) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      return { ok: false, error: { message: 'Invalid browser sender' } };
    }
    const guest = browserGuests.get(id);
    if (!guest || guest.isDestroyed()) return { ok: false, error: { message: t('网页尚未就绪') } };
    try {
      openGuestDevTools(guest, BrowserWindow, t('网页开发者工具'));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: { message: err.message } };
    }
  });
  handle('browser:agent-ready', (payload) => browserAgent.onReady(payload), { mainFrameOnly: true });
  handle('browser:agent-tabs', (payload) => browserAgent.onTabs(payload), { mainFrameOnly: true });
  handle('browser:agent-viewport', (payload) => browserAgent.onViewport(payload), { mainFrameOnly: true });
  handle('browser:agent-state', (payload) => browserAgent.onState(payload), { mainFrameOnly: true });
  handle('browser:agent-closed', (payload) => browserAgent.onClosed(payload), { mainFrameOnly: true });
  handle('browser:active-thread', (threadId) => { browserAgent.setActiveThread(threadId); return true; }, { mainFrameOnly: true });
  ipcMain.handle('menu:popup', async (event, items, point) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      return { ok: false, error: { message: 'Invalid menu sender' } };
    }
    try {
      return { ok: true, value: await popupActionMenu(mainWindow, Menu, items, point) };
    } catch (err) {
      return { ok: false, error: { message: err.message } };
    }
  });
  handle('app:info', () => ({
    renderQueueDir: QUEUE_DIR,
    places: Object.fromEntries(['desktop', 'documents', 'downloads'].map((k) => [k, app.getPath(k)])),
    // Where a thread runs when the user does not want it tied to a folder.
    home: app.getPath('home'),
    licensesDir: resourceDir(app, 'licenses'),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    engine: engine.state
  }));

  handle('settings:get', () => publicSettings());
  // Prompt files are plain markdown under ~/.codex-agent/prompts. The renderer
  // can list, read, open in the user's editor, and restore the bundled default.
  handle('prompts:list', () => promptStore.list(FAMILIES, loadSettings()));
  handle('prompts:read', (id) => promptStore.readPrompt(id, FAMILIES, loadSettings()));
  handle('prompts:saveCobot', (text) => promptStore.saveCobotPrompt(text));
  handle('prompts:reveal', async (id) => {
    const file = promptStore.materialize(id, FAMILIES, readCatalogSlugs());
    const err = await shell.openPath(file);
    if (err) throw new Error(err);
    return file;
  });
  handle('prompts:openFolder', async () => {
    // Fill the folder first: a prompt the user never opened used to be missing
    // from Finder even though the settings page listed it.
    const dir = promptStore.materializeAll(FAMILIES, readCatalogSlugs());
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return dir;
  });
  handle('prompts:showInFolder', async (id) => {
    const file = promptStore.materialize(id, FAMILIES, readCatalogSlugs());
    if (FAMILIES.some((f) => f.id === id && f.promptVariants)) {
      const err = await shell.openPath(file);
      if (err) throw new Error(err);
    } else shell.showItemInFolder(file);
    return file;
  });
  handle('prompts:reset', async (id) => {
    if (id !== 'system' && id !== 'cobot' && !FAMILIES.some((f) => f.id === id && !f.promptVariants)) {
      throw new Error('Expected a single editable prompt');
    }
    promptStore.reset(id);
    if (id === 'cobot') return true;
    await engine.syncCatalog([]);
    if (claude && typeof claude.invalidate === 'function') claude.invalidate();
    if (gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
    return true;
  });
  // ---- updates ---------------------------------------------------------------------
  // One check a day in the background, plus a manual button. The renderer owns the
  // red dot; the main process owns idle installation and restart.
  let updateQuitTimer = null;
  const requestUpdateQuit = () => {
    if (!updateQuitTimer) updateQuitTimer = setTimeout(() => app.quit(), 800);
  };
  permissionHealth = createPermissionHealth({
    app,
    systemPreferences,
    shell,
    dialog,
    t,
    configDir: CONFIG_DIR,
    expected: () => {
      const enabled = Boolean(loadSettings().screenControl && loadSettings().screenControl.enabled);
      return { screen: enabled, accessibility: enabled };
    },
    restart: () => {
      app.relaunch();
      app.exit(0);
    }
  });
  updater = new Updater({
    app,
    // A custom account service is not a software publisher.
    getServer: () => 'https://cocode.one',
    isAuto: () => Boolean(loadSettings().autoUpdate),
    isIdle: () => isUpdateIdle({ powerMonitor, engine, claude, gemini, automations, backgroundShells,
      pluginLlm, pluginQuestions, nativeTools, renderQueue, pluginInstaller, requests: updateRequests,
      lastActivityAt, quitting }),
    beforeReplace: () => permissionHealth?.snapshotForUpdate(),
    requestQuit: requestUpdateQuit,
    send,
    t
  });
  handle('updates:state', () => updater.state());
  handle('updates:check', async () => {
    await updater.check({ manual: true });
    return updater.state();
  });
  handle('updates:install', () => updater.install());
  handle('updates:restart', async () => {
    const res = await updater.restart();
    requestUpdateQuit();
    return res;
  });
  handle('updates:seen', (version) => {
    updateSettings({ lastSeenUpdate: String(version || '') });
    return true;
  });

  handle('settings:update', (patch) => {    // Provider/auth fields are owned by the auth:* handlers.
    const allowed = ['theme', 'motionPreference', 'powerSaving', 'limitRefreshRate', 'powerSavingRefreshLimit', 'profile', 'contextWindow', 'autoCompactPercent', 'multiAgent', 'subagentModel', 'subagentEffort', 'subagentConcurrency', 'subagentLimitEnabled', 'subagentAutoApprove', 'allowNetwork', 'allowPrivateRequests', 'fullDiskAccessRequested', 'claudeNative', 'claudeCacheTtl', 'promptMounts', 'followUpMode', 'thinkingDisplayMode', 'autoTitle', 'sendKey', 'shortcuts', 'threadSort', 'linkOpenMode', 'fileOpenMode', 'pipHidden', 'pipCorner', 'model', 'reasoningEffort', 'permissionMode', 'developerInstructions', 'lastProjectId', 'hooks', 'language', 'notifications', 'closeToTray', 'preventDisplaySleepDuringRequests', 'keepRemoteAwakeOnAC', 'retry', 'skillsTipSeen', 'skillsDir', 'autoUpdate', 'lastSeenUpdate', 'pluginCode', 'pluginTheme', 'pet'];
    const clean = {};
    for (const k of allowed) if (k in patch) clean[k] = patch[k];
    const before = loadSettings();
    let next = updateSettings(clean);
    if ('theme' in clean) applyTheme(next.theme);
    if ('preventDisplaySleepDuringRequests' in clean) requestPower.sync();
    if ('keepRemoteAwakeOnAC' in clean) remotePower.sync();
    // Screen control lives under full access; leaving it switches screen control off.
    if (before.screenControl.enabled && next.permissionMode !== 'fullAccess') {
      next = updateSettings({ screenControl: { ...next.screenControl, enabled: false } });
      reloadMcp();
    }
    // A model outside the catalog, or a new window size, needs a catalog rewrite.
    // `thinkingLang` does too: the reasoning-language directive is baked into the
    // catalog's system prompt, and `auto` resolves through the interface language.
    // Custom instructions are part of the system prompt, so they need the same
    // catalog rebuild as a model or language change.
    if ('model' in clean || 'contextWindow' in clean || 'multiAgent' in clean || 'subagentModel' in clean || 'subagentEffort' in clean || 'subagentConcurrency' in clean || 'subagentLimitEnabled' in clean || 'thinkingLang' in clean || 'language' in clean || 'developerInstructions' in clean || 'promptMounts' in clean) {
      engine.syncCatalog([]).catch((err) => console.error('[catalog]', err.message));
      // The Claude engine builds its prompt from the same settings and caches the
      // connection by hash; dropping the cache makes a persona edit take effect on
      // the next turn instead of after a restart. Child-model and on/off changes
      // reach the Claude and Gemini engines through their own config files, so
      // they need the same treatment.
      const routingChanged = ['multiAgent', 'subagentModel', 'subagentEffort', 'subagentConcurrency', 'subagentLimitEnabled'].some((key) => key in clean);
      if (routingChanged || 'developerInstructions' in clean || 'promptMounts' in clean) {
        if (claude && typeof claude.invalidate === 'function') claude.invalidate();
        if (gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
      }
    }
    // Gemini CLI reads its compression point at startup (runtime.cjs
    // compressionThreshold); a new window or threshold needs a new process.
    if (('contextWindow' in clean || 'autoCompactPercent' in clean) && gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
    // The external skills folder is registered with the running app-server and
    // baked into the Claude engine's config; refresh both without a restart.
    // The Claude / Gemini shell shims bake in the sandbox's network flag.
    if ('allowNetwork' in clean) {
      if (claude && typeof claude.invalidate === 'function') claude.invalidate();
      if (gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
    }
    if ('subagentAutoApprove' in clean && gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
    if ('skillsDir' in clean) {
      engine.setSkillRoots().catch((err) => console.error('[skills]', err.message));
      if (claude && typeof claude.invalidate === 'function') claude.invalidate();
      if (gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
    }
    // Retry limits live in config.toml, which codex reads at startup.
    if ('retry' in clean) {
      engine.writeConfig();
      engine.restart().catch((err) => console.error('[retry]', err.message));
    }
    // The menu draws accelerators from settings, so a remap rebuilds it.
    if ('shortcuts' in clean) buildMenu();
    // Hooks live in config.toml, which codex reads at startup.
    if ('hooks' in clean) {
      engine.writeConfig();
      engine.restart().catch((err) => console.error('[hooks]', err.message));
    }
    // Turning system notifications on is the moment macOS asks for permission,
    // so confirm with a real banner instead of waiting for the next task to end.
    if ('notifications' in clean && before.notifications.system === false && next.notifications.system === true) {
      notifications.test();
    }
    if ('closeToTray' in clean) {
      if (next.closeToTray !== false) ensureTray();
      else labelTray();
    }
    return publicSettings();
  });

  handle('engine:state', () => engine.state);
  // Context windows learned from provider rejections: { model: tokens }.
  handle('context:windows', () => contextWindows.all());
  handle('engine:restart', () => engine.restart({ force: true }));

  // The renderer needs the language before its first paint, so the preload asks
  // synchronously; everything else goes through the async handlers.
  ipcMain.on('app:boot-language', (event) => {
    event.returnValue = currentLang();
  });

  // ---- Notification centre --------------------------------------------------
  handle('notifications:list', () => (notifications ? notifications.list() : []));
  handle('notifications:refresh', async () => {
    await accountNoticeInbox?.refresh();
    return notifications ? notifications.list() : [];
  });
  handle('notifications:push', (entry) => {
    if (!notifications) return null;
    // Automation runs notify themselves with the task name; drop the generic
    // "task completed" the renderer would otherwise add for the same turn.
    if (entry && entry.threadId && automations && automations.wasAutomation(entry.threadId)) return null;
    return notifications.push(entry || {});
  });
  handle('notifications:mark-read', async (ids) => {
    const list = (Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string' && id).slice(0, 300);
    const local = list.filter((id) => !isServerNotice(id));
    if (local.length) notifications?.markRead(local);
    await accountNoticeInbox?.markRead(list.filter(isServerNotice));
    return notifications ? notifications.list() : [];
  });
  handle('notifications:mark-thread-read', (threadId) => (notifications ? notifications.markThreadRead(threadId) : []));
  handle('notifications:mark-all-read', async () => {
    notifications?.markAllRead();
    await accountNoticeInbox?.through('read_all');
    return notifications ? notifications.list() : [];
  });
  handle('notifications:clear', async () => {
    notifications?.clear();
    await accountNoticeInbox?.through('clear');
    return notifications ? notifications.list() : [];
  });
  handle('notifications:permission', () => (notifications ? notifications.permission() : { supported: false, status: 'unsupported' }));
  handle('notifications:test', () => (notifications ? notifications.test() : null));
  handle('notifications:open-settings', () => (notifications ? notifications.openSystemSettings() : false));

  handle('auth:status', () => auth.status());
  // The website owns the avatar; re-reading /v1/me picks up a new picture
  // (its URL carries the server-side update timestamp).
  handle('auth:refresh-profile', () => auth.refreshAccountProfile());
  handle('auth:test-api', (opts) => auth.testApi(opts));
  handle('auth:save-api', (opts) => auth.saveApi(opts));
  handle('auth:account-server-info', (serverUrl) => auth.accountManager.getServerInfo(serverUrl));
  handle('auth:browser-login', async (serverUrl) => {
    return auth.accountBrowserLogin(serverUrl, (url) => shell.openExternal(url));
  });
  handle('auth:account-login', (opts) => auth.accountLogin(opts));
  handle('auth:account-send-code', (opts) => auth.accountSendCode(opts || {}));
  handle('auth:account-code-login', (opts) => auth.accountCodeLogin(opts || {}));
  handle('auth:account-device-start', (opts) => auth.accountDeviceStart(opts));
  handle('auth:account-device-cancel', () => auth.accountDeviceCancel());
  handle('auth:logout', () => auth.logout());
  handle('account:usage', () => auth.usage());
  handle('account:sessions', () => {
    if (loadSettings().authMode !== 'account') throw new Error(t('请先在桌面端登录 CoCode 账号'));
    return auth.accountManager.listSessions();
  });
  handle('account:revoke-session', (id) => {
    if (loadSettings().authMode !== 'account') throw new Error(t('请先在桌面端登录 CoCode 账号'));
    if (typeof id !== 'string' || !/^sess_\d+$/.test(id)) throw new Error(t('设备编号无效'));
    return auth.accountManager.revokeSession(id);
  });
  handle('account:usage-daily', () => auth.dailyUsage());
  handle('account:redeem', (code) => auth.redeem(code));
  handle('feedback:collect', (ctx) => require('./main/feedback.cjs').collect(ctx || {}, { appVersion: app.getVersion(), authMode: loadSettings().authMode || '' }));
  handle('feedback:send', (payload) => auth.feedback(payload));
  handle('models:list', (opts) => auth.listModels(opts || {}));
  // Sidebar search: messages inside conversations, not only titles.
  handle('threads:search', threadSearch.search);
  handle('threads:suggest-title', (input) => {
    if (!threadTitles) throw new Error(t('标题服务还没有准备好'));
    return threadTitles.suggest(input);
  }, { mainFrameOnly: true });
  handle('agent-message:list', (threadId) => typeof threadId === 'string' ? agentMessages.list(threadId) : []);
  handle('mobile:bridge-status', () => (mobileBridge ? mobileBridge.status() : { enabled: false, running: false, paired: false }));
  handle('mobile:bridge-enable', () => mobileBridge.enable());
  handle('mobile:bridge-disable', () => mobileBridge.disable());
  handle('mobile:relay-enable', async () => { await mobileRelay.enable(); return mobileBridge.status(); });
  handle('mobile:relay-disable', async () => { await mobileRelay.disable(); return mobileBridge.status(); });
  handle('mobile:bridge-pairing', (forceNew) => (mobileBridge ? mobileBridge.pairing(Boolean(forceNew)) : null));
  handle('mobile:account-qr', () => {
    if (loadSettings().authMode !== 'account') throw new Error(t('请先在桌面端登录 CoCode 账号'));
    return auth.accountManager.createMobileQr(mobileBridge?.loginPairing());
  });
  handle('mobile:bridge-unpair', () => (mobileBridge ? mobileBridge.unpair() : null));
  handle('mobile:bridge-remove-device', (deviceId) => (mobileBridge ? mobileBridge.removeDevice(String(deviceId || '')) : null));
  handle('mobile:bridge-reset-qr', () => (mobileBridge ? mobileBridge.resetPairKey() : null));
  // Independent copies (git worktrees) for a conversation: the topbar's branch icon.
  {
    const wt = () => require('./main/worktree.cjs');
    handle('worktree:info', (dir) => wt().info(String(dir || '')));
    handle('worktree:create', (dir) => wt().create(String(dir || '')));
    handle('worktree:attach', (p, threadId) => wt().attach(String(p || ''), threadId));
    handle('worktree:list', (dir) => wt().listFor(String(dir || '')));
    handle('worktree:status', (p) => wt().status(String(p || '')));
    handle('worktree:merge', (p) => wt().merge(String(p || '')));
    handle('worktree:discard', (p) => wt().discard(String(p || '')));
  }

  // One router for the window and for DSH plugin sessions (plugin-sessions.cjs):
  // engine choice, plugin instructions and per-turn context apply to both.
  const dispatchRpc = async (method, params = {}, personal = false) => {
    if (!RPC_ALLOWLIST.has(method)) throw new Error(`method not allowed: ${method}`);
    if (automations?.ownsBotThread(params?.threadId)
      && /^(turn\/|thread\/(fork|rollback|compact|shellCommand))/.test(method)) {
      throw new Error(t('请在 CoBot 模式中操作此会话'));
    }
    // Sections from DSH plugin back-ends ride in this conversation's developer
    // instructions (read by codex and the Claude engine; Gemini does not take them).
    if (method === 'thread/start') params = await pluginBridge.withPrompt(params);
    // A model switch out of a native conversation asks for the general engine
    // (renderer/handoff.js); the flag is ours and never reaches an engine.
    let forceGeneral = false;
    if (params && Object.prototype.hasOwnProperty.call(params, 'cocodeEngine')) {
      forceGeneral = method === 'thread/start' && params.cocodeEngine === 'general';
      params = { ...params };
      delete params.cocodeEngine;
    }
    const peerStart = method === 'turn/start' && params._cocodePeerMessage === true;
    if (peerStart && (agentMessages.running.has(params.threadId) || startingTurns.get(params.threadId) > 1)) {
      throw new Error(t('上一轮还在运行'));
    }
    // Sub-agent model choices come from a catalog built at engine start. Refresh
    // it alongside the other turn preparation; a list prefetched during the
    // previous reply is already fresh, so this normally adds no wait at all.
    const refreshingModels = method === 'turn/start' && !peerStart && refreshModelsBeforeTurn
      ? refreshModelsBeforeTurn.refresh()
      : null;
    // A peer request isn't a new user instruction for plugins or skill activation.
    if (method === 'turn/start' && !peerStart) params = await pluginBridge.withTurnContext(params);
    if (method === 'turn/start') agentMessages.onTurnStart(params);
    // A switched-off bundled skill the message clearly asks for rides in this conversation only.
    if (method === 'turn/start' && skillRouter && !peerStart) params = skillRouter.withSkills(params);
    if (method === 'turn/start') params = await prepareMemory(params, {
      personal, pluginOwned: pluginSessions.threads.has(params.threadId), home: CODEX_HOME, projects: projects.listProjects,
      worktreeOf: (cwd) => require('./main/worktree.cjs').owning(cwd),
      cwdOf: async (id) => {
        const owner = gemini.owns(id) ? gemini : claude.owns(id) ? claude : engine;
        return owner.thread?.(id)?.cwd || pluginBridge.threads.get(id)?.cwd ||
          (await owner.request('thread/read', { threadId: id, includeTurns: false }).catch(() => null))?.thread?.cwd;
      }
    });
    if (refreshingModels) await refreshingModels;
    const fullTurn = params;
    const delivery = method === 'turn/start' && personal && !peerStart && !pluginSessions.threads.has(params.threadId) ? memoryDelivery.plan(params) : null;
    if (delivery) params = delivery.params;
    if (['thread/resume', 'thread/rollback', 'thread/revert', 'thread/compact/start', 'thread/delete'].includes(method)) memoryDelivery.reset(params.threadId);
    const sendTurn = async (owner, next) => {
      const result = await owner.request(method, next);
      delivery?.accepted?.();
      // Model replies take time: refresh the provider list in parallel so the
      // next turn's sub-agent picker already has current models.
      if (method === 'turn/start' && !peerStart) refreshModelsBeforeTurn?.prefetch();
      return result;
    };
    const geminiStart = method === 'thread/start' && familyOf(params.model || loadSettings().model).id === 'gemini';
    if (geminiStart) {
      // Built in: make sure it is unpacked before deciding where the conversation runs.
      await ensureGeminiEngine().catch((err) => console.error('[gemini-engine] prepare:', err.message));
    }
    if (geminiStart && process.platform === 'win32' && !geminiWindowsNoticeShown && geminiBinary()
      && !geminiRuntime.supports(sandboxMode(params), geminiBinary())) {
      geminiWindowsNoticeShown = true;
      send('gemini:notice', { message: t('当前内置的 Gemini CLI 还不能在 Windows 的「只读」「默认」权限下运行，这两档继续使用通用工具；切到「完全访问」即可使用 Gemini 原生工具集。') });
    }
    // Claude models run on the Claude-native engine when it can keep codex's sandbox guarantees.
    if (method === 'thread/start' && wantsClaude(params)) {
      try {
        await ensureClaudeEngine();
        return await claude.request(method, params);
      } catch (err) {
        // The general engine cannot call Claude models (the gateway passes the
        // request through and Claude rejects the format), so falling back to it
        // only moves the failure to the first message. Say what is wrong now.
        console.error('[claude-engine]', err.message);
        throw new Error(t('Claude 原生引擎暂时不可用（{0}），请稍后重试，或换一个模型。', [err.message]));
      }
    }
    if (claudeNeedsEngine(method, params)) {
      throw new Error(t('Claude 模型需要在 Claude 原生引擎的对话里运行。请新建对话后再选 Claude。'));
    }
    // Gemini models run on Gemini CLI's native toolset. A start failure falls
    // back to codex so a bad engine download never blocks the first message.
    if (geminiStart && !forceGeneral && wantsGemini(params)) {
      try {
        return await gemini.request(method, params);
      } catch (err) {
        console.error('[gemini-engine]', err.message);
        send('gemini:notice', { message: t('Gemini 原生工具集暂时不可用（{0}），这条消息改用通用工具发送。', [err.message]) });
        // Fall back inside this branch: the same request must not be blocked
        // by a later native-only check just because startup failed.
        return engine.request(method, params);
      }
    }
    if (params.threadId && gemini.owns(params.threadId)) {
      // A conversation that started on the native engine stays there.
      if (method === 'turn/start' && params.model && familyOf(params.model).id !== 'gemini') {
        throw new Error(t('这个对话运行在 Gemini 原生引擎上，只能使用 Gemini 模型。要换用其他模型，请新建对话。'));
      }
      return sendTurn(gemini, params);
    }
    if (params.threadId && claude.owns(params.threadId)) {
      // The Claude engines only know Claude models (opencode registers nothing
      // else), so another model would fail inside them with "model not found"
      // and then an opaque service failure. The renderer moves such a send to a
      // new general conversation (handoff.js); this is the backstop.
      if (method === 'turn/start' && params.model && familyOf(params.model).id !== 'claude') {
        throw new Error(t('这个对话运行在 Claude 原生引擎上，只能使用 Claude 模型。要换用其他模型，请新建对话。'));
      }
      return sendTurn(claude, params);
    }
    // codex pushes `thread/tokenUsage/updated` after every model call, so its
    // number is already current; there is nothing to re-read.
    if (method === 'thread/tokenUsage/refresh') return { refreshed: false };
    if (method === 'turn/steer' && params._cocodePeerMessage) {
      const { _cocodePeerMessage, ...clean } = params;
      return engine.request(method, clean);
    }
    if (method === 'thread/list') {
      const [a, b, c] = await Promise.all([
        engine.request(method, params),
        claude.request(method, params),
        gemini.request(method, params)
      ]);
      // Same id can arrive twice: the session index appends a row per rename, and
      // the engines may both know a thread. Collapse here so no caller has to.
      const byId = new Map();
      for (const t of [...(a.data || []), ...(b.data || []), ...(c.data || [])]) {
        if (!t || !t.id) continue;
        const prev = byId.get(t.id);
        if (!prev || (t.updatedAt || 0) >= (prev.updatedAt || 0)) byId.set(t.id, t);
      }
      const data = [...byId.values()].sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
      return { ...a, data };
    }
    if (method === 'turn/start') {
      // Preserve the model's native effort, normalizing only legacy UI aliases.
      // Claude-owned threads returned above with their native value.
      // 只读 arrives as `sandboxPolicy {type:"readOnly"}` for every engine;
      // codex runs it on a named profile that keeps the network.
      const clean = codexTurnPermissions({ ...params });
      delete clean._cocodePeerMessage;
      const effort = forCodex(clean.effort);
      if (effort) clean.effort = effort;
      else delete clean.effort;
      // Kept so a turn that runs out of context can be compacted and re-sent.
      contextGuard.remember({ ...clean, input: fullTurn.input });
      return sendTurn(engine, clean);
    }
    return engine.request(method, params);
  };
  routeRpc = async (method, params, personal = false) => {
    if (updater?.blocksRpc(method)) throw new Error(t('正在重启…'));
    updateRequests++;
    const endPowerRequest = requestPower.begin(method);
    const threadId = method === 'turn/start' && params?.threadId;
    if (threadId) startingTurns.set(threadId, (startingTurns.get(threadId) || 0) + 1);
    const approvalTurn = threadId ? subagentApprovals?.rememberTurn(params) : null;
    if (method === 'turn/steer') subagentApprovals?.steer(params);
    try {
      const result = withoutMemory(await dispatchRpc(method, params, personal));
      if (threadId && !params._cocodePeerMessage && params.sandboxPolicy) {
        peerTurnPolicies.set(threadId, { approvalPolicy: 'on-request', sandboxPolicy: params.sandboxPolicy });
      }
      return result;
    }
    catch (err) {
      subagentApprovals?.rollback(approvalTurn);
      throw err;
    }
    finally {
      updateRequests--;
      lastActivityAt = Date.now();
      endPowerRequest?.();
      if (threadId) {
        const n = startingTurns.get(threadId) - 1;
        if (n > 0) startingTurns.set(threadId, n);
        else startingTurns.delete(threadId);
      }
    }
  };
  handle('codex:rpc', async (method, params) => {
    const result = await routeRpc(method, params, true);
    return method === 'thread/turns/list' ? windowHistory(result) : result;
  }, { mainFrameOnly: true });
  handle('codex:respond', (id, result) => {
    // A phone that already approved this request wins; a second answer would
    // hit a request the engine has already forgotten. Report it instead of
    // returning success: the window used to paint "answered" while the engine
    // never received the answer and the turn hung until the user stopped it.
    if (mobileBridge && mobileBridge.isResolved(id)) throw new Error(t('这个请求已经在手机端处理过了'));
    return respondServerRequest(id, result);
  });
  handle('codex:respond-error', (id, message) => {
    if (mobileBridge && mobileBridge.isResolved(id)) throw new Error(t('这个请求已经在手机端处理过了'));
    if (mobileBridge) mobileBridge.markResolved(id, 'desktop');
    return rejectServerRequest(id, message);
  });

  // The panel shows the jobs of the open conversation only; no conversation, no jobs.
  handle('bg:list', (threadId) => (backgroundShells && typeof threadId === 'string' && threadId ? backgroundShells.list(threadId) : []));
  handle('bg:output', (id) => (backgroundShells ? backgroundShells.output(String(id)) : ''));
  handle('bg:kill', (id) => (backgroundShells ? backgroundShells.kill(String(id)) : { stopped: false }));

  handle('tools:list', (force) => nativeTools.list(Boolean(force)));
  handle('tools:installed', (id) => nativeTools.installed(String(id)));
  handle('tools:install', (id) => nativeTools.install(String(id)));
  handle('tools:uninstall', (id) => nativeTools.uninstall(String(id)));
  handle('tools:launch', (id, cwd, model) => nativeTools.launch(String(id), typeof cwd === 'string' ? cwd : '', typeof model === 'string' ? model : ''));

  // Unified view of every extension surface, plus per-surface reload.
  handle('capabilities:list', () => capabilities.inventory());
  handle('capabilities:reload', (id) => capabilities.reload(String(id)));
  // Approve the hooks the user was just shown (codex skips untrusted ones silently).
  handle('capabilities:trust-hooks', () => capabilities.trustHooks());
  handle('capabilities:allow-command', (prefix) => capabilities.allowCommand(String(prefix || '')));
  handle('capabilities:disallow-command', (prefix) => capabilities.disallowCommand(String(prefix || '')));

  handle('automations:list', () => automations.list());
  handle('cobot:list', () => automations.bots.list());
  handle('cobot:remove', (id) => automations.removeBot(String(id)), { mainFrameOnly: true });
  handle('cobot:save', (bot, grantOnCreate) => {
    if (!bot?.id && !bot?.model) throw new Error(t('请为 CoBot 选择可用的模型'));
    return automations.saveBot(bot || {}, { grantOnCreate: grantOnCreate === true, greet: true });
  }, { mainFrameOnly: true });
  handle('cobot:management', (id, granted) => automations.bots.setManagement(String(id), granted), { mainFrameOnly: true });
  handle('cobot:proxy-approval', (id, categories) => automations.bots.setProxyApproval(String(id), categories), { mainFrameOnly: true });
  handle('cobot:cancel-assignment', (id) => automations.bots.cancelAssignment(String(id)), { mainFrameOnly: true });
  handle('cobot:archive-group', (id) => automations.archiveGroup(String(id)), { mainFrameOnly: true });
  handle('cobot:memory-history', (id) => automations.bots.memoryHistory(String(id)), { mainFrameOnly: true });
  handle('cobot:restore-memory', (id, versionId) => automations.bots.restoreMemory(String(id), String(versionId)), { mainFrameOnly: true });
  handle('cobot:runtime-instructions', (id) => {
    const bot = automations.bots.get(String(id));
    return cobotInstructions(bot, { policy: cobotEffectivePolicy(bot) });
  }, { mainFrameOnly: true });
  handle('cobot:grants', (id) => botChannel.grants.list(String(id)), { mainFrameOnly: true });
  handle('cobot:revoke-grant', (id, grantId) => botChannel.revokeGrant(String(id), String(grantId)), { mainFrameOnly: true });
  handle('cobot:quick-open', cobotQuickOpenStatus, { mainFrameOnly: true });
  handle('cobot:set-quick-open', (enabled) => {
    if (typeof enabled !== 'boolean') throw new Error(t('无效的 CoBot 快捷键设置'));
    const wasEnabled = loadSettings().cobotQuickOpen;
    if (enabled && !configureCoBotQuickOpen(true)) throw new Error(t('系统快捷键已被其他应用占用或不可用'));
    try { updateSettings({ cobotQuickOpen: enabled }); }
    catch (err) { configureCoBotQuickOpen(wasEnabled); throw err; }
    if (!enabled) configureCoBotQuickOpen(false);
    return cobotQuickOpenStatus();
  }, { mainFrameOnly: true });
  handle('cobot:history', (id) => automations.bots.history(String(id)));
  handle('cobot:send', (id, payload) => automations.bots.enqueue(String(id), payload), { mainFrameOnly: true });
  handle('cobot:approval', (botId, id, decision) => botChannel.resolve(String(botId), String(id), decision), { mainFrameOnly: true });
  handle('cobot:task-assignment', (botId, id, allow) => automations.bots.resolveAssignment(String(botId), String(id), allow === true), { mainFrameOnly: true });
  handle('cobot:models', () => auth._listModels());
  handle('cobot:wake-settings', () => botWake.status());
  handle('cobot:save-wake-settings', (input) => botWake.configure(input || {}), { mainFrameOnly: true });
  handle('cobot:wake-key', () => botWake.config.key, { mainFrameOnly: true });
  handle('cobot:avatar-image', (id, pngBase64) => automations.bots.setAvatarImage(String(id), pngBase64 == null ? null : String(pngBase64)), { mainFrameOnly: true });
  handle('cobot:private-chat', (botId, chatId) => automations.bots.activity.privateChat(String(botId), String(chatId)));
  handle('cobot:groups', () => automations.bots.groups());
  handle('cobot:group', (id) => automations.bots.group(String(id)));
  handle('cobot:default-manager', () => automations.bots.defaultManager());
  handle('cobot:create-group', async (name, members, fields) => automations.bots.createGroup(name, members, null, {
    topic: fields?.topic,
    managerModel: fields && Object.hasOwn(fields, 'managerModel')
      ? await automations.bots.assertManagerModel(fields.managerModel)
      : await automations.bots.defaultManager(),
    notifyMembers: true
  }), { mainFrameOnly: true });
  handle('cobot:update-group', async (id, fields) => {
    const patch = { ...(fields || {}) };
    if (Object.hasOwn(patch, 'managerModel')) patch.managerModel = await automations.bots.assertManagerModel(patch.managerModel);
    return automations.bots.updateGroup(String(id), patch);
  }, { mainFrameOnly: true });
  handle('cobot:group-message', (id, text, mentions, clientMessageId, extra) =>
    automations.bots.sendGroup(String(id), text, mentions, clientMessageId, extra), { mainFrameOnly: true });
  handle('automations:runtime', () => automations.runtime());
  handle('automations:policy', () => automations.policy());
  handle('automations:save-policy', (policy) => automations.policy(policy || {}), { mainFrameOnly: true });
  handle('automations:resolve-approval', (taskId, approvalId, decision) => automations.resolveApproval(String(taskId), String(approvalId), decision), { mainFrameOnly: true });
  handle('automations:confirm-review', (taskId, runId) => automations.confirmReview(String(taskId), String(runId)), { mainFrameOnly: true });
  handle('automations:save', (task) => {
    const saved = automations.save(task || {});
    ensureTray();
    return saved;
  }, { mainFrameOnly: true });
  handle('automations:remove', (id) => automations.remove(String(id)), { mainFrameOnly: true });
  handle('automations:archive', (id) => automations.archive(String(id)), { mainFrameOnly: true });
  handle('automations:set-enabled', (id, enabled) => {
    const saved = automations.setEnabled(String(id), Boolean(enabled));
    if (tray) labelTray();
    return saved;
  }, { mainFrameOnly: true });
  handle('automations:run', (id) => automations.runNow(String(id)), { mainFrameOnly: true });

  // Connectors (MCP servers) and screen control: mcp:save, mcp:prepare, mcp:test,
  // mcp:oauth, mcp:oauth-refresh, mcp:status, screen:* — see ipc/connectors.cjs.
  connectorIpc = registerConnectorIpc({ handle, engine, send, nativeTools: () => nativeTools });
  // Custom sub-agents: subagents:* — see ipc/subagents.cjs. Codex reads its
  // agent roles only when it starts (measured: a config.toml rewrite does not
  // reach a running app-server), so the change rewrites config.toml and
  // restarts it once running turns have finished (restart() defers while a turn
  // is active). The Claude / Gemini connections are dropped so their next one
  // is built with the new roster.
  registerSubagentIpc({
    handle,
    shell,
    onChange: () => {
      engine.writeConfig();
      engine.restart().catch((err) => console.error('[subagents]', err.message));
      if (claude && typeof claude.invalidate === 'function') claude.invalidate();
      if (gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
    }
  });
  // Desktop pets, colour themes and installed DSH plugins: plugins:* — see plugins.cjs.
  registerPluginIpc({ handle, shell, installer: pluginInstaller });
  handle('plugins:host-status', () => {
    const procs = pluginHost.status();
    for (const [dir, p] of Object.entries(procs)) {
      Object.assign(p, pluginBridge.summary(dir), pluginLlm ? { usage: pluginLlm.usageOf(dir) } : {}, { sessions: pluginSessions.countOf(dir), turns: pluginSessions.turnsOf(dir) });
    }
    return { supported: PluginHost.supported, procs };
  });
  handle('plugins:host-enable', (dir, on) => enablePluginHost(String(dir || ''), Boolean(on)));
  handle('plugins:host-content', (dir, on) => allowPluginContent(String(dir || ''), Boolean(on)));
  handle('plugins:host-limit', (dir, tokens) => setPluginLimit(String(dir || ''), Number(tokens)));
  handle('plugins:host-network', (dir, on) => allowPluginNetwork(String(dir || ''), Boolean(on)));
  // One management request to a running plug-in (dsh-im's channel settings):
  // the app posts it to the plug-in's own /api route, exactly as its UI would.
  handle('plugins:host-rpc', async (dir, endpoint, method, payload) => {
    const state = pluginHost.procs.get(String(dir || ''));
    if (!state || state.status !== 'running') throw new Error(t('插件的后台代码没有在运行'));
    const ep = String(endpoint || '').replace(/^\/+/, '');
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ep)) throw new Error('管理接口地址不对');
    const url = new URL(`/api/${ep}`, 'http://127.0.0.1');
    const rpcId = `cocode-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const req = new Request(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: ep,
        payload: payload && typeof payload === 'object' ? payload : {}
      })
    });
    const res = await pluginHost.handle(state, req, url);
    const text = await res.text();
    if (!res.ok) throw new Error(`插件管理接口返回 HTTP ${res.status}`);
    let json;
    try { json = JSON.parse(text); } catch (_) { throw new Error('插件返回了无法识别的响应'); }
    if (!json || json.type !== 'server-response' || !json.result) throw new Error('插件返回了无法识别的响应');
    return json.result;
  });
  // A plain request to a running plug-in's own HTTP route (the QQ bot binding
  // page is REST: GET state, POST credentials). Only routes it registered.
  handle('plugins:host-http', async (dir, method, path, body) => {
    const state = pluginHost.procs.get(String(dir || ''));
    if (!state || state.status !== 'running') throw new Error(t('插件的后台代码没有在运行'));
    const p = String(path || '');
    if (!p.startsWith('/') || p.length > 300) throw new Error('管理接口地址不对');
    const url = new URL(p, 'http://127.0.0.1');
    const m = String(method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(m)) throw new Error('不支持的请求方法');
    const hasBody = body !== undefined && body !== null;
    const req = new Request(url.toString(), {
      method: m,
      headers: hasBody ? { 'content-type': 'application/json' } : {},
      body: hasBody ? JSON.stringify(body) : undefined
    });
    const res = await pluginHost.handle(state, req, url);
    const text = await res.text();
    return { status: res.status, body: text };
  });
  // Slash commands from plugin back-ends: typed in the composer, never sent to the model.
  handle('plugins:commands', (threadId) => (threadId === undefined || threadId === null ? pluginBridge.commandIndex() : pluginBridge.commandList(String(threadId))));
  handle('plugins:run-command', (threadId, line, context) => {
    const c = context && typeof context === 'object' ? context : {};
    return pluginBridge.runCommand(String(threadId || ''), String(line || ''), { cwd: String(c.cwd || ''), model: String(c.model || loadSettings().model || '') });
  });

  // The native engines read skills at connection start: drop idle connections
  // so the next conversation sees an install, removal or switch at once.
  const skillsChanged = (value) => {
    if (claude && typeof claude.invalidate === 'function') claude.invalidate();
    if (gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
    return value;
  };
  handle('skills:list', (cwds) => skills.list(Array.isArray(cwds) ? cwds : []));
  handle('skills:set-enabled', async (name, enabled) => skillsChanged(await skills.setEnabled(String(name), Boolean(enabled))));
  handle('skills:catalog', (opts) => skillCatalog.catalog({ refresh: Boolean(opts && opts.refresh), cacheOnly: Boolean(opts && opts.cacheOnly) }));
  handle('skills:catalog-details', (repo, opts) => skillCatalog.details(String(repo || ''), { refresh: Boolean(opts && opts.refresh) }));
  handle('skills:catalog-search', (q) => skillCatalog.search(String(q || '')));
  handle('skills:install-remote', async (spec, opts) => skillsChanged(await skills.installRemote(String(spec || ''), opts || {})));
  handle('skills:pick-source', async (kind) => {
    const res = await windowDialogs.open(kind === 'zip'
      ? { title: t('选择技能压缩包'), properties: ['openFile'], filters: [{ name: t('技能压缩包'), extensions: ['zip'] }] }
      : { title: t('选择包含 SKILL.md 的技能文件夹'), properties: ['openDirectory'] }, 'skills:pick-source');
    return res.canceled ? null : res.filePaths[0];
  });
  handle('skills:install', async (source, opts) => skillsChanged(await skills.install(String(source), opts || {})));
  handle('skills:remove', async (skillPath) => skillsChanged(await skills.remove(String(skillPath))));
  handle('skills:open-folder', () => skills.openUserFolder());
  handle('skills:get-directory', () => skills.externalDir());
  handle('skills:pick-directory', async () => {
    const res = await windowDialogs.open({
      title: t('选择其他 Agent 的技能文件夹'),
      properties: ['openDirectory']
    }, 'skills:pick-directory');
    return res.canceled ? null : res.filePaths[0];
  });
  handle('skills:set-directory', async (dir) => {
    return skillsChanged(await skills.setExternalDir(dir ? String(dir) : ''));
  });
  handle('skills:open-external', () => skills.openExternalFolder());

  // One dated line into the user's cross-session memory. The result separates
  // "written" from "already there" and "could not write", so the card never
  // claims a failed write was remembered.
  const cardHome = (projectId) => !projectId ? CODEX_HOME : path.dirname(libraryFile(CODEX_HOME, memoryScope(projectId)));
  handle('memory:add', (text, projectId, threadId, replaces) => {
    const home = cardHome(projectId);
    const note = String(text || '');
    if (!note.trim()) return 'empty';
    if (appendMemory(home, note, { threadId, replaces: typeof replaces === 'string' ? replaces : '' })) {
      markSuggestion(home, note, 'accepted');
      return 'written';
    }
    if (hasMemory(home, note)) {
      markSuggestion(home, note, 'accepted');
      return 'present';
    }
    return 'failed';
  }, { mainFrameOnly: true });
  // Which suggestions are already in MEMORY.md. The card asks once when it is
  // rendered, so reopening a conversation shows "已记住" instead of a live
  // "记住" button for something the user accepted days ago.
  handle('memory:check', (list) => (Array.isArray(list) ? list : [list])
    .filter((t) => typeof t === 'string' && t.trim())
    .map((t) => hasMemory(CODEX_HOME, t)));
  // Accepted/dismissed decisions survive both a thread switch and an app
  // restart; without this a dismissed card was rebuilt from the message text.
  handle('memory:status', (list, projectId) => {
    const all = suggestionStatuses(CODEX_HOME, list);
    if (!projectId) return all;
    return suggestionStatuses(cardHome(projectId), list).map((local, i) => local === 'new' ? all[i] : local);
  }, { mainFrameOnly: true });
  handle('memory:dismiss', (text) => markSuggestion(CODEX_HOME, String(text || ''), 'dismissed'));
  function memoryScope(scope) {
    if (scope === 'global' || scope === 'global-local' || projects.getProject(scope)) return scope;
    throw new Error('Unknown memory scope');
  }
  handle('memory:list', (scope) => listNotes(CODEX_HOME, memoryScope(scope)), { mainFrameOnly: true });
  handle('memory:change', (scope, edit) => changeNote(CODEX_HOME, memoryScope(scope), edit), { mainFrameOnly: true });

  // Outputs are only ever read from registered workspace folders.
  const projectRoots = () => projects.listProjects().flatMap((p) => [p.path, ...(p.folders || [])]);
// Previews may read from the OS temp dir too: agents routinely render images
// and reports there, and refusing them made "已查看图片" rows dead.
// The home folder is a legitimate source too: agents link files such as
// `~/.codex-agent/...` that live outside the project, and clicking one used to
// be refused with 只能预览工作文件夹中的文件.
const previewRoots = () => [...projectRoots(), app.getPath('home'), require('os').tmpdir(), '/tmp', '/private/tmp'];
  const browserPreview = async (file) => {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.(html?|svg)$/i.test(file) || !outputs.isInside(file, previewRoots())) throw new Error('无效的预览文件');
    const home = path.resolve(app.getPath('home'));
    const root = projectRoots().filter((r) => path.resolve(r) !== home && outputs.isInside(file, [r]))
      .sort((a, b) => b.length - a.length)[0] || path.dirname(file);
    if (path.resolve(root) === home) throw new Error('请将 HTML 或 SVG 放在独立项目目录内再运行');
    return localPreviewServer.open(file, root);
  };
  const textPreview = createTextPreview(previewRoots);
  const fileApps = createFileApps({ app, shell, dialog, roots: previewRoots });
  registerFileWindows({ ipcMain, BrowserWindow, app, outputs, previewRoots, resourceDir, getMainWindow: () => mainWindow, loadSettings, browserPreview, showWindow, textPreview, fileApps, shell, Menu, t });
  const previewAction = (channel, fn) => ipcMain.handle(channel, async (event, ...args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
      return { ok: false, error: { message: 'Invalid preview sender' } };
    }
    try { return { ok: true, value: await fn(...args) }; }
    catch (err) { return { ok: false, error: { message: err.message } }; }
  });
  previewAction('preview:text', (file) => textPreview.read(file));
  previewAction('preview:save-text', (file, draft) => textPreview.save(file, draft));
  previewAction('preview:apps', (file) => fileApps.list(file));
  previewAction('preview:open-app', (file, id) => fileApps.open(file, id));
  previewAction('preview:choose-app', (file) => fileApps.choose(file, mainWindow));
  previewAction('projects:files', async ({ projectId, root, parts, after }) => {
    const location = await projectLocation(projects.listProjects, { projectId, root, parts });
    const page = await listProjectDirectory(location, typeof after === 'string' ? after : '');
    return { ...page, items: page.items.map((entry) => ({ ...entry, path: path.join(location.path, entry.name) })) };
  });
  const inWorkspace = (p) => projectRoots().some((r) => path.resolve(p) === path.resolve(r)) || outputs.isInside(p, projectRoots());
  handle('outputs:scan', (cwd, sinceMs, opts) => {
    if (typeof cwd !== 'string' || !inWorkspace(cwd)) return [];
    const include = opts && Array.isArray(opts.include) ? opts.include.filter((p) => typeof p === 'string' && path.isAbsolute(p) && inWorkspace(p)).slice(0, 500) : [];
    const threadId = opts && typeof opts.threadId === 'string' ? opts.threadId : null;
    return outputs.scan(cwd, Number(sinceMs) || 0, { include, threadId, onlyAgent: !(opts && opts.onlyAgent === false) });
  });
  handle('outputs:load', (threadId) => outputs.load(threadId));
  handle('outputs:save', (threadId, list) => outputs.save(threadId, Array.isArray(list) ? list : []));
  handle('outputs:preview', (file) => {
    const home = app.getPath('home');
    let target = filePaths.expandHome(filePaths.toPlatformPath(typeof file === 'string' ? file : '', '', home), home);
    const roots = [...projectRoots(), home];
    // Only recover a path that is supposed to be local. A missing `/root/...`
    // link from a remote server must not silently open a same-named local file.
    if (target && path.isAbsolute(target) && !fs.existsSync(target) && outputs.isInside(target, roots)) {
      const hits = looseFiles.findAll(target, roots);
      if (hits.length === 1) {
        recordEvent('files', 'preview-recovered', { path: target, matches: 1 });
        target = hits[0];
      } else {
        recordEvent('files', 'preview-missing', { path: target, matches: hits.length });
      }
    }
    return outputs.preview(target, previewRoots(), resourceDir(app, 'office-runtime'));
  });
  handle('outputs:browser-preview', browserPreview);

  // Bytes for the renderer's pdf.js viewer. The same roots as `outputs:preview`
  // apply, so the preview cannot be used to read files outside that set.
  handle('outputs:pdf-data', (file) => {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('无效的 PDF 路径');
    if (!outputs.isInside(file, previewRoots())) throw new Error('只能预览工作区、家目录或临时目录中的文件');
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error('不是文件');
    if (st.size > 200 * 1024 * 1024) throw new Error('PDF 文件过大（超过 200 MB）');
    return fs.readFileSync(file);
  });

  // Ctrl+drag on a preview: the renderer sends client coordinates, main grabs
  // exactly that part of its own window and writes it where the agent can read
  // it. No screen-recording permission is involved — capturePage reads the
  // app's compositor, not the display.
  handle('preview:capture', async (rect, opts = {}) => {
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('窗口不可用，无法截图');
    const bounds = mainWindow.getContentBounds();
    const area = previewAnnotations.clampRect(rect, { width: bounds.width, height: bounds.height }, opts && opts.pad);
    // A window that is partly covered (or was just reloaded) may still have an
    // older compositor frame: capturePage would then return pixels of a page the
    // user is not looking at. Marking the view dirty and giving the compositor a
    // frame makes the crop match what the preview shows.
    mainWindow.webContents.invalidate();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const image = await mainWindow.webContents.capturePage(area);
    if (!image || image.isEmpty()) throw new Error('截取预览区域失败，请确认窗口没有被最小化');
    const size = image.getSize();
    return previewAnnotations.saveCapture(image.toPNG(), {
      threadId: opts && typeof opts.threadId === 'string' ? opts.threadId : '',
      width: size.width,
      height: size.height,
      rect: area,
      file: opts && typeof opts.file === 'string' ? opts.file.slice(0, 500) : ''
    });
  });

  handle('projects:list', () => {
    // First run: an empty 「Cocode新项目」 folder on the Desktop, opened as a
    // project of the same name, so a new user has somewhere to start at once.
    const settings = loadSettings();
    const list = projects.listProjects({ strict: true });
    if (!settings.defaultWorkspaceCreated && list.length === 0) {
      const base = process.env.CODEX_AGENT_HOME || app.getPath('desktop'); // isolated profiles stay self-contained
      try {
        const dir = projects.firstRunFolder(base, t('Cocode新项目'));
        projects.addProject(dir);
        engine.writeConfig();
      } catch (err) {
        console.error('[projects] could not create default workspace:', err.message);
      }
      updateSettings({ defaultWorkspaceCreated: true });
      return projects.listProjects({ strict: true });
    }
    return list;
  });
  handle('projects:add', async (dir) => {
    let target = dir;
    let more = [];
    if (!target) {
      // Several folders may be picked at once: the first is the project's main
      // folder, the others come along as its extra folders.
      const res = await windowDialogs.open({ title: t('选择文件夹，可多选；第一个是主文件夹'), properties: ['openDirectory', 'createDirectory', 'multiSelections'] }, 'projects:add');
      if (res.canceled || !res.filePaths.length) return null;
      target = res.filePaths[0];
      more = res.filePaths.slice(1);
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Error(t('文件夹不存在'));
    const project = projects.addProject(target, more.filter((d) => fs.existsSync(d) && fs.statSync(d).isDirectory()));
    engine.writeConfig();
    return project;
  });
  // A new, empty workspace folder under Documents (name chosen in the app).
  handle('projects:create', (name) => {
    const clean = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '').slice(0, 60);
    if (!clean) throw new Error(t('请输入文件夹名称'));
    const base = process.env.CODEX_AGENT_HOME || app.getPath('documents');
    const dir = path.join(base, clean);
    if (fs.existsSync(dir)) throw new Error(t('文稿中已经有同名的文件夹，可以直接选择它'));
    fs.mkdirSync(dir, { recursive: true });
    const project = projects.addProject(dir);
    engine.writeConfig();
    return project;
  });
  handle('fs:stat-paths', (paths) => (Array.isArray(paths) ? paths : []).slice(0, 50).map((p) => {
    try {
      const st = fs.statSync(p);
      return { path: p, isDir: st.isDirectory(), size: st.size };
    } catch (_) {
      return { path: p, missing: true };
    }
  }));
  handle('clipboard:save-file', (name, bytes) =>
    require('./main/pasted-files.cjs').savePastedFile(path.join(app.getPath('userData'), 'pasted-files'), name, bytes));
  handle('projects:remove', (id) => projects.removeProject(id));
  handle('projects:set-folders', (id, folders) => projects.setFolders(id, (folders || []).filter((d) => typeof d === 'string' && fs.existsSync(d) && fs.statSync(d).isDirectory())));
  handle('dialog:pick-folders', async () => {
    const res = await windowDialogs.open({ title: t('选择要添加的文件夹'), properties: ['openDirectory', 'multiSelections'] }, 'dialog:pick-folders');
    return res.canceled ? [] : res.filePaths;
  });
  handle('projects:rename', (id, name) => projects.renameProject(id, name));
  // Sidebar arrangement: pins, project nesting and the order rows were dropped in.
  handle('sidebar-layout:get', () => sidebarLayout.getLayout());
  handle('sidebar-layout:save', (patch) => sidebarLayout.saveLayout(patch));

  // A folder the agent may also use, without turning it into a project.
  handle('dialog:pick-folder', async () => {
    const res = await windowDialogs.open({ title: t('选择一个文件夹，智能体可以一起访问它'), properties: ['openDirectory'] }, 'dialog:pick-folder');
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  });

  // The SQLite connector's database file.
  handle('dialog:pick-database', async () => {
    const res = await windowDialogs.open({
      title: t('选择 SQLite 数据库文件'),
      properties: ['openFile'],
      filters: [
        { name: t('SQLite 数据库'), extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
        { name: t('所有文件'), extensions: ['*'] }
      ]
    }, 'dialog:pick-database');
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  });

  handle('dialog:pick-images', async () => {
    const res = await windowDialogs.open({
      title: t('添加文件或图片'),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: t('所有文件'), extensions: ['*'] },
        { name: t('图片'), extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }
      ]
    }, 'dialog:pick-images');
    return res.canceled ? [] : res.filePaths;
  });

  handle('shell:open-external', (url) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('only http(s) links can be opened');
    return shell.openExternal(url);
  });
  handle('security:full-disk-settings', () => {
    if (process.platform !== 'darwin') throw new Error(t('仅 macOS 支持此设置'));
    return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
  });

  // Generated images arrive as base64 data URLs inside the message text, so
  // there is no file on disk to "show in folder" or drag out of the window.
  // Decode and write one wherever the user picks.
  handle('image:save', async (dataUrl) => {
    const raw = String(dataUrl || '');
    const m = /^data:image\/(png|jpe?g|gif|webp|avif);base64,(.+)$/is.exec(raw);
    // A picture the user attached is a file:// URL, not a data URL. Copying the
    // bytes from disk keeps one save button working for both kinds of image
    // instead of failing with "not an image data URL" on every attachment.
    const fileUrl = /^file:\/\/(.+)$/i.exec(raw);
    const ext = m ? (m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()) : (fileUrl ? (path.extname(decodeURIComponent(fileUrl[1])).slice(1).toLowerCase() || 'png') : '');
    if (!m && !fileUrl) throw new Error('not an image');
    const res = await windowDialogs.save({
      title: t('保存图片'),
      defaultPath: path.join(app.getPath('downloads'), `cocode-${Date.now()}.${ext}`),
      filters: [{ name: t('图片'), extensions: [ext] }]
    }, 'image:save');
    if (res.canceled || !res.filePath) return null;
    if (m) await fs.promises.writeFile(res.filePath, Buffer.from(m[2].replace(/\s+/g, ''), 'base64'));
    else await fs.promises.copyFile(decodeURIComponent(fileUrl[1]), res.filePath);
    return res.filePath;
  });
  handle('shell:show-in-folder', (p) => {
    if (typeof p !== 'string') return;
    const home = app.getPath('home');
    const expanded = filePaths.expandHome(p, home);
    const target = path.normalize(filePaths.toPlatformPath(expanded, '', home));
    if (!path.isAbsolute(target)) return;
    // showItemInFolder silently does nothing for a missing file. Recover the
    // same way `shell:open-path` does: a transcript often names a bare file or
    // a path the shell wrote differently (`/c/Users/...`, a subfolder), and the
    // file itself is right there. Reveal only an unambiguous match.
    if (fs.existsSync(target)) {
      shell.showItemInFolder(target);
      return;
    }
    const roots = [...projectRoots(), home];
    const hits = outputs.isInside(target, roots) ? looseFiles.findAll(target, roots) : [];
    if (hits.length !== 1) {
      // The next feedback from this path carries the redacted path and how
      // many same-named files were found, which separates a wrong path from a
      // file that was never written.
      recordEvent('files', 'reveal-missing', { path: target, matches: hits.length });
      throw new Error(t('本地未找到该文件'));
    }
    recordEvent('files', 'reveal-recovered', { path: target, matches: 1 });
    shell.showItemInFolder(hits[0]);
  });
  // Paths can come from agent output; never launch programs or scripts with them,
  // only reveal those in the file manager.
  const LAUNCHABLE = /\.(app|command|tool|sh|zsh|bash|exe|bat|cmd|com|ps1|vbs|js|jse|wsf|msi|scr|pkg|dmg|jar|scpt|applescript|workflow|desktop|appimage|run|bin)$/i;
  handle('shell:open-path', (p) => {
    if (typeof p !== 'string') return '';
    // `~` is how the transcript writes home-folder paths; expanding it here
    // keeps the system-open path working when the renderer could not do it.
    const home = app.getPath('home');
    p = filePaths.expandHome(p, home);
    p = filePaths.toPlatformPath(p, '', home);
    if (!path.isAbsolute(p)) return '';
    let target = path.normalize(p);
    if (!fs.existsSync(target)) {
      // A link written as `deepseek.md` resolves to <cwd>/deepseek.md, which is
      // wrong whenever the file actually lives deeper in the project — the user
      // then sees "已被移动或删除" for a file that is right there. Look for a
      // unique file with that name inside the workspace; refuse when ambiguous.
      const alt = looseFiles.findOne(target);
      if (!alt) throw new Error(t('文件不存在'));
      target = alt;
    }
    const st = fs.statSync(target);
    const executable = st.isFile() && process.platform !== 'win32' && (st.mode & 0o111) !== 0;
    if (LAUNCHABLE.test(target) || executable) {
      shell.showItemInFolder(target);
      return '';
    }
    return shell.openPath(target);
  });
  handle('clipboard:write', (text) => clipboard.writeText(String(text || '')));
}

/**
 * Refresh the live model list while the app is idle. Firing it a moment after
 * turn/completed or focus lets a queued next message claim the engine first
 * (a running turn defers the Codex restart and Claude/Gemini skip busy procs).
 */
function refreshModelsWhenIdle(delayMs = 400) {
  if (!refreshModelsBeforeTurn) return;
  clearTimeout(refreshModelsTimer);
  refreshModelsTimer = setTimeout(() => {
    refreshModelsTimer = null;
    refreshModelsBeforeTurn.refresh();
  }, delayMs);
  if (refreshModelsTimer.unref) refreshModelsTimer.unref();
}

function wireEngine() {
  const syncRequestPower = (method) => {
    if (method === 'turn/started' || method === 'turn/completed' || method === 'thread/deleted') requestPower.sync();
  };
  for (const provider of [engine, claude, gemini]) {
    provider.on('notification', syncRequestPower);
    provider.on('notification', (method) => {
      // The reply is done and the engine is idle: apply the list fetched while
      // it was answering, rebuilding/restarting before the user sends again.
      if (method === 'turn/completed') refreshModelsWhenIdle();
    });
  }
  // Process-level turn trail for the engines that do not write their own.
  for (const [engineName, provider] of [['codex', engine], ['gemini', gemini]]) observeTurns(engineName, provider);
  engine.on('state', requestPower.sync);
  automations.on('changed', requestPower.sync);
  backgroundShells.on('changed', requestPower.sync);
  engine.on('state', (state) => {
    send('engine:state', state);
    if (state.status === 'error' && notifications && wireEngine.lastStatus !== 'error') {
      notifications.engineError(state.error);
    }
    wireEngine.lastStatus = state.status;
    // An engine that is gone cannot be driving the screen any more.
    if (state.status !== 'ready') screenIndicator.reset();
  });
  engine.on('notification', (method, params) => {
    params = withoutMemory(params);
    if (params?.item?.type === 'contextCompaction') memoryDelivery.reset(params.threadId);
    params = subagentApprovals?.notification(method, params) || params;
    if (method === 'thread/tokenUsage/updated' && params && params.tokenUsage && params.threadId) {
      // Codex's own TokenUsage cannot say whether the provider reported cache
      // fields at all. The loopback proxy saw the response, so borrow its answer.
      // wireEngine() is module-level; the proxies live on the engine instance.
      const proxy = loadSettings().authMode === 'apiKey' ? engine.apiProxy : engine.gatewayProxy;
      const reported = proxy && proxy.cacheReportedFor ? proxy.cacheReportedFor(params.threadId) : undefined;
      if (reported === true || reported === false) {
        params = { ...params, tokenUsage: { ...params.tokenUsage, cacheReported: reported } };
      }
    }
    turnCosts.notification('codex', method, params);
    sessionApprovals.notification(method, params);
    send('codex:notification', { method, params });
    screenIndicator.onNotification(method, params);
    pluginHost.notification(method, params);
    pluginBridge.notification(method, params);
    browserAgent?.notification(method, params);
    pluginSessions.notification(method, params);
    agentMessages.notification(method, params);
    if (mobileBridge) mobileBridge.onNotification(method, params);
  });
  engine.on('serverRequest', (id, method, params) => {
    if (method === 'item/tool/call' && automations?.bots.ownsTool(params)) {
      const respond = (success, text) => engine.respond(id, { success, contentItems: [{ type: 'inputText', text }] });
      automations.bots.runTool(params).then((text) => respond(true, text), (err) => respond(false, err.message))
        .catch((err) => console.warn('[cobot] tool response:', err.message));
      return;
    }
    if (RENDERER_SERVER_REQUESTS.has(method) && mainWindow) {
      if (method === 'mcpServer/elicitation/request' && params?._meta?.codex_approval_kind === 'mcp_tool_call') {
        const connector = loadSettings().mcpServers.find((server) => server.name === params.serverName);
        if (connector?.allToolsOff || connector?.enabled === false) {
          engine.respond(id, { action: 'decline', content: null, _meta: null });
          return;
        }
        params = { ...params, cocodeRequireApproval: ['writes', 'approve'].includes(connector?.approvalMode) };
      }
      if (subagentApprovals?.handle('codex', id, method, params, (next) => publishServerRequest('codex', id, method, next))) return;
      publishServerRequest('codex', id, method, params);
    } else {
      engine.respondError(id, -32601, `CoCode does not support ${method}`);
      return;
    }
  });
  auth.on('changed', () => {
    accountNoticeInbox?.refresh();
    send('auth:changed');
  });
  claude.on('notification', (method, params) => {
    params = withoutMemory(params);
    if (params?.item?.type === 'contextCompaction') memoryDelivery.reset(params.threadId);
    params = subagentApprovals?.notification(method, params) || params;
    turnCosts.notification('claude', method, params);
    sessionApprovals.notification(method, params);
    send('codex:notification', { method, params });
    screenIndicator.onNotification(method, params);
    pluginHost.notification(method, params);
    pluginBridge.notification(method, params);
    browserAgent?.notification(method, params);
    pluginSessions.notification(method, params);
    agentMessages.notification(method, params);
    if (mobileBridge) mobileBridge.onNotification(method, params);
  });
  claude.on('peerMessageFailed', ({ threadId, id }) => agentMessages.retryPeer(threadId, id));
  claude.on('serverRequest', (id, method, params) => {
    if (subagentApprovals?.handle('claude', id, method, params, (next) => publishServerRequest('claude', id, method, next))) return;
    publishServerRequest('claude', id, method, params);
  });
  // Config failures used to be swallowed by a bare .catch(); surface them instead.
  claude.on('notice', (payload) => send('claude:notice', payload));
  gemini.on('notification', (method, params) => {
    params = withoutMemory(params);
    if (params?.item?.type === 'contextCompaction') memoryDelivery.reset(params.threadId);
    params = subagentApprovals?.notification(method, params) || params;
    if (method === 'turn/started' || method === 'turn/completed') {
      turnCosts.notification('gemini', method, params, gemini.thread(params.threadId)?.acpId);
    }
    sessionApprovals.notification(method, params);
    send('codex:notification', { method, params });
    screenIndicator.onNotification(method, params);
    pluginHost.notification(method, params);
    pluginBridge.notification(method, params);
    browserAgent?.notification(method, params);
    pluginSessions.notification(method, params);
    agentMessages.notification(method, params);
    if (mobileBridge) mobileBridge.onNotification(method, params);
  });
  gemini.on('serverRequest', (id, method, params) => {
    if (subagentApprovals?.handle('gemini', id, method, params, (next) => publishServerRequest('gemini', id, method, next))) return;
    publishServerRequest('gemini', id, method, params);
  });
  gemini.on('notice', (payload) => send('gemini:notice', payload));
  let automationUpdate;
  automations.on('changed', () => {
    if (automationUpdate) return;
    automationUpdate = setTimeout(() => {
      automationUpdate = null;
      send('automations:changed', automations.list());
      if (tray) labelTray();
    }, 75);
  });
  nativeTools.on('changed', () => send('tools:changed'));
  nativeTools.on('progress', (p) => send('tools:progress', p));
  auth.on('deviceLoginFailed', (err) => send('auth:device-login-failed', err));

  // Notification centre → renderer (bell badge and list). The tray keeps the
  // unread count too, so a hidden window still shows that something happened.
  notifications.on('new', (entry) => {
    send('notification:new', entry);
    updateTray();
    if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
      try { mainWindow.flashFrame(true); } catch (_) {}
    }
  });
  notifications.on('changed', (list) => { send('notification:changed', list); updateTray(); });

  // Retry guard → renderer, plus a banner once the budget is gone.
  retryGuard.on('retry', (payload) => send('retry:update', payload));
  // The reconnect worked: drop the "retrying…" banner instead of leaving it up
  // for the rest of the turn.
  retryGuard.on('recovered', (payload) => send('retry:recovered', payload));
  retryGuard.on('exhausted', (payload) => {
    send('retry:exhausted', payload);
    notifications.push({
      kind: 'error',
      title: t('连接重试失败'),
      body: payload.message,
      threadId: payload.threadId
    });
  });

  // Context overflow: compact and re-send (context-guard.cjs).
  contextGuard.on('recovering', (payload) => send('context:recovery', { ...payload, phase: 'recovering' }));
  contextGuard.on('recovered', (payload) => send('context:recovery', { ...payload, phase: 'recovered' }));
  contextGuard.on('failed', (payload) => send('context:recovery', { ...payload, phase: 'failed' }));
  contextGuard.on('manual', (payload) => send('context:recovery', { ...payload, phase: 'manual' }));

  // Silence watchdog: a turn that stops emitting events is interrupted so the
  // UI shows a failure instead of spinning for hours.
  stallGuard.on('stalled', (payload) => {
    send('retry:exhausted', payload);
    notifications.push({
      kind: 'error',
      title: t('对话长时间无响应'),
      body: payload.message,
      threadId: payload.threadId
    });
  });

  // Exploration budget for codex turns (Claude and Gemini count inside their
  // own engines). The nudge is a toast; the stop is shown like a stall.
  exploreGuard.on('notice', (payload) => send('claude:notice', payload));
  exploreGuard.on('stopped', (payload) => {
    send('retry:exhausted', payload);
    notifications.push({
      kind: 'error',
      title: t('任务陷入循环，已停止'),
      body: payload.message,
      threadId: payload.threadId
    });
  });
}

// Keep failures from detached background promises visible on stderr.
process.on('unhandledRejection', (err) => {
  console.error('[main] unhandled rejection:', (err && err.stack) || err);
});

app.whenReady().then(async () => {
  ensureAppDirs();
  if (app.isPackaged) {
    try {
      promptStore.refreshBundledPrompts(FAMILIES, readCatalogSlugs());
    } catch (err) {
      console.error('[prompts] upgrade failed; will retry on next launch:', err.code || err.message);
    }
  }
  // Warm the skill catalog while the window is still settling: the discover
  // panel then opens on a list instead of a spinner. The 6-hour cache turns
  // this into a no-op on most launches.
  setTimeout(() => { skillCatalog.catalog().catch(() => {}); }, 6000).unref();
  const accountManager = new AccountManager();
  // An older profile stored its session under a Keychain key whose ACL is tied
  // to one exact build; rewriting it now means no launch ever touches that
  // entry again (and so never asks for the login password).
  accountManager.migrateSecretFormat();
  migrateApiKeyFormat();
  // A provider that rejects a request as too long often states the model's real
  // window; remember it so compaction happens in time (context-windows.cjs).
  const onContextOverflow = ({ model, limit }) => {
    if (limit && contextWindows.learn(model, limit)) send('context:windows', contextWindows.all());
  };
  const onToolProgress = (params) => send('codex:notification', { method: 'turn/toolProgress', params });
  turnCosts = new TurnCosts({
    scope: () => loadSettings().authMode === 'account' ? accountManager.noticeScope() : null,
    lookup: (scope, ids) => accountManager.getReceiptCost(scope, ids),
    publish: (params) => send('codex:notification', { method: 'turn/costUpdated', params })
  });
  const gatewayProxy = new GatewayProxy({
    getUpstream: () => accountManager.gatewayUpstream(),
    getAccessToken: (force) => accountManager.getGatewayKey(force),
    claudeStreamGuard: 'upstream',
    geminiPayloadLimit: COCODE_GEMINI_REQUEST_LIMIT,
    onGeminiPayload: (sessionId, bytes, limit) => gemini?.notePayloadSize(sessionId, bytes, limit),
    onContextOverflow,
    onToolProgress,
    turnCosts
  });
  // API-key mode: a second loopback proxy in front of the user's own endpoint,
  // so its MCP tools get the same tool-shape adaptation. COCODE_API_DIRECT=1
  // skips it and lets codex talk to the endpoint directly (diagnostics).
  const apiProxy = process.env.COCODE_API_DIRECT ? null : new GatewayProxy({
    getUpstream: () => (loadSettings().api.baseUrl || null),
    getAccessToken: async () => getApiKey() || 'none',
    deltaUpload: false,
    onContextOverflow,
    onToolProgress
  });
  engine = new Engine({ app, accountManager, gatewayProxy, apiProxy, nativeTools, extraServers: pluginToolServers,
    isUpdating: (method) => updater?.blocksRpc(method) });
  auth = new AuthService({ engine, accountManager, gatewayProxy });
  // A refreshed list can add or retire Claude/Gemini sub-agent models; drop
  // their idle engine configs so the next turn rebuilds from the new list.
  auth.on('modelsChanged', () => {
    if (claude && typeof claude.invalidate === 'function') claude.invalidate();
    if (gemini && typeof gemini.invalidate === 'function') gemini.invalidate();
  });
  refreshModelsBeforeTurn = createModelRefresher({ auth });
  // The same model endpoint for two small client-side callers: DSH plugins
  // (metered per plugin) and one-shot conversation titles.
  const modelEndpoint = async () => {
    const s = loadSettings();
    if (s.authMode === 'account') {
      await gatewayProxy.start();
      return { baseUrl: gatewayProxy.baseUrl, apiKey: gatewayProxy.localKey };
    }
    if (s.authMode === 'apiKey' && s.api.baseUrl) return { baseUrl: s.api.baseUrl, apiKey: getApiKey() || '' };
    throw new Error('请先登录 CoCode');
  };
  // DSH plugin back-ends calling the model: the agent's own endpoint, metered per plugin.
  pluginLlm = new PluginLlm({
    settings: loadSettings,
    listModels: () => auth.listModels(),
    endpoint: modelEndpoint
  });
  threadTitles = new ThreadTitleService({ settings: loadSettings, endpoint: modelEndpoint });
  skills = new SkillsService({ engine, bundledDir: resourceDir(app, 'skills'), officeRuntimeDir: resourceDir(app, 'office-runtime') });
  skillRouter = new SkillRouter({
    bundledDir: resourceDir(app, 'skills'),
    disabledNames: () => disabledSkillNames(resourceDir(app, 'skills')),
    enabled: () => loadSettings().skillAutoAttach !== false
  });
  nativeTools = new NativeTools({ app, auth, gatewayProxy, bundledDir: app.isPackaged ? resourceDir(app, 'engines') : path.join(__dirname, '..', 'native-tools', 'out') });
  // Engine was constructed before the downloader existed; hand it over now so
  // installed native tools reach the agent's PATH.
  engine.nativeTools = nativeTools;
  screenIndicator = new ScreenIndicator({ electron: require('electron'), getSettings: loadSettings, send, t });
  const claudeDeps = {
    app,
    resolveBinary: claudeBinary,
    endpoint: async () => {
      const s = loadSettings();
      if (s.authMode === 'account') {
        await gatewayProxy.start();
        return { baseURL: gatewayProxy.baseUrl, apiKey: gatewayProxy.localKey, account: true };
      }
      return { baseURL: s.api.baseUrl.replace(/\/+$/, ''), apiKey: getApiKey() || '' };
    },
    baseEnv: async () => {
      const env = await engine._buildEnv(loadSettings());
      for (const k of Object.keys(env)) if (/API_KEY|GATEWAY_KEY/.test(k)) delete env[k];
      return env;
    },
    settings: () => loadSettings(),
    // Read per call: the coordinator and the skills folder can change at any time.
    extraWritable: () => [QUEUE_DIR, claudeRuntime.BACKGROUND_DIR, ...skillWritableRoots(loadSettings())],
    screenServer: () => screenControl.mcpServer(loadSettings()),
    extraServers: () => pluginToolServers()
  };
  claude = new ClaudeEngine(claudeDeps);
  const geminiDeps = {
    app,
    resolveBinary: geminiBinary,
    endpoint: async () => {
      const s = loadSettings();
      if (s.authMode === 'account') {
        await gatewayProxy.start();
        return { baseUrl: gatewayProxy.baseUrl, origin: new URL(gatewayProxy.baseUrl).origin, apiKey: gatewayProxy.localKey, account: true };
      }
      const baseUrl = s.api.baseUrl.replace(/\/+$/, '');
      return { baseUrl, origin: new URL(baseUrl).origin, apiKey: getApiKey() || '' };
    },
    baseEnv: async () => {
      const env = await engine._buildEnv(loadSettings());
      for (const k of Object.keys(env)) if (/API_KEY|GATEWAY_KEY/.test(k)) delete env[k];
      return env;
    },
    settings: () => loadSettings(),
    extraWritable: () => [QUEUE_DIR, claudeRuntime.BACKGROUND_DIR, ...skillWritableRoots(loadSettings())],
    mcpServers: () => mcpServers.acpList(loadSettings(), [screenControl.mcpServer(loadSettings()), ...pluginToolServers()].filter(Boolean))
  };
  gemini = new GeminiEngine(geminiDeps);
  subagentApprovals = new SubagentApprovals({
    settings: loadSettings,
    context: (channel, id, params, turns) => channel === 'codex'
      ? codexApprovalContext(engine, params, turns)
      : (channel === 'claude' ? claude : gemini).subagentApprovalContext(id),
    review: createParentReviewer({ endpoint: pluginLlm.deps.endpoint, fetch: (url, init) => net.fetch(url, init) }),
    respond: respondServerRequest,
    reviewed: (context) => {
      recordEvent('approval', 'parent-reviewed', {
        thread: context.parentThreadId, child: context.childThreadId || context.childLabel, model: context.model, decision: 'accept'
      });
      notifications?.push({
        kind: 'task', title: t('父智能体已代批只读检查'),
        body: t('仅允许本次已授权范围内的只读操作，未扩大子智能体权限。'),
        threadId: context.parentThreadId
      });
    }
  });
  // Unpack the bundled Gemini CLI once in the background, so the first Gemini
  // conversation starts at once. A build without the bundle downloads on demand.
  if (nativeTools.bundled('gemini-cli')) {
    setTimeout(() => ensureGeminiEngine().catch((err) => console.error('[gemini-engine] prepare:', err.message)), 4000);
  }
  backgroundShells = new BackgroundShells();
  backgroundShells.on('changed', () => send('bg:changed'));
  backgroundShells.start();
  notifications = new Notifications({
    getSettings: loadSettings,
    isFocused: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
    onClick: (threadId) => {
      showWindow();
      openThreadInWindow(threadId);
    }
  });
  accountNoticeInbox = new AccountNoticeInbox({
    scope: () => loadSettings().authMode === 'account' ? accountManager.noticeScope() : null,
    request: (scope, action) => accountManager.accountNotices(scope, action),
    onUpdate: (signal) => updater?.applyPush(signal),
    onChange: (entries) => notifications.setAccountEntries(entries)
  });
  retryGuard = new RetryGuard({ engine, getSettings: loadSettings });
  // Gemini and DeepSeek are never compacted behind the user's back.
  contextGuard = new ContextGuard({
    engine,
    mayCompact: (params) => allowsSilentCompaction((params && params.model) || loadSettings().model)
  });
  stallGuard = new StallGuard({ engine, getSettings: loadSettings });
  exploreGuard = new ExploreGuard({ engine });
  botChannel = new CoBotEngine({
    app,
    binary: async () => { await ensureClaudeEngine(); return claudeBinary(); },
    endpoint: async () => {
      if (!loadSettings().authMode) throw new Error(t('请先登录'));
      return claudeDeps.endpoint();
    },
    baseEnv: claudeDeps.baseEnv,
    desktopEnabled: () => process.platform === 'darwin' && loadSettings().screenControl.enabled === true,
    observeDesktop,
    desktop: new CoBotDesktop({
      launch: () => screenControl.driverLaunch(loadSettings()),
      readClipboard: () => require('electron').clipboard.readText(),
      foregroundActivity: (tool, args) => screenIndicator?.foregroundAction(tool, args)
    }),
    system: new CoBotSystem(),
    systemEnabled: () => process.platform === 'darwin'
  });
  botChannel.on('approval', ({ id, botId, taskId }) => {
    try { if (automations.bots.get(botId).notifyEnabled === false) return; } catch (_) { return; }
    const task = taskId && automations.list().find((entry) => entry.id === taskId);
    notifications.push({ kind: 'approval', title: t('CoBot 需要你的确认'),
      body: task ? t('任务「{0}」正在等待审批', [task.name]) : t('打开 CoBot 查看待审批操作'),
      threadId: `cobot-approval:${id}` });
    if (mobileBridge?.running || mobileRelay?.status().enabled) accountManager.notifyMobile('approvals', `bot:${id}`).catch(() => {});
  });
  automations = new Automations({
    engine,
    botChannel,
    botModels: () => auth._listModels(),
    notify,
    isWorkspace: (dir) => projects.listProjects().some((p) => path.resolve(p.path) === path.resolve(dir))
  });
  botWake = new CoBotWake((event) => automations.wake(event));
  botWake.start().catch((err) => console.error('[cobot-wake]', err.code || 'error'));
  capabilities = new Capabilities({ engine, skills, nativeTools, claude, gemini });

  // Desktop tasks are controlled directly on the local network.
  const mobileRunner = createCommandRunner({
    onUploaded: (event) => send('projects:file-received', event),
    bots: automations.bots,
    filePreview: createDocumentPreview({
      officeRuntime: resourceDir(app, 'office-runtime'), renderPage: createPageRenderer({ BrowserWindow })
    }),
    listModels: (sync = true) => sync ? auth.listModels() : auth._listModels(),
    onWatch: (threadId) => mobileBridge?.watch(threadId),
    onThread: (thread) => mobileBridge?.rememberThread(thread),
    readLive: (threadId) => {
      if (gemini.owns(threadId)) {
        const snapshot = nativeLiveTurn(gemini.state.get(threadId), compactItem);
        if (snapshot) return snapshot;
      }
      if (claude.owns(threadId)) {
        const snapshot = nativeLiveTurn(claude.state.get(threadId), compactItem);
        if (snapshot) return snapshot;
      }
      return (engine.activeTurns.has(threadId) ? mobileBridge?.liveTurns.get(threadId) : null)
        || mobileBridge?.liveTurns.recentlySettled(threadId);
    },
    cursor: () => mobileBridge?.snapshotCursor(),
    source: () => mobileBridge?.snapshotSource(),
    routeRpc: async (method, params) => {
      if (!routeRpc) throw new Error(t('CoCode 还没准备好'));
      if (method === 'thread/start' && !wantsClaude(params) && !wantsGemini(params)) await engine.syncCatalog([]);
      return routeRpc(method, params, true);
    }
  });
  mobileBridge = new MobileBridge({
    runCommand: mobileRunner,
    respondRequest: (id, result, by) => respondServerRequest(id, result, by || 'phone'),
    appVersion: app.getVersion(),
    confirmPair: async ({ name, platform, id, ip, verifiedAccount }) => {
      if (verifiedAccount && loadSettings().authMode === 'account') return true;
      windowDialogs.toFront();
      const signal = AbortSignal.timeout(55_000);
      const result = await windowDialogs.message({
        type: 'question',
        title: t('确认手机配对'),
        message: t('允许此手机连接桌面端？'),
        detail: t('{0} · {1} · {2}\n允许后，这台手机可查看桌面项目、继续会话和处理审批。不会分享账号或 API Key。', [name, platform || '—', id?.slice(-8).toUpperCase() || ip || '—']),
        buttons: [t('拒绝'), t('允许配对')],
        signal,
        defaultId: 0,
        cancelId: 0
      });
      return !signal.aborted && result.response === 1;
    },
    relayUrl: accountManager.serverUrl,
    onMobileEvent: (kind, eventId) => accountManager.notifyMobile(kind, eventId).catch(() => {}),
    accountPush: () => loadSettings().authMode === 'account' && Boolean(accountManager.session),
    isBotThread: (threadId) => automations.bots.ownsThread(threadId),
    describeThread: async (threadId) => {
      const result = await routeRpc('thread/read', { threadId, includeTurns: false });
      return result.thread && compactThread(result.thread);
    },
    threadRunning: (threadId) => gemini.owns(threadId) ? gemini.state.has(threadId) :
      claude.owns(threadId) ? claude.state.has(threadId) : engine.activeTurns.has(threadId),
    engineStatus: () => engine.state
  });
  mobileBridge.on('status', (status) => {
    remotePower.sync();
    send('mobile:bridge-changed', status);
  });
  mobileRelay = new MobileRelay({
    account: accountManager, bridge: mobileBridge, run: mobileRunner, settings: loadSettings,
    update: (relay) => updateSettings({ mobile: { ...loadSettings().mobile, relay } }),
    origins: () => accountRelayOrigins(accountManager.serverUrl, String(process.env.COCODE_MOBILE_RELAY_ORIGINS || '').split(','))
  });
  mobileBridge.remoteStatus = () => mobileRelay.status();
  mobileBridge.on('phone-event', (event) => mobileRelay.event(event));
  accountManager.on('changed', () => {
    if (mobileRelay.status().enabled) mobileRelay.start();
    else mobileRelay.stop();
  });
  mobileRelay.start();
  if (loadSettings().mobile && loadSettings().mobile.lan && loadSettings().mobile.lan.enabled !== false) {
    mobileBridge.start().catch((err) => console.error('[mobile-bridge]', err.message));
  }
  registerIpc();
  wireEngine();
  buildMenu();
  if (updater) updater.start();

  // Diagnostics: `CoCode --test-notification` posts one banner and exits, which is
  // also the first thing that makes macOS ask for notification permission.
  if (process.argv.includes('--test-notification')) {
    notifications.test();
    setTimeout(() => app.quit(), 3000);
    return;
  }

  pluginProtocol.handleScheme(protocol, () => stagePlugins().map((p) => p.dir), pluginHost);
  registerVoiceProtocol(protocol, net);
  configureBrowserPermissions(session.fromPartition(LOCAL_BROWSER_PARTITION));
  configureBrowserPermissions(session.fromPartition(WEB_BROWSER_PARTITION), true);
  createWindow();
  windowInitialized = true;
  // An ad-hoc update changes the cdhash, so macOS may drop Screen Recording /
  // Accessibility without any visible error. permissionHealth was prepared
  // before the updater so it can snapshot the pre-update grants; compare with
  // that snapshot and walk the user back through System Settings instead of
  // letting the feature fail silently.
  setTimeout(() => { permissionHealth?.promptIfNeeded({ parent: mainWindow }).catch(() => {}); }, 2500).unref?.();
  configureCoBotQuickOpen(loadSettings().cobotQuickOpen);
  accountNoticeInbox.start();
  renderQueue.start();
  agentMessages.start();
  pluginInstaller.start();
  pluginHost.sync();
  // Screen control installs its driver when the switch is turned on. An app
  // update must also move an already-enabled install to the bundled version;
  // otherwise the old driver keeps running until the switch is cycled.
  if (loadSettings().screenControl && loadSettings().screenControl.enabled) {
    await screenControl.install(nativeTools).catch((err) => console.error('[screen-control] update:', err.message));
  }
  engine.start();
  // Connectors added earlier (or by an older build) may be waiting for a runtime.
  ensureConnectorRuntime().then((prep) => {
    if (prep.needed && !prep.wasReady && !prep.error) reloadMcp();
  });
  // Prompt edits only reach codex through the catalog, and the catalog used to be
  // rebuilt only when the model list was fetched (i.e. when the user opened the
  // model menu). Fetch it on launch instead: that both picks up prompt changes and
  // drops models the admin has disabled. A failed fetch keeps the existing catalog.
  auth.listModels().catch((err) => console.error('[catalog]', err.message));
  automations.start();
  powerMonitor.on('resume', () => automations.tick());
  powerMonitor.on('resume', () => accountNoticeInbox.refresh());
  powerMonitor.on('resume', () => refreshModelsWhenIdle(800));
  powerMonitor.on('resume', requestPower.sync);
  if (supportsRemotePower) {
    for (const event of ['on-ac', 'on-battery', 'resume']) powerMonitor.on(event, remotePower.sync);
    remotePower.sync();
  }
  requestPower.sync();
  // The status surface must exist before the first close click.
  ensureTray();
  // Warm the menu's conversation list so the first click opens instantly.
  setTimeout(() => {
    refreshTraySnapshot().then((next) => { traySnapshot = next; }).catch(() => {});
  }, 2000);

  // Development-only automation hook (never active in packaged builds).
  if (!app.isPackaged && process.env.CODEX_AGENT_DEV_HOOK) {
    require(process.env.CODEX_AGENT_DEV_HOOK)({ app, getWindow: () => mainWindow, engine, auth });
  }

  app.on('activate', () => {
    // A hidden (not destroyed) window is still the app window: clicking the Dock
    // icon should bring it back instead of creating a second one.
    if (mainWindow && !mainWindow.isDestroyed()) {
      showWindow();
      return;
    }
    // The screen-control light windows are not "the app window".
    if (BrowserWindow.getAllWindows().filter((w) => !(screenIndicator && screenIndicator.owns(w))).length === 0) createWindow();
  });
}).catch((err) => {
  console.error('[main] startup failed:', (err && err.stack) || err);
  recordEvent('startup', 'failed', {
    version: app.getVersion(),
    windowInitialized,
    errorType: [Error, TypeError, ReferenceError, RangeError, SyntaxError, URIError].find((type) => err?.constructor === type)?.name || 'Unknown',
    errno: Number.isInteger(err?.errno) ? err.errno : null
  });
  // Release the single-instance lock instead of leaving an invisible app alive.
  if (!windowInitialized) app.exit(1);
});

app.on('second-instance', () => {
  if (windowInitialized) showWindow();
});

app.on('window-all-closed', () => {
  // macOS apps stay alive anyway. Elsewhere the tray keeps the app running when
  // the user chose to keep tasks alive after closing the window.
  if (process.platform === 'darwin') return;
  if (!quitting && tray && loadSettings().closeToTray !== false) {
    ensureTray();
    return;
  }
  app.quit();
});

app.on('before-quit', () => {
  threadSearch.stop();
  mobileRelay?.stop();
  configureCoBotQuickOpen(false);
  accountNoticeInbox?.stop();
  quitting = true;
  requestPower.dispose();
  remotePower.dispose();
  if (updater) updater.stop();
  if (claude) claude.stop();
  if (botChannel) botChannel.stop();
  if (botWake) botWake.stop().catch(() => {});
  if (gemini) gemini.stop();
  if (backgroundShells) backgroundShells.stop();
  if (automations) automations.stop();
  if (screenIndicator) screenIndicator.dispose();
  renderQueue.stop();
  agentMessages.stop();
  pluginInstaller.stop();
  pluginHost.stopAll();
  pluginBridge.close();
  if (browserAgent) browserAgent.close();
  if (engine) engine.stop();
});

'use strict';

const fs = require('fs');
const { SETTINGS_FILE, ensureAppDirs, writeFileAtomic } = require('./paths.cjs');
const { encryptSecret, decryptSecret, isCurrentFormat } = require('./secrets.cjs');
const { LANGS: THINKING_LANGS } = require('./thinking-language.cjs');
const shortcuts = require('../shared/shortcuts.js');

const SETTINGS_VERSION = 2;

// Build-time defaults (package.json → "codexAgent"), e.g. the official account server.
const BUILD_DEFAULTS = (() => {
  try {
    return require('../../package.json').codexAgent || {};
  } catch (_) {
    return {};
  }
})();

const AUTH_MODES = ['account', 'apiKey'];
const PERMISSION_MODES = ['readOnly', 'default', 'fullAccess'];
const THEMES = ['system', 'light', 'dark'];

// Control+Space is left out: macOS uses it to switch input sources.
const TAKEOVER_SHORTCUTS = ['Alt+Shift+Space', 'Control+Shift+Space', 'Alt+Space', ''];

const DEFAULT_SETTINGS = Object.freeze({
  version: SETTINGS_VERSION,
  theme: 'system',
  motionPreference: 'system',
  // Conversation text size in px (Settings › 常规 › 字体大小). 12–20; affects
  // message bodies, code, thinking text and the composer, not the chrome.
  fontSize: 14,
  // One-time sidebar hint pointing at Skills. Set when the user opens that page,
  // never reset — the hint exists to be dismissed exactly once.
  skillsTipSeen: false,
  // Last installed version whose one-time "What's New" page has been shown.
  // Empty means the notice has not been recorded yet.
  lastSeenReleaseVersion: '',
  // null until the user finishes onboarding.
  authMode: null,
  api: { baseUrl: '', apiKeyEnc: '' },
  // Settings › 模型服务 › 联网搜索：默认走 CoCode 账户搜索；own 用用户自己的 Exa/DeepSeek key。
  search: { mode: 'cocode', provider: 'exa', apiKeyEnc: '' },
  account: { serverUrl: BUILD_DEFAULTS.accountServerUrl || '' },
  model: '',
  reasoningEffort: 'medium',
  // Takeover mode runs its own voice conversation on a small, quick model by
  // default. The picker in 设置 › 模型服务 edits both values.
  takeoverModel: 'Deepseek-v4.1-flash',
  takeoverEffort: 'medium',
  permissionMode: 'default',
  developerInstructions: '',
  // Power saving: disables decorative animations and slows UI timers.
  powerSaving: false,
  limitRefreshRate: false,
  powerSavingRefreshLimit: true,
  // Context management. contextWindow (tokens) overrides the model window for
  // API-key / account providers; autoCompactPercent (10-95) of the window triggers
  // codex's own auto-compaction.
  contextWindow: 1000000,
  autoCompactPercent: 80,
  // Let the model hand parts of a task to sub-agents (codex multi-agent v2).
  // On by default: a fresh install should keep the main context clean; the
  // settings switch is the opt-out, not the opt-in.
  multiAgent: true,
  // Which model runs the children. '' inherits the main model; a concrete slug
  // is what lets a strong model plan/review while a cheaper one does the bulk
  // work (codex `[agents] default_subagent_model`). `subagentEffort` is the
  // matching `default_subagent_reasoning_effort`; '' keeps the model default.
  subagentModel: '',
  subagentEffort: '',
  // Optional conversation-tree budget, including the root. Old saved numbers
  // remain available, but do not silently opt users into the new limiter.
  subagentLimitEnabled: false,
  subagentConcurrency: 4,
  // Explicit opt-in: parent-model review never expands the effective sandbox.
  subagentAutoApprove: false,
  // Built-in quick / standard / deep roles. Each tier maps to one model per
  // channel; '' means auto-pick from the models that channel actually offers.
  // A mapping that the current provider list does not contain is ignored at
  // render time, so a third-party API never receives an invented model id.
  subagentTiers: {
    enabled: true,
    quick: { codex: '', claude: '', gemini: '' },
    standard: { codex: '', claude: '', gemini: '' },
    deep: { codex: '', claude: '', gemini: '' }
  },
  // Prompt mounts: the shared system prompt and each model family's notes.
  // Files live under ~/.codex-agent/prompts; false hides a layer without
  // deleting the user's text.
  promptMounts: { system: true, models: {} },
  // Hooks: intercept tool calls before/after execution. `spill` replaces huge
  // tool output with a file handle; `guard` blocks irreversible commands.
  // Off by default — codex skips untrusted hooks silently, so enabling this
  // without verification would look like protection that is not there.
  hooks: { enabled: false, spill: true, guard: true, maxChars: 8000, mode: 'block', medium: 'block' },
  // Approved hook hashes, { "<hook key>": "sha256:…" }. Kept here because
  // config.toml is regenerated on every launch.
  hookTrust: {},
  // Command prefixes the guard lets through, like Claude Code's permissions.allow
  // (`Bash(git status)`) or codex's prefix_rule. Plain prefix match, no regex.
  hookAllow: [],
  // Run Claude models on the Claude-native engine (opencode over ACP, sandboxed by codex).
  claudeNative: true,
  // Claude 原生引擎的缓存写入 TTL：'5m'（默认）或 '1h'。
  // 5m 写入更便宜，但两次请求间隔超过 5 分钟会过期重写；1h 适合长间隔对话。
  claudeCacheTtl: '5m',
  // Run Gemini models on Gemini CLI's native toolset, once that tool is installed.
  geminiNative: true,
  // Outbound network for sandboxed commands. On by default: without it a
  // third-party model cannot search, fetch a page or call an API at all.
  allowNetwork: true,
  fullDiskAccessRequested: false,
  // Bundled skills stay off (they cost context in every turn); when a message
  // clearly matches one, carry it in that conversation only (skill-router.cjs).
  skillAutoAttach: true,
  // Allow requests whose text/attachments contain keys or private credentials.
  // Off by default: the gateway blocks them so a key is never sent to a model provider.
  allowPrivateRequests: true,
  // Sending while a turn is running: 'queue' holds the message above the composer
  // until the turn ends (with a "send now" escape), 'steer' injects it into the
  // running turn so the model changes course immediately.
  followUpMode: 'queue',
  thinkingDisplayMode: 'compact',
  // Name a new conversation from its first message with one small model call.
  // On by default; failures fall back to the first-message preview.
  autoTitle: true,
  // Enter-to-send is the industry default (ChatGPT, Cursor, Cline). `mod-enter`
  // flips it for people who use Enter for newlines and Cmd/Ctrl+Enter to send.
  sendKey: 'enter',
  // Phone bridge for the native app: one-time QR pairing and long-poll events.
  // The old mini-program account relay fields are kept so existing settings
  // files still migrate cleanly, but nothing reads them any more.
  mobile: {
    enabled: false,
    deviceId: '',
    deviceTokenEnc: '',
    name: '',
    lan: { enabled: true, port: 47831, tokenHash: '', device: null }
  },
  // Sidebar order: 'priority' keeps running conversations on top and the rest by
  // most recent reply (the Codex behaviour); 'recent' is plain newest-first.
  threadSort: 'priority',
  // Keyboard overrides, { [actionId]: 'mod+shift+d' }. An absent entry means
  // "use the platform default"; src/main/shortcuts.cjs owns the table.
  shortcuts: {},
  cobotQuickOpen: false,
  // Where links open: 'inapp' uses the built-in browser panel, 'external' hands
  // them to the system browser. Right-click always offers both.
  linkOpenMode: 'inapp',
  // 'panel' is the default: a clicked file opens beside the conversation.
  // Full-window annotation remains available from the file tab; 'system'
  // hands off to the OS.
  fileOpenMode: 'panel',
  // Existing installs were migrated to the full-window preview in an earlier
  // version. Move them back to the side panel once; after this marker an
  // explicit choice in Settings is respected.
  fileOpenModePanelDefault: false,
  // Picture-in-picture preview of the app being operated: never show it, and
  // which corner of the conversation it sits in.
  pipHidden: false,
  pipCorner: 'top-right',
  // Per-skill on/off picked by the user, { [skillName]: boolean }. Wins over the
  // built-in default policy: bundled skills ship off to keep the context small.
  skillOverrides: {},
  // Optional extra skills folder owned by another agent (Claude Code, Codex,
  // Cursor…). Empty means "use CoCode's own skills only"; the folder is read in
  // place and never modified.
  skillsDir: '',
  // Deprecated (kept for older settings files): migrated into skillOverrides.
  disabledSkills: [],
  // First-run self introduction (Settings › Personalization).
  profile: { occupation: null, interests: [], ageGroup: null, completed: false },
  // Interface language: 'zh' (简体中文) or 'en' (English). The renderer reloads on change.
  language: 'zh',
  // Language the model thinks in: 'auto' follows the interface language, 'zh' / 'en'
  // pin it. Appended to every system prompt (see thinking-language.cjs); changing it
  // rebuilds the model catalog, so the engine restarts when idle.
  thinkingLang: 'auto',
  // Notification centre + system banners. blockedTip: the user dismissed the
  // "macOS is blocking our banners" warning and does not want it again.
  notifications: { system: true, sound: true, onlyWhenUnfocused: true, onComplete: true, onError: true, onApproval: true, onAutomation: true, blockedTip: false },
  // Windows/Linux: closing the window hides it to the tray instead of quitting,
  // so a running task (and its completion notification) survives the click on X.
  closeToTray: true,
  preventDisplaySleepDuringRequests: true,
  keepRemoteAwakeOnAC: false,
  // Background downloads use the Cloudflare route; an idle app installs and restarts.
  autoUpdate: true,
  // Disconnect retry budget. The guard stops a turn once either limit is hit.
  // totalTimeout is the wall clock a single turn may spend retrying: 4 minutes is
  // shorter than one Gemini thinking pass, so a slow-but-healthy stream used to be
  // killed mid-thought. 10 minutes covers a long tool turn without hiding a real hang.
  retry: { maxAttempts: 5, idleTimeoutSec: 90, totalTimeoutSec: 600, stallTimeoutSec: 600, reasoningTimeoutSec: null, reasoningRecovery: true },
  // Settings › Connectors: [{ name, enabled, transport: 'stdio'|'http', command, args, env, url, bearerToken, headers }]
  mcpServers: [],
  // Screen control (Cocode-cua over MCP), on by default. approval: full
  // (default, no per-step confirmation) | auto | step; indicator: glow | pip |
  // both | off (what shows the agent is working); cursor: show the native
  // coloured agent cursor owned by this session.
  screenControl: { enabled: true, approval: 'full', indicator: 'glow', glowStyle: 'rainbow', cursor: true, actionSpeed: 'balanced', takeoverShortcut: 'Alt+Shift+Space' },
  // The agent's in-app browser (main/browser-agent.cjs). On by default: a web
  // task should open in the right panel, not in the system browser. `ask` keeps
  // the first visit to each site behind a confirmation card.
  browserAgent: { enabled: true, ask: true },
  // Desktop pet (main/plugins.cjs): which package, where it sits (offset from the
  // bottom-right corner, px) and how big (fraction of the 192×208 cell).
  pet: { key: '', right: 24, bottom: 24, scale: 0.5 },
  // Colour theme id from <CONFIG_DIR>/themes or an installed DSH plugin; '' = built-in.
  pluginTheme: '',
  // Installed DSH plugins whose UI code the user switched off, { [plugin dir]: false }.
  // Absent means on: installing already asked, and the code runs in the sandboxed stage.
  pluginCode: {},
  // Back-end code the user switched on, { [plugin dir]: { on, approved: <installedAt>, programs } }.
  // `approved` ties the consent to one install: an update needs it again.
  pluginHost: {},
  defaultWorkspaceCreated: false,
  lastProjectId: null
});

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/** Convert the v1 flat config written by the first prototype. */
function migrateV1(old) {
  const s = clone(DEFAULT_SETTINGS);
  if (THEMES.includes(old.theme)) s.theme = old.theme;
  if (old.baseUrl) {
    s.authMode = 'apiKey';
    s.api.baseUrl = old.baseUrl;
  }
  if (old.apiKey) s.api.apiKeyEnc = encryptSecret(old.apiKey);
  if (old.model) s.model = old.model;
  if (old.reasoningEffort) s.reasoningEffort = old.reasoningEffort;
  if (old.sandboxMode === 'danger-full-access') s.permissionMode = 'fullAccess';
  else if (old.sandboxMode === 'read-only') s.permissionMode = 'readOnly';
  return s;
}

function normalize(raw) {
  const s = { ...clone(DEFAULT_SETTINGS), ...raw };
  // Retired setting: the "上下文上限" input was removed from the settings page
  // and nothing reads it any more. Drop the stale value from saved configs.
  delete s.contextCeiling;
  s.api = { ...DEFAULT_SETTINGS.api, ...(raw.api || {}) };
  const searchRaw = raw.search && typeof raw.search === 'object' ? raw.search : {};
  s.search = {
    mode: searchRaw.mode === 'own' ? 'own' : 'cocode',
    provider: searchRaw.provider === 'deepseek' ? 'deepseek' : 'exa',
    apiKeyEnc: typeof searchRaw.apiKeyEnc === 'string' ? searchRaw.apiKeyEnc : ''
  };
  s.account = { ...DEFAULT_SETTINGS.account, ...(raw.account || {}) };
  s.mobile = { ...DEFAULT_SETTINGS.mobile, ...(raw.mobile || {}) };
  s.mobile.lan = { ...DEFAULT_SETTINGS.mobile.lan, ...((raw.mobile || {}).lan || {}) };
  if (!AUTH_MODES.includes(s.authMode)) s.authMode = null;
  if (!PERMISSION_MODES.includes(s.permissionMode)) s.permissionMode = 'default';
  if (!THEMES.includes(s.theme)) s.theme = 'system';
  if (!['system', 'full', 'reduced'].includes(s.motionPreference)) s.motionPreference = 'system';
  // Conversation font size: whole pixels between 12 and 20; anything else falls
  // back to the default instead of writing a broken CSS length.
  const fontValue = typeof s.fontSize === 'number' ? s.fontSize
    : typeof s.fontSize === 'string' && s.fontSize.trim() ? Number(s.fontSize) : NaN;
  s.fontSize = Number.isFinite(fontValue) ? Math.min(20, Math.max(12, Math.round(fontValue))) : DEFAULT_SETTINGS.fontSize;
  s.powerSaving = Boolean(s.powerSaving);
  s.limitRefreshRate = raw.limitRefreshRate === true;
  // A manual override lasts for this power-saving session, not the next one.
  s.powerSavingRefreshLimit = !s.powerSaving || raw.powerSavingRefreshLimit !== false;
  // The default flipped to "on" in this build. Older configs carry `false`
  // only because that used to be the default, so migrate once; after the
  // marker is saved, an explicit "off" from the user is respected.
  if (raw.multiAgentDefaultMigrated !== true) {
    s.multiAgent = true;
    s.multiAgentDefaultMigrated = true;
  }
  s.multiAgent = Boolean(s.multiAgent);
  // Sub-agent routing. A model id is free-form (the provider list is fetched
  // later); the renderer only offers ids the server returned, and codex ignores
  // an unknown default rather than failing the whole session.
  s.subagentModel = typeof raw.subagentModel === 'string' && raw.subagentModel.trim() && raw.subagentModel.trim() !== s.model
    ? raw.subagentModel.trim()
    : '';
  s.subagentEffort = typeof raw.subagentEffort === 'string' && raw.subagentEffort.trim() ? raw.subagentEffort.trim() : '';
  // Takeover model / effort: a free-form model id (the settings picker offers
  // only ids the provider returned) and an effort both engines accept.
  s.takeoverModel = typeof raw.takeoverModel === 'string' && raw.takeoverModel.trim() ? raw.takeoverModel.trim() : DEFAULT_SETTINGS.takeoverModel;
  s.takeoverEffort = ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(raw.takeoverEffort) ? raw.takeoverEffort : DEFAULT_SETTINGS.takeoverEffort;
  s.subagentLimitEnabled = raw.subagentLimitEnabled === true;
  s.subagentAutoApprove = raw.subagentAutoApprove === true;
  s.subagentConcurrency = require('./subagent-limits.cjs').normalizeConcurrency(raw.subagentConcurrency);
  const tiers = raw.subagentTiers && typeof raw.subagentTiers === 'object' ? raw.subagentTiers : {};
  const tierValue = (tier, channel) => {
    const row = tiers[tier] && typeof tiers[tier] === 'object' ? tiers[tier] : {};
    return typeof row[channel] === 'string' ? row[channel].trim() : '';
  };
  s.subagentTiers = {
    enabled: tiers.enabled !== false,
    quick: { codex: tierValue('quick', 'codex'), claude: tierValue('quick', 'claude'), gemini: tierValue('quick', 'gemini') },
    standard: { codex: tierValue('standard', 'codex'), claude: tierValue('standard', 'claude'), gemini: tierValue('standard', 'gemini') },
    deep: { codex: tierValue('deep', 'codex'), claude: tierValue('deep', 'claude'), gemini: tierValue('deep', 'gemini') }
  };
  const pm = raw.promptMounts && typeof raw.promptMounts === 'object' ? raw.promptMounts : {};
  s.promptMounts = {
    system: pm.system !== false,
    models: Object.fromEntries(
      Object.entries(pm.models && typeof pm.models === 'object' ? pm.models : {}).filter(([, v]) => typeof v === 'boolean')
    )
  };
  const hk = raw.hooks && typeof raw.hooks === 'object' ? raw.hooks : {};
  s.hooks = {
    enabled: Boolean(hk.enabled),
    spill: hk.spill !== false,
    guard: hk.guard !== false,
    maxChars: Number.isFinite(Number(hk.maxChars)) && Number(hk.maxChars) >= 500 ? Math.floor(Number(hk.maxChars)) : 8000,
    mode: hk.mode === 'context' ? 'context' : 'block',
    // `ask` is deliberately absent: codex accepts the value but ignores it, so
    // storing it would promise a prompt that never appears.
    medium: hk.medium === 'allow' ? 'allow' : 'block'
  };
  const trust = raw.hookTrust && typeof raw.hookTrust === 'object' ? raw.hookTrust : {};
  s.hookTrust = Object.fromEntries(
    Object.entries(trust).filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.startsWith('sha256:'))
  );
  const allow = Array.isArray(raw.hookAllow) ? raw.hookAllow : [];
  s.hookAllow = [...new Set(allow.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))].slice(0, 100);
  // Legacy opt-out must not route Claude into the incompatible general engine.
  s.claudeNative = true;
  if (!['1h', '5m'].includes(s.claudeCacheTtl)) s.claudeCacheTtl = '5m';
  s.allowNetwork = s.allowNetwork !== false;
  s.fullDiskAccessRequested = s.fullDiskAccessRequested === true;
  s.skillAutoAttach = s.skillAutoAttach !== false;
  s.allowPrivateRequests = s.allowPrivateRequests === true;
  if (!['queue', 'steer'].includes(s.followUpMode)) s.followUpMode = 'queue';
  if (s.thinkingDisplayMode !== 'detailed') s.thinkingDisplayMode = 'compact';
  s.autoTitle = s.autoTitle !== false;
  if (!['enter', 'mod-enter'].includes(s.sendKey)) s.sendKey = 'enter';
  if (!['priority', 'recent'].includes(s.threadSort)) s.threadSort = 'priority';
  // Keep only overrides that name a real action and a usable binding; a stale
  // entry from an older release would otherwise shadow a working default.
  const kb = raw.shortcuts && typeof raw.shortcuts === 'object' ? raw.shortcuts : {};
  s.shortcuts = {};
  for (const [id, value] of Object.entries(kb)) {
    if (!shortcuts.ACTIONS.some((a) => a.id === id)) continue;
    const norm = shortcuts.normalizeBinding(value);
    if (norm) s.shortcuts[id] = norm.join('+');
  }
  if (!['inapp', 'external', 'ask'].includes(s.linkOpenMode)) s.linkOpenMode = 'inapp';
  if (!['panel', 'system', 'ask'].includes(s.fileOpenMode)) s.fileOpenMode = 'panel';
  if (raw.fileOpenModePanelDefault !== true) {
    s.fileOpenMode = 'panel';
    s.fileOpenModePanelDefault = true;
  }
  s.pipHidden = s.pipHidden === true;
  if (!['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(s.pipCorner)) s.pipCorner = 'top-right';
  const pr = raw.profile && typeof raw.profile === 'object' ? raw.profile : {};
  s.profile = {
    occupation: typeof pr.occupation === 'string' ? pr.occupation : null,
    interests: Array.isArray(pr.interests) ? pr.interests.filter((x) => typeof x === 'string') : [],
    ageGroup: typeof pr.ageGroup === 'string' ? pr.ageGroup : null,
    completed: Boolean(pr.completed)
  };
  s.mcpServers = normalizeMcpServers(s.mcpServers);
  s.language = s.language === 'en' ? 'en' : 'zh';
  const seenRelease = typeof raw.lastSeenReleaseVersion === 'string' ? raw.lastSeenReleaseVersion.trim() : '';
  s.lastSeenReleaseVersion = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(seenRelease) ? seenRelease.slice(0, 40) : '';
  // Not user-adjustable any more: the reasoning language always follows the UI.
  s.thinkingLang = 'auto';
  const nt = raw.notifications && typeof raw.notifications === 'object' ? raw.notifications : {};
  s.notifications = {
    system: nt.system !== false,
    sound: nt.sound !== false,
    onlyWhenUnfocused: nt.onlyWhenUnfocused !== false,
    onComplete: nt.onComplete !== false,
    onError: nt.onError !== false,
    onApproval: nt.onApproval !== false,
    onAutomation: nt.onAutomation !== false,
    blockedTip: nt.blockedTip === true
  };
  s.closeToTray = raw.closeToTray !== false;
  s.preventDisplaySleepDuringRequests = raw.preventDisplaySleepDuringRequests !== false;
  s.keepRemoteAwakeOnAC = raw.keepRemoteAwakeOnAC === true;
  s.cobotQuickOpen = raw.cobotQuickOpen === true;
  s.autoUpdate = raw.autoUpdate !== false;
  const rt = raw.retry && typeof raw.retry === 'object' ? raw.retry : {};
  const intIn = (v, min, max, fallback) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v)))) : fallback);
  s.retry = {
    maxAttempts: intIn(rt.maxAttempts, 1, 20, DEFAULT_SETTINGS.retry.maxAttempts),
    idleTimeoutSec: intIn(rt.idleTimeoutSec, 15, 600, DEFAULT_SETTINGS.retry.idleTimeoutSec),
    totalTimeoutSec: intIn(rt.totalTimeoutSec, 15, 1800, DEFAULT_SETTINGS.retry.totalTimeoutSec),
    stallTimeoutSec: intIn(rt.stallTimeoutSec, 120, 3600, DEFAULT_SETTINGS.retry.stallTimeoutSec),
    reasoningTimeoutSec: rt.reasoningTimeoutSec == null ? null : intIn(rt.reasoningTimeoutSec, 0, 3600, null),
    reasoningRecovery: rt.reasoningRecovery !== false
  };
  const sc = raw.screenControl && typeof raw.screenControl === 'object' ? raw.screenControl : {};
  s.screenControl = {
    // On unless the user turned it off: a missing field means a fresh or
    // pre-default profile, while an explicit false stays off.
    enabled: sc.enabled !== false,
    // Default: no per-step confirmation, the agent operates by itself. Someone who
    // already chose step/auto keeps that choice.
    approval: ['step', 'auto', 'full'].includes(sc.approval) ? sc.approval : 'full',
    // How CoCode shows that the agent is driving the screen (screen-indicator.cjs).
    indicator: ['glow', 'pip', 'both', 'off'].includes(sc.indicator) ? sc.indicator : 'glow',
    // Look of the glow: rainbow (flowing colours) or orange (a calm single hue).
    glowStyle: ['rainbow', 'orange'].includes(sc.glowStyle) ? sc.glowStyle : 'rainbow',
    // Native coloured cursor in the driver; on unless the user turns it off.
    cursor: sc.cursor !== false,
    // How fast the agent clicks and types (Skydive's Action speed): deliberate
    // pauses between actions, balanced is the driver default, fast skips the
    // post-action report window.
    actionSpeed: ['deliberate', 'balanced', 'fast'].includes(sc.actionSpeed) ? sc.actionSpeed : 'balanced',
    // System-wide key that starts and ends takeover; '' turns it off.
    takeoverShortcut: TAKEOVER_SHORTCUTS.includes(sc.takeoverShortcut) ? sc.takeoverShortcut : TAKEOVER_SHORTCUTS[0]
  };
  const ba = raw.browserAgent && typeof raw.browserAgent === 'object' ? raw.browserAgent : {};
  s.browserAgent = {
    enabled: ba.enabled !== false,
    ask: ba.ask !== false
  };
  const pt = raw.pet && typeof raw.pet === 'object' ? raw.pet : {};
  s.pet = {
    key: typeof pt.key === 'string' && /^(cocode|codex|petdex|plugin):[^/\\]{1,200}$/.test(pt.key) ? pt.key : '',
    right: intIn(pt.right, 0, 10000, DEFAULT_SETTINGS.pet.right),
    bottom: intIn(pt.bottom, 0, 10000, DEFAULT_SETTINGS.pet.bottom),
    scale: Number.isFinite(Number(pt.scale)) ? Math.min(1, Math.max(0.25, Number(pt.scale))) : DEFAULT_SETTINGS.pet.scale
  };
  s.pluginTheme = typeof raw.pluginTheme === 'string' && /^[\w.:-]{1,200}$/.test(raw.pluginTheme) ? raw.pluginTheme : '';
  const pc = raw.pluginCode && typeof raw.pluginCode === 'object' ? raw.pluginCode : {};
  s.pluginCode = Object.fromEntries(Object.entries(pc).filter(([k, v]) => /^[\w.-]{1,100}$/.test(k) && typeof v === 'boolean').slice(0, 200));
  const ph = raw.pluginHost && typeof raw.pluginHost === 'object' ? raw.pluginHost : {};
  s.pluginHost = Object.fromEntries(Object.entries(ph)
    .filter(([k, v]) => /^[\w.-]{1,100}$/.test(k) && v && typeof v === 'object')
    .map(([k, v]) => [k, {
      on: v.on === true,
      approved: typeof v.approved === 'string' ? v.approved.slice(0, 40) : '',
      programs: v.programs === true,
      // May read message text (memory plugins); asked separately.
      content: v.content === true,
      // May reach the network (all hosts; the sandbox cannot filter by domain); asked separately.
      network: v.network === true,
      // Turns per hour it may start in its own conversations; absent → the default.
      ...(Number.isInteger(v.hourlyTurns) && v.hourlyTurns >= 0 && v.hourlyTurns <= 120 ? { hourlyTurns: v.hourlyTurns } : {}),
      // Model tokens per day for its own calls; absent → the default (plugin-capabilities.cjs LIMITS).
      ...(Number.isInteger(v.dailyTokens) && v.dailyTokens >= 0 && v.dailyTokens <= 10000000 ? { dailyTokens: v.dailyTokens } : {})
    }])
    .slice(0, 200));
  const legacyDisabled = Array.isArray(s.disabledSkills) ? s.disabledSkills.filter((n) => typeof n === 'string') : [];
  const overrides = {};
  if (s.skillOverrides && typeof s.skillOverrides === 'object') {
    for (const [name, on] of Object.entries(s.skillOverrides)) {
      if (typeof on === 'boolean') overrides[name] = on;
    }
  }
  // The old list only recorded opt-outs; keep them as explicit "off" choices.
  for (const name of legacyDisabled) if (!(name in overrides)) overrides[name] = false;
  s.skillOverrides = overrides;
  s.disabledSkills = [];
  s.skillsDir = typeof raw.skillsDir === 'string' ? raw.skillsDir.trim() : '';
  s.contextWindow = Number.isFinite(s.contextWindow) && s.contextWindow >= 8000 ? Math.round(s.contextWindow) : DEFAULT_SETTINGS.contextWindow;
  s.autoCompactPercent = Number.isFinite(s.autoCompactPercent) ? Math.min(95, Math.max(10, Math.round(s.autoCompactPercent))) : DEFAULT_SETTINGS.autoCompactPercent;
  s.version = SETTINGS_VERSION;
  return s;
}

const APPROVAL_MODES = ['auto', 'writes', 'approve'];
/** Connectors CoCode launches itself (see mcp/servers.cjs launchSpec). */
const BUILTIN_CONNECTORS = ['wecom', 'sqlite', 'youtube'];

function normalizeMcpServers(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const name = String(m.name || '').trim().replace(/[^\w-]/g, '_').slice(0, 40);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const env = {};
    if (m.env && typeof m.env === 'object') {
      for (const [k, v] of Object.entries(m.env)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
    }
    // Extra HTTP headers: not every remote MCP takes "Authorization: Bearer …"
    // (腾讯文档 wants the bare token, others a vendor header).
    const headers = {};
    if (m.headers && typeof m.headers === 'object') {
      for (const [k, v] of Object.entries(m.headers)) if (/^[A-Za-z0-9-]{1,64}$/.test(k)) headers[k] = String(v).replace(/[\r\n]/g, '');
    }
    // Per-tool switches and the approval policy live next to the server so the
    // catalogue can say "this connector can delete things" and be believed.
    const enabledTools = Array.isArray(m.enabledTools) ? m.enabledTools.map(String).filter(Boolean).slice(0, 400) : [];
    const approvalMode = APPROVAL_MODES.includes(m.approvalMode) ? m.approvalMode : '';
    const oauth = m.oauth && typeof m.oauth === 'object' && m.oauth.accessToken
      ? {
          provider: String(m.oauth.provider || ''),
          clientId: String(m.oauth.clientId || ''),
          clientSecret: String(m.oauth.clientSecret || ''),
          accessToken: String(m.oauth.accessToken),
          refreshToken: String(m.oauth.refreshToken || ''),
          expiresAt: Number(m.oauth.expiresAt) || 0
        }
      : null;
    // SSE is the older remote transport; codex may only speak streamable HTTP,
    // but the Claude engines accept it, and an imported config often says `sse`.
    const transport = m.transport === 'http' || m.transport === 'sse' ? m.transport : 'stdio';
    const startupTimeoutSec = Number.isFinite(Number(m.startupTimeoutSec)) ? Math.min(600, Math.max(1, Math.round(Number(m.startupTimeoutSec)))) : 0;
    const toolTimeoutSec = Number.isFinite(Number(m.toolTimeoutSec)) ? Math.min(3600, Math.max(1, Math.round(Number(m.toolTimeoutSec)))) : 0;
    const scopes = Array.isArray(m.scopes) ? m.scopes.map((x) => String(x).trim()).filter(Boolean).slice(0, 40) : [];
    out.push({
      name,
      title: String(m.title || name).slice(0, 60),
      ...(['domestic', 'international', 'general'].includes(m.zone) ? { zone: m.zone } : {}),
      enabled: m.enabled !== false,
      ...(m.allToolsOff === true ? { allToolsOff: true } : {}),
      transport,
      ...(BUILTIN_CONNECTORS.includes(m.builtin) ? { builtin: m.builtin } : {}),
      command: String(m.command || ''),
      args: Array.isArray(m.args) ? m.args.map(String) : [],
      env,
      url: String(m.url || ''),
      bearerToken: String(m.bearerToken || ''),
      headers,
      enabledTools,
      approvalMode,
      ...(startupTimeoutSec ? { startupTimeoutSec } : {}),
      ...(toolTimeoutSec ? { toolTimeoutSec } : {}),
      ...(m.supportsParallelToolCalls === true ? { supportsParallelToolCalls: true } : {}),
      ...(scopes.length ? { scopes } : {}),
      ...(oauth ? { oauth } : {})
    });
  }
  return out;
}

let cache = null;

function loadSettings() {
  if (cache) return cache;
  ensureAppDirs();
  let raw = null;
  try {
    // Strip a UTF-8 BOM: Windows editors (Notepad, PowerShell 5) add one, and
    // JSON.parse rejects it — the whole file then silently fell back to defaults.
    if (fs.existsSync(SETTINGS_FILE)) raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8').replace(/^\uFEFF/, ''));
  } catch (err) {
    console.error('[settings] unreadable settings file, using defaults:', err.message);
  }
  if (raw && raw.version !== SETTINGS_VERSION) {
    cache = migrateV1(raw);
    persist();
  } else {
    cache = normalize(raw || {});
  }
  return cache;
}

function persist() {
  ensureAppDirs();
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(cache, null, 2), 0o600);
}

/** Shallow-merge a patch (nested `api` / `account` objects are merged too). */
function updateSettings(patch) {
  const cur = loadSettings();
  const next = { ...cur, ...patch };
  if (patch.api) next.api = { ...cur.api, ...patch.api };
  if (patch.account) next.account = { ...cur.account, ...patch.account };
  cache = normalize(next);
  persist();
  return cache;
}

/**
 * The child model to use when the provider has just told us what it offers.
 *
 * '' means "inherit the current model". A saved id that is no longer offered is
 * dropped instead of pinned into the catalog: codex treats a catalog entry as
 * available, so a retired id would make every `spawn_agent` fail with
 * `model_unavailable` rather than inherit. An empty list means the answer is not
 * known yet (startup or offline), so the saved value is kept.
 */
function resolveSubagentModel(settings, offered) {
  const list = Array.isArray(offered) ? offered.filter(Boolean) : [];
  const wanted = String((settings && settings.subagentModel) || '').trim();
  if (!wanted || !list.length) return wanted;
  return list.includes(wanted) ? wanted : '';
}

function setApiKey(apiKey) {
  return updateSettings({ api: { apiKeyEnc: encryptSecret(apiKey || '') } });
}

function getApiKey() {
  return decryptSecret(loadSettings().api.apiKeyEnc);
}

/** Persist the Settings › 模型服务 › 联网搜索 choice; the key is encrypted locally, never returned. */
function setSearchConfig({ mode, provider, apiKey } = {}) {
  const cur = loadSettings().search || DEFAULT_SETTINGS.search;
  const nextMode = mode === 'own' ? 'own' : 'cocode';
  const nextProvider = provider === 'deepseek' ? 'deepseek' : 'exa';
  let apiKeyEnc = cur.apiKeyEnc || '';
  if (typeof apiKey === 'string' && apiKey.trim()) apiKeyEnc = encryptSecret(apiKey.trim());
  if (nextMode === 'own' && !apiKeyEnc) throw new Error('请填写自己的搜索 API Key');
  return updateSettings({ search: { mode: nextMode, provider: nextProvider, apiKeyEnc } });
}

function getSearchKey(settings) {
  const s = settings || loadSettings();
  return decryptSecret((s.search && s.search.apiKeyEnc) || '');
}

/**
 * Re-encrypt a legacy Keychain-stored API key with the local vault.
 *
 * Same reason as the account session: a Keychain item's ACL is tied to one
 * exact build, so reading it after a rebuild means a password prompt. Reading
 * it once here and writing the new format means never asking again.
 */
function migrateSecretFormat() {
  const s = loadSettings();
  const stored = s.api && s.api.apiKeyEnc;
  if (!stored || isCurrentFormat(stored)) return false;
  const plain = decryptSecret(stored);
  if (!plain) return false;
  updateSettings({ api: { apiKeyEnc: encryptSecret(plain) } });
  return true;
}

/** Settings as exposed to the renderer: never includes secrets. */
function publicSettings() {
  const s = loadSettings();
  const { apiKeyEnc, ...api } = s.api;
  const { relay, ...mobile } = s.mobile;
  const { apiKeyEnc: searchKeyEnc, ...search } = s.search || DEFAULT_SETTINGS.search;
  return { ...s, mobile, api: { ...api, hasApiKey: Boolean(apiKeyEnc) }, search: { ...search, hasSearchKey: Boolean(searchKeyEnc) } };
}

module.exports = {
  AUTH_MODES,
  PERMISSION_MODES,
  loadSettings,
  updateSettings,
  resolveSubagentModel,
  setApiKey,
  getApiKey,
  setSearchConfig,
  getSearchKey,
  migrateSecretFormat,
  publicSettings,
  normalizeMcpServers
};

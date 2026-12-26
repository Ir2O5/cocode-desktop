'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// The renderer builds its UI synchronously, so the language must be known before
// the first script runs; this is the one synchronous call in the preload.
let bootLang = 'zh';
try {
  bootLang = ipcRenderer.sendSync('app:boot-language') === 'en' ? 'en' : 'zh';
} catch (_) {}
contextBridge.exposeInMainWorld('__COCODE_LANG__', bootLang);

// Every invoke resolves to {ok, value} | {ok:false, error}; unwrap into a normal promise.
const CLONE_ERROR = 'could not be cloned';
const DROP = Symbol('drop');
const ipcDrops = [];

// IPC serializes arguments with the structured clone algorithm. A UI object
// that carries a click handler, a DOM node or a promise by accident makes the
// whole call fail with the opaque "An object could not be cloned."; the main
// process cannot use those values anyway, so drop them and keep the call.
// SharedArrayBuffers are copied: Electron cannot clone them on Windows.
function uncloneable(value) {
  if (typeof value === 'function') return 'function';
  if (typeof value === 'symbol') return 'symbol';
  if (typeof Node !== 'undefined' && value instanceof Node) return `DOM node <${value.nodeName.toLowerCase()}>`;
  if (typeof Promise !== 'undefined' && value instanceof Promise) return 'promise';
  if (typeof WeakMap !== 'undefined' && value instanceof WeakMap) return 'WeakMap';
  if (typeof WeakSet !== 'undefined' && value instanceof WeakSet) return 'WeakSet';
  if (typeof MessagePort !== 'undefined' && value instanceof MessagePort) return 'MessagePort';
  if (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) return 'stream';
  return '';
}

function cleanForIpc(value, path, dropped, seen) {
  const kind = uncloneable(value);
  if (kind) { dropped.push(`${path} (${kind})`); return DROP; }
  if (value === null || typeof value !== 'object') return value;

  const tag = Object.prototype.toString.call(value);
  if (tag === '[object SharedArrayBuffer]') {
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value));
    dropped.push(`${path} (SharedArrayBuffer copied)`);
    return copy;
  }
  if (tag === '[object ArrayBuffer]') return value;
  if (ArrayBuffer.isView(value)) {
    if (Object.prototype.toString.call(value.buffer) === '[object SharedArrayBuffer]') {
      const copy = new Uint8Array(value.byteLength);
      copy.set(new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength));
      dropped.push(`${path} (SharedArrayBuffer copied)`);
      return copy;
    }
    return value;
  }
  // Types the structured clone algorithm already understands, which the main
  // process may need unchanged (File powers drag and drop / paste).
  if (['[object Date]', '[object RegExp]', '[object Error]', '[object Map]', '[object Set]', '[object URL]', '[object File]'].includes(tag)) return value;

  if (seen.has(value)) return seen.get(value);
  const out = Array.isArray(value) ? [] : {};
  seen.set(value, out);
  let keys;
  try { keys = Object.keys(value); } catch (_) { dropped.push(`${path} (unreadable)`); return DROP; }
  for (const key of keys) {
    let child;
    try { child = value[key]; } catch (_) { dropped.push(`${path}.${key} (throwing getter)`); continue; }
    const cleaned = cleanForIpc(child, `${path}.${key}`, dropped, seen);
    if (cleaned !== DROP) out[key] = cleaned;
  }
  return out;
}

function ipcArgs(channel, args) {
  const check = args.some((value) => value !== null && ['object', 'function', 'symbol'].includes(typeof value));
  if (!check) return args;
  try {
    structuredClone(args);
    return args;
  } catch (_) {
    const dropped = [];
    const safe = args.map((value, index) => {
      const cleaned = cleanForIpc(value, `arg${index}`, dropped, new WeakMap());
      return cleaned === DROP ? undefined : cleaned;
    });
    if (dropped.length) {
      const line = `${channel}: ${dropped.join(', ')}`;
      ipcDrops.push(line);
      if (ipcDrops.length > 8) ipcDrops.shift();
      console.warn(`[ipc] ${line}`);
    }
    return safe;
  }
}

async function call(channel, ...args) {
  let res;
  try {
    res = await ipcRenderer.invoke(channel, ...ipcArgs(channel, args));
  } catch (err) {
    // A value the main process returned could not be cloned. Name the channel:
    // the bare message gave no clue which action failed.
    if (err && String(err.message || '').includes(CLONE_ERROR)) {
      const wrapped = new Error(`${channel}: ${err.message}`);
      wrapped.code = err.code;
      throw wrapped;
    }
    throw err;
  }
  if (res && res.ok) return res.value;
  const err = new Error((res && res.error && res.error.message) || `${channel} failed`);
  err.code = res && res.error && res.error.code;
  // contextBridge copies Error.message but drops custom fields. Keep the RPC
  // code so the page can distinguish a preflight refusal from a lost reply.
  if (channel === 'codex:rpc' && typeof err.code === 'number') {
    throw { message: err.message, code: err.code };
  }
  throw err;
}

function subscribe(channel) {
  return (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };
}

contextBridge.exposeInMainWorld('agent', {
  platform: process.platform,
  popupMenu: (items, point) => call('menu:popup', items, point),

  appInfo: () => call('app:info'),
  getSettings: () => call('settings:get'),
  updateSettings: (patch) => call('settings:update', patch),
  setSearchConfig: (patch) => call('settings:set-search', patch),
  prompts: {
    list: () => call('prompts:list'),
    read: (id) => call('prompts:read', id),
    saveCobot: (text) => call('prompts:saveCobot', text),
    reveal: (id) => call('prompts:reveal', id),
    showInFolder: (id) => call('prompts:showInFolder', id),
    openFolder: () => call('prompts:openFolder'),
    reset: (id) => call('prompts:reset', id)
  },
  // Custom sub-agents (Settings › Models); see main/custom-agents.cjs.
  subagents: {
    list: () => call('subagents:list'),
    save: (input, original) => call('subagents:save', input, original),
    remove: (name) => call('subagents:remove', name),
    setEnabled: (name, enabled) => call('subagents:set-enabled', name, enabled),
    scan: () => call('subagents:scan'),
    import: (ids) => call('subagents:import', ids),
    openFolder: () => call('subagents:open-folder')
  },

  updates: {
    state: () => call('updates:state'),
    check: () => call('updates:check'),
    install: () => call('updates:install'),
    restart: () => call('updates:restart'),
    seen: (version) => call('updates:seen', version)
  },

  engineState: () => call('engine:state'),
  mobile: {
    bridgeStatus: () => call('mobile:bridge-status'),
    onBridgeStatus: subscribe('mobile:bridge-changed'),
    bridgeEnable: () => call('mobile:bridge-enable'),
    relayEnable: () => call('mobile:relay-enable'),
    relayDisable: () => call('mobile:relay-disable'),
    bridgeDisable: () => call('mobile:bridge-disable'),
    bridgePairing: (forceNew) => call('mobile:bridge-pairing', forceNew),
    accountQr: () => call('mobile:account-qr'),
    bridgeUnpair: () => call('mobile:bridge-unpair'),
    bridgeRemoveDevice: (deviceId) => call('mobile:bridge-remove-device', deviceId),
    bridgeResetQr: () => call('mobile:bridge-reset-qr')
  },
  restartEngine: () => call('engine:restart'),
  contextWindows: () => call('context:windows'),

  auth: {
    status: () => call('auth:status'),
    refreshProfile: () => call('auth:refresh-profile'),
    testApi: (opts) => call('auth:test-api', opts),
    saveApi: (opts) => call('auth:save-api', opts),
    accountServerInfo: (serverUrl) => call('auth:account-server-info', serverUrl),
    browserLogin: (serverUrl) => call('auth:browser-login', serverUrl),
    accountLogin: (opts) => call('auth:account-login', opts),
    accountSendCode: (opts) => call('auth:account-send-code', opts),
    accountCodeLogin: (opts) => call('auth:account-code-login', opts),
    accountDeviceStart: (opts) => call('auth:account-device-start', opts),
    accountDeviceCancel: () => call('auth:account-device-cancel'),
    logout: () => call('auth:logout'),
    usage: () => call('account:usage'),
    sessions: () => call('account:sessions'),
    revokeSession: (id) => call('account:revoke-session', id),
    usageDaily: () => call('account:usage-daily'),
    redeem: (code) => call('account:redeem', code)
  },
  feedback: {
    collect: (ctx) => call('feedback:collect', ctx),
    send: (payload) => call('feedback:send', payload)
  },
  // Fields dropped while making an IPC payload cloneable; sent with feedback.
  ipcDrops: () => ipcDrops.slice(),

  listModels: (opts) => call('models:list', opts || {}),
  searchThreads: (query) => call('threads:search', query),
  warmThreadSearch: () => call('threads:search-warm'),
  suggestThreadTitle: (input) => call('threads:suggest-title', input),
  worktree: {
    info: (dir) => call('worktree:info', dir),
    create: (dir) => call('worktree:create', dir),
    attach: (p, threadId) => call('worktree:attach', p, threadId),
    list: (dir) => call('worktree:list', dir),
    status: (p) => call('worktree:status', p),
    merge: (p) => call('worktree:merge', p),
    discard: (p) => call('worktree:discard', p)
  },

  rpc: (method, params) => call('codex:rpc', method, params),
  sideChat: {
    ask: (input) => call('side-chat:ask', input),
    interrupt: (id) => call('side-chat:interrupt', id),
    dispose: (id) => call('side-chat:dispose', id)
  },
  respond: (id, result) => call('codex:respond', id, result),
  respondError: (id, message) => call('codex:respond-error', id, message),

  skills: {
    list: (cwds) => call('skills:list', cwds),
    setEnabled: (name, enabled) => call('skills:set-enabled', name, enabled),
    pickSource: (kind) => call('skills:pick-source', kind),
    install: (source, opts) => call('skills:install', source, opts),
    installRemote: (spec, opts) => call('skills:install-remote', spec, opts),
    catalog: (opts) => call('skills:catalog', opts),
    catalogDetails: (repo, opts) => call('skills:catalog-details', repo, opts),
    catalogSearch: (q) => call('skills:catalog-search', q),
    remove: (skillPath) => call('skills:remove', skillPath),
    openFolder: () => call('skills:open-folder'),
    getDirectory: () => call('skills:get-directory'),
    pickDirectory: () => call('skills:pick-directory'),
    setDirectory: (dir) => call('skills:set-directory', dir),
    openExternal: () => call('skills:open-external')
  },

  // Cross-session memory. Only an explicit user action writes here — there is no
  // automatic path, because a wrong memory silently shapes every later session.
  memory: {
    list: (scope) => call('memory:list', scope),
    change: (scope, edit) => call('memory:change', scope, edit),
    add: (text, projectId, threadId, replaces) => call('memory:add', text, projectId, threadId, replaces),
    check: (list) => call('memory:check', list),
    status: (list, projectId) => call('memory:status', list, projectId),
    dismiss: (text) => call('memory:dismiss', text)
  },

  outputs: {
    scan: (cwd, sinceMs, opts) => call('outputs:scan', cwd, sinceMs, opts),
    load: (threadId) => call('outputs:load', threadId),
    save: (threadId, list) => call('outputs:save', threadId, list),
    existing: (paths) => call('outputs:existing', paths),
    preview: (file) => call('outputs:preview', file),
    browserPreview: (file) => call('outputs:browser-preview', file)
  },

  preview: {
    // Crops the app window to a Ctrl+drag rectangle and returns a PNG path the
    // composer can attach. Main clamps the rectangle to the content area.
    capture: (rect, opts) => call('preview:capture', rect, opts),
    openWindow: (file) => call('preview:open-window', file),
    text: (file) => call('preview:text', file),
    saveText: (file, draft) => call('preview:save-text', file, draft),
    apps: (file) => call('preview:apps', file),
    openApp: (file, id) => call('preview:open-app', file, id),
    chooseApp: (file) => call('preview:choose-app', file),
    // PDF pages are drawn by pdf.js in the renderer; it needs the bytes, not a
    // file:// URL (the page cannot fetch local files outside the preview CSP).
    read: (file) => call('outputs:pdf-data', file)
  },

  cobot: {
    list: () => call('cobot:list'),
    remove: (id) => call('cobot:remove', id),
    save: (bot, grantOnCreate = false) => call('cobot:save', bot, grantOnCreate),
    setManagement: (id, granted) => call('cobot:management', id, granted),
    setProxyApproval: (id, categories) => call('cobot:proxy-approval', id, categories),
    cancelAssignment: (id) => call('cobot:cancel-assignment', id),
    archiveGroup: (id) => call('cobot:archive-group', id),
    memoryHistory: (id) => call('cobot:memory-history', id),
    restoreMemory: (id, versionId) => call('cobot:restore-memory', id, versionId),
    runtimeInstructions: (id) => call('cobot:runtime-instructions', id),
    grants: (id) => call('cobot:grants', id),
    revokeGrant: (id, grantId) => call('cobot:revoke-grant', id, grantId),
    quickOpen: () => call('cobot:quick-open'),
    setQuickOpen: (enabled) => call('cobot:set-quick-open', enabled),
    history: (id) => call('cobot:history', id),
    send: (id, text) => call('cobot:send', id, text),
    resolveApproval: (botId, id, allow) => call('cobot:approval', botId, id, allow),
    resolveAssignment: (botId, id, allow) => call('cobot:task-assignment', botId, id, allow),
    models: () => call('cobot:models'),
    wakeSettings: () => call('cobot:wake-settings'),
    saveWakeSettings: (input) => call('cobot:save-wake-settings', input),
    wakeKey: () => call('cobot:wake-key'),
    setAvatarImage: (id, pngBase64) => call('cobot:avatar-image', id, pngBase64),
    privateChat: (botId, chatId) => call('cobot:private-chat', botId, chatId),
    groups: () => call('cobot:groups'),
    group: (id) => call('cobot:group', id),
    defaultManager: () => call('cobot:default-manager'),
    createGroup: (name, members, fields) => call('cobot:create-group', name, members, fields),
    updateGroup: (id, fields) => call('cobot:update-group', id, fields),
    postGroup: (id, text, mentions, clientMessageId, extra) => call('cobot:group-message', id, text, mentions, clientMessageId, extra)
  },
  automations: {
    list: () => call('automations:list'),
    runtime: () => call('automations:runtime'),
    policy: () => call('automations:policy'),
    savePolicy: (policy) => call('automations:save-policy', policy),
    resolveApproval: (taskId, approvalId, decision) => call('automations:resolve-approval', taskId, approvalId, decision),
    confirmReview: (taskId, runId) => call('automations:confirm-review', taskId, runId),
    save: (task) => call('automations:save', task),
    remove: (id) => call('automations:remove', id),
    archive: (id) => call('automations:archive', id),
    setEnabled: (id, enabled) => call('automations:set-enabled', id, enabled),
    run: (id) => call('automations:run', id)
  },

  bg: {
    list: (threadId) => call('bg:list', threadId || ''),
    output: (id) => call('bg:output', id),
    kill: (id) => call('bg:kill', id)
  },

  tools: {
    list: (force) => call('tools:list', force),
    installed: (id) => call('tools:installed', id),
    install: (id) => call('tools:install', id),
    uninstall: (id) => call('tools:uninstall', id),
    launch: (id, cwd, model) => call('tools:launch', id, cwd, model)
  },

  permissions: {
    state: () => call('permissions:state'),
    authorize: (key) => call('permissions:authorize', key),
    openSettings: (key) => call('permissions:open-settings', key),
    confirm: (key) => call('permissions:confirm', key),
    skip: (key) => call('permissions:skip', key),
    dismiss: () => call('permissions:dismiss'),
    restart: () => call('permissions:restart')
  },

  screen: {
    status: () => call('screen:status'),
    install: () => call('screen:install'),
    requestPermissions: (mode) => call('screen:request-permissions', mode),
    relaunch: () => call('screen:relaunch'),
    indicatorInfo: () => call('screen:indicator-info'),
    set: (patch) => call('screen:set', patch),
    setMode: (mode, threadId) => call('screen:set-mode', mode, threadId),
    setPaused: (paused) => call('screen:set-paused', paused),
    session: () => call('screen:session'),
    stop: () => call('screen:stop'),
    resume: () => call('screen:resume'),
    ensureDaemon: () => call('screen:ensure-daemon'),
    quickCommand: (payload) => call('screen:quick-command', payload),
    voiceHud: (payload) => call('screen:voice-hud', payload),
    replyHud: (payload) => call('screen:reply-hud', payload),
    takeoverHud: (payload) => call('screen:takeover-hud', payload),
    takeoverWindow: (action) => call('screen:takeover-window', action),
    takeoverShortcut: () => call('screen:takeover-shortcut'),
    daemonStatus: () => call('screen:daemon-status'),
    apps: {
      list: () => call('screen:apps:list'),
      set: (name, decision) => call('screen:apps:set', name, decision)
    }
  },
  inspectBrowser: (guestId) => call('browser:inspect', guestId),
  // Standalone full-size browser window (same action as the file preview's 独立窗口).
  browserWindow: {
    open: (payload) => call('browser:open-window', payload)
  },
  // The agent's in-app browser: the panel registers its <webview> guest and
  // reports page changes, so the main process can drive that same tab.
  browserAgent: {
    ready: (payload) => call('browser:agent-ready', payload),
    state: (payload) => call('browser:agent-state', payload),
    closed: (payload) => call('browser:agent-closed', payload),
    tabs: (payload) => call('browser:agent-tabs', payload),
    viewport: (payload) => call('browser:agent-viewport', payload),
    setActiveThread: (id) => call('browser:active-thread', id),
    onOpen: subscribe('browser:agent-open'),
    onActivate: subscribe('browser:agent-activate'),
    onBusy: subscribe('browser:agent-busy'),
    onRefocus: subscribe('browser:agent-refocus'),
    onClose: subscribe('browser:agent-close')
  },

  mcp: {
    save: (list) => call('mcp:save', list),
    status: () => call('mcp:status'),
    test: (name) => call('mcp:test', name),
    prepare: () => call('mcp:prepare'),
    paths: () => call('mcp:paths'),
    openPath: (target) => call('mcp:open', target),
    reload: () => call('mcp:reload'),
    importConfig: (text) => call('mcp:import', text),
    oauthLogin: (payload) => call('mcp:oauth-login', payload),
    oauth: (payload) => call('mcp:oauth', payload),
    oauthRefresh: (payload) => call('mcp:oauth-refresh', payload),
    wecomStatus: () => call('wecom:status'),
    wecomConnect: () => call('wecom:connect'),
    wecomCancel: () => call('wecom:cancel'),
    wecomDisconnect: () => call('wecom:disconnect')
  },

  capabilities: {
    list: () => call('capabilities:list'),
    reload: (id) => call('capabilities:reload', id),
    trustHooks: () => call('capabilities:trust-hooks'),
    allowCommand: (prefix) => call('capabilities:allow-command', prefix),
    disallowCommand: (prefix) => call('capabilities:disallow-command', prefix)
  },

  notifications: {
    list: () => call('notifications:list'),
    refresh: () => call('notifications:refresh'),
    push: (entry) => call('notifications:push', entry),
    markRead: (ids) => call('notifications:mark-read', ids),
    markThreadRead: (threadId) => call('notifications:mark-thread-read', threadId),
    markAllRead: () => call('notifications:mark-all-read'),
    clear: () => call('notifications:clear'),
    permission: () => call('notifications:permission'),
    test: () => call('notifications:test'),
    openSystemSettings: () => call('notifications:open-settings')
  },
  agentMessages: { list: (threadId) => call('agent-message:list', threadId) },

  // Pin / nesting / order of the sidebar; separate from projects so a lost
  // layout file can never take folders or conversations with it.
  sidebarLayout: {
    get: () => call('sidebar-layout:get'),
    save: (patch) => call('sidebar-layout:save', patch)
  },

  projects: {
    list: () => call('projects:list'),
    add: (dir) => call('projects:add', dir),
    setFolders: (id, folders) => call('projects:set-folders', id, folders),
    files: (options) => call('projects:files', options),
    create: (name) => call('projects:create', name),
    remove: (id) => call('projects:remove', id),
    rename: (id, name) => call('projects:rename', id, name)
  },

  // Desktop pets and colour themes (Petdex packages, DSH plugins). Read-only
  // lists; installing goes through the `dsh plugin` command and a confirmation
  // dialog in the main process.
  plugins: {
    pets: () => call('plugins:pets'),
    petImage: (key) => call('plugins:pet-image', key),
    themes: () => call('plugins:themes'),
    installed: () => call('plugins:installed'),
    stage: () => call('plugins:stage'),
    hostStatus: () => call('plugins:host-status'),
    // Switching on always shows a confirmation in the main process.
    hostEnable: (dir, on) => call('plugins:host-enable', dir, on),
    hostContent: (dir, on) => call('plugins:host-content', dir, on),
    hostLimit: (dir, tokens) => call('plugins:host-limit', dir, tokens),
    hostNetwork: (dir, on) => call('plugins:host-network', dir, on),
    hostRpc: (dir, endpoint, method, payload) => call('plugins:host-rpc', dir, endpoint, method, payload),
    hostHttp: (dir, method, path, body) => call('plugins:host-http', dir, method, path, body),
    commands: (threadId) => call('plugins:commands', threadId),
    runCommand: (threadId, line, context) => call('plugins:run-command', threadId, line, context),
    catalog: (opts) => call('plugins:catalog', opts),
    install: (spec) => call('plugins:install', spec),
    remove: (name) => call('plugins:remove', name),
    openFolder: (kind) => call('plugins:open-folder', kind)
  },

  pickImages: () => call('dialog:pick-images'),
  openFullDiskSettings: () => call('security:full-disk-settings'),
  requestMicrophone: () => call('voice:microphone'),
  showMicrophoneHelp: () => call('voice:microphone-help'),
  windowsVoice: {
    available: (language) => call('voice:windows-available', language),
    transcribe: (language, samples) => call('voice:windows-transcribe', language, samples),
    cancel: () => call('voice:windows-cancel')
  },
  voice: {
    status: () => call('voice:status'),
    region: () => call('voice:region'),
    modelStatus: () => call('voice:model-status'),
    downloadModel: () => call('voice:model-download'),
    cancelDownload: () => call('voice:model-cancel'),
    onModelProgress: subscribe('voice:model-progress'),
    startStream: (opts) => call('voice:stream-start', opts),
    stopStream: () => call('voice:stream-stop'),
    cancelStream: () => call('voice:stream-cancel'),
    pushStream: (samples, rate) => ipcRenderer.send('voice:stream-push', samples, rate),
    onStreamEvent: subscribe('voice:stream-event')
  },
  pickFolder: () => call('dialog:pick-folder'),
  pickDatabase: () => call('dialog:pick-database'),
  pickFolders: () => call('dialog:pick-folders'),
  saveImage: (dataUrl) => call('image:save', dataUrl),
  savePastedFile: (name, bytes) => call('clipboard:save-file', name, bytes),
  /** Absolute path of a File from a drop event ('' for non-file items). */
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (_) {
      return '';
    }
  },
  statPaths: (paths) => call('fs:stat-paths', paths),
  openExternal: (url) => call('shell:open-external', url),
  showInFolder: (p) => call('shell:show-in-folder', p),
  openPath: (p) => call('shell:open-path', p),
  copy: (text) => call('clipboard:write', text),

  on: {
    notification: subscribe('codex:notification'),
    sideChatEvent: subscribe('side-chat:event'),
    serverRequest: subscribe('codex:server-request'),
    engineState: subscribe('engine:state'),
    windowHidden: subscribe('window:hidden'),
    updateState: subscribe('updates:state'),
    permissionGuide: subscribe('permissions:guide'),
    authChanged: subscribe('auth:changed'),
    deviceLoginFailed: subscribe('auth:device-login-failed'),
    menu: subscribe('menu:command'),
    automationsChanged: subscribe('automations:changed'),
    toolsChanged: subscribe('tools:changed'),
    bgChanged: subscribe('bg:changed'),
    claudeProgress: subscribe('claude:progress'),
    claudeNotice: subscribe('claude:notice'),
    geminiNotice: subscribe('gemini:notice'),
    toolsProgress: subscribe('tools:progress'),
    mcpRuntimeProgress: subscribe('mcp:runtime-progress'),
    mcpOauthCompleted: subscribe('mcp:oauth-completed'),
    mcpStartupStatus: subscribe('mcp:startup-status'),
    wecomQr: subscribe('wecom:qr'),
    screenInstallProgress: subscribe('screen:install-progress'),
    wecomProgress: subscribe('wecom:progress'),
    screenIndicator: subscribe('screen:indicator'),
    screenForceStop: subscribe('screen:force-stop'),
    takeoverToggle: subscribe('screen:takeover-toggle'),
    takeoverAction: subscribe('screen:takeover-action'),
    screenFrame: subscribe('screen:frame'),
    screenSource: subscribe('screen:source'),
    linkOpen: subscribe('link:open'),
    browserOpenTab: subscribe('browser:open-tab'),
    browserAgentOpen: subscribe('browser:agent-open'),
    browserAgentActivate: subscribe('browser:agent-activate'),
    browserAgentBusy: subscribe('browser:agent-busy'),
    browserAgentRefocus: subscribe('browser:agent-refocus'),
    browserAgentClose: subscribe('browser:agent-close'),
    browserAgentActivity: subscribe('browser:agent-activity'),
    browserAgentUserInput: subscribe('browser:agent-user-input'),
    browserAgentCapture: subscribe('browser:agent-capture'),
    previewQuote: subscribe('preview:quote'),
    openThread: subscribe('automation:open-thread'),
    notificationNew: subscribe('notification:new'),
    notificationChanged: subscribe('notification:changed'),
    agentMessageReceived: subscribe('agent-message:received'),
    retryUpdate: subscribe('retry:update'),
    retryRecovered: subscribe('retry:recovered'),
    retryExhausted: subscribe('retry:exhausted'),
    contextWindows: subscribe('context:windows'),
    contextRecovery: subscribe('context:recovery'),
    languageChanged: subscribe('language:changed'),
    pluginsChanged: subscribe('plugins:changed'),
    pluginHostChanged: subscribe('plugins:host-changed'),
    projectsChanged: subscribe('projects:changed'),
    projectFileReceived: subscribe('projects:file-received')
  }
});

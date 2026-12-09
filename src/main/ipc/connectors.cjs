'use strict';

const fs = require('fs');
const path = require('path');
const { loadSettings, updateSettings, publicSettings } = require('../settings.cjs');
const { CODEX_HOME } = require('../paths.cjs');
const nodeRuntime = require('../node-runtime.cjs');
const screenControl = require('../screen-control.cjs');
const oauth = require('../oauth.cjs');
const wecom = require('../wecom.cjs');
const { resolveIndicator, glowSupported } = require('../screen-indicator.cjs');
const { statusRow, diagnose } = require('../mcp/servers.cjs');
const { parseMcpImport } = require('../mcp/import.cjs');
const { t } = require('../i18n.cjs');

const HINTS = {
  missing_command: '找不到命令 {0}，这台电脑上没有这个程序',
  missing_file: '找不到脚本文件 {0}，可能已被删除或移动',
  placeholder: '还有占位符 {0} 没有替换成真实内容，请点「编辑」填写',
  empty_env: '环境变量 {0} 还是空的，请点「编辑」填写凭证',
  unauthorized: '凭证无效或已过期，请到对应平台重新复制地址或令牌',
  login_required: '这个连接器需要先在浏览器里登录，点「用浏览器登录」完成授权',
  exited: '连接器进程启动后立刻退出了，通常是凭证或参数不对'
};

/** The engine's row plus, when it failed, a reason the user can act on. */
function explainedRow(raw, servers) {
  const row = statusRow(raw);
  row.failureReason = raw.failureReason || null;
  // Explicit auth state is more reliable than guessing from an error string: the
  // engine knows whether this server supports OAuth and whether a token is stored.
  if (row.auth === 'notLoggedIn' || raw.runtimeStatus === 'authenticationRequired' || raw.failureReason === 'reauthenticationRequired') {
    row.needsLogin = true;
    row.hint = t(HINTS.login_required);
    return row;
  }
  const failed = row.error || raw.runtimeStatus === 'failed';
  const server = (servers || []).find((s) => s.name === row.name);
  const found = failed ? diagnose(server, row.error || 'failed') : null;
  if (found) {
    row.hint = t(HINTS[found.reason], [found.value || '']);
    // A 401 on a remote endpoint may well be an OAuth server; offering the
    // browser login costs nothing and it fails with a clear message otherwise.
    if (found.reason === 'unauthorized' && server && server.transport !== 'stdio') row.needsLogin = true;
  }
  return row;
}

/*
 * IPC for everything that ends up as an MCP server: Settings › Connectors and
 * screen control (Cua Driver). Both are rendered into config.toml (and handed to
 * the Claude engines), so every change follows the same path: save → rewrite the
 * config → ask codex to reload its servers.
 */

// `full` also returns authStatus, serverInfo, capabilities, resources and
// resource templates. The connectors panel shows all of them; `toolsAndAuthOnly`
// made "needs login" indistinguishable from "connected with zero tools".
const STATUS_PARAMS = { detail: 'full', limit: 100 };

/**
 * Read [mcp_servers.*] tables from a TOML file without pulling in a parser.
 * Only the fields the connectors page shows are kept; values stay strings.
 * @returns {{ name: string, transport: string, command?: string, url?: string, enabled: boolean }[]}
 */
function readMcpTables(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf-8'); } catch (_) { return []; }
  const out = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const head = line.match(/^\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_.-]+))\]$/);
    if (head) {
      cur = { name: head[1] || head[2], transport: 'stdio', enabled: true };
      out.push(cur);
      continue;
    }
    if (line.startsWith('[')) { cur = null; continue; }
    if (!cur) continue;
    const kv = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const quoted = kv[2].trim().match(/^"(.*)"$/);
    const value = quoted ? quoted[1] : kv[2].trim();
    if (kv[1] === 'command') cur.command = value;
    else if (kv[1] === 'url') { cur.url = value; cur.transport = 'http'; }
    else if (kv[1] === 'enabled') cur.enabled = value !== 'false';
  }
  return out;
}

/**
 * @param {object} deps
 * @param {(channel: string, fn: Function) => void} deps.handle  wrapped ipcMain.handle
 * @param {import('../engine.cjs').Engine} deps.engine
 * @param {(channel: string, payload: any) => void} deps.send  push to the renderer
 * @param {() => import('../native-tools.cjs').NativeTools} deps.nativeTools  downloads from the CoCode server
 */
function registerConnectorIpc({ handle, engine, send, nativeTools }) {
  // OAuth completion and startup changes are app-server notifications. Forward
  // the two the connectors page can act on; listening once here keeps every
  // settings visit from re-subscribing to the engine's event stream.
  if (typeof engine.on === 'function') {
    engine.on('notification', (method, params) => {
      if (method === 'mcpServer/oauthLogin/completed') send('mcp:oauth-completed', params || {});
      else if (method === 'mcpServer/startupStatus/updated') send('mcp:startup-status', params || {});
    });
  }

  /** Rewrite config.toml and, when codex is up, reload its MCP servers. */
  async function reloadMcp() {
    engine.writeConfig();
    if (engine.state.status === 'ready') await engine.request('config/mcpServer/reload', {}, 30000).catch(() => {});
  }

  /**
   * Make sure the enabled connectors have a Node.js to run on. Never throws:
   * { needed, wasReady, error } so callers decide how to report a failed download.
   */
  async function ensureConnectorRuntime() {
    const servers = loadSettings().mcpServers;
    // The built-in SQLite connector needs the private Node 22 runtime itself.
    if (nodeRuntime.anyNeedsPrivate(servers) && !nodeRuntime.isInstalled()) {
      try {
        await nodeRuntime.ensurePrivate({ onProgress: (p) => send('mcp:runtime-progress', p) });
        return { needed: true, wasReady: false, error: null };
      } catch (err) {
        console.error('[connectors] node runtime:', err.message);
        return { needed: true, wasReady: false, error: err.message };
      }
    }
    const needed = nodeRuntime.anyNeedsNode(servers);
    if (!needed) return { needed: false, wasReady: true, error: null };
    await engine.resolveLoginPath();
    const wasReady = nodeRuntime.ready();
    if (wasReady) return { needed, wasReady, error: null };
    try {
      await nodeRuntime.ensure({ onProgress: (p) => send('mcp:runtime-progress', p) });
      return { needed, wasReady, error: null };
    } catch (err) {
      console.error('[connectors] node runtime:', err.message);
      return { needed, wasReady, error: err.message };
    }
  }

  // Connectors (MCP servers) live in settings and are rendered into config.toml.
  handle('mcp:save', async (list) => {
    updateSettings({ mcpServers: Array.isArray(list) ? list : [] });
    // The connector is saved either way; a missing runtime must not lose the user's input.
    const prep = await ensureConnectorRuntime();
    await reloadMcp();
    if (prep.error) throw new Error(t('已保存，但没能准备好运行环境（{0}）。请检查网络后点「刷新状态」重试', [prep.error]));
    return publicSettings();
  });

  // Connectors started with npx need Node.js. Users do not have it, so CoCode
  // fetches a private copy the first time one is enabled (see node-runtime.cjs).
  handle('mcp:prepare', async () => {
    const prep = await ensureConnectorRuntime();
    if (prep.needed && !prep.wasReady && !prep.error) await reloadMcp();
    return { needed: prep.needed, ready: !prep.needed || nodeRuntime.ready(), error: prep.error };
  });

  // "测试连接": reload, then wait for the engine to report the server.
  // Users care about one thing — will it work — and the engine already knows.
  handle('mcp:test', async (name) => {
    const target = String(name || '');
    if (engine.state.status !== 'ready') throw new Error(t('引擎还在启动，请稍后再试'));
    await reloadMcp();
    const deadline = Date.now() + 25000;
    let last = null;
    while (Date.now() < deadline) {
      const res = await engine.request('mcpServerStatus/list', STATUS_PARAMS, 20000).catch(() => null);
      const row = res && (res.data || []).find((x) => x.name === target);
      if (row) {
        last = explainedRow(row, loadSettings().mcpServers);
        if (last.tools.length || last.error || last.needsLogin || row.runtimeStatus === 'failed' || row.runtimeStatus === 'authenticationRequired') break;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    return last;
  });

  // Paste a config from Claude Desktop / Claude Code / Cursor / VS Code. The
  // parser lives in main so the renderer never has to trust a half-parsed shape.
  handle('mcp:import', (text) => parseMcpImport(text));

  // Remote MCP OAuth (MCP spec 2025-03-26): the app-server owns discovery,
  // dynamic client registration, PKCE and the loopback callback. CoCode opens
  // the authorization URL and waits for `mcpServer/oauthLogin/completed`.
  handle('mcp:oauth-login', async (payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const name = String(p.name || '').trim();
    if (!name) throw new Error(t('缺少连接器名称'));
    if (engine.state.status !== 'ready') throw new Error(t('引擎还在启动，请稍后再试'));
    const scopes = Array.isArray(p.scopes) ? p.scopes.map((s) => String(s).trim()).filter(Boolean).slice(0, 40) : [];
    const res = await engine.request('mcpServer/oauth/login', {
      name,
      ...(scopes.length ? { scopes } : {}),
      timeoutSecs: 300
    }, 60000);
    const authorizationUrl = res && res.authorizationUrl;
    if (!authorizationUrl) throw new Error(t('没有拿到授权地址，这个连接器可能不支持浏览器登录'));
    // The URL comes from the MCP server's discovery documents, not from us:
    // never hand a file:// or custom-scheme URL to the system opener.
    if (!/^https?:\/\//i.test(String(authorizationUrl))) throw new Error(t('授权地址不是 http(s) 地址，已拒绝打开'));
    try {
      await require('electron').shell.openExternal(authorizationUrl);
    } catch (err) {
      // The URL is still returned so the page can offer "copy link" when the
      // system browser refuses to open (locked-down Linux, missing handler).
      console.error('[connectors] openExternal:', err.message);
      return { authorizationUrl, loginId: res.loginId || null, opened: false };
    }
    return { authorizationUrl, loginId: res.loginId || null, opened: true };
  });

  // 飞书 user-identity OAuth: the redirect dance happens in the main process (it
  // owns the loopback listener); the renderer stores the token it gets back.
  handle('mcp:oauth', async (payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return oauth.authorize({
      provider: String(p.provider || 'feishu'),
      clientId: String(p.clientId || ''),
      clientSecret: String(p.clientSecret || ''),
      scope: p.scope ? String(p.scope) : undefined,
      port: Number.isFinite(Number(p.port)) ? Number(p.port) : undefined
    });
  });
  handle('mcp:oauth-refresh', async (payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return oauth.refresh({
      provider: String(p.provider || 'feishu'),
      clientId: String(p.clientId || ''),
      clientSecret: String(p.clientSecret || ''),
      refreshToken: String(p.refreshToken || '')
    });
  });

  handle('mcp:status', async () => {
    if (engine.state.status !== 'ready') return [];
    const res = await engine.request('mcpServerStatus/list', STATUS_PARAMS, 60000);
    const servers = loadSettings().mcpServers;
    return (res.data || []).map((row) => explainedRow(row, servers));
  });

  // What config.toml actually contains, including servers this page does not
  // own (built-ins and config.user.toml entries). Read-only in the UI: the file
  // is regenerated on every launch, and config.user.toml is appended verbatim.
  handle('mcp:inspect', () => {
    const configPath = path.join(CODEX_HOME, 'config.toml');
    const userConfigPath = path.join(CODEX_HOME, 'config.user.toml');
    const mine = new Set((loadSettings().mcpServers || []).map((s) => s.name));
    const overlay = readMcpTables(userConfigPath).filter((s) => !mine.has(s.name));
    const overlayNames = new Set(overlay.map((s) => s.name));
    const builtin = readMcpTables(configPath)
      .filter((s) => !mine.has(s.name))
      .map((s) => ({ ...s, source: overlayNames.has(s.name) ? 'user' : 'builtin' }));
    const seen = new Set(builtin.map((s) => s.name));
    return {
      configPath,
      userConfigPath,
      servers: [...builtin, ...overlay.filter((s) => !seen.has(s.name)).map((s) => ({ ...s, source: 'user' }))]
    };
  });

  // Re-run config generation and codex's own MCP reload, without restarting the
  // app-server: `config/mcpServer/reload` re-reads the file those servers came from.
  handle('mcp:reload', async () => {
    await reloadMcp();
    const names = (loadSettings().mcpServers || []).filter((s) => s.enabled !== false).map((s) => s.name);
    return { ok: true, servers: names, configPath: path.join(CODEX_HOME, 'config.toml') };
  });

  // 企业微信 one-click: download the official CLI, show its QR code, and once the
  // phone has scanned it, switch the built-in connector on (see wecom.cjs).
  handle('wecom:status', () => wecom.status());
  handle('wecom:connect', async () => {
    await wecom.login({
      onQr: (dataUrl, pageUrl) => send('wecom:qr', { dataUrl, pageUrl }),
      onProgress: (p) => send('wecom:progress', p)
    });
    const list = loadSettings().mcpServers || [];
    const prev = list.find((s) => s.name === wecom.SERVER_NAME);
    const entry = { ...wecom.connectorEntry(t('企业微信')), ...(prev ? {
      enabledTools: prev.enabledTools, allToolsOff: prev.allToolsOff, approvalMode: prev.approvalMode
    } : {}) };
    updateSettings({ mcpServers: prev ? list.map((s) => (s.name === entry.name ? entry : s)) : [...list, entry] });
    await reloadMcp();
    return publicSettings();
  });
  handle('wecom:cancel', () => wecom.cancelLogin());
  handle('wecom:disconnect', async () => {
    wecom.logout();
    updateSettings({ mcpServers: (loadSettings().mcpServers || []).filter((s) => s.builtin !== 'wecom') });
    await reloadMcp();
    return publicSettings();
  });

  // Screen control (Cua Driver). Changing it rewrites config.toml and reloads MCP servers.
  const screenTools = () => typeof nativeTools === 'function' ? nativeTools() : nativeTools;
  handle('screen:status', () => screenControl.status(screenTools()));
  let screenInstall = null;
  handle('screen:install', () => {
    const tools = screenTools();
    if (!tools) throw new Error(t('应用还在启动，请稍后再试'));
    if (!screenInstall) {
      screenInstall = screenControl.install(tools, (p) => send('screen:install-progress', p))
        .finally(() => { screenInstall = null; });
    }
    return screenInstall;
  });
  handle('screen:request-permissions', () => screenControl.requestPermissions());
  handle('screen:relaunch', () => {
    const { app } = require('electron');
    app.relaunch();
    app.exit(0);
  });
  // What the "操作提示" setting turns into on this desktop (the settings page explains it).
  handle('screen:indicator-info', () => ({ glowSupported: glowSupported(), resolved: resolveIndicator(loadSettings()) }));
  handle('screen:set', async (patch) => {
    const cur = loadSettings().screenControl;
    const next = { ...cur, ...(patch || {}) };
    if (next.enabled && !screenControl.driverPath()) throw new Error(t('请先安装屏幕操控组件'));
    if (next.enabled && loadSettings().permissionMode !== 'fullAccess') throw new Error(t('屏幕操控需要先把设置里的默认对话权限设为完全访问'));
    updateSettings({ screenControl: next });
    await reloadMcp();
    return publicSettings();
  });

  return { reloadMcp, ensureConnectorRuntime };
}

module.exports = { registerConnectorIpc, explainedRow };

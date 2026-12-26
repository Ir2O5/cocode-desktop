'use strict';

const nodeRuntime = require('../node-runtime.cjs');

/*
 * One place that turns a connector (Settings › Connectors, plus the built-in
 * screen-control server) into what each engine expects:
 *
 *   codex          [mcp_servers."<name>"] TOML table
 *   opencode/ACP   { name, command, args, env: [{name, value}] } | { type: 'http', name, url, headers }
 *   Agent SDK      { command, args, env } | { type: 'http', url, headers }
 *
 * Before this module the conversion was written three times and only the codex
 * copy knew about user connectors, so Claude-engine conversations never saw them.
 */

/** TOML basic strings accept the same escapes JSON produces. */
const tomlString = (value) => JSON.stringify(String(value));
const inlineTable = (obj) => `{ ${Object.entries(obj).map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`).join(', ')} }`;

/** How a provider expects a user access token on the command line (lark-mcp takes `-u`). */
const OAUTH_ARG = { feishu: '-u' };

/** Every server that should be running: enabled user connectors first, then built-ins. */
function activeServers(settings, extra = []) {
  const user = Array.isArray(settings && settings.mcpServers) ? settings.mcpServers : [];
  return [...user, ...extra].filter((s) => s && s.name && s.enabled !== false && s.allToolsOff !== true);
}

/** HTTP headers for a remote connector: the access token, then any extra headers (which win). */
function httpHeaders(server) {
  const out = server.bearerToken ? { Authorization: `Bearer ${server.bearerToken}` } : {};
  for (const [k, v] of Object.entries(server.headers || {})) if (k && v !== '') out[k] = String(v);
  return out;
}

/**
 * How to launch a stdio connector. `npx` connectors run on the app's private Node
 * when the machine has none (node-runtime.cjs). A user-identity OAuth token is
 * appended here so it never has to live in the settings file as an argument.
 */
/**
 * Built-in stdio servers run on private Node outside the app's asar archive.
 */
function builtinScript(file) {
  const fs = require('fs');
  const path = require('path');
  const { CONFIG_DIR } = require('../paths.cjs');
  const dest = path.join(process.env.CODEX_AGENT_HOME || CONFIG_DIR, 'tools', 'cocode-mcp', file);
  try {
    const src = fs.readFileSync(path.join(__dirname, file));
    let same = false;
    try {
      same = fs.readFileSync(dest).equals(src);
    } catch (_) {}
    if (!same) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(`${dest}.tmp`, src);
      fs.renameSync(`${dest}.tmp`, dest);
    }
  } catch (err) {
    console.error('[builtin-mcp] copy failed:', err.message);
  }
  return dest;
}

/**
 * On Windows, a console MCP command launched by a windowless host produces a
 * Windows Terminal window. Route every non-CoCode stdio launch through the
 * bundled GUI executable (CoCode.exe), which runs stdio-host.cjs as Node and
 * starts the real command with windowsHide. Codex itself launches npx through
 * `cmd.exe /c npx.cmd`, which is why Context7 and similar connectors opened a
 * terminal when a conversation initialized (measured 2026-12-27).
 */
function windowsStdioHost(spec, { platform = process.platform, execPath = process.execPath } = {}) {
  if (platform !== 'win32') return spec;
  const normalize = (p) => {
    try { return require('path').win32.normalize(String(p)).toLowerCase(); } catch (_) { return String(p).toLowerCase(); }
  };
  // This app already launches its own relay/browser/WeCom servers through the
  // GUI executable; wrapping them again would only add another process.
  if (normalize(spec.command) === normalize(execPath)) return spec;
  return {
    ...spec,
    command: execPath,
    args: [require('path').join(__dirname, 'stdio-host.cjs'), spec.command, ...(spec.args || [])],
    env: { ...(spec.env || {}), ELECTRON_RUN_AS_NODE: '1' }
  };
}

function launchSpec(server, { zh = false, platform = process.platform, execPath = process.execPath } = {}) {
  // Built-in connectors store no command: it points into the app bundle, which
  // moves with every update, so it is worked out at launch time.
  let spec;
  if (server.builtin === 'wecom') {
    spec = { ...require('../wecom.cjs').launch(), startupTimeoutSec: 30 };
  } else if (server.builtin === 'sqlite') {
    // node:sqlite needs Node 22.13+: the private runtime, not Electron's Node 20
    // and not whatever Node the user happens to have.
    spec = { command: nodeRuntime.privateNode() || 'node', args: [builtinScript('sqlite-mcp.cjs'), ...(server.args || []).slice(0, 1)], env: {}, startupTimeoutSec: 30 };
  } else if (server.builtin === 'youtube') {
    spec = { command: nodeRuntime.privateNode() || 'node', args: [builtinScript('youtube-mcp.cjs')],
      env: { COCODE_YOUTUBE_API_KEY: server.bearerToken || '' }, startupTimeoutSec: 30 };
  } else {
    const adapted = nodeRuntime.adapt({ ...server, env: server.env || {} }, { zh });
    const args = [...adapted.args];
    const oauthArg = OAUTH_ARG[server.oauth && server.oauth.provider];
    if (oauthArg && server.oauth.accessToken) args.push(oauthArg, server.oauth.accessToken);
    spec = { command: adapted.command, args, env: adapted.env, startupTimeoutSec: adapted.startupTimeoutSec };
  }
  return windowsStdioHost(spec, { platform, execPath });
}

/** One [mcp_servers.<name>] table for codex's config.toml. */
function toCodexToml(server, { zh = false } = {}) {
  const lines = [`[mcp_servers.${tomlString(server.name)}]`];
  let startupTimeoutSec = 30;
  if (server.transport !== 'stdio') {
    lines.push(`url = ${tomlString(server.url)}`);
    const headers = httpHeaders(server);
    if (Object.keys(headers).length) lines.push(`http_headers = ${inlineTable(headers)}`);
  } else {
    const spec = launchSpec(server, { zh });
    startupTimeoutSec = spec.startupTimeoutSec;
    lines.push(`command = ${tomlString(spec.command)}`);
    lines.push(`args = [${spec.args.map(tomlString).join(', ')}]`);
    if (Object.keys(spec.env).length) lines.push(`env = ${inlineTable(spec.env)}`);
  }
  // A user override must win over the launch adapter's own floor (npx needs 120s
  // on a cold cache, but a local script may want more room).
  if (server.startupTimeoutSec) startupTimeoutSec = Math.min(600, Math.max(1, Math.round(Number(server.startupTimeoutSec))));
  lines.push(`enabled = ${server.enabled === false ? 'false' : 'true'}`, `startup_timeout_sec = ${startupTimeoutSec}`);
  if (server.toolTimeoutSec) lines.push(`tool_timeout_sec = ${Math.min(3600, Math.max(1, Math.round(Number(server.toolTimeoutSec))))}`);
  if (server.supportsParallelToolCalls) lines.push('supports_parallel_tool_calls = true');
  if (server.approvalMode) lines.push(`default_tools_approval_mode = ${tomlString(server.approvalMode)}`);
  // Keep the old empty setting as "all"; an explicit opt-out takes precedence.
  if (server.allToolsOff === true) {
    lines.push('enabled_tools = []');
  } else if (Array.isArray(server.enabledTools) && server.enabledTools.length) {
    lines.push(`enabled_tools = [${server.enabledTools.map(tomlString).join(', ')}]`);
  }
  lines.push('');
  return lines.join('\n');
}

const pairs = (obj) => Object.entries(obj || {}).map(([name, value]) => ({ name, value: String(value) }));

/** opencode over ACP (`session/new` · mcpServers). SSE is a separate transport there. */
function toAcp(server, { zh = false } = {}) {
  if (server.transport === 'http' || server.transport === 'sse') {
    return { type: server.transport, name: server.name, url: server.url, headers: pairs(httpHeaders(server)) };
  }
  const spec = launchSpec(server, { zh });
  return { name: server.name, command: spec.command, args: spec.args, env: pairs(spec.env) };
}

/** Claude Agent SDK (`options.mcpServers[name]`). */
function toSdk(server, { zh = false } = {}) {
  if (server.transport === 'http' || server.transport === 'sse') {
    return { type: server.transport, url: server.url, headers: httpHeaders(server) };
  }
  const spec = launchSpec(server, { zh });
  return { command: spec.command, args: spec.args, env: spec.env };
}

/** ACP list for every active server. */
function acpList(settings, extra = []) {
  const zh = settings && settings.language !== 'en';
  return activeServers(settings, extra).map((s) => toAcp(s, { zh }));
}

/** SDK object map for every active server. */
function sdkMap(settings, extra = []) {
  const zh = settings && settings.language !== 'en';
  const out = {};
  for (const s of activeServers(settings, extra)) out[s.name] = toSdk(s, { zh });
  return out;
}

/**
 * The engine's `mcpServerStatus/list` row in the shape the renderer shows.
 * Shared by the connectors page, "测试连接" and the capabilities overview.
 */
function statusRow(s) {
  const info = s.serverInfo || null;
  return {
    name: s.name,
    status: s.runtimeStatus || null,
    auth: s.authStatus || null,
    server: info ? {
      name: info.name || null,
      title: info.title || null,
      version: info.version || null,
      description: info.description || null
    } : null,
    capabilities: s.serverCapabilities || null,
    tools: Object.values(s.tools || {}).filter(Boolean)
      .map((x) => ({ name: x.name, title: x.title || null, description: x.description || '' }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    // A resource list can be long; the panel only needs enough to show what the
    // server exposes and to let the user copy a URI.
    resources: (Array.isArray(s.resources) ? s.resources : []).slice(0, 50).map((r) => ({
      uri: r.uri || '',
      name: r.name || r.title || '',
      mimeType: r.mimeType || '',
      description: r.description || ''
    })),
    resourceTemplates: (Array.isArray(s.resourceTemplates) ? s.resourceTemplates : []).slice(0, 20).map((r) => ({
      uriTemplate: r.uriTemplate || '',
      name: r.name || r.title || '',
      mimeType: r.mimeType || ''
    })),
    error: s.toolsError || null
  };
}

const PLACEHOLDER = /<[^<>]{1,40}>/;
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/])/;

/**
 * Why a connector most likely failed, from its own settings. The engine only
 * says "handshaking … connection closed: initialize response" whenever the
 * process exits before answering, which tells a user nothing. The causes we see
 * in practice are all visible in the settings: a script or command that is not
 * there, a placeholder never replaced, a credential left empty.
 *
 * @returns {{ reason: string, value?: string } | null}
 */
function diagnose(server, error, { exists = require('fs').existsSync } = {}) {
  if (!server || !error) return null;
  const text = String(error);
  if (server.transport !== 'stdio') {
    if (PLACEHOLDER.test(server.url || '')) return { reason: 'placeholder', value: (server.url.match(PLACEHOLDER) || [''])[0] };
    if (/\b401\b|\b403\b|unauthori[sz]ed|invalid_token|oauth required|forbidden/i.test(text)) return { reason: 'unauthorized' };
    return null;
  }
  if (server.builtin === 'wecom') {
    return /unauthori|未授权|auth init|853004/i.test(text) ? { reason: 'unauthorized' } : null;
  }
  if (server.builtin === 'sqlite') {
    const db = String((server.args || [])[0] || '');
    if (!db || PLACEHOLDER.test(db)) return { reason: 'placeholder', value: db || '<数据库文件路径>' };
    const full = db.startsWith('~') ? require('path').join(require('os').homedir(), db.slice(1)) : db;
    if (!exists(full)) return { reason: 'missing_file', value: db };
    return null;
  }
  const command = String(server.command || '');
  if (ABSOLUTE.test(command) && !exists(command)) return { reason: 'missing_command', value: command };
  for (const arg of server.args || []) {
    if (PLACEHOLDER.test(arg)) return { reason: 'placeholder', value: arg.match(PLACEHOLDER)[0] };
    if (ABSOLUTE.test(arg) && /\.(c|m)?js$|\.py$|\.ts$/i.test(arg) && !exists(arg)) return { reason: 'missing_file', value: arg };
  }
  for (const [k, v] of Object.entries(server.env || {})) {
    if (PLACEHOLDER.test(String(v))) return { reason: 'placeholder', value: k };
    if (String(v).trim() === '') return { reason: 'empty_env', value: k };
  }
  if (/connection closed|initialize response|handshak|exited|ENOENT/i.test(text)) return { reason: 'exited' };
  return null;
}

module.exports = { tomlString, inlineTable, activeServers, launchSpec, httpHeaders, toCodexToml, toAcp, toSdk, acpList, sdkMap, statusRow, diagnose };

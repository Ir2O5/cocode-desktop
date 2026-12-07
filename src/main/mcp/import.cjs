'use strict';

/*
 * Import MCP server definitions pasted from another client.
 *
 * Claude Desktop, Claude Code (`.mcp.json`), Cursor, VS Code and Codex all use
 * slightly different envelopes for the same idea:
 *
 *   { "mcpServers": { "name": { "command": "npx", "args": [...] } } }   Claude / Cursor
 *   { "servers":    { "name": { "type": "http", "url": "..." } } }      VS Code
 *   { "name":       { "url": "...", "headers": {...} } }                bare map
 *   { "command": ... } / { "url": ... }                                 one server
 *
 * The parser is deliberately strict about shapes and forgiving about small
 * differences (serverUrl / httpUrl, type names, array exports). It never drops
 * a server silently: anything it cannot read is reported in `errors`.
 */

const NAME_RE = /[^\w-]/g;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanName(raw, fallback) {
  const name = String(raw || '').trim().replace(NAME_RE, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return name || fallback;
}

function stringMap(value, keyPattern) {
  const out = {};
  if (!isObject(value)) return out;
  for (const [key, val] of Object.entries(value)) {
    if (!keyPattern.test(key) || val === null || val === undefined) continue;
    out[key] = String(val);
  }
  return out;
}

function looksLikeServer(value) {
  return isObject(value) && (typeof value.command === 'string' || typeof value.url === 'string'
    || typeof value.serverUrl === 'string' || typeof value.httpUrl === 'string');
}

/** One entry -> a connector object the settings layer accepts. */
function toServer(key, entry, index) {
  if (!isObject(entry)) return null;
  const command = typeof entry.command === 'string' ? entry.command.trim() : '';
  const url = String(entry.url || entry.serverUrl || entry.httpUrl || '').trim();
  const declared = String(entry.type || entry.transport || '').toLowerCase();
  let transport;
  if (declared === 'sse') transport = 'sse';
  else if (command && declared !== 'http' && declared !== 'streamable-http' && declared !== 'streamablehttp') transport = 'stdio';
  else if (url) transport = 'http';
  else if (command) transport = 'stdio';
  else return null;

  const rawName = String(entry.name || key || `mcp-${index + 1}`);
  const scopes = Array.isArray(entry.scopes) ? entry.scopes.map(String).filter(Boolean).slice(0, 40) : [];
  return {
    name: cleanName(rawName, `mcp-${index + 1}`),
    title: String(entry.title || rawName).slice(0, 60),
    transport,
    command: transport === 'stdio' ? command : '',
    args: transport === 'stdio' && Array.isArray(entry.args) ? entry.args.map(String) : [],
    env: transport === 'stdio' ? stringMap(entry.env, /^[A-Za-z_][A-Za-z0-9_]*$/) : {},
    url: transport === 'stdio' ? '' : url,
    bearerToken: '',
    headers: transport === 'stdio' ? {} : stringMap(entry.headers, /^[A-Za-z0-9-]{1,64}$/),
    enabled: entry.enabled !== false && entry.disabled !== true,
    ...(scopes.length ? { scopes } : {})
  };
}

/**
 * Parse pasted configuration.
 * @returns {{ servers: object[], errors: string[] }}
 */
function parseMcpImport(text) {
  const raw = String(text || '').trim();
  if (!raw) return { servers: [], errors: ['empty input'] };
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    return { servers: [], errors: [`invalid JSON: ${err.message}`] };
  }
  if (!isObject(obj)) return { servers: [], errors: ['top-level value is not an object'] };

  let map = obj.mcpServers || obj.servers || null;
  if (Array.isArray(map)) {
    map = Object.fromEntries(map.filter(isObject).map((entry, index) => [entry.name || `mcp-${index + 1}`, entry]));
  }
  if (!isObject(map)) {
    if (looksLikeServer(obj)) map = { imported: obj };
    else map = obj;
  }

  const servers = [];
  const errors = [];
  for (const [key, entry] of Object.entries(map)) {
    const server = toServer(key, entry, servers.length);
    if (server) servers.push(server);
    else errors.push(key);
  }
  if (!servers.length && !errors.length) errors.push('no MCP servers found');
  return { servers, errors };
}

module.exports = { parseMcpImport, toServer, cleanName };

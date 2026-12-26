'use strict';

/*
 * Per-app screen-control permissions.
 *
 * The user can deny the agent access to a specific app from Settings. The
 * decisions live in CONFIG_DIR/screen-apps.json:
 *
 *   { "default": "allow", "apps": { "<bundleOrName>": { "decision": "allow" | "deny", "name": "微信", "at": 1700000000000 } } }
 *
 * The default is allow so existing users keep the behavior they had before
 * this file existed. Only the main process writes here (IPC handlers in
 * ipc/connectors.cjs); mcp-image-relay.cjs reads the same file through
 * COCODE_SCREEN_APPS_FILE and treats any read/parse failure as allow.
 */

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('./paths.cjs');

const DEFAULT_DECISION = 'allow';
const DECISIONS = new Set(['allow', 'deny']);

function appsFile() {
  return path.join(CONFIG_DIR, 'screen-apps.json');
}

function emptyStore() {
  return { default: DEFAULT_DECISION, apps: {} };
}

function normalizeApp(name) {
  if (typeof name !== 'string') return '';
  return name.trim();
}

/** Match the display name and the executable or desktop entry a driver reports. */
function appAliases(name) {
  const raw = normalizeApp(name);
  if (!raw) return [];
  const out = new Set([raw]);
  const base = raw.split(/[\\/]/).pop() || raw;
  out.add(base);
  for (const item of [...out]) {
    const stem = item.replace(/\.(?:app|exe|desktop)$/i, '');
    if (stem) out.add(stem);
  }
  return [...out].map((item) => item.toLowerCase());
}

function sameApp(a, b) {
  const left = appAliases(a);
  const right = new Set(appAliases(b));
  return left.some((item) => right.has(item));
}

function cleanEntry(key, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (!DECISIONS.has(entry.decision)) return null;
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : normalizeApp(key);
  if (!name) return null;
  const at = Number(entry.at);
  return { decision: entry.decision, name, at: Number.isFinite(at) ? at : 0 };
}

/**
 * Read decisions from disk. A missing, unreadable or corrupt file reads as the
 * default (allow): a broken file must not lock the user out of screen control.
 */
function readStore(file = appsFile()) {
  const out = emptyStore();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (_) {
    return out;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  const src = parsed.apps && typeof parsed.apps === 'object' && !Array.isArray(parsed.apps) ? parsed.apps : {};
  for (const [key, entry] of Object.entries(src)) {
    const cleanKey = normalizeApp(key);
    if (!cleanKey) continue;
    const clean = cleanEntry(cleanKey, entry);
    if (clean) out.apps[cleanKey] = clean;
  }
  return out;
}

function list(file = appsFile()) {
  return readStore(file);
}

function writeStore(store, file = appsFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const body = { default: DEFAULT_DECISION, apps: store.apps };
  fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Record a decision for one app and return the latest store.
 * decision: 'allow' | 'deny' | 'clear' (clear removes the entry so it falls
 * back to the default).
 */
function set(name, decision, file = appsFile()) {
  const appName = normalizeApp(name);
  if (!appName) throw new Error('app name is required');
  if (decision !== 'clear' && !DECISIONS.has(decision)) {
    throw new Error(`invalid decision: ${String(decision)}`);
  }
  const store = readStore(file);
  // Replace a case/alias variant instead of keeping two entries for one app.
  for (const key of Object.keys(store.apps)) {
    if (key === appName || sameApp(key, appName) || sameApp(store.apps[key].name, appName)) delete store.apps[key];
  }
  if (decision !== 'clear') {
    store.apps[appName] = { decision, name: appName, at: Date.now() };
  }
  writeStore(store, file);
  return readStore(file);
}

/** Find the decision entry that applies to appName, or null. */
function findEntry(store, appName) {
  const target = normalizeApp(appName);
  if (!target) return null;
  const apps = store && store.apps && typeof store.apps === 'object' ? store.apps : {};
  if (Object.prototype.hasOwnProperty.call(apps, target)) return apps[target] || null;
  for (const [key, entry] of Object.entries(apps)) {
    if (!entry) continue;
    if (sameApp(key, target) || sameApp(entry.name, target)) return entry;
  }
  return null;
}

function denyMessage(name) {
  return `Blocked by CoCode: the user denied screen control for ${name} in Settings › 屏幕操作 (Screen control). Do not retry this app; ask the user if they want to allow it there.`;
}

/**
 * Check one app reference against a store (or a decisions file).
 * @returns {{ allowed: boolean, decision: 'allow'|'deny', reason?: string, message?: string, name?: string }}
 */
function check(appName, source) {
  const name = normalizeApp(appName);
  if (!name) return { allowed: true, decision: DEFAULT_DECISION };
  const store = source && typeof source === 'object' && source.apps && typeof source.apps === 'object'
    ? source
    : readStore(typeof source === 'string' && source.trim() ? source : appsFile());
  const entry = findEntry(store, name);
  if (!entry || entry.decision !== 'deny') return { allowed: true, decision: 'allow', name };
  return { allowed: false, decision: 'deny', reason: 'app_denied', name, message: denyMessage(name) };
}

module.exports = {
  appsFile,
  readStore,
  list,
  set,
  check,
  findEntry,
  normalizeApp,
  sameApp,
  denyMessage,
  DEFAULT_DECISION
};

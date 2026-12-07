'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('./paths.cjs');

/*
 * Hook wiring.
 *
 * codex reads `[hooks]` from config.toml (CamelCase event names, verified
 * 2026-10-23). Two things make this less trivial than it looks:
 *
 * 1. Hooks are gated by trust. Without it they are skipped **silently** — no
 *    error, no warning. So "enabled" here means "declared and proven to have
 *    fired at least once", not "we wrote some TOML". `stats()` is what tells the
 *    difference, because the hook scripts append to events.jsonl themselves.
 * 2. The command must not depend on a system Node install. We reuse the bundled
 *    office-node shim, which runs Electron as Node via CODEXAGENT_ELECTRON.
 */

const STATE_DIR = path.join(CONFIG_DIR, 'hooks');
const EVENTS_FILE = path.join(STATE_DIR, 'events.jsonl');
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');

const SCRIPT_BY_EVENT = {
  PostToolUse: 'post-tool-use.cjs',
  PreToolUse: 'pre-tool-use.cjs'
};

/** Where the hook scripts live: bundled resource in production, repo folder in dev. */
function scriptsDir(app) {
  return app.isPackaged ? path.join(process.resourcesPath, 'hooks') : path.join(__dirname, '..', '..', 'hooks');
}

/** Bundled Node runner (office-node) — avoids requiring node on PATH. */
function runner(app) {
  const base = app.isPackaged ? path.join(process.resourcesPath, 'office-runtime', 'bin') : path.join(__dirname, '..', '..', 'office-runtime', 'bin');
  const file = path.join(base, process.platform === 'win32' ? 'office-node.cmd' : 'office-node');
  return fs.existsSync(file) ? file : null;
}

/** True when the feature can actually run: runner + scripts both present. */
function available(app) {
  const dir = scriptsDir(app);
  return Boolean(runner(app)) && fs.existsSync(path.join(dir, SCRIPT_BY_EVENT.PostToolUse));
}

function quote(value) {
  return JSON.stringify(String(value));
}

/**
 * Write the runtime knobs the hook scripts read. Kept in a file rather than the
 * command line so it behaves the same on Windows.
 */
function writeState(settings) {
  const hooks = settings.hooks || {};
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    spill: hooks.spill !== false,
    guard: hooks.guard !== false,
    maxChars: Number(hooks.maxChars) || 8000,
    mode: hooks.mode === 'context' ? 'context' : 'block',
    medium: hooks.medium === 'allow' ? 'allow' : 'block',
    // Prefix allowlist, the mainstream escape hatch (Claude Code permissions.allow,
    // codex prefix_rule). Matched by the guard before any rule is evaluated.
    allow: Array.isArray(settings.hookAllow) ? settings.hookAllow : []
  }, null, 2), { encoding: 'utf-8', mode: 0o600 });
}

/** The `[hooks]` TOML block, or '' when the feature is off or unusable. */
function renderToml(settings, app) {
  const hooks = settings.hooks || {};
  if (!hooks.enabled) return '';
  if (!available(app)) return '';

  const dir = scriptsDir(app);
  const bin = runner(app);
  writeState(settings);

  const entries = [];
  const handler = (event) => {
    const script = path.join(dir, SCRIPT_BY_EVENT[event]);
    const timeout = event === 'PostToolUse' ? 10 : 5;
    // codex runs this through a shell, and install paths contain spaces
    // ("/Applications/CoCode.app/..."), so quote both parts.
    const cmd = `"${bin}" "${script}"`;
    return `  { matcher = "*", hooks = [{ type = "command", command = ${quote(cmd)}, timeout = ${timeout} }] }`;
  };

  if (hooks.spill !== false) entries.push(`PostToolUse = [\n${handler('PostToolUse')}\n]`);
  if (hooks.guard !== false) entries.push(`PreToolUse = [\n${handler('PreToolUse')}\n]`);
  if (!entries.length) return '';

  // `[hooks.state]` must come last: a table header ends the current one.
  return `[hooks]\n${entries.join('\n')}\n${renderTrust(settings)}`;
}

/** What the hooks have actually done — the only proof that trust was granted. */
function stats() {
  let text = '';
  try {
    const stat = fs.statSync(EVENTS_FILE);
    // Only the tail matters; the file grows one line per tool call.
    const start = Math.max(0, stat.size - 256 * 1024);
    const fd = fs.openSync(EVENTS_FILE, 'r');
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    text = buf.toString('utf-8');
  } catch (_) {
    return { fired: 0, last: null, byEvent: {}, spilled: 0, blocked: 0 };
  }

  const lines = text.split('\n').filter(Boolean);
  const byEvent = {};
  const recent = [];
  let last = null;
  let spilled = 0;
  let blocked = 0;
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch (_) { continue; }
    byEvent[row.event || '?'] = (byEvent[row.event || '?'] || 0) + 1;
    if (row.at) last = row.at;
    if (row.spilled) spilled++;
    if (row.blocked) {
      blocked++;
      if (row.command) recent.push({ at: row.at, command: row.command, rule: row.rule || '' });
    }
  }
  return { fired: lines.length, last, byEvent, spilled, blocked, recent: recent.slice(-10).reverse() };
}

/**
 * codex requires each hook to be trusted before it will run one, and the trust
 * record is `[hooks.state] "<key>" = { trusted_hash = "<hash>" }` keyed by
 * `<config path>:<event>:<group>:<handler>`. A hash change (new command, new
 * timeout) invalidates trust and shows up as `modified`, which is the behaviour
 * we want: a hook that changed should be re-approved.
 *
 * We keep the approved hashes in settings rather than in config.toml, because
 * config.toml is regenerated on every launch and would lose them.
 */
function renderTrust(settings) {
  const trust = settings.hookTrust || {};
  const rows = Object.entries(trust)
    .filter(([key, hash]) => key && typeof hash === 'string' && hash)
    .map(([key, hash]) => `${quote(key)} = { trusted_hash = ${quote(hash)} }`);
  return rows.length ? `[hooks.state]\n${rows.join('\n')}\n` : '';
}

/** Ask the running engine what hooks exist and whether each is trusted. */
async function inspect(engine, cwds) {
  if (!engine || !engine.state || engine.state.status !== 'ready') return null;
  const res = await engine.request('hooks/list', { cwds: cwds && cwds.length ? cwds : [] }, 20000);
  const entries = (res && res.data) || [];
  const flat = [];
  for (const entry of entries) {
    for (const hook of entry.hooks || []) flat.push({ ...hook, cwd: entry.cwd });
  }
  return { entries: flat, errors: entries.flatMap((e) => e.errors || []), warnings: entries.flatMap((e) => e.warnings || []) };
}

/** Hooks that codex will silently skip until the user approves them. */
function pending(list) {
  if (!list) return [];
  return list.entries.filter((h) => h.trustStatus === 'untrusted' || h.trustStatus === 'modified');
}

module.exports = {
  renderToml, renderTrust, inspect, pending, stats, available,
  scriptsDir, runner, EVENTS_FILE, CONFIG_FILE, STATE_DIR
};

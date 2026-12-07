#!/usr/bin/env node
'use strict';

/**
 * CoCode · PreToolUse guard hook
 *
 * Enforces the irreversible-operation rules at the point where the operation is
 * actually executed, instead of asking the model in the prompt to please be
 * careful. Narrow by design: only patterns that destroy data outside the task are
 * stopped, because a guard that fires on ordinary work gets switched off.
 *
 * Verified against codex 2026-10-23: returning {"decision":"block","reason":...}
 * stops the command, and the model sees
 *   Command blocked by PreToolUse hook: <reason>. Command: <cmd>
 *
 * Runtime knobs come from <CONFIG_DIR>/hooks/config.json, written by the app:
 *   { guard, medium }
 *
 * Env overrides (used by the self test):
 *   DSH_GUARD_MEDIUM = allow | ask | block   (default "ask")
 *   DSH_GUARD_OFF=1  disable entirely
 *   DSH_HOOKS_STATE_DIR
 *
 * Contract: always exit 0 and print one JSON object.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Same resolution as src/main/paths.cjs so the app and the hook agree on paths.
const CONFIG_DIR = process.env.CODEX_AGENT_HOME || path.join(os.homedir(), '.codex-agent');
const STATE_DIR = process.env.DSH_HOOKS_STATE_DIR || path.join(CONFIG_DIR, 'hooks');

let cachedState = null;
function state() {
  if (cachedState) return cachedState;
  cachedState = {};
  try {
    cachedState = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'config.json'), 'utf-8'));
  } catch (_) {}
  return cachedState;
}

function record(fields) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...fields })}\n`);
  } catch (_) {}
}

const DSH_GUARD_MEDIUM = (process.env.DSH_GUARD_MEDIUM || state().medium || 'block').toLowerCase();
const DISABLED = process.env.DSH_GUARD_OFF === '1' || state().guard === false;

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
    setTimeout(() => resolve(buf), 2000).unref();
  });
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

/** Command text out of the various tool_input shapes. */
function commandText(payload) {
  const input = (payload && (payload.tool_input || payload.toolInput || payload.input)) || {};
  const candidates = [input.command, input.cmd, input.script, input.shell_command];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c;
    if (Array.isArray(c)) {
      const joined = c.filter((x) => typeof x === 'string').join(' ');
      if (joined.trim()) return joined;
    }
  }
  return '';
}

/** Rough shell tokenizer: enough to find `rm -rf` targets, not a parser. */
function tokens(command) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const PROTECTED_ROOTS = new Set([
  '/', '/*', '~', '~/', '$home', '${home}', '~/*',
  '/users', '/system', '/library', '/etc', '/var', '/usr', '/bin', '/sbin',
  '/opt', '/private', '/applications', '/volumes',
  'c:\\', 'c:/', '%userprofile%'
]);

function normalizeTarget(target) {
  const t = target.trim().replace(/\/+$/, '') || '/';
  return t.toLowerCase();
}

/** `rm -rf` against a protected root, or against a home directory itself. */
function dangerousRm(command) {
  const tk = tokens(command);
  for (let i = 0; i < tk.length; i++) {
    if (tk[i] !== 'rm') continue;
    let j = i + 1;
    let recursive = false;
    const targets = [];
    while (j < tk.length && tk[j].startsWith('-')) {
      if (/[rR]/.test(tk[j])) recursive = true;
      j++;
    }
    for (; j < tk.length; j++) {
      if (tk[j].startsWith('-') || /^(&&|\|\||;|\|)$/.test(tk[j])) break;
      targets.push(tk[j]);
    }
    if (!recursive) continue;
    for (const t of targets) {
      const n = normalizeTarget(t);
      if (PROTECTED_ROOTS.has(n)) return `recursive delete of protected path "${t}"`;
      // `rm -rf ~/Documents` deletes a whole top-level user folder.
      if (/^(~|\$home|\$\{home\})\/[^/]+$/.test(t.toLowerCase())) {
        return `recursive delete of top-level home folder "${t}"`;
      }
      // `rm -rf /Users/name` (or /home/name) wipes an entire account.
      if (/^\/(users|home)\/[^/]+$/i.test(t)) {
        return `recursive delete of a user's home directory "${t}"`;
      }
    }
  }
  return null;
}

const RULES = [
  // high: block outright
  { id: 'rm-protected', severity: 'high', test: (c) => dangerousRm(c) },
  {
    id: 'git-force-push', severity: 'high',
    test: (c) => (/\bgit\s+push\b[^|;&]*\s(--force\b|-f\b)/.test(c) && !/--force-with-lease/.test(c)
      ? 'force push rewrites remote history' : null)
  },
  {
    id: 'disk-write', severity: 'high',
    test: (c) => (/\bdd\b[^|;&]*\bof=\/dev\//.test(c) ? 'raw write to a block device' : null)
  },
  {
    id: 'mkfs', severity: 'high',
    test: (c) => (/\bmkfs(\.\w+)?\b/.test(c) ? 'formatting a filesystem' : null)
  },
  {
    id: 'fork-bomb', severity: 'high',
    test: (c) => (/:\s*\(\s*\)\s*\{.*:\s*\|\s*:/.test(c) ? 'fork bomb' : null)
  },
  {
    id: 'chmod-root', severity: 'high',
    test: (c) => (/\bchmod\s+(-[a-zA-Z]+\s+)*777\s+\/(\s|$)/.test(c) ? 'chmod 777 on /' : null)
  },
  {
    id: 'sudo-rm', severity: 'high',
    test: (c) => (/\bsudo\s+rm\b/.test(c) ? 'sudo rm bypasses file ownership checks' : null)
  },
  // medium: configurable (ask by default)
  {
    id: 'git-reset-hard', severity: 'medium',
    test: (c) => (/\bgit\s+reset\s+--hard\b/.test(c) ? 'discards uncommitted work' : null)
  },
  {
    id: 'git-clean', severity: 'medium',
    test: (c) => (/\bgit\s+clean\s+-[a-zA-Z]*f/.test(c) ? 'deletes untracked files' : null)
  },
  {
    id: 'drop-database', severity: 'medium',
    test: (c) => (/\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(c) ? 'destroys database objects' : null)
  },
  {
    id: 'system-power', severity: 'medium',
    test: (c) => (/\b(shutdown|reboot|halt)\b/.test(c) ? 'powers off the machine' : null)
  },
  {
    id: 'write-etc', severity: 'medium',
    test: (c) => (/(^|\s)(>|>>|tee)\s*\/etc\//.test(c) ? 'writes to system configuration' : null)
  }
];

/**
 * Prefix allowlist — the same escape hatch mainstream agents use
 * (Claude Code `permissions.allow`, codex `prefix_rule`).
 *   "git status"    matches `git status` and `git status -s`, not `git stash`
 *   "npm run *"     matches anything starting with `npm run `
 * Deliberately not regex: a pattern language nobody reads is worse than none.
 */
function allowedBy(command) {
  const list = Array.isArray(state().allow) ? state().allow : [];
  const cmd = command.trim().replace(/\s+/g, ' ');
  for (const raw of list) {
    const entry = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!entry) continue;
    if (entry.endsWith('*')) {
      const head = entry.slice(0, -1).trim();
      if (head && cmd.startsWith(head)) return entry;
      continue;
    }
    if (cmd === entry || cmd.startsWith(`${entry} `)) return entry;
  }
  return null;
}

async function main() {
  if (DISABLED) return emit({});

  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch (_) {
    return emit({});
  }

  const command = commandText(payload);
  if (!command) return emit({});

  const tool = String(payload.tool_name || payload.toolName || 'tool');

  const permit = allowedBy(command);
  if (permit) {
    record({ event: 'PreToolUse', tool, blocked: false, allowed_by: permit });
    return emit({});
  }

  for (const rule of RULES) {
    let hit;
    try {
      hit = rule.test(command);
    } catch (_) {
      continue;
    }
    if (!hit) continue;

    const detail = typeof hit === 'string' ? hit : rule.id;
    const snippet = command.length > 160 ? `${command.slice(0, 160)}…` : command;
    const reason =
      `Blocked (${rule.id}): ${detail}. ` +
      `Command: ${snippet} ` +
      'If this is genuinely intended, ask the user to run it themselves or to confirm the exact target path.';

    // `decision: "ask"` is accepted by the schema but does nothing in this build:
    // measured 2026-10-23 under both approval policies, the command still ran. So
    // the only honest choices are block or allow — never a silent "ask".
    if (rule.severity === 'high' || DSH_GUARD_MEDIUM !== 'allow') {
      record({ event: 'PreToolUse', tool, blocked: true, rule: rule.id, command: command.slice(0, 200) });
      return emit({ decision: 'block', reason });
    }
    record({ event: 'PreToolUse', tool, blocked: false, rule: rule.id, command: command.slice(0, 200) });
    return emit({});
  }

  record({ event: 'PreToolUse', tool, blocked: false });
  return emit({});
}

main().catch(() => emit({}));

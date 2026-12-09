'use strict';

const fs = require('fs');
const path = require('path');

/*
 * Persistent diagnostic trail: one JSON object per line, one file per day,
 * kept for RETENTION_DAYS. Meant for things that leave no other trace, such as
 * an approval the agent is waiting on that the user never saw, or a message that
 * took a minute to reach the engine. Not an audit log and not a place for content:
 * strings are cut short and anything credential-shaped is masked.
 *
 * Files: <config>/logs/events-YYYY-MM-DD.jsonl
 *
 * Write budget: only lifecycle events (engine spawn/exit, turn start/finish,
 * approvals) are recorded here — never tokens or message text. A normal turn
 * appends two lines of ~150 bytes, so even a thousand turns a day stay well
 * below the 4 MB day cap, and the 7-day retention bounds the whole trail to a
 * few MB. That is far too little write volume to matter for SSD endurance.
 */

const RETENTION_DAYS = 7;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_STRING = 200;
const FILE_RE = /^events-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const SECRET_RE = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:token|password|passwd|secret|api[_-]?key)\s*[=:]\s*\S+)/gi;

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function clean(value, depth = 0) {
  if (typeof value === 'string') {
    const masked = value.replace(SECRET_RE, '***');
    return masked.length > MAX_STRING ? `${masked.slice(0, MAX_STRING)}…` : masked;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value === undefined) return null;
  if (depth >= 2) return String(value).slice(0, MAX_STRING);
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => clean(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) out[k] = clean(v, depth + 1);
    return out;
  }
  return String(value).slice(0, MAX_STRING);
}

/**
 * @param {{ dir: string, now?: () => Date, retentionDays?: number, maxFileBytes?: number }} opts
 */
function createEventLog({ dir, now = () => new Date(), retentionDays = RETENTION_DAYS, maxFileBytes = MAX_FILE_BYTES }) {
  let pruneDay = '';
  let fullDay = '';

  /** Delete day files older than the retention window. Judged by the date in the name. */
  function prune() {
    const cutoff = new Date(now());
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - retentionDays);
    let removed = 0;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return 0; }
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      const fileDay = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (fileDay < cutoff) {
        try { fs.unlinkSync(path.join(dir, name)); removed++; } catch (_) {}
      }
    }
    return removed;
  }

  function record(scope, event, fields) {
    try {
      const at = now();
      const day = dayOf(at);
      if (pruneDay !== day) {
        pruneDay = day;
        fs.mkdirSync(dir, { recursive: true });
        prune();
      }
      const file = path.join(dir, `events-${day}.jsonl`);
      if (fullDay === day) return;
      let size = 0;
      try { size = fs.statSync(file).size; } catch (_) {}
      let line = { t: at.toISOString(), scope, event, ...(fields ? clean(fields) : {}) };
      if (size > maxFileBytes) {
        fullDay = day;
        line = { t: at.toISOString(), scope: 'log', event: 'day-file-full', limitBytes: maxFileBytes };
      }
      fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
    } catch (_) {
      /* diagnostics must never break the app */
    }
  }

  return { record, prune, dir };
}

let shared = null;
/** Process-wide log under <config>/logs. Created on first use so tests can set CODEX_AGENT_HOME first. */
function eventLog() {
  if (!shared) shared = createEventLog({ dir: path.join(require('./paths.cjs').CONFIG_DIR, 'logs') });
  return shared;
}

const log = (scope, event, fields) => eventLog().record(scope, event, fields);

module.exports = { createEventLog, log, eventLog, RETENTION_DAYS, FILE_RE };

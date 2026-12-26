'use strict';

const { createHash } = require('node:crypto');

/*
 * Per-turn tool budget, shared by every engine (Claude/opencode, codex,
 * Gemini CLI). Each engine feeds it the tool calls it sees; `PROFILES` holds
 * the per-engine limits and `fromItem` adapts codex app-server items.
 *
 * Small models (haiku) can spend a whole turn reading files and searching the
 * web without ever producing an answer. opencode's own `doom_loop` check only
 * catches byte-identical calls, and CoCode's permission wildcard auto-approves
 * it; there is no step budget in the engine config either. A measured haiku
 * turn on 2026-11-03 sent 85 model requests in 8.5 minutes and grew the prompt
 * from 1K to 76K tokens without writing anything. The UI showed a normal
 * running turn until it eventually failed.
 *
 * This module only classifies and counts. The engine decides what to do with a
 * verdict (nudge the model with a steer, then stop the turn).
 */

const DEFAULTS = Object.freeze({
  // Consecutive exploration calls (read/search/fetch/skill) without any
  // output-producing call before the model is told to stop exploring.
  exploreLimit: 24,
  // Exploration calls allowed after that nudge. Still exploring after this
  // many means the nudge did not land; stop the turn instead of waiting.
  exploreAfterNudge: 12,
  // No cap on the number of calls in a turn, like Claude Code. A fixed total
  // (120, later 300 / 400 / 500 per engine) stopped long healthy turns — big
  // refactors, batch file work — that were making progress. A turn that does
  // not converge is caught by the exploration streak and repeat checks.
  totalLimit: Infinity,
  // The same call (same tool and same arguments) this many times in a short
  // window is a loop even when the calls are not adjacent.
  repeatLimit: 2,
  signatureWindow: 8,
  // Calls kept for the stop message, so the user can see what the turn was
  // stuck on instead of a bare count.
  recentWindow: 6
});

/*
 * Per-engine limits. Claude's are the measured defaults above. The others are
 * deliberately looser, because the same work takes more calls there:
 * - codex models (GPT, DeepSeek, GLM, Qwen, Kimi) read files in `sed -n` /
 *   `rg` slices, so understanding one module is often several calls, and a
 *   healthy review of a large tree can pass 24 reads before the first edit;
 * - Gemini CLI already stops identical tool calls and content loops itself
 *   (its loop detection) and has a per-turn request cap, so this budget only
 *   has to catch the slow drift of near-identical exploration.
 * The repeat check needs a third identical call for the same reason: these
 * models legitimately re-run `git status` or re-read a file after editing it.
 * Not yet measured on long real tasks; raise them rather than lower them if a
 * healthy turn is ever stopped.
 */
const PROFILES = Object.freeze({
  claude: DEFAULTS,
  // GPT-6 reviews and refactors legitimately read far more than 40 files
  // before the first edit. Keep the repeat check as the real loop signal and
  // give the streak enough room for a long, healthy investigation.
  codex: Object.freeze({ ...DEFAULTS, exploreLimit: 80, exploreAfterNudge: 40, repeatLimit: 3 }),
  gemini: Object.freeze({ ...DEFAULTS, exploreLimit: 32, exploreAfterNudge: 16, repeatLimit: 3 })
});

const EXPLORE_KINDS = new Set(['read', 'search', 'fetch', 'skill', 'list', 'glob', 'grep']);
const PRODUCE_KINDS = new Set(['edit', 'write', 'delete', 'move']);
const EXPLORE_TITLE_RE = /^(read|glob|grep|search|websearch|webfetch|fetch|skill|list|find|ls)\b/i;
const PRODUCE_TITLE_RE = /^(edit|write|apply_patch|bash|exec|exec_command|command|todowrite)\b/i;

// A delegated task is only "output" when it actually implements something.
// `explore`/`plan` are context-isolated research: treating them as output let a
// model refresh its streak by spawning subagents instead of making progress.
const TASK_EXPLORE = new Set(['explore', 'plan']);
const TASK_PRODUCE = new Set(['general', 'build', 'implement']);

// A shell command that only inspects the workspace is exploration, not output.
// `npm test`, a build, or a generator is real work and resets the streak.
const READ_ONLY_CMD_RE = /^\s*(?:cd\s+[^;&|]+\s*&&\s*)?(?:ls|cat|head|tail|sed|grep|rg|find|pwd|wc|stat|file|du|df|git\s+(?:status|log|diff|show)|command\s+-v|which|type)\b/i;

/*
 * One segment of a shell line that only inspects: POSIX tools, and the
 * PowerShell / cmd equivalents a model uses on Windows. Without the latter a
 * Windows turn of `Get-Command office; Get-ChildItem …` probes counted as
 * output, reset the streak every time, and a non-converging Claude turn ran
 * for 47 minutes before failing (reported 2026-11-04).
 */
const READ_ONLY_SEGMENT_RE = new RegExp('^(?:' + [
  'ls', 'll', 'dir', 'cat', 'head', 'tail', 'less', 'more', 'sed\\s+-n', 'grep', 'egrep', 'rg', 'find', 'fd', 'tree', 'pwd', 'wc', 'stat',
  'file', 'du', 'df', 'echo', 'printf', 'true', 'cd', 'pushd', 'popd', 'env', 'printenv', 'whoami', 'hostname', 'date', 'uname',
  'git\\s+(?:status|log|diff|show|branch|remote|rev-parse|ls-files|blame)', 'command\\s+-v', 'which', 'where(?:\\.exe)?', 'type',
  // PowerShell
  'get-(?:command|childitem|content|item|itemproperty|location|process|service|help|module|date|filehash|acl|psdrive|variable|member)',
  'test-path', 'resolve-path', 'split-path', 'join-path', 'select-string', 'select-object', 'measure-object', 'sort-object',
  'where-object', 'foreach-object', 'format-(?:table|list)', 'out-string', 'write-(?:output|host)', 'gci', 'gc', 'gcm', 'gi', 'sls', 'cls', 'clear',
  '\\[(?:system\\.)?(?:io\\.)?(?:file|directory|path|environment)\\]::'
].join('|') + ')(?:\\s|$|::|\\()', 'i');

// `$ErrorActionPreference = 'Continue'`, `$x = 1`, `set -e`: setup, not work.
const SHELL_SETUP_RE = /^(?:\$[\w:]+\s*=|set\s+-[a-z]+$|setlocal\b|@echo\s+off$|\[console\]::outputencoding\s*=)/i;

/** Does every part of this shell line only look at things? */
function readOnlyCommand(command) {
  const text = String(command || '').trim();
  if (!text) return false;
  // Redirecting into a file is output, whatever the command.
  if (/(?:^|[^2&])>{1,2}\s*(?!\$null|&1|\/dev\/null|nul\b)[^\s|;&]/i.test(text)) return false;
  if (READ_ONLY_CMD_RE.test(text) && !/[;&|\n]/.test(text.replace(/^\s*cd\s+[^;&|]+\s*&&/, ''))) return true;
  // A one-shot python -c that only loads/prints data is a probe. A command
  // with a write call, filesystem mutation or subprocess is real work.
  if (/^\s*python[0-9.]*\s+-c\b/i.test(text)
      && !/\b(?:open\s*\([^)]*['"](?:w|a|x|wb|ab)|write_text|write_bytes|\.write\s*\(|os\.(?:remove|unlink|rename|replace|mkdir|makedirs|rmdir|removedirs)|shutil\.|subprocess\.|os\.system|Path\([^)]*\)\.write)/i.test(text)) {
    return true;
  }
  const segments = text.split(/\r?\n|;|&&|\|\||\|/).map((x) => x.trim().replace(/^[({]\s*|\s*[)}]$/g, '').trim()).filter(Boolean);
  const work = segments.filter((seg) => !SHELL_SETUP_RE.test(seg) && !/^(?:if|else|fi|then|do|done|\}|\{)\b/i.test(seg) && !/^-?erroraction\b/i.test(seg));
  return work.length > 0 && work.every((seg) => READ_ONLY_SEGMENT_RE.test(seg.replace(/^&\s*/, '')));
}

function commandOf(input) {
  const raw = input && (input.command || input.cmd);
  return typeof raw === 'string' ? raw : '';
}

function taskKind(input) {
  const i = input || {};
  const type = String(i.subagent_type || i.subagentType || i.agent || '').toLowerCase();
  if (TASK_EXPLORE.has(type)) return 'explore';
  if (TASK_PRODUCE.has(type)) return 'produce';
  // An unrecognised subagent is neither progress nor exploration: it must not
  // reset the streak, but it still counts toward the hard ceiling.
  return 'other';
}

/** 'explore' | 'produce' | 'other' for one ACP tool call. */
function classify({ kind, title, input } = {}) {
  const k = String(kind || '').toLowerCase();
  const t = String(title || '').toLowerCase();
  if (k === 'task' || /^task\b/.test(t)) return taskKind(input);
  if (PRODUCE_KINDS.has(k)) return 'produce';
  if (EXPLORE_KINDS.has(k)) return 'explore';
  if (k === 'execute') {
    return readOnlyCommand(commandOf(input)) ? 'explore' : 'produce';
  }
  if (PRODUCE_TITLE_RE.test(t)) return 'produce';
  if (EXPLORE_TITLE_RE.test(t)) return 'explore';
  return 'other';
}

/** Stable, bounded identity for one call; only the arguments that matter. */
function signature({ kind, title, input } = {}) {
  const k = String(kind || title || 'tool').toLowerCase();
  const i = input || {};
  const interesting = [
    i.command, i.cmd, i.filePath, i.file_path, i.path, i.dir_path, i.directory, i.pattern,
    i.query, i.url, i.name, i.description, i.subagent_type, i.subagentType, i.agent
  ].filter((v) => typeof v === 'string' && v);
  // A tool_call that has not carried its arguments yet is not evidence of a
  // repeat: treating every such call as identical would nudge on the second
  // read of a file.
  if (!interesting.length) return null;
  const scope = [];
  for (const key of ['dir_path', 'directory', 'line', 'start_line', 'end_line', 'startLine', 'endLine', 'offset', 'limit', 'page']) {
    const val = i[key];
    if (typeof val === 'number' && Number.isFinite(val)) scope.push(`${key}=${val}`);
    else if (typeof val === 'string' && val) scope.push(`${key}=${val}`);
  }
  if (Array.isArray(i.view_range) && i.view_range.length) scope.push(`view_range=${i.view_range.join('-')}`);
  // Keep the stored signature bounded without making commands with a shared
  // prefix (e.g. paged reads) look identical.
  return createHash('sha256').update(JSON.stringify([k, interesting, scope])).digest('hex');
}

function shortPath(p) {
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : String(p);
}

function lineSuffix(i) {
  const start = i.start_line ?? i.startLine ?? i.line ?? i.offset;
  if (typeof start !== 'number' || !Number.isFinite(start)) return '';
  const end = i.end_line ?? i.endLine;
  return typeof end === 'number' && Number.isFinite(end) ? `:${start}-${end}` : `:${start}`;
}

/** Human-readable label for one call, e.g. `read …/src/app.js` or `grep "foo"`. */
function describe({ kind, title, input } = {}) {
  const i = input || {};
  const name = String(kind || '').toLowerCase() || String(title || 'tool').split(/\s/)[0].toLowerCase();
  const file = i.file_path || i.filePath || i.path;
  let detail = '';
  if (typeof i.command === 'string' && i.command) detail = i.command;
  else if (typeof i.pattern === 'string' && i.pattern) detail = `"${i.pattern}"${typeof file === 'string' && file ? ` in ${shortPath(file)}` : ''}`;
  else if (typeof i.query === 'string' && i.query) detail = `"${i.query}"`;
  else if (typeof file === 'string' && file) detail = `${shortPath(file)}${lineSuffix(i)}`;
  else if (typeof i.url === 'string' && i.url) detail = i.url;
  else if (typeof i.subagent_type === 'string') detail = i.subagent_type;
  else if (title && String(title).toLowerCase() !== name) detail = String(title);
  detail = detail.replace(/\s+/g, ' ').trim();
  if (detail.length > 60) detail = `${detail.slice(0, 59)}…`;
  return detail ? `${name} ${detail}` : name;
}

/* codex runs every command through a login shell: `/bin/zsh -lc 'rg foo'`. */
const SHELL_WRAP_RE = /^\s*(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/;
const INSPECT_ACTIONS = { read: 'read', listFiles: 'list', search: 'search' };

function unwrapShell(command) {
  const s = typeof command === 'string' ? command : Array.isArray(command) ? command.join(' ') : '';
  const m = SHELL_WRAP_RE.exec(s);
  const inner = m ? m[2] : s;
  // Long commands run through `bg run` (account/auto-bg.cjs); judge the command itself.
  return inner.replace(/(?:COCODE_BG_STYLE=\w+ )?bg(?:job)? run --after \d+ --b64 ([A-Za-z0-9+/=]+)/g,
    (all, b64) => { try { return Buffer.from(b64, 'base64').toString('utf8'); } catch (_) { return all; } });
}

/**
 * Adapt one codex app-server item (`item/started`) to `{kind, title, input}`.
 * Returns null for items that are not tool calls (messages, reasoning, plans).
 */
function fromItem(item) {
  if (!item || typeof item !== 'object') return null;
  switch (item.type) {
    case 'commandExecution': {
      const command = unwrapShell(item.command);
      // codex parses each command; when every part only reads, lists or
      // searches, it is exploration even if the shell line itself is unusual.
      const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
      if (actions.length && actions.every((a) => a && INSPECT_ACTIONS[a.type])) {
        const a = actions[0];
        return { kind: INSPECT_ACTIONS[a.type], title: a.type, input: { command, path: a.path || a.name || undefined, pattern: a.query || undefined } };
      }
      return { kind: 'execute', title: 'exec_command', input: { command } };
    }
    case 'fileChange': {
      const first = (item.changes || [])[0];
      return { kind: 'edit', title: 'apply_patch', input: { path: first && first.path } };
    }
    case 'webSearch':
      return { kind: 'search', title: 'web_search', input: { query: item.query || (item.action && (item.action.query || item.action.url)) || '' } };
    case 'imageView':
      return { kind: 'read', title: 'view_image', input: { path: item.path } };
    case 'mcpToolCall':
      return { kind: 'other', title: `${item.server || 'mcp'}.${item.tool || 'tool'}`, input: item.arguments || {} };
    case 'dynamicToolCall':
      return { kind: '', title: String(item.tool || 'tool'), input: item.arguments || {} };
    case 'collabAgentToolCall':
    case 'collabToolCall':
      return { kind: 'other', title: String(item.tool || 'agent'), input: {} };
    default:
      return null;
  }
}

/** The turn error every engine shows when the budget stops a turn. */
function stopError(verdict, recent = []) {
  const why = verdict.reason === 'total'
    ? `本轮工具调用已达 ${verdict.total} 次`
    : `本轮连续检索/读取 ${verdict.count} 次仍没有产出`;
  const error = {
    code: 'tool_loop',
    message: `${why}，判定为循环，已停止。已保留全部记录；请拆分任务或换一个模型继续。`
  };
  // Name what the turn was stuck on: a bare count tells the user nothing about
  // which file or query to rephrase.
  if (recent.length) error.additionalDetails = `最近的调用：\n${recent.map((r) => `- ${r}`).join('\n')}`;
  return error;
}

class ToolBudget {
  constructor(options = {}) {
    this.limits = { ...DEFAULTS, ...options };
    this.reset();
  }

  reset() {
    this.streak = 0;
    this.total = 0;
    this.nudged = false;
    this.afterNudge = 0;
    this.signatures = [];
    this.recent = [];
  }

  /** The last few calls, oldest first, with consecutive duplicates folded. */
  recentCalls() {
    const out = [];
    for (const label of this.recent) {
      const last = out[out.length - 1];
      if (last && last.label === label) last.times += 1;
      else out.push({ label, times: 1 });
    }
    return out.map(({ label, times }) => (times > 1 ? `${label} ×${times}` : label));
  }

  /**
   * Record one call and return what the engine should do next.
   * @returns {{action:'ok'|'steer'|'stop', reason?:string, kind:string, streak:number, total:number, count:number}}
   */
  note(call = {}) {
    const kind = classify(call);
    this.total += 1;
    this.recent.push(describe(call));
    if (this.recent.length > this.limits.recentWindow) this.recent.shift();
    const base = { action: 'ok', kind, streak: this.streak, total: this.total, count: this.streak };

    if (this.total >= this.limits.totalLimit) {
      return { ...base, action: 'stop', reason: 'total', count: this.streak };
    }
    if (kind === 'produce') {
      // Real output (or a non-inspection command) ends the exploration streak.
      this.streak = 0;
      this.afterNudge = 0;
      this.nudged = false;
      this.signatures = [];
      return base;
    }
    if (kind !== 'explore') {
      // MCP/plan/approval calls are neither progress nor exploration.
      return base;
    }

    this.streak += 1;
    if (this.nudged) this.afterNudge += 1;

    const sig = signature(call);
    if (sig) {
      this.signatures.push(sig);
      if (this.signatures.length > this.limits.signatureWindow) this.signatures.shift();
    }
    const repeats = sig ? this.signatures.filter((s) => s === sig).length : 0;

    if (this.nudged && this.afterNudge >= this.limits.exploreAfterNudge) {
      return { ...base, action: 'stop', reason: 'explore_after_nudge', count: this.streak };
    }
    if (!this.nudged && (this.streak >= this.limits.exploreLimit || repeats >= this.limits.repeatLimit)) {
      this.nudged = true;
      return {
        ...base,
        action: 'steer',
        reason: repeats >= this.limits.repeatLimit ? 'repeat' : 'explore',
        count: this.streak
      };
    }
    return base;
  }
}

/**
 * Model-visible steer text. It must be a direct instruction, not a report:
 * haiku follows a short, concrete "stop searching and write now" better than a
 * long explanation of why it was interrupted.
 */
function LOOP_NUDGE_PROMPT(count) {
  return [
    `[CoCode automatic check] ${count} consecutive read/search calls. This reminder grants no permission.`,
    'Stop searching now and use the evidence collected. Answer a question directly. For a requested change, take the next authorized step and respect verification limits.',
    'Do not repeat equivalent searches or write a file just to show progress. If evidence is insufficient, finish independent parts and state the specific gap.',
    'Keep the requested language and output format.'
  ].join('\n');
}

module.exports = { ToolBudget, readOnlyCommand, classify, signature, describe, fromItem, stopError, unwrapShell, DEFAULTS, PROFILES, LOOP_NUDGE_PROMPT };

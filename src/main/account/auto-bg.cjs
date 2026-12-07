'use strict';

const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');
const { isDangerousCommand } = require('../dangerous-commands.cjs');

/*
 * Long codex commands move to the background on their own, like Claude Code.
 *
 * codex's exec_command returns "Process running with session ID …" after its
 * yield time, but the model can then only poll that session: it cannot stop it,
 * the app does not list it, and models mostly sit polling. So every
 * exec_command the model asks for is run through `bg run`, which behaves exactly
 * like the command until it has run for AUTO_BG_SECONDS, then hands it to a
 * background job (bg output / bg kill, visible in the app) and returns.
 *
 * The rewrite is symmetric. On the way back to codex a call's `cmd` becomes
 *   bgjob run --after 120 --b64 <command in base64>
 * and on the next request the transcript gets the model's own command back, so
 * the model never sees the wrapper and the prompt prefix stays stable.
 * Commands that finish at once (ls, cat, git status …) and interactive ones
 * (tty) are left alone. The Claude channel does the same in its plugin
 * (claude-engine/compat/plugin.mjs); keep the QUICK lists in step.
 */

const AUTO_BG_SECONDS = Math.max(10, Number(process.env.COCODE_AUTO_BG_SECONDS) || 120);
// `bgjob`, not `bg`: zsh and bash run their job-control builtin `bg` instead of a
// program with that name ("no job control in this shell").
const WRAPPED = /^bg(?:job)? run --after \d+ --b64 ([A-Za-z0-9+/=]+)$/;
const SHELL_TOOLS = new Set(['exec_command', 'shell_command']);

const QUICK = new Set(['ls', 'cat', 'head', 'tail', 'pwd', 'echo', 'printf', 'wc', 'grep', 'rg', 'sed', 'awk',
  'which', 'command', 'type', 'stat', 'file', 'date', 'whoami', 'uname', 'printenv', 'jq', 'cut', 'sort',
  'uniq', 'tr', 'basename', 'dirname', 'realpath', 'readlink', 'test', '[', 'true', 'false', 'cd', 'export',
  'mkdir', 'touch', 'cp', 'mv', 'ln', 'chmod', 'diff', 'cmp', 'md5', 'shasum', 'sleep', 'bg', 'bgjob', 'edit']);
const QUICK_GIT = /^(status|diff|log|show|branch|rev-parse|remote|ls-files|blame|grep|add|commit|restore|switch|checkout|stash|tag|config)$/;

function quickCommand(command) {
  const segments = String(command).split(/\|\||&&|[|;\n]/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return true;
  return segments.every((seg) => {
    const words = seg.replace(/^(\w+=\S*\s+)+/, '').split(/\s+/);
    const head = (words[0] || '').split('/').pop();
    if (head === 'git') return QUICK_GIT.test(words[1] || '');
    if (head === 'sleep') return Number(words[1]) <= AUTO_BG_SECONDS / 2;
    return QUICK.has(head);
  });
}

const wrap = (command) => `bgjob run --after ${AUTO_BG_SECONDS} --b64 ${Buffer.from(command, 'utf8').toString('base64')}`;

/** The model's own command behind a wrapped one, or null. */
function unwrap(command) {
  const m = WRAPPED.exec(String(command || ''));
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : null;
}

const commandKey = (name) => (name === 'shell_command' ? 'command' : 'cmd');

/** Arguments JSON with the command wrapped, or null when this call is left alone. */
function wrapArguments(name, args) {
  if (!SHELL_TOOLS.has(name) || typeof args !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(args); } catch (_) { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const key = commandKey(name);
  const command = parsed[key];
  if (typeof command !== 'string' || !command.trim() || parsed.tty === true) return null;
  // Approval rules match the command text: a call asking for escalation or
  // proposing a prefix rule keeps its own command so the rule still fits.
  if (parsed.sandbox_permissions && parsed.sandbox_permissions !== 'use_default') return null;
  if (Array.isArray(parsed.prefix_rule) && parsed.prefix_rule.length) return null;
  if (unwrap(command) !== null || quickCommand(command)) return null;
  // codex rates a command dangerous by reading its text; inside the base64
  // wrapper `rm -rf` slipped past and ran without asking in 完全访问.
  if (isDangerousCommand(command)) return null;
  parsed[key] = wrap(command);
  // shell_command kills the command at timeout_ms; it must outlive the hand-over.
  if (name === 'shell_command') parsed.timeout_ms = Math.max(Number(parsed.timeout_ms) || 0, (AUTO_BG_SECONDS + 60) * 1000);
  return JSON.stringify(parsed);
}

/** Arguments JSON with the model's own command restored, or null when unchanged. */
function restoreArguments(name, args) {
  if (!SHELL_TOOLS.has(name) || typeof args !== 'string' || args.indexOf(' run --after ') === -1) return null;
  let parsed;
  try { parsed = JSON.parse(args); } catch (_) { return null; }
  const key = commandKey(name);
  const original = parsed && unwrap(parsed[key]);
  if (original === null || original === undefined) return null;
  parsed[key] = original;
  return JSON.stringify(parsed);
}

/** Wrap every shell call in a parsed response object. Returns true when it changed something. */
function wrapCalls(value) {
  let changed = false;
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'function_call' && typeof node.arguments === 'string') {
      const next = wrapArguments(node.name, node.arguments);
      if (next) { node.arguments = next; changed = true; }
    }
    for (const key of ['item', 'response', 'output']) if (node[key]) visit(node[key]);
  };
  visit(value);
  return changed;
}

/**
 * Rewrite one SSE event block. `response.function_call_arguments.done` carries
 * the arguments without the tool name, so the name seen in output_item.added
 * for the same item is remembered in `names`.
 */
function wrapEvent(block, names) {
  if (block.indexOf('function_call') === -1) return block;
  const lines = block.split(/\r?\n/);
  const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
  if (!data || data === '[DONE]') return block;
  let parsed;
  try { parsed = JSON.parse(data); } catch (_) { return block; }
  let changed = false;
  if (parsed && parsed.item && parsed.item.type === 'function_call' && parsed.item.id) names.set(parsed.item.id, parsed.item.name);
  if (parsed && parsed.type === 'response.function_call_arguments.done' && typeof parsed.arguments === 'string') {
    const next = wrapArguments(names.get(parsed.item_id), parsed.arguments);
    if (next) { parsed.arguments = next; changed = true; }
  }
  if (wrapCalls(parsed)) changed = true;
  if (!changed) return block;
  const rest = lines.filter((l) => !l.startsWith('data:'));
  return [...rest, `data: ${JSON.stringify(parsed)}`].join('\n');
}

/** Transform for a Responses SSE stream: emits whole events, shell calls wrapped. */
function wrapStream() {
  let pending = '';
  const names = new Map();
  const decoder = new StringDecoder('utf8');
  return new Transform({
    transform(chunk, _enc, done) {
      pending += decoder.write(chunk);
      let out = '';
      for (;;) {
        const m = /\r?\n\r?\n/.exec(pending);
        if (!m) break;
        out += `${wrapEvent(pending.slice(0, m.index), names)}${m[0]}`;
        pending = pending.slice(m.index + m[0].length);
      }
      done(null, out || undefined);
    },
    flush(done) {
      pending += decoder.end();
      done(null, pending ? wrapEvent(pending, names) : undefined);
    }
  });
}

/** Wrap a buffered (non-streaming) JSON response. */
function wrapJson(buffer) {
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));
    return wrapCalls(parsed) ? Buffer.from(JSON.stringify(parsed)) : buffer;
  } catch (_) {
    return buffer;
  }
}

/** Give the model its own commands back in a Responses request body. */
function restoreRequest(buffer) {
  if (!buffer || !buffer.length || buffer.indexOf(' run --after ') === -1) return buffer;
  let body;
  try { body = JSON.parse(buffer.toString('utf8')); } catch (_) { return buffer; }
  if (!body || !Array.isArray(body.input)) return buffer;
  let changed = false;
  for (const item of body.input) {
    if (!item || item.type !== 'function_call') continue;
    const next = restoreArguments(item.name, item.arguments);
    if (next) { item.arguments = next; changed = true; }
  }
  return changed ? Buffer.from(JSON.stringify(body)) : buffer;
}

module.exports = {
  AUTO_BG_SECONDS, quickCommand, wrap, unwrap, wrapArguments, restoreArguments,
  wrapCalls, wrapEvent, wrapStream, wrapJson, restoreRequest
};

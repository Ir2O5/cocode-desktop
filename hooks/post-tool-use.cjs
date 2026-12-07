#!/usr/bin/env node
'use strict';

/**
 * CoCode · PostToolUse spill hook
 *
 * Reads a codex hook payload on stdin. When a tool produced more text than is
 * useful in context, the full output is written to disk and the model receives
 * a short preview plus a file handle instead of the whole thing.
 *
 * Verified against codex 2026-10-23: returning {"decision":"block","reason":...}
 * really does replace what the model sees, and the payload's tool_response is a
 * plain string. `tool_name` here is "Bash" (the model-facing name is exec_command).
 *
 * Runtime knobs come from <CONFIG_DIR>/hooks/config.json, written by the app:
 *   { spill, guard, maxChars, mode, medium }
 *
 * Env overrides (used by the self test):
 *   DSH_SPILL_MAX_CHARS / DSH_SPILL_PREVIEW / DSH_SPILL_TAIL
 *   DSH_SPILL_DIR / DSH_SPILL_MODE / DSH_HOOKS_STATE_DIR
 *
 * Contract: always exit 0 and always print one JSON object. A crashing hook would
 * make every tool call in the session fail.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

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

/** One line per call, so the app can tell "declared" from "actually fired". */
function record(fields) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...fields })}\n`);
  } catch (_) {}
}

const MAX_CHARS = toInt(process.env.DSH_SPILL_MAX_CHARS, 0) || toInt(state().maxChars, 8000);
const HEAD_LINES = toInt(process.env.DSH_SPILL_PREVIEW, 40);
const TAIL_LINES = toInt(process.env.DSH_SPILL_TAIL, 15);
const SPILL_DIR = process.env.DSH_SPILL_DIR || path.join(CONFIG_DIR, 'spills');
const MODE = (process.env.DSH_SPILL_MODE || state().mode || 'block').toLowerCase();

// Keys whose string values are worth showing the model. Anything else (ids,
// timestamps, exit codes) is metadata and would just add noise.
const TEXT_KEYS = new Set([
  'output', 'stdout', 'stderr', 'aggregated_output', 'formatted_output',
  'text', 'content', 'result', 'message', 'diff', 'stdout_text', 'stderr_text'
]);

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      // A runaway payload is not worth buffering past a few MB; we only need to
      // know it is large, not to keep all of it.
      if (buf.length > 32 * 1024 * 1024) process.stdin.destroy();
    });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
    setTimeout(() => resolve(buf), 2000).unref();
  });
}

/** Pull model-visible text out of whatever shape tool_response happens to have. */
function collectText(value, out, depth) {
  if (value == null || depth > 6) return;
  if (typeof value === 'string') {
    if (value) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string') {
      // Prefer known text keys, but keep any long scalar: unknown shapes often
      // still carry the payload.
      if (TEXT_KEYS.has(key) || child.length > 200) out.push(child);
    } else if (Array.isArray(child) || (child && typeof child === 'object')) {
      collectText(child, out, depth + 1);
    }
  }
}

function payloadText(payload) {
  const parts = [];
  for (const key of ['tool_response', 'tool_output', 'response', 'tool_result']) {
    if (payload && payload[key] != null) collectText(payload[key], parts, 0);
  }
  if (!parts.length && payload && typeof payload.output === 'string') parts.push(payload.output);
  return parts.join('\n');
}

function toolName(payload) {
  return String((payload && (payload.tool_name || payload.toolName || payload.tool)) || 'tool');
}

function preview(text, headLines, tailLines) {
  const lines = text.split(/\r?\n/);
  if (lines.length <= headLines + tailLines + 5) return null; // not worth a preview
  let head = lines.slice(0, headLines).join('\n');
  let tail = lines.slice(-tailLines).join('\n');
  // Minified files and long log lines can blow the preview budget on their own.
  const cap = 2000;
  if (head.length > cap) head = `${head.slice(0, cap)}\n[line truncated]`;
  if (tail.length > cap) tail = `[line truncated]\n${tail.slice(-cap)}`;
  return {
    head,
    tail,
    omitted: lines.length - headLines - tailLines,
    total: lines.length
  };
}

function spill(text) {
  fs.mkdirSync(SPILL_DIR, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  // Local time, so the filename matches what the user sees in Finder.
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);
  const file = path.join(SPILL_DIR, `spill-${stamp}-${hash}.txt`);
  fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
  return file;
}

function shellQuote(p) {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

/** Model-facing message. Written as a contract, not as a UI notice. */
function buildMessage(file, text, info, name, totalLines) {
  const sizeKb = (Buffer.byteLength(text, 'utf8') / 1024).toFixed(1);
  const lines = [
    `[output spilled] ${name} returned ${text.length.toLocaleString('en-US')} characters ` +
    `(${sizeKb} KB, ${totalLines.toLocaleString('en-US')} lines), above the ${MAX_CHARS.toLocaleString('en-US')}-character inline limit.`,
    `Full output is saved as plain text at: ${file}`,
    'Line numbers in that file are the real ones; the excerpts below are only samples.',
    ''
  ];
  if (info) {
    lines.push(`--- first ${Math.min(HEAD_LINES, totalLines)} lines ---`, info.head, '');
    lines.push(`... ${info.omitted} lines omitted ...`, '');
    lines.push(`--- last ${Math.min(TAIL_LINES, totalLines)} lines ---`, info.tail, '');
    lines.push(
      '--- end of preview ---',
      'Inspect the file with targeted commands instead of re-running the command:',
      `  rg -n "error|failed|warning" ${shellQuote(file)}`,
      `  sed -n '120,180p' ${shellQuote(file)}`,
      'Do not re-run the command to obtain the full output.'
    );
  } else {
    // Few but very long lines (minified output, single-line JSON).
    lines.push(
      'The output has too few lines for a line-based preview.',
      'Slice it by bytes or pattern instead of re-running the command:',
      `  rg -o ".{0,80}error.{0,120}" ${shellQuote(file)}`,
      `  head -c 4000 ${shellQuote(file)}`,
      'Do not re-run the command to obtain the full output.'
    );
  }
  return lines.join('\n');
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch (_) {
    return emit({}); // unparsable payload: stay out of the way
  }

  let text = '';
  try {
    text = payloadText(payload);
  } catch (_) {
    return emit({});
  }

  const name = toolName(payload);
  if (!text || text.length <= MAX_CHARS) {
    record({ event: 'PostToolUse', tool: name, spilled: false, chars: text.length });
    return emit({});
  }

  let file;
  try {
    file = spill(text);
  } catch (err) {
    record({ event: 'PostToolUse', tool: name, spilled: false, error: err.message });
    // Disk full / permissions: tell the model rather than pretending all is well.
    return emit({
      hookSpecificOutput: {
        additionalContext: `[output spilled] Output was ${text.length} characters and could not be saved (${err.message}). Re-run with a narrower filter.`
      }
    });
  }

  const info = preview(text, HEAD_LINES, TAIL_LINES);
  const totalLines = text.split(/\r?\n/).length;
  const message = buildMessage(file, text, info, name, totalLines);
  record({ event: 'PostToolUse', tool: name, spilled: true, chars: text.length, file });

  if (MODE === 'context') {
    return emit({ hookSpecificOutput: { additionalContext: message } });
  }
  // "block" replaces what the model sees with `reason`. This is the spill.
  return emit({ decision: 'block', reason: message });
}

main().catch(() => emit({}));

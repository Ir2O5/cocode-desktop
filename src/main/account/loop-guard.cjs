'use strict';

/*
 * Gemini-only loop guard.
 *
 * The Antigravity-backed gateway serialises free-form tool calls as JSON, and
 * environment errors (sandbox, permission) can send Gemini 3.8 into a long
 * reasoning loop instead of stopping. Gemini CLI solves this with a detector that
 * injects a "take a step back" message after repeated identical actions and
 * terminates on the second strike; we mirror the useful part here.
 *
 * Before forwarding a Responses request we inspect the transcript. When the same
 * tool call + result repeats, we append a developer directive. GPT/Claude requests
 * pass through untouched.
 */

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const REPEAT_LIMIT = 3; // identical call+result in a row
const PERMISSION_LIMIT = 2; // permission errors never resolve by retrying
const STOP_LIMIT = 5; // second strike: tell the model to stop entirely
// Deliberately narrow. A bare `sandbox` matched file names (`.sandbox_migration`),
// catalog text and the permissions preamble, so two successful `ls` calls in a row
// looked like two permission failures and the model was told to stop for good.
const PERMISSION_RE = /Operation not permitted|Permission denied|approval policy is Never|EPERM|EACCES|not authorized|sandbox (?:denied|blocked|violation|failure)/i;
// exec_command reports the exit status in its own header; a zero exit means the
// command worked, whatever words appear in its output.
const EXIT_RE = /Process exited with code (-?\d+)/;

function textOf(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

/** Pair function/custom tool calls with their outputs, in transcript order. */
function collectResults(input) {
  const calls = new Map();
  const results = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type;
    if ((type === 'function_call' || type === 'custom_tool_call') && item.call_id) {
      calls.set(item.call_id, {
        name: item.name || type,
        args: textOf(type === 'custom_tool_call' ? item.input : item.arguments)
      });
    } else if ((type === 'function_call_output' || type === 'custom_tool_call_output') && item.call_id) {
      const call = calls.get(item.call_id) || { name: type, args: '' };
      const output = textOf(item.output);
      const exit = EXIT_RE.exec(output);
      results.push({
        name: call.name,
        args: call.args,
        output,
        // null when the tool does not report an exit code (MCP, custom tools).
        exitCode: exit ? Number(exit[1]) : null
      });
    }
  }
  return results;
}

/** Count the trailing run of identical call+result pairs, and permission failures. */
function detectLoop(input) {
  const results = collectResults(input);
  if (!results.length) return { loop: false };
  const sig = (r) => `${r.name}\u0000${r.args.slice(0, 400)}\u0000${r.output.slice(0, 400)}`;
  const last = results[results.length - 1];
  const lastSig = sig(last);
  let count = 0;
  for (let i = results.length - 1; i >= 0 && sig(results[i]) === lastSig; i--) count++;

  // Permission/sandbox failures never resolve by retrying, even when the model
  // changes the command each time (the real Gemini 3.8 failure mode).
  let permRun = 0;
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i];
    if (r.exitCode === 0) break; // the command succeeded; its output is just output
    if (!PERMISSION_RE.test(r.output)) break;
    permRun++;
  }

  if (permRun >= PERMISSION_LIMIT) {
    return { loop: true, count: permRun, permission: true, name: last.name, output: last.output };
  }
  return { loop: count >= REPEAT_LIMIT, count, permission: false, name: last.name, output: last.output };
}

function directive(hit) {
  const snippet = hit.output.replace(/\s+/g, ' ').slice(0, 300);
  if (hit.count >= STOP_LIMIT) {
    return `System: loop confirmed — the same tool call and result have repeated ${hit.count} times (${hit.name}). Stop now. Do not call any more tools. Report the exact command, the exact error, and what you already tried; then ask the user for the one change needed.`;
  }
  if (hit.permission) {
    // "Stop immediately" used to end the turn: the model read it as an instruction
    // and refused to touch any tool again, even after the user granted access.
    // Name the failure, ask for a different route, and leave the decision to the user.
    return `System: the last ${hit.count} tool calls failed with a permission or sandbox error (${hit.name}): "${snippet}". Repeating the same call will not change that. Do not retry it. Either take a different route that stays inside the workspace, or tell the user exactly which command failed and which permission or path needs to change. Continue with any other part of the task that does not need it.`;
  }
  return `System: potential loop — the same tool call and result have repeated ${hit.count} times (${hit.name}): "${snippet}". Take a step back. Do not repeat it again. Either change approach once, or stop and report the exact error and what you tried.`;
}

/** Returns the original buffer unless a Gemini loop is detected. */
function guardBody(buffer, contentType) {
  if (!buffer || !buffer.length || buffer.length > MAX_BODY_BYTES) return buffer;
  if (contentType && !/json/i.test(contentType)) return buffer;
  // Cheap prefilter: GPT/Claude requests never pay for a JSON parse.
  if (!buffer.includes('gemini')) return buffer;
  let body;
  try {
    body = JSON.parse(buffer.toString('utf8'));
  } catch (_) {
    return buffer;
  }
  if (!body || typeof body !== 'object') return buffer;
  if (!/gemini/i.test(String(body.model || ''))) return buffer;
  if (!Array.isArray(body.input)) return buffer;
  const hit = detectLoop(body.input);
  if (!hit.loop) return buffer;
  // The directive rides along in the transcript, so an injected one from an earlier
  // turn is still there. Re-injecting every request piles up "stop" messages.
  const tail = body.input[body.input.length - 1];
  const tailText = tail && Array.isArray(tail.content) ? tail.content.map((c) => (c && c.text) || '').join('') : '';
  if (/^System: (?:the last \d+ tool calls failed|loop confirmed|potential loop)/.test(tailText)) return buffer;
  console.log(`[loop-guard] ${hit.permission ? 'permission' : 'repeat'} loop x${hit.count} (${hit.name}); injected stop directive`);
  body.input = [...body.input, { role: 'developer', content: [{ type: 'input_text', text: directive(hit) }] }];
  return Buffer.from(JSON.stringify(body));
}

module.exports = { detectLoop, guardBody, directive, PERMISSION_RE, REPEAT_LIMIT, PERMISSION_LIMIT, STOP_LIMIT };

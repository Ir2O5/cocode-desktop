'use strict';

/*
 * Keep a Responses request protocol-valid: every tool call needs its result.
 *
 * Chat Completions (and every gateway that translates Responses into it)
 * requires each `tool_call_id` of an assistant message to be answered by a
 * `tool` message. Codex re-sends the whole transcript every turn, so a single
 * call without its output fails the entire turn with
 *
 *   400 insufficient tool messages following tool_calls message
 *
 * Measured 2026-11-14 on Deepseek-v4.1-flash (FB-1114-55FF2B): the rollout
 * still held every output, yet the request that died carried a screenshot-heavy
 * tool batch. A placeholder result keeps the transcript valid and tells the
 * model the call produced nothing, which is the truth after an interruption.
 * The repair is idempotent and touches only orphaned calls, so paired requests
 * stay byte-identical (prompt caching unaffected).
 */

const OUTPUT_TYPE = {
  function_call: 'function_call_output',
  custom_tool_call: 'custom_tool_call_output'
};
const RESULT_TYPES = new Set(Object.values(OUTPUT_TYPE));

const PLACEHOLDER = '…[no result was recorded for this tool call; it was interrupted]';

const callIdOf = (item) => {
  const id = item && (item.call_id || item.id);
  return typeof id === 'string' ? id.trim() : '';
};

/**
 * Give every orphaned tool call an empty result.
 *
 * A batch is the run of call items emitted by one assistant message, followed
 * by the run of result items that answer them. Placeholders go at the end of
 * that result run, so the answers stay contiguous — an upstream rejects a user
 * or assistant message wedged between a call and its result.
 *
 * @param {Buffer} buffer  raw Responses request body
 * @returns {{ buffer: Buffer, repaired: Array<{call_id: string, name: string, type: string, after: string}> }}
 */
function repairToolCalls(buffer) {
  if (!buffer || !buffer.length) return { buffer, repaired: [] };
  const text = buffer.toString('utf8');
  if (!text.includes('"function_call"') && !text.includes('"custom_tool_call"')) {
    return { buffer, repaired: [] };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch (_) {
    return { buffer, repaired: [] };
  }
  if (!body || !Array.isArray(body.input)) return { buffer, repaired: [] };

  const items = body.input;
  const repaired = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !OUTPUT_TYPE[item.type]) continue;

    const batch = [];
    while (i < items.length && items[i] && OUTPUT_TYPE[items[i].type]) {
      batch.push(items[i]);
      i += 1;
    }
    // Results answering this batch run until the next non-result item.
    const results = new Set();
    let end = i;
    while (end < items.length && items[end] && RESULT_TYPES.has(items[end].type)) {
      results.add(callIdOf(items[end]));
      end += 1;
    }

    const missing = batch.filter((call) => {
      const id = callIdOf(call);
      return id && !results.has(id);
    });
    if (!missing.length) {
      i = end - 1;
      continue;
    }

    const after = end < items.length && items[end] ? String(items[end].type || 'end') : 'end';
    const placeholders = missing.map((call) => {
      const id = callIdOf(call);
      repaired.push({ call_id: id, name: String(call.name || ''), type: call.type, after });
      return {
        type: OUTPUT_TYPE[call.type],
        call_id: id,
        output: PLACEHOLDER
      };
    });
    items.splice(end, 0, ...placeholders);
    i = end + placeholders.length - 1;
  }

  if (!repaired.length) return { buffer, repaired };
  return { buffer: Buffer.from(JSON.stringify(body), 'utf8'), repaired };
}

module.exports = { repairToolCalls, PLACEHOLDER };

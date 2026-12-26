'use strict';

/*
 * GPT subscription replies can use ChatGPT's built-in web search. When the
 * request carries a `web_search` tool, the backend answers with real
 * `url_citation` annotations and inline Markdown links. Without it the model
 * sometimes imitates ChatGPT's private `turn…view…` citation syntax instead,
 * which has no URL behind it. Add the built-in tool for GPT-family models so
 * the answer cites real sources; leave every other provider untouched.
 */

// Only models whose subscription backend accepts the built-in tool. Older
// GPT/o-series deployments reject it, so they keep their current behaviour.
const GPT_FAMILY = /^(?:codex\/)?(?:gpt-6|gpt-5\.[5-9])(?:[-./]|$)/i;

function isGptModel(model) {
  return GPT_FAMILY.test(String(model || ''));
}

function hasWebSearch(tools) {
  return Array.isArray(tools) && tools.some((tool) => tool && (
    tool.type === 'web_search' || tool.type === 'web_search_preview'
  ));
}

/**
 * Responses Lite carries its tools in an `additional_tools` input item and
 * requires the request to omit a top-level `tools` array. Mixing one in makes
 * strict Codex backends reject the whole turn, so leave the native shape alone;
 * code-mode models still reach the `websearch` CLI through `exec_command`.
 */
function hasAdditionalTools(body) {
  return Array.isArray(body && body.input)
    && body.input.some((item) => item && item.type === 'additional_tools');
}

/**
 * @param {Buffer|undefined} buffer raw /responses body
 * @param {string} model model name from the body
 * @returns {Buffer|undefined} the original buffer when nothing needs to change
 */
function ensureWebSearch(buffer, model) {
  if (!buffer || !buffer.length || !isGptModel(model)) return buffer;
  let body;
  try {
    body = JSON.parse(buffer.toString('utf8'));
  } catch (_) {
    return buffer;
  }
  if (!body || typeof body !== 'object' || hasWebSearch(body.tools) || hasAdditionalTools(body)) return buffer;
  body.tools = [...(Array.isArray(body.tools) ? body.tools : []), { type: 'web_search' }];
  return Buffer.from(JSON.stringify(body), 'utf8');
}

module.exports = { ensureWebSearch, isGptModel, hasWebSearch, hasAdditionalTools };

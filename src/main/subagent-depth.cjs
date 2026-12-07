'use strict';

const { CONTRACT_MARK } = require('./subagent-contract.cjs');

/*
 * Hard depth limit for the Codex channel.
 *
 * Codex 0.162's multi-agent v2 hands every child the same `spawn_agent` tool
 * its parent has, and `agents.max_depth` is not enforced there (measured with a
 * mock upstream: a grandchild was created with max_depth = 0, 1 and 2; a role
 * file that switches multi_agent off did not help either). The proxy sits
 * between Codex and the model, so it removes the tool from requests that belong
 * to a delegated child. Recognition is by the identity contract CoCode injects
 * into every child (subagent_developer_instructions, or embedded in a custom
 * role file), which only ever sits in a system/developer message — never in
 * the parent's own request, even when a tool result happens to quote it.
 */

const SPAWN = 'spawn_agent';

function messageText(item) {
  if (!item || item.type !== 'message' || !['system', 'developer'].includes(item.role)) return '';
  if (typeof item.content === 'string') return item.content;
  return Array.isArray(item.content)
    ? item.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
    : '';
}

function isChildRequest(body) {
  return Array.isArray(body?.input) && body.input.some((item) => messageText(item).includes(CONTRACT_MARK));
}

const isSpawn = (tool) => tool?.type === 'function' && typeof tool.name === 'string'
  && (tool.name === SPAWN || tool.name.endsWith(`__${SPAWN}`));

/**
 * Remove `spawn_agent` from a Responses request that belongs to a child.
 * Both shapes are handled: namespaced (`collaboration` group) and flat.
 * @returns {{ buffer: Buffer, stripped: boolean }}
 */
function restrictChildTools(buffer) {
  if (!buffer?.length || !buffer.includes(CONTRACT_MARK) || !buffer.includes(SPAWN)) return { buffer, stripped: false };
  let body;
  try { body = JSON.parse(buffer.toString('utf8')); } catch (_) { return { buffer, stripped: false }; }
  if (!Array.isArray(body?.tools) || !isChildRequest(body)) return { buffer, stripped: false };
  let stripped = false;
  const tools = [];
  for (const tool of body.tools) {
    if (tool?.type === 'namespace' && Array.isArray(tool.tools)) {
      const kept = tool.tools.filter((sub) => sub?.name !== SPAWN);
      if (kept.length !== tool.tools.length) {
        stripped = true;
        if (kept.length) tools.push({ ...tool, tools: kept });
        continue;
      }
    } else if (isSpawn(tool)) {
      stripped = true;
      continue;
    }
    tools.push(tool);
  }
  if (!stripped) return { buffer, stripped: false };
  return { buffer: Buffer.from(JSON.stringify({ ...body, tools })), stripped: true };
}

module.exports = { restrictChildTools, isChildRequest };

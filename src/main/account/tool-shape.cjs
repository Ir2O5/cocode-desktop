'use strict';

const crypto = require('crypto');
const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');

/*
 * Tool-shape adapter for third-party channels.
 *
 * codex 0.162 sends MCP tools (and the v1 sub-agent tools) to the Responses API
 * grouped as
 *
 *   { "type": "namespace", "name": "mcp__probe", "tools": [{ "type": "function", "name": "echo", ... }] }
 *
 * and expects calls back as { "type": "function_call", "namespace": "mcp__probe", "name": "echo" }.
 * Only OpenAI's own API understands that shape. Gateways that translate
 * Responses into Chat Completions / Gemini / Anthropic drop the namespace (or the
 * whole group), so the model either never sees the connector's tools or calls
 * `mcp__probe__echo`, which codex rejects with "unsupported call". Measured on
 * 0.162 with a mock upstream: the flat name fails, the namespaced form runs.
 *
 * The proxy therefore flattens every namespace into plain function tools named
 * `<namespace>__<tool>` on the way out, rewrites earlier namespaced calls in the
 * transcript the same way, and puts the namespace back on every function call in
 * the response before codex sees it. The same compatibility path makes
 * delegated task text readable to third-party adapters. OpenAI models keep
 * the native shape (see gateway-proxy.cjs).
 */

const MAX_NAME = 64; // OpenAI, Anthropic and Gemini all cap function names at 64.
const MAIL_TOOLS = new Set(['spawn_agent', 'followup_task', 'send_message']);

// A CoCode child may use a different provider from its parent. Negotiate a
// portable text field at send time, before a provider seals the explicit brief.
// Never change other fields, model reasoning or stored native messages.
function portableMailTools(tools) {
  let changed = false;
  for (const tool of Array.isArray(tools) ? tools : []) {
    const ns = tool?.type === 'namespace' && tool.name === 'collaboration';
    for (const fn of ns ? (Array.isArray(tool.tools) ? tool.tools : []) : [tool]) {
      const name = fn?.name;
      if (fn?.type !== 'function' || typeof name !== 'string') continue;
      if (!(ns ? MAIL_TOOLS.has(name) : name.startsWith('collaboration__') && MAIL_TOOLS.has(name.slice('collaboration__'.length)))) continue;
      const message = fn.parameters?.properties?.message;
      if (message?.type === 'string' && message.encrypted === true) {
        delete message.encrypted;
        changed = true;
      }
    }
  }
  return changed;
}

const NATIVE_MAIL_TOOLS = new Set(['spawn_agent', 'send_message', 'followup_task']);

/**
 * Codex talks to the local proxy as a custom provider and therefore advertises
 * the collaboration tools in their plaintext form (no `encrypted` marker).
 * OpenAI's Responses API reserves these names and rejects any other shape:
 * "Function 'collaboration.followup_task' is reserved for use by this model and
 * must match the configured schema." Put the native annotation back before a
 * request reaches an OpenAI-family upstream; third-party channels keep plaintext.
 */
function restoreNativeMailTools(tools) {
  let changed = false;
  for (const tool of Array.isArray(tools) ? tools : []) {
    const ns = tool?.type === 'namespace' && tool.name === 'collaboration';
    for (const fn of ns ? (Array.isArray(tool.tools) ? tool.tools : []) : [tool]) {
      const name = fn?.name;
      if ((fn?.type && fn.type !== 'function') || typeof name !== 'string') continue;
      const bare = ns ? name : (name.startsWith('collaboration__') ? name.slice('collaboration__'.length) : null);
      if (!bare || !NATIVE_MAIL_TOOLS.has(bare)) continue;
      const message = fn.parameters?.properties?.message;
      if (message?.type !== 'string' || message.encrypted === true) continue;
      message.encrypted = true;
      changed = true;
    }
  }
  return changed;
}

/** Top-level tools plus the Responses Lite `additional_tools` input item. */
function requestToolArrays(body) {
  const arrays = [];
  if (Array.isArray(body && body.tools)) arrays.push(body.tools);
  if (Array.isArray(body && body.input)) {
    for (const item of body.input) {
      if (item && item.type === 'additional_tools' && Array.isArray(item.tools)) arrays.push(item.tools);
    }
  }
  return arrays;
}

const COLLAB_NAMESPACE = 'collaboration';
// OpenAI reserves the `collaboration` namespace and validates its tool schemas
// byte for byte, which also makes the server encrypt every task message. A
// third-party child cannot read that ciphertext. Renaming the namespace on the
// OpenAI wire keeps the tools ordinary functions, so arguments stay plaintext;
// `restoreCollaborationAlias` puts the real namespace back for codex.
const COLLAB_ALIAS = 'cocode_collaboration';

function isCollaborationMail(name) {
  return NATIVE_MAIL_TOOLS.has(name);
}

/**
 * Alias the collaboration namespace for an OpenAI-family request and make the
 * three message fields portable. Historical calls are rewritten the same way so
 * the transcript and the advertised tools agree.
 * @returns {{ buffer: Buffer, changed: boolean }}
 */
function aliasCollaborationRequest(buffer) {
  if (!buffer?.length || !buffer.includes('collaboration')) return { buffer, changed: false };
  let body;
  try { body = JSON.parse(buffer.toString('utf8')); } catch (_) { return { buffer, changed: false }; }
  if (!body || typeof body !== 'object') return { buffer, changed: false };
  let changed = false;
  let aliased = false;
  for (const tools of requestToolArrays(body)) {
    changed = portableMailTools(tools) || changed;
    for (const tool of tools) {
      if (tool?.type === 'namespace' && tool.name === COLLAB_NAMESPACE) {
        tool.name = COLLAB_ALIAS;
        aliased = true;
        changed = true;
      }
    }
  }
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'function_call' && node.namespace === COLLAB_NAMESPACE) {
      node.namespace = COLLAB_ALIAS;
      delete node.encrypted_function_args;
      aliased = true;
      changed = true;
    }
    for (const key of ['item', 'response', 'output']) if (node[key]) visit(node[key]);
  };
  visit(body.input);
  const choice = body.tool_choice;
  if (choice && typeof choice === 'object' && choice.namespace === COLLAB_NAMESPACE) {
    choice.namespace = COLLAB_ALIAS;
    aliased = true;
    changed = true;
  }
  if (!changed) return { buffer, changed: false };
  return { buffer: Buffer.from(JSON.stringify(body)), changed: true, aliased };
}

/**
 * Put the real collaboration namespace back on a model response and mark the
 * three message tools as direct plaintext. Codex switches to
 * `AgentMessage::Plaintext` when `encrypted_function_args` is an empty list, so
 * the task text stays readable for a child on any provider.
 */
function restoreCollaborationAlias(value) {
  let changed = false;
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'function_call' && node.namespace === COLLAB_ALIAS) {
      node.namespace = COLLAB_NAMESPACE;
      if (isCollaborationMail(node.name)) node.encrypted_function_args = [];
      changed = true;
    }
    for (const key of ['item', 'response', 'output']) if (node[key]) visit(node[key]);
  };
  visit(value);
  return changed;
}

/**
 * Restore the reserved collaboration tool schema on an OpenAI-family request.
 * Kept as a fallback for a request that carries no namespaced collaboration
 * tools to alias.
 * @returns {{ buffer: Buffer, changed: boolean }}
 */
function restoreNativeSchema(buffer) {
  if (!buffer?.length || !buffer.includes('collaboration')) return { buffer, changed: false };
  let body;
  try { body = JSON.parse(buffer.toString('utf8')); } catch (_) { return { buffer, changed: false }; }
  if (!body || typeof body !== 'object') return { buffer, changed: false };
  let changed = false;
  for (const tools of requestToolArrays(body)) changed = restoreNativeMailTools(tools) || changed;
  if (!changed) return { buffer, changed: false };
  return { buffer: Buffer.from(JSON.stringify(body)), changed: true };
}

function flatName(namespace, name) {
  const joined = namespace.endsWith('_') ? `${namespace}${name}` : `${namespace}__${name}`;
  const safe = joined.replace(/[^A-Za-z0-9_-]/g, '_');
  if (safe.length <= MAX_NAME) return safe;
  const tag = crypto.createHash('sha1').update(joined).digest('hex').slice(0, 8);
  return `${safe.slice(0, MAX_NAME - 9)}_${tag}`;
}

/** Gateways sometimes normalise names (hyphens → underscores, case). Match loosely as a fallback. */
const loose = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, '_');

class ToolMap {
  constructor() {
    this.exact = new Map();
    this.fuzzy = new Map();
  }

  add(namespace, name) {
    const flat = flatName(namespace, name);
    const target = { namespace, name };
    this.exact.set(flat, target);
    this.fuzzy.set(loose(flat), target);
    return flat;
  }

  get size() {
    return this.exact.size;
  }

  lookup(flat) {
    if (typeof flat !== 'string') return null;
    return this.exact.get(flat) || this.fuzzy.get(loose(flat)) || null;
  }
}

/**
 * Adapt a Responses request body for third-party models.
 * @returns {{ buffer: Buffer, map: ToolMap|null }} map is null when no tools need name restoration.
 */
function shapeRequest(buffer) {
  if (!buffer?.length || (!buffer.includes('"namespace"') && !buffer.includes('"agent_message"') && !buffer.includes('"encrypted"'))) {
    return { buffer, map: null };
  }
  let body;
  try {
    body = JSON.parse(buffer.toString('utf8'));
  } catch (_) {
    return { buffer, map: null };
  }
  if (!body || typeof body !== 'object') return { buffer, map: null };

  const map = new ToolMap();
  let changed = portableMailTools(body.tools);
  let unreadableMail = false;
  if (Array.isArray(body.tools)) {
    const tools = [];
    for (const tool of body.tools) {
      if (!tool || tool.type !== 'namespace' || !Array.isArray(tool.tools)) {
        tools.push(tool);
        continue;
      }
      for (const sub of tool.tools) {
        if (!sub || !sub.name || (sub.type && sub.type !== 'function')) continue;
        const name = map.add(tool.name, sub.name);
        const description = sub.description || tool.description || undefined;
        tools.push({ ...sub, type: 'function', name, ...(description ? { description } : {}) });
      }
    }
    body.tools = tools;
  }

  // Earlier calls in the transcript must use the same flat names, or the model
  // sees a history full of tools that no longer exist.
  if (Array.isArray(body.input)) {
    const latest = body.input.findLast((item) => item?.type === 'agent_message' || item?.role === 'user');
    for (const item of body.input) {
      if (item && item.type === 'function_call' && typeof item.namespace === 'string' && item.name) {
        item.name = map.add(item.namespace, item.name);
        delete item.namespace;
      }
      // Codex puts the plaintext brief in an encrypted_content part of the
      // agent message. Chat adapters read the header but skip that part.
      if (item?.type === 'agent_message' && Array.isArray(item.content)) {
        item.content = item.content.map((part) => {
          if (part?.type !== 'encrypted_content' || typeof part.encrypted_content !== 'string') return part;
          changed = true;
          if (!looksLikePlaintext(part.encrypted_content)) {
            if (item === latest) unreadableMail = true;
            return { type: 'input_text', text: '[Earlier encrypted agent message unavailable on this channel.]' };
          }
          return { type: 'input_text', text: part.encrypted_content };
        });
      }
    }
  }

  const choice = body.tool_choice;
  if (choice && typeof choice === 'object' && typeof choice.namespace === 'string' && choice.name) {
    choice.name = map.add(choice.namespace, choice.name);
    delete choice.namespace;
  }

  if (unreadableMail) return { buffer, map: null, unreadableMail: true };
  if (!map.size && !changed) return { buffer, map: null };
  return { buffer: Buffer.from(JSON.stringify(body)), map: map.size ? map : null };
}

function isSpawnCall(item) {
  return item?.type === 'function_call' && item.namespace === 'collaboration' && item.name === 'spawn_agent';
}

function normalizeSpawnArguments(args, resolveModel) {
  if (typeof args !== 'string') return args;
  let parsed;
  try { parsed = JSON.parse(args); } catch (_) { return args; }
  if (typeof parsed?.model !== 'string' || !parsed.model.trim()) return args;
  const model = resolveModel(parsed.model);
  return model && model !== parsed.model ? JSON.stringify({ ...parsed, model }) : args;
}

/** Restore namespaced calls and resolve spawn_agent model shorthand against the catalog. */
function restore(value, map, resolveSpawnModel, aliasCollab) {
  let changed = false;
  // The alias must be gone before spawn_agent model shorthands are resolved:
  // isSpawnCall only matches the real `collaboration` namespace.
  if (aliasCollab && restoreCollaborationAlias(value)) changed = true;
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (map && node.type === 'function_call' && !node.namespace) {
      const hit = map.lookup(node.name);
      if (hit) {
        node.name = hit.name;
        node.namespace = hit.namespace;
        changed = true;
      }
    }
    if (resolveSpawnModel && isSpawnCall(node)) {
      const next = normalizeSpawnArguments(node.arguments, resolveSpawnModel);
      if (next !== node.arguments) {
        node.arguments = next;
        changed = true;
      }
    }
    for (const key of ['item', 'response', 'output']) if (node[key]) visit(node[key]);
  };
  visit(value);
  return changed;
}

/** Rewrite one SSE event block (without its trailing blank line). */
function restoreEvent(block, map, resolveSpawnModel, spawnItems, aliasCollab) {
  if (block.indexOf('function_call') === -1) return block;
  const lines = block.split(/\r?\n/);
  const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
  if (!data || data === '[DONE]') return block;
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch (_) {
    return block;
  }
  let changed = restore(parsed, map, resolveSpawnModel, aliasCollab);
  if (resolveSpawnModel) {
    const item = parsed?.item;
    // Arguments-only events have no tool name; only rewrite a known spawn item.
    if (item?.id && isSpawnCall(item)) spawnItems?.add(item.id);
    if (parsed?.type === 'response.function_call_arguments.done' && spawnItems?.has(parsed.item_id)) {
      const next = normalizeSpawnArguments(parsed.arguments, resolveSpawnModel);
      if (next !== parsed.arguments) {
        parsed.arguments = next;
        changed = true;
      }
    }
  }
  if (!changed) return block;
  const rest = lines.filter((l) => !l.startsWith('data:'));
  return [...rest, `data: ${JSON.stringify(parsed)}`].join('\n');
}

/** Transform stream for an SSE response: emits whole events with completed calls restored. */
function restoreStream(map, resolveSpawnModel, aliasCollab) {
  let pending = '';
  const spawnItems = resolveSpawnModel ? new Set() : null;
  // StringDecoder keeps a multi-byte character that straddles two chunks whole.
  const decoder = new StringDecoder('utf8');
  return new Transform({
    transform(chunk, _enc, done) {
      pending += decoder.write(chunk);
      let out = '';
      for (;;) {
        const m = /\r?\n\r?\n/.exec(pending);
        if (!m) break;
        out += `${restoreEvent(pending.slice(0, m.index), map, resolveSpawnModel, spawnItems, aliasCollab)}${m[0]}`;
        pending = pending.slice(m.index + m[0].length);
      }
      done(null, out || undefined);
    },
    flush(done) {
      pending += decoder.end();
      done(null, pending ? restoreEvent(pending, map, resolveSpawnModel, spawnItems, aliasCollab) : undefined);
    }
  });
}

/** Rewrite a buffered (non-streaming) JSON response. */
function restoreJson(buffer, map, resolveSpawnModel, aliasCollab) {
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));
    return restore(parsed, map, resolveSpawnModel, aliasCollab) ? Buffer.from(JSON.stringify(parsed)) : buffer;
  } catch (_) {
    return buffer;
  }
}

const ENCRYPTED_LOOK = /^[A-Za-z0-9+/=_-]{80,}$/;

/**
 * Codex 0.162 sometimes labels ordinary plaintext as an encrypted content part
 * (measured in MultiAgentV2 child assignments and child results). OpenAI's own
 * endpoint rejects that with "Encrypted function output content could not be
 * decrypted or decoded", so a GPT child or parent fails even though the text is
 * readable. Convert the plaintext form to input_text; leave real opaque
 * ciphertext untouched for the model that owns it.
 */
function looksLikePlaintext(value) {
  if (typeof value !== 'string' || !value) return false;
  if (ENCRYPTED_LOOK.test(value.trim())) return false;
  if (/[\s\u4e00-\u9fff]/.test(value)) return true;
  if (value.length < 80) return true;
  return !ENCRYPTED_LOOK.test(value);
}

function normalizeContentPart(part) {
  if (part && part.type === 'encrypted_content' && looksLikePlaintext(part.encrypted_content)) {
    return { type: 'input_text', text: part.encrypted_content };
  }
  return part;
}

/** Rewrite plaintext-in-encrypted agent messages and function outputs on any Responses request. */
function normalizeAgentMessages(buffer) {
  if (!buffer?.length) return { buffer, changed: false };
  const mailTools = buffer.includes('"encrypted"') && buffer.includes('collaboration');
  // Avoid parsing ordinary reasoning-heavy turns: only agent handoffs and tool
  // results carry the malformed plaintext-in-encrypted form.
  if (!mailTools && (!buffer.includes('encrypted_content') || (!buffer.includes('"agent_message"')
    && !buffer.includes('"function_call_output"')
    && !buffer.includes('"custom_tool_call_output"')))) return { buffer, changed: false };
  let body;
  try { body = JSON.parse(buffer.toString('utf8')); } catch (_) { return { buffer, changed: false }; }
  if (!body || typeof body !== 'object') return { buffer, changed: false };
  let changed = false;
  if (Array.isArray(body.input)) body.input = body.input.map((item) => {
    if (!item || typeof item !== 'object') return item;
    if (item.type === 'agent_message' && Array.isArray(item.content)) {
      const content = item.content.map(normalizeContentPart);
      if (content.some((part, i) => part !== item.content[i])) { changed = true; return { ...item, content }; }
    }
    if ((item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output)) {
      const output = item.output.map(normalizeContentPart);
      if (output.some((part, i) => part !== item.output[i])) { changed = true; return { ...item, output }; }
    }
    return item;
  });
  return changed ? { buffer: Buffer.from(JSON.stringify(body)), changed: true } : { buffer, changed: false };
}

module.exports = { flatName, shapeRequest, normalizeAgentMessages, restoreNativeSchema, aliasCollaborationRequest, restoreCollaborationAlias, restore, restoreEvent, restoreStream, restoreJson, ToolMap };

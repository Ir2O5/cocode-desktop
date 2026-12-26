'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { CONFIG_DIR, CODEX_HOME, writeFileAtomic } = require('./paths.cjs');
const { FAMILIES, MODEL_EFFORT_LEVELS, MODEL_DEFAULT_EFFORTS, familyOf, instructionsFor, catalogInstructionsFor, catalogFor } = require('./model-profiles.cjs');
const { catalogRoutes } = require('./gemini-effort.cjs');
const { resolveThinkingLang, languageDirective } = require('./thinking-language.cjs');
const { loadSettings } = require('./settings.cjs');
const promptStore = require('./prompt-store.cjs');

/*
 * codex only knows context windows for the models in its catalog; any other model
 * is capped at 272K and auto-compaction is clamped to that. To give third-party
 * models their real window we write a catalog (`model_catalog_json`) with one entry
 * per provider model, cloned from a bundled entry so every required field is valid,
 * and with our own provider-neutral system prompt.
 */

const CATALOG_FILE = path.join(CODEX_HOME, 'model_catalog.json');
const TEMPLATE_CACHE = path.join(CONFIG_DIR, 'catalog-template.json');
// Remembers which prompts the current catalog was built from, so an edited
// prompt file forces a rebuild even when the model list did not change.
const STATE_FILE = path.join(CONFIG_DIR, 'catalog-state.json');
// The last real /v1/models answer. The catalog also carries the main and child
// models, so it is not a safe source for "what may a sub-agent use": a
// third-party provider must never be asked for a model it did not offer.
const OFFERED_FILE = path.join(CONFIG_DIR, 'offered-models.json');
const PREFERRED_TEMPLATE = 'gpt-5.5';

/** Find the end of the JSON value starting at `start` (string-aware bracket match). */
function jsonEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function extractBuiltinModels(binary) {
  const buf = fs.readFileSync(binary);
  // The Windows build embeds the catalog with CRLF line endings; matching only
  // the LF form made every Windows catalog build fail, which in turn made the
  // engine restart on every model-list refresh (see syncCatalog).
  let at = buf.indexOf(Buffer.from('{\n  "models": ['));
  if (at === -1) at = buf.indexOf(Buffer.from('{\r\n  "models": ['));
  if (at === -1) throw new Error('bundled model catalog not found in codex binary');
  const text = buf.subarray(at, at + 16 * 1024 * 1024).toString('utf-8');
  const end = jsonEnd(text, 0);
  if (end === -1) throw new Error('bundled model catalog is truncated');
  return JSON.parse(text.slice(0, end)).models;
}

/** Persistent-mode prompts and the 24h budget live in the bundled GPT-6.3 entry. */
function persistentMessagesFrom(models) {
  const out = {};
  for (const model of models) {
    const messages = model && model.model_messages;
    if (!messages || (!messages.persistent_instructions && !messages.persistent_turn_budget)) continue;
    out[model.slug] = {
      ...(messages.persistent_instructions ? { persistent_instructions: messages.persistent_instructions } : {}),
      ...(messages.persistent_turn_budget ? { persistent_turn_budget: messages.persistent_turn_budget } : {})
    };
  }
  return out;
}

/** Ultra sends the bundled model's `multi_agent_reasoning_effort` (Astra: xhigh). */
function multiAgentEffortFrom(models) {
  const out = {};
  for (const model of models) {
    const effort = model && model.multi_agent_reasoning_effort;
    if (typeof effort === 'string' && effort) out[String(model.slug).toLowerCase()] = effort;
  }
  return out;
}

/** Match a picker id or a dated/prefixed alias to its bundled model entry. */
function multiAgentEffortFor(slug, table) {
  const id = String(slug || '').split(/[/:]/).pop().trim().toLowerCase();
  if (!id) return null;
  const match = Object.keys(table)
    .filter((key) => id === key || id.startsWith(`${key}-`))
    .sort((a, b) => b.length - a.length)[0];
  return match ? table[match] : null;
}

/**
 * Every bundled model entry, plus the legacy GPT-5.5 template. The template is
 * only a fallback for ids the binary does not ship: cloning it for a bundled
 * model drops that model's tool mode, Response Lite flag and experimental
 * tools, which changes how Codex drives it.
 */
function loadTemplate(binary) {
  const st = fs.statSync(binary);
  const signature = `${st.size}:${st.mtimeMs}`;
  try {
    const cached = JSON.parse(fs.readFileSync(TEMPLATE_CACHE, 'utf-8'));
    if (cached.signature === signature && cached.entry && cached.entries && cached.persistent && cached.multiAgent) return cached;
  } catch (_) {}
  const models = extractBuiltinModels(binary);
  const entries = Object.fromEntries(models.map((model) => [model.slug, model]));
  const entry = entries[PREFERRED_TEMPLATE] || models[models.length - 1];
  const persistent = persistentMessagesFrom(models);
  const multiAgent = multiAgentEffortFrom(models);
  writeFileAtomic(TEMPLATE_CACHE, JSON.stringify({ signature, entry, entries, persistent, multiAgent }));
  return { entry, entries, persistent, multiAgent };
}

// Tools CoCode's app-server and renderer can service today. Async user
// messages arrive as agentMessage items with delivery="async"; the transcript
// renders them and the user can answer in the composer.
//
// `literature_search_query` stays out for a different reason: codex 0.177.4
// derives a `web.run` schema that its own backend rejects with HTTP 400
// ("Function 'web.run' is reserved for use by this model and must match the
// configured schema", openai/codex#67627). Re-adding it breaks the whole turn,
// including a bare "Reply only OK". This is not a missing CoCode backend.
const SAFE_EXPERIMENTAL_TOOLS = new Set([
  'request_user_input_async',
  'send_message_to_user_async',
  'clock',
  'multi_agent_v2_in_code_mode'
]);

// GPT-6.0/6.1 bundle the old tool name. Codex 0.177.4 exposes the new name,
// and the app-server answers `unsupported call` for the old one, so normalize
// it before filtering. The behaviour is the same async agentMessage.
const EXPERIMENTAL_TOOL_ALIASES = {
  send_user_message_async: 'send_message_to_user_async'
};

// Shorthand families the gateway offers without the bundled model's suffix.
const BUILTIN_ALIASES = {
  'gpt-6.3': 'gpt-6.3-astra',
  'gpt-6.2': 'gpt-6.2-sol',
  'gpt-6.1': 'gpt-6.1-sol',
  'gpt-6.0': 'gpt-6-sol',
  'gpt-6': 'gpt-6-sol',
  'gpt-5.6': 'gpt-5.6-sol'
};

/**
 * Resolve an offered id to the matching bundled entry. Provider prefixes,
 * date snapshots and effort suffixes must not make a sibling inherit another
 * model's prompt or tool mode.
 */
function builtinSlugFor(slug, entries) {
  const id = String(slug || '').split(/[/:]/).pop().trim().toLowerCase()
    .replace(/--cocode-effort-\w+$/, '')
    .replace(/(?:-(?:\d{4}-\d{2}-\d{2}|\d{8}|none|minimal|low|medium|high|xhigh|max|ultra|persistent|fast|tiered|latest))+$/, '');
  if (!id) return '';
  if (entries[id]) return id;
  const prefixed = Object.keys(entries)
    .filter((key) => id.startsWith(`${key}-`))
    .sort((a, b) => b.length - a.length)[0];
  if (prefixed) return prefixed;
  return entries[BUILTIN_ALIASES[id]] ? BUILTIN_ALIASES[id] : '';
}

function readCatalogSlugs() {
  try {
    return JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf-8')).models.map((m) => m.slug);
  } catch (_) {
    return [];
  }
}

/** Keep the legacy id list readable by previous clients. */
function writeOfferedSlugs(slugs, rows = slugs) {
  const models = [...new Set((Array.isArray(slugs) ? slugs : []).filter(Boolean))];
  if (!models.length) return;
  const routing = require('./subagent-tiers.cjs').routingModels(rows);
  writeFileAtomic(OFFERED_FILE, JSON.stringify({ models, routing, at: Date.now() }));
}

function readOfferedModels() {
  const { routingModels } = require('./subagent-tiers.cjs');
  try {
    const parsed = JSON.parse(fs.readFileSync(OFFERED_FILE, 'utf-8'));
    if (Array.isArray(parsed.models) && parsed.models.length) {
      const byId = new Map(routingModels(parsed.routing).map((row) => [row.id, row]));
      return routingModels(parsed.models.map((id) => byId.get(id) || id));
    }
  } catch (_) {}
  return routingModels(readCatalogSlugs());
}

function readOfferedSlugs() {
  return readOfferedModels().map((row) => row.id);
}

// Catalog order is optimized for tool visibility. Roles must follow provider
// order, and must not learn stale extras kept solely to resume conversations.
function catalogDelegation(settings, ids) {
  const available = new Set(ids);
  const offered = readOfferedModels().filter((row) => available.has(row.id));
  return promptStore.subagentPrompt(settings, ids, { routing: offered.length ? offered : ids, channel: 'codex' });
}

// Codex 0.174 exposes up to 16 spawn_agent model overrides and takes the
// first picker-visible catalog entries (MAX_SPAWN_AGENT_MODEL_OVERRIDES; 0.162
// only had 5). Reserve those slots for the families users actually delegate
// to, and push models announced for retirement to the end; every model stays
// in the catalog and the main picker.
const SPAWN_MODEL_SHORTLIST = [
  /^GPT-6\.3-Astra$/i,
  /^GPT-6\.2-Astra$/i,
  /^GPT-6\.2-Sol$/i,
  /^Deepseek-v4\.1-flash$/i,
  /^Gemini-4-carbon$/i,
  /^Claude-Sonnet-5\.6$/i,
  /^Claude-Opus-5\.6$/i,
  /^Claude-Sonnet-5\.5$/i,
  /^Claude-Opus-5\.5$/i
];

// Google has announced this model for retirement. It remains selectable as the
// main model, but must not consume a spawn_agent slot.
const RETIRED_SPAWN_MODELS = [/^Gemini-3\.8-flash$/i];

/** Put the shortlist first, the rest next, retired models last. */
function prioritizeSpawnModels(models) {
  const list = (Array.isArray(models) ? models : []).filter(Boolean);
  const retired = list.filter((model) => RETIRED_SPAWN_MODELS.some((pattern) => pattern.test(model)));
  const active = list.filter((model) => !retired.includes(model));
  const picked = [];
  for (const pattern of SPAWN_MODEL_SHORTLIST) {
    const hit = active.find((model) => !picked.includes(model) && pattern.test(model));
    if (hit) picked.push(hit);
  }
  return [...picked, ...active.filter((model) => !picked.includes(model)), ...retired];
}

const slugKey = (name) => name.toLowerCase().replace(/[\s._-]+/g, '');

/** Accept a shorthand only if it identifies exactly one offered model. */
function resolveCatalogSlug(name, slugs = readCatalogSlugs()) {
  const trimmed = name.trim();
  if (slugs.includes(trimmed)) return trimmed;
  const key = slugKey(trimmed);
  if (!key) return null;
  const matches = slugs.filter((slug) => typeof slug === 'string' && slugKey(slug) === key);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Hash of every prompt that ends up inside the catalog (the shared instructions,
 * the per-family notes) plus the resolved reasoning language.
 * codex only reads the catalog at startup, so the engine compares this against
 * the value stored when the catalog was written.
 */
function promptSignature(settings, models = null) {
  const root = path.join(__dirname, 'prompts');
  const userRoot = path.join(CONFIG_DIR, 'prompts');
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.md') && file !== promptStore.USER_COBOT && file !== promptStore.BUILTIN_COBOT
        && !promptStore.isUnmodifiedCopy(file)) files.push(file);
    }
  };
  try {
    walk(root);
  } catch (_) {}
  // User overrides live outside the app bundle. Without them in the hash an
  // edited prompt would keep the old catalog until the next restart.
  try {
    walk(userRoot);
  } catch (_) {}
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file.startsWith(root) ? path.relative(root, file) : file);
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  // Migrate catalogs that formerly embedded mutable personal notes.
  hash.update('\0turn-memory-v1\0');
  // The reasoning-language directive is settings-derived, so editing it in code
  // does not change any file hash. Mix in the resolved language instead, which
  // also covers "switched the UI language while thinkingLang is auto".
  hash.update('\0language\0');
  hash.update(resolveThinkingLang(settings || loadSettings()));
  // …and the directive texts themselves: rewording one must reach the model.
  hash.update(languageDirective({ language: 'zh' }) + languageDirective({ language: 'zh' }, { reasoning: false }));
  // Mount switches change the text that reaches the model even when no file
  // changed, so they must invalidate the catalog too.
  hash.update('\0mounts\0');
  hash.update(JSON.stringify((settings && settings.promptMounts) || {}));
  for (const slug of models || readOfferedSlugs()) {
    const family = familyOf(slug);
    if (family.id === 'claude') continue;
    const note = promptStore.activeRemoteNote(family, slug, settings);
    if (note) hash.update(JSON.stringify(['remote-note-v1', slug, note]));
  }
  // Custom instructions are baked into the same prompt, so editing them must
  // rebuild the catalog — otherwise the change would only land after a manual
  // restart, which is exactly the "it does nothing" feeling being fixed here.
  hash.update('\0instructions\0');
  hash.update(String((settings && settings.developerInstructions) || ''));
  // The delegation policy names the configured child model and concurrency, so
  // switching either has to rebuild the catalog instead of keeping the old text.
  hash.update('\0subagents\0');
  hash.update(catalogDelegation(settings || loadSettings(), models || readOfferedSlugs()));
  // Per-family catalog overrides (including the effort levels) are baked into the
  // same file, so editing model-profiles.cjs has to invalidate it as well.
  hash.update('\0families\0');
  hash.update(JSON.stringify(FAMILIES.map((f) => [
    f.id, f.prompt, f.promptVariants, f.channelAdapter, f.persistentPrompt, f.base || null, String(f.match),
    String(f.reasoningMatch || ''), f.catalog || null, f.levels || null, Boolean(f.searchTool), f.reasoningLanguage !== false
  ])));
  hash.update('\0model-efforts\0');
  hash.update(JSON.stringify(MODEL_EFFORT_LEVELS));
  // Defaults are baked into the catalog too: a model whose official default
  // changed must get a new catalog even when its menu stayed the same.
  hash.update('\0model-effort-defaults\0');
  hash.update(JSON.stringify(MODEL_DEFAULT_EFFORTS));
  hash.update('\0gemini-effort-routes\0');
  hash.update(JSON.stringify(catalogRoutes()));
  return hash.digest('hex').slice(0, 16);
}

/** Settings baked into the catalog; a change means a rewrite (and an engine restart). */
function readCatalogOptions() {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) || {}; } catch (_) {}
  const promptHash = state.promptHash || null;
  // A model can cap the configured window (6.3 Astra stops at 872K). Compare
  // the setting that produced the catalog, not the capped value, or every
  // turn looks like a context change and restarts the engine.
  const configured = state.contextWindow != null && Number.isFinite(Number(state.contextWindow))
    ? Number(state.contextWindow)
    : null;
  try {
    const m = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf-8')).models[0];
    return { contextWindow: configured ?? (m.context_window || null), multiAgent: m.multi_agent_version === 'v2', promptHash };
  } catch (_) {
    return { contextWindow: configured, multiAgent: false, promptHash };
  }
}

/**
 * Build the catalog entries from a loaded template without touching disk, so
 * tests can verify model selection against a fixed sample and release checks
 * can still exercise the real bundled binary.
 */
function buildCatalog(builtin, slugs, settings) {
  const unique = [...new Set((slugs || []).filter(Boolean))];
  if (!unique.length) return null;
  const { contextWindow, multiAgent } = settings || {};
  const windowCaps = {};
  const fallback = builtin.entry;
  const persistentBySlug = builtin.persistent || {};
  const multiAgentEffortBySlug = builtin.multiAgent || {};
  // The delegation policy lives next to the shared rules; it is empty when the
  // user switched sub-agents off, so a disabled feature costs no tokens.
  const delegation = catalogDelegation(settings, unique);
  const shared = [promptStore.systemPrompt(settings), delegation].filter(Boolean).join('\n\n');
  // GPT keeps its bundled prompt. A user's shared system override still
  // applies, but the bundled generic rules do not replace the official one.
  const gptBase = [promptStore.userSystemPrompt(settings), delegation].filter(Boolean).join('\n\n');
  // Read the signature before building, so the stored hash describes exactly the
  // prompt files and language this catalog was built from.
  const signature = promptSignature(settings, unique);
  const models = unique.map((slug, i) => {
    const family = familyOf(slug);
    const fields = catalogFor(slug);
    const officialSlug = family.id === 'openai' ? builtinSlugFor(slug, builtin.entries) : '';
    const official = officialSlug ? builtin.entries[officialSlug] : null;
    const template = official || fallback;
    const officialTemplate = official && official.model_messages ? official.model_messages.instructions_template : '';
    const templateMessages = { ...(template.model_messages || {}) };
    delete templateMessages.instructions_template;
    const multiAgentEffort = multiAgent ? multiAgentEffortFor(slug, multiAgentEffortBySlug) : null;
    const messages = {
      ...templateMessages,
      instructions_template: officialTemplate
        ? catalogInstructionsFor(gptBase, slug, settings, process.platform, officialTemplate)
        : instructionsFor(shared, slug, settings, process.platform)
    };
    // A bundled model carries the official multi-agent role text. With the
    // switch off there are no collaboration tools, so remove the role too.
    if (!multiAgent) delete messages.multi_agent;
    // Persistent instructions on 6.0/6.1 still name the old async tool.
    if (typeof messages.persistent_instructions === 'string') {
      messages.persistent_instructions = messages.persistent_instructions
        .replace(/\bsend_user_message_async\b/g, 'send_message_to_user_async');
    }
    if (family.promptVariants && fields.supported_reasoning_levels?.some((l) => l.effort === 'persistent')) {
      const key = promptStore.promptModelId(family, slug).toLowerCase();
      const persistent = persistentBySlug[key];
      if (persistent) {
        if (!messages.persistent_instructions) Object.assign(messages, persistent);
        if (family.persistentPrompt && settings?.promptMounts?.models?.[family.id] !== false) {
          const supplement = fs.readFileSync(path.join(__dirname, 'prompts', 'models', family.persistentPrompt), 'utf8');
          if (!String(messages.persistent_instructions || '').includes('CoCode long-task continuity')) {
            messages.persistent_instructions = [messages.persistent_instructions, supplement.trim()].filter(Boolean).join('\n\n');
          }
        }
      }
    }
    // Index into the bundled catalog stops at 872K for 6.3 Astra. A larger
    // user setting must not make auto-compaction wait past the real limit.
    const officialMax = official ? Number(template.max_context_window) || 0 : 0;
    if (officialMax > 0) windowCaps[slug] = officialMax;
    const configured = Number(contextWindow) || officialMax || 0;
    const effectiveContext = officialMax > 0 ? Math.min(configured, officialMax) : contextWindow;
    // Keep audio only when the bundled entry declares it and the codex
    // app-server can carry localAudio (GPT-6.3 Astra today). Other models
    // keep the text/image surface until their transport is wired.
    const inputModalities = Array.isArray(template.input_modalities)
      ? template.input_modalities.filter((modality) => modality !== 'audio'
        || Boolean(official && Array.isArray(official.input_modalities) && official.input_modalities.includes('audio')))
      : ['text', 'image'];
    const experimentalTools = Array.isArray(template.experimental_supported_tools)
      ? [...new Set(template.experimental_supported_tools
        .map((tool) => EXPERIMENTAL_TOOL_ALIASES[tool] || tool)
        .filter((tool) => SAFE_EXPERIMENTAL_TOOLS.has(tool)
          && (tool !== 'multi_agent_v2_in_code_mode' || Boolean(multiAgent))))]
      : [];
    return {
      ...template,
      // Per-family overrides win over the bundled entry (see model-profiles.cjs).
      // catalogFor() includes model-specific reasoning levels as well.
      ...fields,
      // Ultra is resolved by codex to the bundled model's multi-agent effort.
      // With sub-agents off it stays null, so Ultra falls back to max instead
      // of quietly sending a lower ordinary level.
      multi_agent_reasoning_effort: multiAgentEffort || null,
      // The bundled model carries its own tool mode, Response Lite flag,
      // experimental tools and model messages. Keep them: cloning GPT-5.5
      // put a code-mode model back on the direct tool surface.
      model_messages: messages,
      experimental_supported_tools: experimentalTools,
      input_modalities: inputModalities,
      // CoCode writes one compact_prompt for every model (codex-config.cjs).
      // The official hash describes OpenAI's own compaction format, so a
      // model switch would trigger a needless checkpoint compaction.
      comp_hash: fallback.comp_hash,
      supports_search_tool: Boolean(family.searchTool),
      slug,
      display_name: slug,
      description: '',
      context_window: effectiveContext,
      max_context_window: effectiveContext,
      auto_compact_token_limit: null,
      visibility: 'list',
      priority: i,
      upgrade: null,
      availability_nux: null,
      // v2 gives the model the `collaboration` tools (spawn_agent, followup_task…).
      // Omitted metadata falls back to the feature flags, which are off; copying
      // the template's v2 here made "sub-agents off" still advertise the tools.
      multi_agent_version: multiAgent ? 'v2' : undefined
    };
  });
  return { models, signature, contextWindow: contextWindow ?? null, windowCaps };
}

/**
 * Write the catalog for `slugs` with the given window. Returns the catalog path, or
 * null when it could not be built (codex then falls back to its defaults).
 */
function writeCatalog(binary, slugs, settings) {
  const unique = [...new Set((slugs || []).filter(Boolean))];
  if (!unique.length) return null;
  try {
    const builtin = loadTemplate(binary);
    const built = buildCatalog(builtin, unique, settings);
    if (!built) return null;
    writeFileAtomic(CATALOG_FILE, JSON.stringify({ models: built.models }), 0o600);
    writeFileAtomic(STATE_FILE, JSON.stringify({ promptHash: built.signature, contextWindow: built.contextWindow, at: Date.now() }));
    require('./context-windows.cjs').setCatalogCaps(built.windowCaps);
    return CATALOG_FILE;
  } catch (err) {
    console.error('[catalog] failed to build model catalog:', err.message);
    return null;
  }
}

module.exports = { CATALOG_FILE, readCatalogSlugs, readOfferedModels, readOfferedSlugs, writeOfferedSlugs, resolveCatalogSlug, readCatalogOptions, buildCatalog, writeCatalog, promptSignature, prioritizeSpawnModels, SPAWN_MODEL_SHORTLIST, RETIRED_SPAWN_MODELS };

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { CONFIG_DIR, CODEX_HOME, writeFileAtomic } = require('./paths.cjs');
const { FAMILIES, MODEL_EFFORT_LEVELS, MODEL_DEFAULT_EFFORTS, familyOf, instructionsFor, catalogFor } = require('./model-profiles.cjs');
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

/** Template entry and persistent-mode messages, cached per codex binary (size + mtime). */
function loadTemplate(binary) {
  const st = fs.statSync(binary);
  const signature = `${st.size}:${st.mtimeMs}`;
  try {
    const cached = JSON.parse(fs.readFileSync(TEMPLATE_CACHE, 'utf-8'));
    if (cached.signature === signature && cached.entry && cached.persistent) return cached;
  } catch (_) {}
  const models = extractBuiltinModels(binary);
  const entry = models.find((m) => m.slug === PREFERRED_TEMPLATE) || models[models.length - 1];
  const persistent = persistentMessagesFrom(models);
  writeFileAtomic(TEMPLATE_CACHE, JSON.stringify({ signature, entry, persistent }));
  return { entry, persistent };
}

function readCatalogSlugs() {
  try {
    return JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf-8')).models.map((m) => m.slug);
  } catch (_) {
    return [];
  }
}

/** Record the exact model ids the provider just returned. */
function writeOfferedSlugs(slugs) {
  const models = [...new Set((Array.isArray(slugs) ? slugs : []).filter(Boolean))];
  if (!models.length) return;
  writeFileAtomic(OFFERED_FILE, JSON.stringify({ models, at: Date.now() }));
}

/** The provider's last offered ids; falls back to the current catalog for old installs. */
function readOfferedSlugs() {
  try {
    const parsed = JSON.parse(fs.readFileSync(OFFERED_FILE, 'utf-8'));
    if (Array.isArray(parsed.models) && parsed.models.length) return parsed.models.filter(Boolean);
  } catch (_) {}
  return readCatalogSlugs();
}

// Codex 0.174 exposes up to 16 spawn_agent model overrides and takes the
// first picker-visible catalog entries (MAX_SPAWN_AGENT_MODEL_OVERRIDES; 0.162
// only had 5). Reserve those slots for the families users actually delegate
// to, and push models announced for retirement to the end; every model stays
// in the catalog and the main picker.
const SPAWN_MODEL_SHORTLIST = [
  /^GPT-6\.2-Astra$/i,
  /^GPT-6\.2-Sol$/i,
  /^Deepseek-v4\.1-flash$/i,
  /^Gemini-4-carbon$/i,
  /^Claude-Sonnet-5\.5$/i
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
  // Custom instructions are baked into the same prompt, so editing them must
  // rebuild the catalog — otherwise the change would only land after a manual
  // restart, which is exactly the "it does nothing" feeling being fixed here.
  hash.update('\0instructions\0');
  hash.update(String((settings && settings.developerInstructions) || ''));
  // The delegation policy names the configured child model and concurrency, so
  // switching either has to rebuild the catalog instead of keeping the old text.
  hash.update('\0subagents\0');
  hash.update(promptStore.subagentPrompt(settings || loadSettings(), models || readOfferedSlugs()));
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
  let promptHash = null;
  try {
    promptHash = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')).promptHash || null;
  } catch (_) {}
  try {
    const m = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf-8')).models[0];
    return { contextWindow: m.context_window || null, multiAgent: m.multi_agent_version === 'v2', promptHash };
  } catch (_) {
    return { contextWindow: null, multiAgent: false, promptHash };
  }
}

/**
 * Write the catalog for `slugs` with the given window. Returns the catalog path, or
 * null when it could not be built (codex then falls back to its defaults).
 */
function writeCatalog(binary, slugs, settings) {
  const unique = [...new Set(slugs.filter(Boolean))];
  if (!unique.length) return null;
  const { contextWindow, multiAgent } = settings || {};
  try {
    const builtin = loadTemplate(binary);
    const template = builtin.entry;
    const persistentBySlug = builtin.persistent || {};
    const templateMessages = { ...template.model_messages };
    delete templateMessages.persistent_instructions;
    delete templateMessages.persistent_turn_budget;
    // The delegation policy lives next to the shared rules; it is empty when the
    // user switched sub-agents off, so a disabled feature costs no tokens.
    const instructions = [promptStore.systemPrompt(settings), promptStore.subagentPrompt(settings, readOfferedSlugs())]
      .filter(Boolean)
      .join('\n\n');
    // Read the signature before building, so the stored hash describes exactly the
    // prompt files and language this catalog was built from.
    const signature = promptSignature(settings);
    const models = unique.map((slug, i) => {
      const family = familyOf(slug);
      const fields = catalogFor(slug);
      const messages = { ...templateMessages, instructions_template: instructionsFor(instructions, slug, settings) };
      if (family.promptVariants && fields.supported_reasoning_levels?.some((l) => l.effort === 'persistent')) {
        const key = promptStore.promptModelId(family, slug).toLowerCase();
        const persistent = persistentBySlug[key];
        if (persistent) {
          Object.assign(messages, persistent);
          if (family.persistentPrompt && settings?.promptMounts?.models?.[family.id] !== false) {
            const supplement = fs.readFileSync(path.join(__dirname, 'prompts', 'models', family.persistentPrompt), 'utf8');
            messages.persistent_instructions = [persistent.persistent_instructions, supplement.trim()].filter(Boolean).join('\n\n');
          }
        }
      }
      return {
        ...template,
        // Per-family overrides win over the GPT-shaped template (see model-profiles.cjs).
        // catalogFor() includes model-specific reasoning levels as well.
        ...fields,
        // Family-specific prompt notes. Persistent-mode instructions and the 24h
        // turn budget come from the bundled entry for this model, not from the
        // GPT-5.5 template; without them a persistent turn has no deadline.
        model_messages: messages,
        supports_search_tool: Boolean(family.searchTool),
        slug,
        display_name: slug,
        description: '',
        context_window: contextWindow,
        max_context_window: contextWindow,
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
    writeFileAtomic(CATALOG_FILE, JSON.stringify({ models }), 0o600);
    writeFileAtomic(STATE_FILE, JSON.stringify({ promptHash: signature, at: Date.now() }));
    return CATALOG_FILE;
  } catch (err) {
    console.error('[catalog] failed to build model catalog:', err.message);
    return null;
  }
}

module.exports = { CATALOG_FILE, readCatalogSlugs, readOfferedSlugs, writeOfferedSlugs, resolveCatalogSlug, readCatalogOptions, writeCatalog, promptSignature, prioritizeSpawnModels, SPAWN_MODEL_SHORTLIST, RETIRED_SPAWN_MODELS };

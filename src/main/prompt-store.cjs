'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, ensureDir, writeFileAtomic } = require('./paths.cjs');
const { feed } = require('./prompt-feed.cjs');

/*
 * User-editable prompt files.
 *
 * Prompt files are replace-in-place:
 *   prompts/system.md          shared agent rules, all models
 *   prompts/models/<family>.md model-specific notes (tool dialect, habits)
 *   prompts/models/<family>/<model ID>.md complete notes for one model
 *   prompts/cobot.md           CoBot-only behavior, independent of mounts
 *
 * A missing user file means the bundled default is used. Deleting it (the
 * "restore default" action) brings the default back. `settings.promptMounts`
 * can switch either layer off without deleting the text.
 */

const USER_DIR = path.join(CONFIG_DIR, 'prompts');
const USER_SYSTEM = path.join(USER_DIR, 'system.md');
const USER_COBOT = path.join(USER_DIR, 'cobot.md');
const USER_MODELS = path.join(USER_DIR, 'models');
const BUILTIN_SYSTEM = path.join(__dirname, 'prompts', 'agent-instructions.md');
const BUILTIN_COBOT = path.join(__dirname, 'prompts', 'cobot.md');
const BUILTIN_MODELS = path.join(__dirname, 'prompts', 'models');
// The opencode channel's bundled prompt. It is the Claude family's default
// because it carries the tool dialect a Claude model needs.
const CLAUDE_CHANNEL = path.join(__dirname, 'claude-engine', 'compat', 'prompt.md');
// Hashes of copies generated from a bundled prompt. A copy that still matches
// its record was never edited, so reads keep using the bundled text and an app
// update is not shadowed by a stale snapshot. The file itself stays visible in
// the prompt folder, and becomes a real override as soon as its text changes.
const COPY_STATE = path.join(USER_DIR, '.generated.json');

const read = (file) => {
  try { return fs.readFileSync(file, 'utf-8'); } catch { return null; }
};

const digest = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function copyState() {
  try {
    const state = JSON.parse(fs.readFileSync(COPY_STATE, 'utf-8'));
    if (state && state.files && typeof state.files === 'object') return state;
  } catch (_) {}
  return { version: 1, files: {} };
}

function saveCopyState(state) {
  ensureDir(USER_DIR);
  writeFileAtomic(COPY_STATE, JSON.stringify(state, null, 2));
}

const copyKey = (file) => path.relative(USER_DIR, file).split(path.sep).join('/');

/** True when the file is still the untouched copy generated from a bundled prompt. */
function isUnmodifiedCopy(file) {
  const expected = copyState().files[copyKey(file)];
  if (typeof expected !== 'string' || !expected) return false;
  try { return digest(fs.readFileSync(file)) === expected; } catch (_) { return false; }
}

function forgetCopy(file) {
  const state = copyState();
  if (!state.files[copyKey(file)]) return;
  delete state.files[copyKey(file)];
  saveCopyState(state);
}

/** The user's own text, or null when the file is missing or still an untouched copy. */
function userOverride(file) {
  if (!fs.existsSync(file) || isUnmodifiedCopy(file)) return null;
  return read(file);
}

/**
 * Keep a visible copy in the prompt folder. A missing copy is created, and an
 * untouched copy is refreshed when the bundled prompt changed, so opening it
 * in an editor shows exactly what the model would receive.
 */
function syncCopies(files) {
  const state = copyState();
  let changed = false;
  for (const [file, text] of files) {
    const key = copyKey(file);
    const next = digest(text);
    if (fs.existsSync(file)) {
      const current = digest(fs.readFileSync(file));
      if (current !== state.files[key] || current === next) continue;
    }
    ensureDir(path.dirname(file));
    writeFileAtomic(file, text, 0o600);
    state.files[key] = next;
    changed = true;
  }
  if (changed) saveCopyState(state);
}

function mounted(settings, id) {
  const m = (settings && settings.promptMounts) || {};
  if (id === 'system') return m.system !== false;
  return !(m.models && m.models[id] === false);
}

/** Shared system prompt: user override, else the bundled agent instructions. */
function systemPrompt(settings) {
  if (!mounted(settings, 'system')) return '';
  return userOverride(USER_SYSTEM) ?? read(BUILTIN_SYSTEM) ?? '';
}

/** The user's own shared prompt, without the bundled fallback text. */
function userSystemPrompt(settings) {
  return mounted(settings, 'system') ? userOverride(USER_SYSTEM) || '' : '';
}

// Native engines have their own baseline/tool dialect; add only an explicit
// desktop override there rather than mixing two sets of built-in tool rules.
function localSystemPrompt(settings) {
  return userSystemPrompt(settings);
}

function cobotPrompt() {
  return userOverride(USER_COBOT) ?? read(BUILTIN_COBOT) ?? '';
}

function saveCobotPrompt(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 16000) throw new Error('CoBot prompt must be between 1 and 16000 characters');
  ensureDir(USER_DIR);
  writeFileAtomic(USER_COBOT, text);
  forgetCopy(USER_COBOT);
}

/** A family's model-specific notes, or its complete base prompt. */
function modelPrompt(builtinName, userId, settings) {
  if (!mounted(settings, userId)) return '';
  const builtin = builtinName ? path.join(BUILTIN_MODELS, builtinName) : null;
  return userOverride(path.join(USER_MODELS, `${userId}.md`))
    ?? (builtin ? read(builtin) : null)
    ?? '';
}

// A provider prefix is a route, not a directory. Only known snapshots and
// effort suffixes alias a named model; future siblings must not inherit edits.
function modelKey(slug) {
  const name = String(slug || '').normalize('NFKC').trim()
    .replace(/(^|[/:])official\/(?=gemini-)/i, '$1official-').split(/[/:]/).pop().trim();
  return /^[a-z0-9][a-z0-9._-]{0,126}[a-z0-9]$/i.test(name) ? name : '';
}

function baseKey(key) {
  return key.replace(/--cocode-effort-\w+$/, '')
    .replace(/(?:-(?:\d{4}-\d{2}-\d{2}|\d{8}|none|minimal|low|medium|high|xhigh|max|ultra|persistent|fast|tiered|latest))+$/, '')
    .replace(/^(claude-(?:haiku|sonnet|opus)-\d+)-(\d+)$/, '$1.$2');
}

function promptModelId(family, slug) {
  const name = modelKey(slug);
  if (!name || !family.match.test(name)) return '';
  const key = name.toLowerCase();
  const ids = Object.keys(family.promptVariants || {});
  const base = baseKey(key);
  return ids.find((id) => id.toLowerCase() === key)
    || ids.find((id) => id.toLowerCase() === base) || name;
}

function remoteNote(id) {
  return feed.note(id) ?? feed.note(baseKey(id.toLowerCase()));
}

// Only effective Codex supplements belong in its catalog signature. Claude
// hashes its own configuration and Gemini ACP compares notes on each turn.
function activeRemoteNote(family, slug, settings) {
  if (!mounted(settings, family.id)) return '';
  const id = family.promptVariants ? promptModelId(family, slug) : modelKey(slug);
  const note = id && remoteNote(id);
  if (!note) return '';
  const file = family.promptVariants ? path.join(USER_MODELS, family.id, `${id}.md`)
    : path.join(USER_MODELS, `${family.id}.md`);
  return userOverride(file) === null ? note : '';
}

function variantText(family, id) {
  // A channel adapter describes tools in one engine only. Unknown Gemini IDs
  // use the shared contract until the user supplies a model-specific addition.
  const common = family.channelAdapter ? '' : fs.readFileSync(builtinFor(family.id, family), 'utf8');
  const variant = Object.hasOwn(family.promptVariants, id) && family.promptVariants[id];
  const note = remoteNote(id) ?? (variant && fs.readFileSync(path.join(BUILTIN_MODELS, variant), 'utf8'));
  return note ? [common.trimEnd(), note].filter(Boolean).join('\n\n') : common;
}

function promptForModel(family, slug, settings) {
  if (!mounted(settings, family.id)) return '';
  const id = promptModelId(family, slug);
  const file = id && path.join(USER_MODELS, family.id, `${id}.md`);
  return (file ? userOverride(file) : null) ?? variantText(family, id);
}

/** The opencode channel's prompt. `null` means the mount is switched off. */
function claudePrompt(settings, model = settings?.model) {
  if (!mounted(settings, 'claude')) return null;
  if (model) {
    const family = require('./model-profiles.cjs').familyOf(model);
    if (family.id === 'claude') return promptForModel(family, model, settings);
  }
  return userOverride(path.join(USER_MODELS, 'claude.md')) ?? read(CLAUDE_CHANNEL) ?? '';
}

function builtinFor(id, family) {
  return id === 'claude' ? CLAUDE_CHANNEL : (family && family.prompt ? path.join(BUILTIN_MODELS, family.prompt) : '');
}

/** Where each prompt lives, whether the user overrode it, and its mount state. */
function promptState(file) {
  const exists = fs.existsSync(file);
  return { exists, customized: exists && !isUnmodifiedCopy(file) };
}

function list(families, settings) {
  const systemState = promptState(USER_SYSTEM);
  const cobotState = promptState(USER_COBOT);
  const entries = [{
    id: 'system',
    kind: 'system',
    label: '系统级 Agent 提示词',
    hint: '所有模型共享的行为规则',
    path: USER_SYSTEM,
    builtin: BUILTIN_SYSTEM,
    exists: systemState.exists,
    customized: systemState.customized,
    mounted: mounted(settings, 'system')
  }, {
    id: 'cobot',
    kind: 'cobot',
    label: 'CoBot 默认提示词',
    hint: '只用于新开的 CoBot 对话和后续定时运行；不修改系统级 Agent 提示词。',
    path: USER_COBOT,
    builtin: BUILTIN_COBOT,
    exists: cobotState.exists,
    customized: cobotState.customized
  }];
  for (const family of families) {
    if (!family.prompt && !family.promptVariants) continue;
    if (family.promptVariants) {
      const dir = path.join(USER_MODELS, family.id);
      const exists = fs.existsSync(dir);
      entries.push({
        id: family.id, kind: 'model', label: family.label, perModel: true,
        hint: '按模型 ID 加载提示词。打开文件夹可单独编辑，删除对应文件即可恢复默认。',
        path: dir, builtin: builtinFor(family.id, family), exists,
        customized: exists && fs.readdirSync(dir).some((name) =>
          name.endsWith('.md') && !isUnmodifiedCopy(path.join(dir, name))),
        mounted: mounted(settings, family.id)
      });
      continue;
    }
    const userPath = path.join(USER_MODELS, `${family.id}.md`);
    const state = promptState(userPath);
    entries.push({
      id: family.id,
      kind: 'model',
      label: family.label,
      hint: family.id === 'claude' ? 'opencode 通道（工具方言与行为规则）' : '模型独立提示词',
      match: family.match ? String(family.match) : '',
      path: userPath,
      builtin: builtinFor(family.id, family),
      exists: state.exists,
      customized: state.customized,
      mounted: mounted(settings, family.id)
    });
  }
  return entries;
}

/** The user prompt folder, created on demand so "open folder" never fails. */
function ensureFolder() {
  ensureDir(USER_DIR);
  ensureDir(USER_MODELS);
  return USER_DIR;
}

function editableFiles(id, families, slugs) {
  if (id === 'system' || id === 'cobot') {
    return [[id === 'cobot' ? USER_COBOT : USER_SYSTEM,
      fs.readFileSync(id === 'cobot' ? BUILTIN_COBOT : BUILTIN_SYSTEM, 'utf8')]];
  }
  const family = families.find((f) => f.id === id);
  if (!family || (!family.prompt && !family.promptVariants)) throw new Error(`unknown prompt: ${id}`);
  if (family.promptVariants) {
    const ids = new Set(Object.keys(family.promptVariants));
    for (const slug of slugs) {
      const name = promptModelId(family, slug);
      if (name) ids.add(name);
    }
    return Array.from(ids, (name) => [path.join(USER_MODELS, id, `${name}.md`), variantText(family, name)]);
  }
  return [[path.join(USER_MODELS, `${id}.md`), fs.readFileSync(builtinFor(id, family), 'utf8')]];
}

/** Return an actual directory for split families, a single file otherwise. */
function materialize(id, families, slugs = []) {
  const files = editableFiles(id, families, slugs);
  syncCopies(files);
  return families.some((f) => f.id === id && f.promptVariants) ? path.join(USER_MODELS, id) : files[0][0];
}

function allEditableFiles(families, slugs) {
  const ids = ['system', 'cobot', ...families.filter((f) => f.prompt || f.promptVariants).map((f) => f.id)];
  return ids.flatMap((id) => editableFiles(id, families, slugs));
}

/**
 * Fill the prompt folder with every bundled prompt, so opening it shows the
 * whole set instead of only the files the user happened to edit before.
 */
function materializeAll(families, slugs = []) {
  syncCopies(allEditableFiles(families, slugs));
  return USER_DIR;
}

// One release migration, not an app-version check. Later launches and updates
// must preserve edits, even if the generated-copy cache is removed.
const REFRESH_MARKER = path.join(CONFIG_DIR, 'prompt-model-files-v1.json');

function refreshBundledPrompts(families, slugs = []) {
  if (fs.existsSync(REFRESH_MARKER)) return;
  ensureDir(CONFIG_DIR);
  const files = allEditableFiles(families, slugs);
  const managed = new Set([COPY_STATE, ...files.map(([file]) => file)]);
  const checkDir = (dir) => {
    if (fs.existsSync(dir) && !fs.lstatSync(dir).isDirectory()) throw new Error('Unsafe prompt directory');
  };
  checkDir(USER_DIR);
  checkDir(USER_MODELS);
  // Previously editable family overrides and optional base layers are retired
  // into the same backup. Missing files resolve to the bundled defaults.
  managed.add(path.join(USER_MODELS, 'other.md'));
  for (const family of families) {
    if (family.base) managed.add(path.join(USER_MODELS, `${family.id}.base.md`));
    // Archive any per-ID DeepSeek copies from preview builds, without recreating them.
    if (!family.promptVariants && family.id !== 'deepseek') continue;
    managed.add(path.join(USER_MODELS, `${family.id}.md`));
    const dir = path.join(USER_MODELS, family.id);
    checkDir(dir);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.md') && promptModelId(family, name.slice(0, -3))) managed.add(path.join(dir, name));
    }
  }
  const originals = [...managed].filter((file) => fs.existsSync(file));
  if (originals.some((file) => !fs.lstatSync(file).isFile())) throw new Error('Unsafe prompt file');
  const backup = originals.length ? fs.mkdtempSync(path.join(CONFIG_DIR, 'prompt-backup-')) : null;
  const archived = [];
  try {
    // Keep backups outside the live prompt tree (the catalog hashes it recursively).
    for (const file of originals) {
      const dest = path.join(backup, path.relative(USER_DIR, file));
      ensureDir(path.dirname(dest));
      fs.renameSync(file, dest);
      archived.push([file, dest]);
    }
    syncCopies(files);
    writeFileAtomic(REFRESH_MARKER, JSON.stringify({ backup, at: Date.now() }), 0o600);
  } catch (error) {
    for (const [file, dest] of archived) fs.renameSync(dest, file);
    throw error;
  }
  return backup;
}

/** Restore the bundled default by dropping the user override. */
function reset(id) {
  const file = id === 'system' ? USER_SYSTEM : id === 'cobot' ? USER_COBOT : path.join(USER_MODELS, `${id}.md`);
  try { fs.unlinkSync(file); } catch (err) { if (id === 'cobot' && err.code !== 'ENOENT') throw err; }
  forgetCopy(file);
}

/**
 * Delegation policy for the main model, appended to the catalog instructions
 * when sub-agents are enabled. codex's own collaboration prompt describes the
 * tools; this describes the division of labour: what to hand off, which model
 * should run it, and what the lead still has to verify itself.
 *
 * It is part of the catalog prompt, so `promptSignature` hashes it — editing a
 * model name or the concurrency in settings rebuilds the catalog and restarts
 * the engine instead of leaving an old prompt in place.
 */
function subagentPrompt(settings, models = [], { routing = models, channel } = {}) {
  if (!settings || settings.multiAgent !== true) return '';
  const model = typeof settings.subagentModel === 'string' ? settings.subagentModel.trim() : '';
  const effort = typeof settings.subagentEffort === 'string' ? settings.subagentEffort.trim() : '';
  const modelLine = model
    ? `The default sub-agent model is \`${model}\`${effort ? ` at reasoning effort \`${effort}\`` : ''}.`
    : 'Sub-agents inherit your model unless the spawn call names another one.';
  const tiers = require('./subagent-tiers.cjs');
  channel = channel || tiers.channelOfMain(settings.model);
  const tierBlock = tiers.tierPrompt(settings, routing, channel);
  // codex's `spawn_agent` tool description lists only the first
  // MAX_SPAWN_AGENT_MODEL_OVERRIDES (16) picker-visible catalog entries. The
  // runtime lookup (find_model) accepts every model in the catalog and caps
  // only the failure suggestions, so name the full list here: otherwise the
  // main model treats the truncated tool description as a whitelist and tells
  // the user a model that is actually callable is unavailable.
  const catalog = [...new Set((Array.isArray(models) ? models : [])
    .map((item) => (typeof item === 'string' ? item : item && (item.slug || item.id)))
    .filter(Boolean))];
  const catalogLine = channel === 'codex' && catalog.length
    ? `\n**Model overrides for explicit user requests only.** \`spawn_agent\`'s \`model\` field accepts any slug in the model catalog, not only the up-to-16 names its tool description can show (Codex truncates that display). When the user names a model, pass its exact slug below; do not call a catalog model unavailable just because it is missing from the tool description.\n\nAvailable sub-agent model slugs: ${catalog.map((slug) => `\`${slug}\``).join(', ')}.\n`
    : '';
  return `# Sub-agent delegation

${require('./subagent-limits.cjs').limitPrompt(settings)} If this is the main conversation, you are the lead: you own the plan, the final answer, and the quality of everything a child returns. If the runtime identifies you as a delegated child, follow your sub-agent identity instructions instead; return your work to the parent and do not assume the lead's authority.

${modelLine}
${tierBlock ? `\n${tierBlock}\n` : ''}${catalogLine}
**If the chosen child model is unavailable** and no suitable alternate role remains, retry that same task once without a model override or tier role. With no configured default, the child then inherits your model. If the default also failed, finish the task yourself.

**Hand off** work that is self-contained, parallelisable, and cheap to verify: searching or reading across many files, summarising a long document set, batch conversions, independent fact checks, running a long build or test matrix, drafting a first pass that you will rewrite.

**Keep** work that needs judgement you have not made yet, depends on files you are still editing, is a one- or two-tool-call change, or would cost more to explain than to do. Never delegate the final review of your own answer.

**Bound the context cost.** For independent tasks, explicitly use \`fork_turns: "none"\` and provide a compact brief. A full-history fork resends the entire parent context, and a different child model, tools, or agent instructions can prevent prefix-cache reuse (including on DeepSeek). Do not assume a fork is free or that it shares the parent's cache. Use \`fork_turns: "all"\` only when the task genuinely needs that history; reuse an existing child for follow-up work instead of repeatedly spawning fresh children.

**Write a brief, not a wish.** Each task must state: the goal and scope, the exact files or paths, constraints, what not to touch, the output format, and the check that proves completion. A child with \`fork_turns: "none"\` does not inherit this conversation, so put everything it needs in the brief.

**Verify the result yourself.** A child's "done" is a claim, not evidence: read the changed file, open the generated document, or run the check before reporting success. You are responsible for failures just as much as for successes.

Do not nest delegation more than one level: children cannot start sub-agents of their own, so split the work yourself instead of asking a child to fan it out further. Wait for running children before you finish the turn, and interrupt children whose work is no longer needed instead of leaving them running.
`;
}

function readPrompt(id, families, settings) {
  if (id === 'system') return systemPrompt(settings);
  if (id === 'cobot') return cobotPrompt();
  if (id === 'claude') return claudePrompt(settings) ?? '';
  const family = families.find((f) => f.id === id);
  if (!family) return '';
  if (family.promptVariants) return promptForModel(family, settings?.model, settings);
  return modelPrompt(family.prompt, family.id, settings);
}

module.exports = {
  USER_DIR,
  USER_SYSTEM,
  USER_MODELS,
  USER_COBOT,
  BUILTIN_COBOT,
  systemPrompt,
  userSystemPrompt,
  localSystemPrompt,
  cobotPrompt,
  saveCobotPrompt,
  subagentPrompt,
  modelPrompt,
  promptForModel,
  activeRemoteNote,
  promptModelId,
  claudePrompt,
  list,
  ensureFolder,
  materialize,
  materializeAll,
  refreshBundledPrompts,
  isUnmodifiedCopy,
  reset,
  readPrompt
};

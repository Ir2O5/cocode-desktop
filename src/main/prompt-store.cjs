'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, ensureDir, writeFileAtomic } = require('./paths.cjs');

/*
 * User-editable prompt files.
 *
 * Prompt files are replace-in-place:
 *   prompts/system.md          shared agent rules, all models
 *   prompts/models/<family>.md model-specific notes (tool dialect, habits)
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

function rememberCopy(file, source) {
  const state = copyState();
  state.files[copyKey(file)] = digest(fs.readFileSync(source));
  saveCopyState(state);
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
function syncCopy(file, source) {
  if (!source || !fs.existsSync(source)) return false;
  if (!fs.existsSync(file)) {
    fs.copyFileSync(source, file);
    rememberCopy(file, source);
    return true;
  }
  if (isUnmodifiedCopy(file)) {
    const sourceBuf = fs.readFileSync(source);
    if (digest(fs.readFileSync(file)) !== digest(sourceBuf)) {
      fs.copyFileSync(source, file);
      rememberCopy(file, source);
    }
  }
  return true;
}

// One-shot migration for the Gemini prompt fix (batch folder reads / 64 MB
// upload limit). Refresh the Gemini copies once, even when the user edited
// them, and keep a backup beside each file. Bump FORCE_REFRESH_ID only when
// another forced refresh is intended; later releases leave it unchanged, so
// this overwrite never runs twice.
const FORCE_REFRESH_ID = 1;
const FORCED_GEMINI_COPIES = [
  ['models/gemini.md', 'gemini.md'],
  ['models/gemini.base.md', 'gemini.core.md']
];

function forceRefreshGeminiCopies() {
  const state = copyState();
  if (state.forcedRefresh === FORCE_REFRESH_ID) return false;
  let changed = false;
  for (const [copy, builtin] of FORCED_GEMINI_COPIES) {
    const file = path.join(USER_DIR, copy);
    const source = path.join(BUILTIN_MODELS, builtin);
    if (!fs.existsSync(file) || !fs.existsSync(source)) continue;
    const sourceBuf = fs.readFileSync(source);
    if (digest(fs.readFileSync(file)) !== digest(sourceBuf)) {
      fs.copyFileSync(file, `${file}.bak-forced-${FORCE_REFRESH_ID}`);
      fs.copyFileSync(source, file);
      changed = true;
    }
    state.files[copy] = digest(sourceBuf);
  }
  state.forcedRefresh = FORCE_REFRESH_ID;
  saveCopyState(state);
  return changed;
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

// Native engines have their own baseline/tool dialect; add only an explicit
// desktop override there rather than mixing two sets of built-in tool rules.
function localSystemPrompt(settings) {
  return mounted(settings, 'system') ? userOverride(USER_SYSTEM) || '' : '';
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

/** The opencode channel's prompt. `null` means the mount is switched off. */
function claudePrompt(settings) {
  if (!mounted(settings, 'claude')) return null;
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
    if (!family.prompt) continue;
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

/** Make sure the editable copy exists and matches the bundled text when untouched. */
function materialize(id, families) {
  ensureFolder();
  let file;
  let source;
  if (id === 'system' || id === 'cobot') {
    file = id === 'cobot' ? USER_COBOT : USER_SYSTEM;
    source = id === 'cobot' ? BUILTIN_COBOT : BUILTIN_SYSTEM;
  } else {
    const family = families.find((f) => f.id === id);
    if (!family || !family.prompt) throw new Error(`unknown prompt: ${id}`);
    file = path.join(USER_MODELS, `${id}.md`);
    source = builtinFor(id, family);
    if (!source || !fs.existsSync(source)) throw new Error(`no bundled prompt for ${id}`);
  }
  syncCopy(file, source);
  return file;
}

/**
 * Fill the prompt folder with every bundled prompt, so opening it shows the
 * whole set instead of only the files the user happened to edit before.
 */
function materializeAll(families) {
  ensureFolder();
  syncCopy(USER_SYSTEM, BUILTIN_SYSTEM);
  syncCopy(USER_COBOT, BUILTIN_COBOT);
  for (const family of families) {
    if (!family.prompt) continue;
    syncCopy(path.join(USER_MODELS, `${family.id}.md`), builtinFor(family.id, family));
  }
  return USER_DIR;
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
function subagentPrompt(settings, models = []) {
  if (!settings || settings.multiAgent !== true) return '';
  const model = typeof settings.subagentModel === 'string' ? settings.subagentModel.trim() : '';
  const effort = typeof settings.subagentEffort === 'string' ? settings.subagentEffort.trim() : '';
  const modelLine = model
    ? `The default sub-agent model is \`${model}\`${effort ? ` at reasoning effort \`${effort}\`` : ''}. It is usually cheaper than the model you are running on: use it for bounded, high-volume work, and pass a stronger model to \`spawn_agent\` only when the subtask needs deep reasoning or writes user-facing prose.`
    : 'Sub-agents inherit your model unless the spawn call names another one. When a cheaper model is available, prefer it for bounded mechanical work and keep the strong model for judgement and user-facing writing.';
  const tierBlock = require('./subagent-tiers.cjs').tierPrompt(settings, models);
  return `# Sub-agent delegation

${require('./subagent-limits.cjs').limitPrompt(settings)} If this is the main conversation, you are the lead: you own the plan, the final answer, and the quality of everything a child returns. If the runtime identifies you as a delegated child, follow your sub-agent identity instructions instead; return your work to the parent and do not assume the lead's authority.

${modelLine}
${tierBlock ? `\n${tierBlock}\n` : ''}
**If the chosen child model is unavailable**, retry that same task once without a model override; the child then inherits your model. Do not fail the task, and do not ask the user to change settings.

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
  return modelPrompt(family.prompt, family.id, settings);
}

module.exports = {
  USER_DIR,
  USER_SYSTEM,
  USER_MODELS,
  USER_COBOT,
  BUILTIN_COBOT,
  systemPrompt,
  localSystemPrompt,
  cobotPrompt,
  saveCobotPrompt,
  subagentPrompt,
  modelPrompt,
  claudePrompt,
  list,
  ensureFolder,
  materialize,
  materializeAll,
  forceRefreshGeminiCopies,
  isUnmodifiedCopy,
  reset,
  readPrompt
};

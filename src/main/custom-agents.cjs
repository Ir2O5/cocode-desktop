'use strict';

/*
 * Custom sub-agents: one definition, three channels.
 *
 * A definition is a Markdown file under ~/.codex-agent/agents/<name>.md — the
 * same shape Claude Code and Gemini CLI use (YAML frontmatter + the prompt as
 * the body), so a file can be copied in either direction by hand:
 *
 *   ---
 *   name: code-reviewer
 *   description: "When the lead should use it"
 *   access: readonly        # readonly | inherit
 *   model: ""               # empty = follow the conversation model
 *   enabled: true
 *   ---
 *   The role's instructions.
 *
 * `access` is deliberately two-valued. "readonly" means inspect-only; "inherit"
 * means the parent's permissions, never more. Each engine renders that as
 * strongly as it can (see the render* functions) and `compatibility()` tells
 * the UI where it is only a prompt-level request.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CONFIG_DIR, CODEX_HOME, ensureDir, writeFileAtomic } = require('./paths.cjs');
const { CHILD_INSTRUCTIONS } = require('./subagent-contract.cjs');
const { t } = require('./i18n.cjs');

const NAME_RE = /^[a-z][a-z0-9_-]{1,39}$/;
// Built-in roles of the three engines. A custom agent may not shadow them: the
// same name would mean different things on different channels.
const RESERVED = new Set([
  'build', 'plan', 'explore', 'general', 'task',
  'default', 'worker', 'explorer',
  'codebase_investigator', 'cli_help', 'generalist', 'browser_agent', 'invoke_agent'
]);
const ACCESS = ['readonly', 'inherit'];
const MAX_AGENTS = 24;
const MAX_DESCRIPTION = 400;
const MAX_PROMPT = 16000;
const MAX_MODEL = 100;
// Gemini CLI tool names (0.65): inspection only.
const GEMINI_READ_TOOLS = ['read_file', 'list_directory', 'glob', 'grep_search', 'read_many_files'];
const WRITE_LIKE = /^(write|edit|multiedit|notebookedit|bash|shell|run_shell_command|write_file|replace|apply_patch|patch|execute|exec)$/i;
const FILE_PREFIX = 'cocode-';
const MODEL_ALIASES = new Set(['inherit', 'sonnet', 'opus', 'haiku', 'default']);
const CHANNELS = ['codex', 'claude', 'gemini'];
const isClaudeModel = (id) => /claude|anthropic/i.test(String(id || ''));
const isGeminiModel = (id) => /gemini/i.test(String(id || ''));
const channelOfModel = (id) => isClaudeModel(id) ? 'claude' : isGeminiModel(id) ? 'gemini' : 'codex';

const agentsDir = () => path.join(CONFIG_DIR, 'agents');
const codexRolesDir = () => path.join(CODEX_HOME, 'cocode-roles');

class AgentError extends Error {}

// ---- parsing ---------------------------------------------------------------

function scalar(raw) {
  if (raw.startsWith('"')) {
    try { return JSON.parse(raw); } catch (_) { return raw.replace(/^"|"$/g, ''); }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1).replace(/''/g, "'");
  if (raw.startsWith('[') && raw.endsWith(']')) {
    return raw.slice(1, -1).split(',').map((item) => scalar(item.trim())).filter((item) => item !== '');
  }
  const bare = raw.replace(/\s+#.*$/, '').trim();
  if (bare === 'true') return true;
  if (bare === 'false') return false;
  return bare;
}

/** The small YAML subset agent files use: scalars, inline lists, `- item` lists, `|` / `>` blocks. */
function parseYamlSubset(source) {
  const meta = {};
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const raw = kv[2].trim();
    if (/^[|>][+-]?$/.test(raw)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      meta[key] = raw.startsWith('|') ? block.join('\n').trim() : block.join(' ').replace(/\s+/g, ' ').trim();
    } else if (raw === '') {
      const items = [];
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) items.push(scalar(lines[++i].replace(/^\s*-\s+/, '').trim()));
      meta[key] = items.length ? items : '';
    } else {
      meta[key] = scalar(raw);
    }
  }
  return meta;
}

function splitFrontmatter(text) {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(String(text));
  return m ? { meta: parseYamlSubset(m[1]), body: (m[2] || '').trim() } : null;
}

// ---- validation ------------------------------------------------------------

function sanitizeName(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[\s.]+/g, '-').replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z]+/, '').slice(0, 40);
}

/** @returns {{ agent?: object, error?: string }} */
function normalizeAgent(input) {
  const name = String(input?.name ?? '').trim();
  if (!NAME_RE.test(name)) return { error: t('名称需要以小写字母开头，只含小写字母、数字、- 或 _，长度 2–40。') };
  if (RESERVED.has(name)) return { error: t('「{0}」是内置角色的名字，请换一个。', [name]) };
  const description = String(input?.description ?? '').replace(/\s+/g, ' ').trim();
  if (!description) return { error: t('请写一句用途描述：主智能体靠它决定什么时候派这个角色出场。') };
  if (description.length > MAX_DESCRIPTION) return { error: t('用途描述不超过 {0} 个字符。', [MAX_DESCRIPTION]) };
  const prompt = String(input?.prompt ?? '').replace(/\r\n/g, '\n').trim();
  if (!prompt) return { error: t('请写角色说明（提示词）：它要做什么、怎么做、交付什么。') };
  if (prompt.length > MAX_PROMPT) return { error: t('角色说明不超过 {0} 个字符。', [MAX_PROMPT]) };
  if (/^---\s*$/m.test(prompt)) return { error: t('角色说明里不能有单独一行的 ---（会和文件头冲突）。') };
  const access = input?.access === undefined || input?.access === '' ? 'readonly' : input.access;
  if (!ACCESS.includes(access)) return { error: t('权限只能是「只读」或「跟随主对话」。') };
  const cleanModel = (value) => {
    let valueText = String(value ?? '').trim();
    if (MODEL_ALIASES.has(valueText.toLowerCase())) valueText = '';
    if (valueText.length > MAX_MODEL || /[\r\n"]/.test(valueText)) return { error: t('模型名称不合法。') };
    return { value: valueText };
  };
  const legacy = cleanModel(input?.model);
  if (legacy.error) return { error: legacy.error };
  const model = legacy.value;
  const providedModels = input?.models && typeof input.models === 'object' ? input.models : {};
  const models = {};
  for (const channel of CHANNELS) {
    const next = cleanModel(providedModels[channel] ?? input?.[`model_${channel}`] ?? '');
    if (next.error) return { error: next.error };
    models[channel] = next.value;
  }
  // A handwritten legacy `model:` belongs to its own channel only, so a Claude
  // id can never leak into Gemini (or vice versa).
  if (model && !models[channelOfModel(model)]) models[channelOfModel(model)] = model;
  return { agent: { name, description, prompt, access, model, models, enabled: input?.enabled !== false } };
}

// ---- file format -----------------------------------------------------------

function serializeAgent(agent) {
  return [
    '---',
    `name: ${agent.name}`,
    `description: ${JSON.stringify(agent.description)}`,
    `access: ${agent.access}`,
    `model: ${JSON.stringify(agent.model || '')}`,
    `model_codex: ${JSON.stringify((agent.models && agent.models.codex) || '')}`,
    `model_claude: ${JSON.stringify((agent.models && agent.models.claude) || '')}`,
    `model_gemini: ${JSON.stringify((agent.models && agent.models.gemini) || '')}`,
    `enabled: ${agent.enabled !== false}`,
    '---',
    agent.prompt.trim(),
    ''
  ].join('\n');
}

function parseAgentFile(text) {
  const parsed = splitFrontmatter(text);
  if (!parsed) return { error: t('文件需要以 --- 包起来的头部信息开头。') };
  const { meta, body } = parsed;
  return normalizeAgent({
    name: meta.name,
    description: meta.description,
    prompt: body,
    access: meta.access === undefined ? 'readonly' : meta.access,
    model: meta.model,
    models: {
      codex: meta.model_codex,
      claude: meta.model_claude,
      gemini: meta.model_gemini
    },
    enabled: meta.enabled
  });
}

// ---- storage ---------------------------------------------------------------

/** @returns {{ agents: object[], errors: {file: string, message: string}[], dir: string }} */
function listAgents(dir = agentsDir()) {
  const agents = [];
  const errors = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('.')).sort(); } catch (_) {}
  const seen = new Set();
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch (err) { errors.push({ file, message: err.message }); continue; }
    const result = parseAgentFile(text);
    if (result.error) { errors.push({ file, message: result.error }); continue; }
    if (seen.has(result.agent.name)) { errors.push({ file, message: t('和另一个文件重名（{0}），已忽略。', [result.agent.name]) }); continue; }
    if (agents.length >= MAX_AGENTS) { errors.push({ file, message: t('最多支持 {0} 个自定义子智能体。', [MAX_AGENTS]) }); continue; }
    seen.add(result.agent.name);
    agents.push({ ...result.agent, file });
  }
  return { agents, errors, dir };
}

const enabledAgents = (dir) => listAgents(dir).agents.filter((a) => a.enabled);

function moveToTrash(dir, file) {
  const trash = path.join(dir, '.trash');
  ensureDir(trash);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.renameSync(path.join(dir, file), path.join(trash, `${stamp}-${file}`));
}

/**
 * Create or update. `original` is the name being edited (so a rename replaces
 * the old file instead of leaving two). Never silently overwrites a different
 * agent that already owns the name.
 */
function saveAgent(input, { original = '', dir = agentsDir() } = {}) {
  const result = normalizeAgent(input);
  if (result.error) throw new AgentError(result.error);
  const agent = result.agent;
  const current = listAgents(dir);
  const clash = current.agents.find((a) => a.name === agent.name);
  if (clash && clash.name !== original) throw new AgentError(t('已经有一个叫「{0}」的子智能体。', [agent.name]));
  if (!clash && current.agents.length >= MAX_AGENTS) throw new AgentError(t('最多支持 {0} 个自定义子智能体。', [MAX_AGENTS]));
  ensureDir(dir);
  const file = `${agent.name}.md`;
  // A different, unreadable file may already sit at the target path.
  if (fs.existsSync(path.join(dir, file)) && !clash) throw new AgentError(t('文件 {0} 已存在但无法识别，请先处理它。', [file]));
  writeFileAtomic(path.join(dir, file), serializeAgent(agent), 0o644);
  const old = current.agents.find((a) => a.name === original);
  if (old && old.file !== file) {
    try { moveToTrash(dir, old.file); } catch (_) {}
  }
  return { ...agent, file };
}

function removeAgent(name, { dir = agentsDir() } = {}) {
  const found = listAgents(dir).agents.find((a) => a.name === name);
  if (!found) return false;
  moveToTrash(dir, found.file);
  return true;
}

function setEnabled(name, enabled, { dir = agentsDir() } = {}) {
  const found = listAgents(dir).agents.find((a) => a.name === name);
  if (!found) throw new AgentError(t('找不到这个子智能体。'));
  return saveAgent({ ...found, enabled: Boolean(enabled) }, { original: name, dir });
}

// ---- import from other tools ----------------------------------------------

const SOURCES = [
  { kind: 'claude', label: 'Claude Code', dir: (home) => path.join(home, '.claude', 'agents'), ext: '.md' },
  { kind: 'gemini', label: 'Gemini CLI', dir: (home) => path.join(home, '.gemini', 'agents'), ext: '.md' },
  { kind: 'codex', label: 'Codex', dir: (home) => path.join(home, '.codex', 'agents'), ext: '.toml' }
];

function tomlValue(text, key) {
  const multi = new RegExp(`^${key}\\s*=\\s*("""|''')\\r?\\n?([\\s\\S]*?)\\1`, 'm').exec(text);
  if (multi) return multi[2].replace(/\\\r?\n\s*/g, '').trim();
  const single = new RegExp(`^${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')`, 'm').exec(text);
  if (!single) return '';
  try { return single[1].startsWith('"') ? JSON.parse(single[1]) : single[1].slice(1, -1); } catch (_) { return ''; }
}

function accessFromTools(tools) {
  if (!Array.isArray(tools) && typeof tools !== 'string') return 'inherit';
  const list = (Array.isArray(tools) ? tools : tools.split(',')).map((t) => String(t).trim()).filter(Boolean);
  if (!list.length) return 'inherit';
  return list.some((t) => t === '*' || WRITE_LIKE.test(t)) ? 'inherit' : 'readonly';
}

function convertImported(kind, text, fileName) {
  let raw;
  if (kind === 'codex') {
    raw = {
      name: tomlValue(text, 'name') || path.basename(fileName, '.toml'),
      description: tomlValue(text, 'description'),
      prompt: tomlValue(text, 'developer_instructions'),
      model: tomlValue(text, 'model'),
      access: 'inherit'
    };
  } else {
    const parsed = splitFrontmatter(text);
    if (!parsed) return { error: t('没有找到文件头（--- 包起来的部分）。') };
    const { meta, body } = parsed;
    raw = {
      name: meta.name || path.basename(fileName, '.md'),
      description: meta.description,
      prompt: body,
      model: typeof meta.model === 'string' ? meta.model : '',
      access: accessFromTools(meta.tools)
    };
  }
  raw.name = sanitizeName(raw.name);
  // A model imported from one tool belongs to that tool's channel only.
  if (raw.model) raw.models = { [kind]: raw.model };
  return normalizeAgent(raw);
}

/** Candidates found in other tools' user-level agent folders. Nothing is written. */
function scanImportable({ home = os.homedir(), dir = agentsDir() } = {}) {
  const existing = new Set(listAgents(dir).agents.map((a) => a.name));
  const found = [];
  for (const source of SOURCES) {
    let files = [];
    try { files = fs.readdirSync(source.dir(home)).filter((f) => f.endsWith(source.ext) && !f.startsWith('.')).sort(); } catch (_) { continue; }
    for (const file of files) {
      const id = `${source.kind}:${file}`;
      let text;
      try { text = fs.readFileSync(path.join(source.dir(home), file), 'utf8'); } catch (err) { found.push({ id, source: source.label, file, error: err.message }); continue; }
      const result = convertImported(source.kind, text, file);
      if (result.error) { found.push({ id, source: source.label, file, error: result.error }); continue; }
      found.push({ id, source: source.label, file, ...result.agent, exists: existing.has(result.agent.name) });
    }
  }
  return found;
}

function importAgents(ids, { home = os.homedir(), dir = agentsDir() } = {}) {
  const wanted = new Set(ids || []);
  const imported = [];
  const skipped = [];
  for (const item of scanImportable({ home, dir })) {
    if (!wanted.has(item.id)) continue;
    if (item.error) { skipped.push({ id: item.id, reason: item.error }); continue; }
    if (item.exists) { skipped.push({ id: item.id, reason: t('已有同名的「{0}」', [item.name]) }); continue; }
    try {
      saveAgent({ ...item, enabled: true }, { dir });
      imported.push(item.name);
    } catch (err) {
      skipped.push({ id: item.id, reason: err.message });
    }
  }
  return { imported, skipped };
}

// ---- channel rendering -----------------------------------------------------

function composePrompt(agent, mode) {
  const lines = [agent.prompt.trim()];
  if (agent.access === 'readonly') lines.push('Your role is read-only: inspect and report, and never modify files or other state, directly or through the shell.');
  lines.push(CHILD_INSTRUCTIONS);
  if (mode) lines.push(`Runtime role: ${agent.name}. Parent permission mode: ${mode}.`);
  return lines.join('\n\n');
}

/** The model this role uses on one channel. A legacy single `model` only applies to its own channel. */
function agentModel(agent, channel) {
  const direct = agent?.models && agent.models[channel];
  if (direct) return String(direct);
  const legacy = String(agent?.model || '');
  return legacy && channelOfModel(legacy) === channel ? legacy : '';
}

/** Models the Claude provider table must declare for these agents. */
function claudeModelIds(agents) {
  return [...new Set(agents.filter((a) => a.enabled !== false).map((a) => agentModel(a, 'claude')).filter(Boolean))];
}

/**
 * opencode `agent` entries. Read-only roles deny everything and then re-open the
 * inspection tools with the parent's own rule for each; inherit roles take the
 * parent's permission table. Neither can start another sub-agent.
 */
function renderClaude(agents, { permission = {}, mode = 'default', allowed = null } = {}) {
  const allowedIds = allowed && allowed.length ? new Set(allowed.map((id) => String(id).toLowerCase())) : null;
  const out = {};
  for (const agent of agents) {
    if (agent.enabled === false) continue;
    const entry = { description: agent.description, mode: 'subagent', prompt: composePrompt(agent, mode) };
    if (agent.access === 'readonly') {
      entry.permission = { '*': 'deny', edit: 'deny', write: 'deny', apply_patch: 'deny', task: 'deny', question: 'deny' };
      for (const tool of ['read', 'glob', 'grep', 'lsp', 'external_directory']) {
        entry.permission[tool] = permission[tool] ?? permission['*'] ?? 'ask';
      }
    } else {
      entry.permission = { ...permission, task: 'deny' };
    }
    const model = agentModel(agent, 'claude');
    if (isClaudeModel(model) && (!allowedIds || allowedIds.has(model.toLowerCase()))) entry.model = `anthropic/${model}`;
    out[agent.name] = entry;
  }
  return out;
}

/** Gemini CLI agent files. The child identity contract is injected by the engine patch, so it is not repeated here. */
function renderGemini(agents, { allowed = null } = {}) {
  const allowedIds = allowed && allowed.length ? new Set(allowed.map((id) => String(id).toLowerCase())) : null;
  const files = [];
  for (const agent of agents) {
    if (agent.enabled === false) continue;
    const head = ['---', `name: ${agent.name}`, `description: ${JSON.stringify(agent.description)}`, 'kind: local'];
    if (agent.access === 'readonly') {
      head.push('tools:', ...GEMINI_READ_TOOLS.map((tool) => `  - ${tool}`));
    }
    const model = agentModel(agent, 'gemini');
    if (isGeminiModel(model) && (!allowedIds || allowedIds.has(model.toLowerCase()))) head.push(`model: ${JSON.stringify(model)}`);
    head.push('---');
    const body = agent.access === 'readonly'
      ? `${agent.prompt.trim()}\n\nYour role is read-only: inspect and report, and never modify files or other state.`
      : agent.prompt.trim();
    files.push({ file: `${FILE_PREFIX}${agent.name}.md`, text: `${head.join('\n')}\n${body}\n` });
  }
  return files;
}

/** Write the wanted files and remove CoCode's own stale ones; the user's other files in the folder stay. */
function syncFiles(dir, files, { prefix, ext }) {
  const wanted = new Map(files.map((f) => [f.file, f.text]));
  let existing = [];
  try { existing = fs.readdirSync(dir); } catch (_) {}
  for (const file of existing) {
    if (file.startsWith(prefix) && file.endsWith(ext) && !wanted.has(file)) {
      try { fs.rmSync(path.join(dir, file), { force: true }); } catch (_) {}
    }
  }
  if (!wanted.size) return;
  ensureDir(dir);
  for (const [file, text] of wanted) {
    const target = path.join(dir, file);
    let same = false;
    try { same = fs.readFileSync(target, 'utf8') === text; } catch (_) {}
    if (!same) writeFileAtomic(target, text, 0o644);
  }
}

function syncGeminiAgents(dir, agents, options) {
  syncFiles(dir, renderGemini(agents, options), { prefix: FILE_PREFIX, ext: '.md' });
}

/**
 * Codex role tables + role files. Codex replaces the global
 * `subagent_developer_instructions` with a role's own `developer_instructions`
 * (measured on 0.162), so the identity contract is embedded here. A role model
 * is only written when the catalog offers it, with that model's default effort,
 * so an unavailable model degrades to "inherit" instead of failing every spawn.
 */
function renderCodex(agents, { rolesDir = codexRolesDir(), catalog = [] } = {}) {
  const tables = [];
  const files = [];
  const slugOf = (name) => catalog.find((c) => c.slug.toLowerCase() === String(name).toLowerCase());
  for (const agent of agents) {
    if (agent.enabled === false) continue;
    const lines = [`developer_instructions = ${JSON.stringify(composePrompt(agent, ''))}`];
    const wanted = agentModel(agent, 'codex');
    const model = wanted ? slugOf(wanted) : null;
    if (model) {
      lines.push(`model = ${JSON.stringify(model.slug)}`);
      if (model.effort) lines.push(`model_reasoning_effort = ${JSON.stringify(model.effort)}`);
    }
    const file = path.join(rolesDir, `${agent.name}.toml`);
    files.push({ file: path.basename(file), text: `${lines.join('\n')}\n` });
    tables.push(`[agents.${agent.name}]\ndescription = ${JSON.stringify(agent.description)}\nconfig_file = ${JSON.stringify(file)}\n`);
  }
  return { tables, files, dir: rolesDir };
}

function syncCodexRoles(rendered) {
  syncFiles(rendered.dir, rendered.files, { prefix: '', ext: '.toml' });
}

/**
 * User roles plus the built-in tiers. A user role with the same name wins, so
 * an existing custom `quick` is never silently replaced by the built-in one.
 */
function mergeTierAgents(userAgents, settings, models, channel) {
  const user = Array.isArray(userAgents) ? userAgents.filter((a) => a && a.enabled !== false) : [];
  const tiers = require('./subagent-tiers.cjs').resolveTierAgents(settings, models, channel);
  const names = new Set(user.map((a) => a.name));
  return [...user, ...tiers.filter((a) => !names.has(a.name))];
}

function allAgents(settings, models, { dir = agentsDir(), channel } = {}) {
  return mergeTierAgents(enabledAgents(dir), settings, models, channel);
}

/** What the engine's model catalog offers: [{ slug, effort }]. */
function readCatalogModels(catalogFile = path.join(CODEX_HOME, 'model_catalog.json')) {
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
    return (parsed.models || []).filter((m) => m?.slug).map((m) => ({ slug: m.slug, effort: m.default_reasoning_level || '' }));
  } catch (_) {
    return [];
  }
}

module.exports = {
  AgentError, NAME_RE, RESERVED, ACCESS, MAX_AGENTS, MAX_DESCRIPTION, MAX_PROMPT,
  agentsDir, codexRolesDir,
  normalizeAgent, sanitizeName, serializeAgent, parseAgentFile, splitFrontmatter,
  listAgents, enabledAgents, saveAgent, removeAgent, setEnabled,
  scanImportable, importAgents, convertImported,
  composePrompt, isClaudeModel, isGeminiModel, channelOfModel, agentModel, claudeModelIds, renderClaude, renderGemini, renderCodex,
  mergeTierAgents, allAgents, syncGeminiAgents, syncCodexRoles, readCatalogModels
};

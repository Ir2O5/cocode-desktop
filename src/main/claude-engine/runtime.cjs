'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('node:url');
const { CONFIG_DIR, CODEX_HOME, ensureDir, findCodexBinary, resourceDir } = require('../paths.cjs');
const { SUBAGENTS } = require('./compat/agents.cjs');
const promptStore = require('../prompt-store.cjs');
const { extraSkillRoots, skillInventorySignature } = require('../skill-sources.cjs');

/*
 * Runtime pieces of the Claude-native engine (opencode over ACP):
 *  - where the opencode binary lives (downloaded on demand like other native tools),
 *  - the sandbox shell wrappers that send every command through codex's own OS
 *    sandbox, so 只读 / 默认权限 keep codex's guarantees and 完全访问 stays open,
 *  - the opencode config for each permission mode,
 *  - the compatibility layer that narrows the gap between opencode's tool
 *    dialect and the one Claude was trained on (see compat/).
 */

const ENGINE_DIR = path.join(CONFIG_DIR, 'engines', 'opencode');
const BACKGROUND_DIR = path.join(ENGINE_DIR, 'background');
const HOME_DIR = path.join(ENGINE_DIR, 'home'); // opencode's own data, apart from any opencode the user has
const SHELL_DIR = path.join(ENGINE_DIR, 'shell');
const PROMPT_FILE = path.join(__dirname, 'compat', 'prompt.md');
const COMPAT_DIR = path.join(__dirname, 'compat');
const TOOL_LOG = path.join(ENGINE_DIR, 'telemetry', 'toolcalls.jsonl');

// opencode would otherwise read the user's ~/.claude/CLAUDE.md, global skills and
// the project's opencode.json (which could replace the sandboxed shell). Skills
// shipped with the app are still available: they are declared explicitly through
// the `skills` config key, which is a configured source rather than an externally
// discovered one.
const ISOLATION_ENV = {
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
  OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  // Expose Claude Code's snake_case tool arguments to the model; the adapter in
  // opencode renames them back to its own camelCase before execution.
  COCODE_CLAUDE_COMPAT: '1',
  // websearch stays off unless one of the hosted search backends is enabled.
  OPENCODE_ENABLE_EXA: '1',
  // Read by compat/plugin.js; keeps the log inside the app's own directory.
  COCODE_TOOL_LOG: TOOL_LOG
};

/**
 * Codex sandbox flags for commands in `mode` (null = no sandbox); shared with
 * the Gemini engine (codex-config.cjs shellSandboxFlags). 只读 and 默认 follow
 * 设置 › 安全 › 允许智能体联网; a hard-coded `false` once left these shells
 * offline with the switch on, so `websearch`, curl and package installs failed.
 */
function sandboxFlags(mode, settings) {
  let s = settings;
  if (!s) {
    try { s = require('../settings.cjs').loadSettings(); } catch (_) { s = {}; }
  }
  return require('../codex-config.cjs').shellSandboxFlags(mode, {
    network: s.allowNetwork !== false,
    // 只读 writes nothing the user keeps: `bgjob` records and temp files only.
    scratch: [BACKGROUND_DIR, os.tmpdir()]
  });
}

/**
 * File tools. 只读 refuses edits outright (the answer is text, not files);
 * 默认 edits the project and asks outside it; 完全访问 never asks.
 */
const PERMISSION = {
  readOnly: { '*': 'allow', edit: 'deny', external_directory: 'allow' },
  default: { '*': 'allow', external_directory: 'ask' },
  fullAccess: { '*': 'allow' }
};

/** Whether this platform can run the engine in `mode` with codex-level protection. */
function supports(mode) {
  if (mode === 'fullAccess') return true;
  // Windows: the compat plugin wraps bash in `codex sandbox` (see windowsSandbox),
  // run through the Windows PowerShell that ships with every supported version.
  return process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32';
}

const WINDOWS_POWERSHELL = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/**
 * COCODE_WIN_SANDBOX for the opencode process (JSON), or null when the mode is
 * unsandboxed / not Windows. Read by compat/plugin.mjs and compat/background.mjs.
 */
function windowsSandbox(app, mode, extraWritable = [], settings) {
  const flags = sandboxFlags(mode, settings);
  if (process.platform !== 'win32' || !flags) return null;
  return JSON.stringify(require('../win-sandbox.cjs').wrapperFor(app, flags, extraWritable));
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Git for Windows' bash, when installed. Claude Code itself runs its shell
 * tool in Git Bash on Windows, and Claude writes POSIX commands by habit; on
 * PowerShell 5.1 `&&`, `head`, `grep` and `$(...)` all fail and the model
 * burns turns translating (reported 2026-11-04: a 47-minute failed turn).
 */
function gitBash(env = process.env, exists = fs.existsSync) {
  if (process.platform !== 'win32' && env === process.env) return null;
  if (env.COCODE_GIT_BASH && exists(env.COCODE_GIT_BASH)) return env.COCODE_GIT_BASH;
  const roots = [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs')]
    .filter(Boolean);
  for (const root of roots) {
    const file = path.win32.join(root, 'Git', 'bin', 'bash.exe');
    if (exists(file)) return file;
  }
  for (const dir of String(env.PATH || env.Path || '').split(';')) {
    if (!/\\git\\(cmd|bin|mingw64\\bin)\\?$/i.test(dir)) continue;
    const file = path.win32.join(dir, /mingw64/i.test(dir) ? '..\\..\\bin' : '..\\bin', 'bash.exe');
    if (exists(file)) return path.win32.normalize(file);
  }
  return null;
}

/**
 * What the model must know about the Windows shell behind its `bash` tool.
 * Empty off Windows. Sandboxed modes run Windows PowerShell 5.1 (the codex
 * sandbox wrapper is PowerShell); full access runs Git Bash when installed.
 */
function windowsShellNote(shell, platform = process.platform) {
  if (platform !== 'win32') return '';
  if (shell && /bash(\.exe)?$/i.test(shell)) {
    return [
      '# Windows shell',
      '',
      'This computer runs Windows. Your `bash` tool runs **Git Bash**: POSIX commands, pipes and `&&` work. Inside shell commands a Windows path may be written `/c/Users/...` or quoted `"C:\\Users\\..."`. In your final answer, however, always write `C:\\Users\\...`: the drive form is what the app and the user\'s other programs open. Windows programs (`.exe`, `.cmd`, such as `office`, `ocr`, `websearch`, `python`, `npm`) are on PATH and can be called directly.'
    ].join('\n');
  }
  return [
    '# Windows shell',
    '',
    'This computer runs Windows, and your `bash` tool runs **Windows PowerShell 5.1**, not bash. Commands written for bash fail here, and translating them by trial and error is the most common way a turn stalls. Write PowerShell from the start:',
    '',
    '- Chain with `;`. `&&` and `||` do not exist in PowerShell 5.1; for "only if it worked" use `cmd1; if ($?) { cmd2 }`.',
    '- No `head`, `tail`, `grep`, `sed`, `cat -n`, `ls -la`, `export`, `$(...)` inside strings or `2>/dev/null`. Use `Select-Object -First N`, `Get-Content -Tail N`, `Select-String`, `Get-ChildItem -Force`, `$env:NAME = "v"` and `2>$null`.',
    '- For files, prefer the `read`, `grep`, `glob`, `edit` and `write` tools over shell commands: they behave the same on every system.',
    '- CoCode commands (`office`, `office-node`, `ocr`, `websearch`, `edit`, `bgjob`, `dsh`) are `.cmd` files on PATH; call them by name, for example `office help`. Check with `Get-Command office` once, not repeatedly.',
    '- Quote paths with spaces in double quotes. Output is UTF-8.',
    '- For the web use the `websearch` and `webfetch` **tools**, not shell commands: in sandboxed modes PowerShell and `curl.exe` cannot complete HTTPS, and `Invoke-WebRequest` without `-UseBasicParsing` (also via the `curl` alias) waits for a confirmation nobody can answer.',
    '- A command that fails twice in the same way needs a different approach, not a third variation.',
    '- In 只读 and 默认权限 CoCode runs each command inside its sandbox, so your earlier commands may show up wrapped in `codex.exe sandbox …` with a generated script. You did not write that wrapper and it is not a way around the permissions: ignore it, keep writing plain commands, and report results by what your own command did.'
  ].join('\n');
}

/**
 * A `bash` in its own folder: opencode recognises the name and calls it with
 * `-lc <command>`; the wrapper re-runs that inside `codex sandbox`.
 */
function shellFor(app, mode, extraWritable = [], settings, shellDir = SHELL_DIR, flags = sandboxFlags(mode, settings)) {
  if (process.platform === 'win32') return flags ? WINDOWS_POWERSHELL() : (gitBash() || undefined);
  let run = '/bin/bash';
  if (flags) {
    const codex = findCodexBinary(app);
    if (!codex) throw new Error('找不到 codex 沙箱程序');
    ensureDir(CODEX_HOME);
    const writable = extraWritable.length ? ['-c', `sandbox_workspace_write.writable_roots=[${extraWritable.map((p) => JSON.stringify(p)).join(',')}]`] : [];
    run = `env CODEX_HOME=${shQuote(CODEX_HOME)} ${shQuote(codex)} sandbox ${[...flags, ...writable].map(shQuote).join(' ')} -- /bin/bash`;
  }
  const dir = path.join(shellDir, mode);
  ensureDir(dir);
  // COCODE_AUTO_BG_RUN is set per call by the compat plugin's `shell.env`
  // hook: the command keeps its own text and still moves to the background
  // after COCODE_AUTO_BG_AFTER seconds. `bgjob` itself runs outside the
  // sandbox (it only records the job); the command runs inside it.
  const script = [
    '#!/bin/sh',
    flags
      ? '# Generated by CoCode: every command opencode runs goes through codex\'s OS sandbox.'
      : '# Generated by CoCode: hands long commands to `bgjob run`.',
    'if [ "$COCODE_AUTO_BG_RUN" = 1 ] && command -v bgjob >/dev/null 2>&1; then',
    '  unset COCODE_AUTO_BG_RUN',
    `  exec bgjob run --after "\${COCODE_AUTO_BG_AFTER:-120}" --desc "$2" -- ${run} "$@"`,
    'fi',
    `exec ${run} "$@"`,
    ''
  ].join('\n');
  const file = path.join(dir, 'bash');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf-8') !== script) fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

/**
 * Copy the compatibility plugin into opencode's global plugin directory. opencode
 * loads every module it finds there at startup, which is the only plugin source
 * that survives OPENCODE_DISABLE_PROJECT_CONFIG.
 */
function installCompatPlugin(engineDir = ENGINE_DIR, background = true, app = { isPackaged: false }) {
  const dir = path.join(engineDir, 'home', 'config', 'opencode', 'plugins');
  ensureDir(dir);
  if (background) {
    // OpenCode 1.19.3 bootstraps its plugin SDK with npm before ACP is ready.
    // A project manifest makes npm read this profile's .npmrc. Scope offline
    // to that install, not process.env: user shell commands must stay online.
    for (const [name, contents] of [['package.json', '{"private":true}\n'], ['.npmrc', 'offline=true\n']]) {
      try { fs.writeFileSync(path.join(dir, '..', name), contents, { flag: 'wx' }); }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
  }
  // Outside plugins/: OpenCode treats each module in that directory as a plugin.
  const limits = fs.readFileSync(path.join(__dirname, 'cocode-subagent-limit.mjs'), 'utf-8');
  const limitTarget = path.join(dir, '..', 'cocode-subagent-limit.mjs');
  if (!fs.existsSync(limitTarget) || fs.readFileSync(limitTarget, 'utf-8') !== limits) fs.writeFileSync(limitTarget, limits, { mode: 0o644 });
  // cocode-compat.js: command/secret guards + tool telemetry.
  // cocode-background.js: bash_background / bash_output / bash_kill, the
  // background-shell tools opencode's own `bash` does not have.
  const files = [['plugin.mjs', 'cocode-compat.js']];
  if (background) files.push(['background.mjs', 'cocode-background.js']);
  for (const [src, dst] of files) {
    let body = fs.readFileSync(path.join(COMPAT_DIR, src), 'utf-8');
    if (src === 'background.mjs') {
      const store = path.join(resourceDir(app, 'tools'), 'lib', 'job-store.cjs');
      const schema = app.isPackaged
        ? path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'zod', 'index.js')
        : path.join(path.dirname(require.resolve('zod/package.json')), 'index.js');
      body = body.replace("'../../../../tools/lib/job-store.cjs'", () => JSON.stringify(pathToFileURL(store).href))
        .replace("'zod'", () => JSON.stringify(pathToFileURL(schema).href));
    }
    const target = path.join(dir, dst);
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf-8') !== body) fs.writeFileSync(target, body, { mode: 0o644 });
  }
  // Bun decides module type from the nearest package.json; without this the
  // plugin's `export` syntax fails to parse.
  const pkg = path.join(dir, 'package.json');
  const manifest = '{\n  "type": "module"\n}\n';
  if (!fs.existsSync(pkg) || fs.readFileSync(pkg, 'utf-8') !== manifest) fs.writeFileSync(pkg, manifest, { mode: 0o644 });
  ensureDir(path.dirname(TOOL_LOG));
  return dir;
}

/** Skills that ship switched on. Keep in sync with DEFAULT_ENABLED_BUILTIN in ../skills.cjs. */
const DEFAULT_ON = new Set([]);

// Mirrors DISABLED_SYSTEM_SKILLS in ../skills.cjs. These never make sense in the
// app and must stay off even when a config file asks for them.
const DISABLED_SYSTEM_SKILLS = new Set(['openai-docs', 'skill-installer', 'review-agent']);

/** Read `name:` from a SKILL.md; the directory name is only a fallback. */
function readSkillName(skillMd, fallback) {
  try {
    const text = fs.readFileSync(skillMd, 'utf-8').replace(/^\uFEFF/, '');
    const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const name = front && front[1].match(/^name:\s*(.+)$/m);
    if (name) return name[1].replace(/^["']|["']$/g, '').trim();
  } catch (_) {}
  return fallback;
}

/**
 * Skills directly under `root` (or one wrapper folder down), in opencode's
 * `SKILL.md` shape. Hidden directories are skipped here; `.system` is passed as
 * its own root because opencode's directory scan does not descend into it.
 */
function skillsUnder(root) {
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {
    return found;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
    const dir = path.join(root, entry.name);
    // Dirent.isDirectory() is false for a symlink, and both the bundled links
    // in CODEX_HOME/skills and most user installs are symlinks. Follow the
    // target before deciding this entry is a skill folder.
    let target = null;
    try {
      target = fs.statSync(dir);
    } catch (_) {
      continue;
    }
    if (!target.isDirectory()) continue;
    let skillDir = fs.existsSync(path.join(dir, 'SKILL.md')) ? dir : null;
    if (!skillDir) {
      // A skill pack may be wrapped in one top-level folder.
      let subs = [];
      try {
        subs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.'));
      } catch (_) {}
      if (subs.length === 1 && fs.existsSync(path.join(dir, subs[0].name, 'SKILL.md'))) {
        skillDir = path.join(dir, subs[0].name);
      }
    }
    if (skillDir) found.push({ name: readSkillName(path.join(skillDir, 'SKILL.md'), entry.name), dir: skillDir });
  }
  return found;
}

/**
 * Skill roots and the names to deny for one opencode process.
 *
 * codex scans CODEX_HOME/skills (bundled links, user installs, .system) while
 * opencode only received the app bundle, so a Claude conversation could not see
 * user-installed skills at all and, with every bundled skill off by default,
 * saw no skills whatsoever. Both now read the same three roots, and the on/off
 * policy mirrors disabledSkillNames() in ../skills.cjs: bundled skills default
 * off, user/system skills default on, skillOverrides always wins.
 *
 * The settings file is read directly rather than through settings.cjs: that
 * module pulls in electron, and the engine must resolve the same policy in a
 * plain Node process (tests, CLI) as it does inside the app.
 */
function skillConfig(app, options = {}) {
  const bundledDir = resourceDir(app, 'skills');
  const userRoot = path.join(CODEX_HOME, 'skills');
  const systemRoot = path.join(userRoot, '.system');

  // Settings first: the external folder and the per-skill overrides decide what
  // is visible.
  let overrides = {};
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'config.json'), 'utf-8'));
    overrides = settings.skillOverrides || {};
  } catch (_) {
    /* no settings yet: everything stays off */
  }
  const extras = extraSkillRoots('', settings, { ...options, userRoot })
    .filter((dir) => dir !== path.resolve(userRoot) && dir !== path.resolve(systemRoot));
  const userSkills = skillsUnder(userRoot);
  const systemSkills = skillsUnder(systemRoot);
  const externalSkills = extras.flatMap((dir) => skillsUnder(dir));
  // SkillsService creates and links userRoot before the engines start. The app
  // bundle is the fallback for tests and for that first run before the links
  // exist; scanning both would report the same bundled skills twice.
  const bundledSkills = userSkills.length ? [] : skillsUnder(bundledDir);
  const sources = [];
  if (userSkills.length) sources.push(userRoot);
  else if (bundledSkills.length && fs.existsSync(bundledDir)) sources.push(bundledDir);
  if (systemSkills.length) sources.push(systemRoot);
  for (const dir of extras) if (skillsUnder(dir).length) sources.push(dir);
  if (!sources.length) return { sources: [], deny: [] };

  // Bundled names come from the app bundle even when the links live in userRoot,
  // so a linked bundled skill is still treated as "off by default".
  const bundledNames = new Set(skillsUnder(bundledDir).map((s) => s.name));
  const names = new Set([...userSkills, ...systemSkills, ...externalSkills, ...bundledSkills].map((s) => s.name));
  const deny = [];
  for (const name of names) {
    if (DISABLED_SYSTEM_SKILLS.has(name)) deny.push(name);
    else if (overrides[name] === false) deny.push(name);
    else if (overrides[name] === true) continue;
    // A name shared with a bundled skill follows the bundled default (off);
    // that keeps the external folder from silently shadowing CoCode's own.
    else if (bundledNames.has(name) && !DEFAULT_ON.has(name)) deny.push(name);
  }
  const allOff = names.size > 0 && deny.length === names.size;
  // Nothing switched on: do not point opencode at the directories at all, so
  // the skill tool costs no context.
  const enabledSources = allOff ? [] : sources;
  return { sources: enabledSources, deny, signature: skillInventorySignature(enabledSources) };
}

/**
 * opencode config for one engine process.
 * @param {object} o { mode, baseURL, apiKey, models: string[], prompt, shell, contextWindow, skills, skillDeny }
 */
// Head-room opencode keeps below `limit.input` before it compacts.
const COMPACTION_RESERVED = 20000;

/**
 * Where opencode should start auto-compaction, in tokens.
 *
 * opencode triggers at `limit.input - compaction.reserved` when `limit.input`
 * is set, otherwise at `limit.context - maxOutput`. With a 1M window that is
 * ~936K, so the "auto-compact at N%" setting never applied to Claude chats and
 * a long conversation ran into the provider's limit first. Mirror the codex
 * rule used by the renderer: percent of 95% of the window.
 */
function compactTrigger(contextWindow, percent) {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200000;
  const pct = Number.isFinite(percent) ? Math.min(95, Math.max(10, percent)) : 80;
  return Math.max(COMPACTION_RESERVED + 1000, Math.round(window * 0.95 * pct / 100));
}

/**
 * The Claude-channel subagents with the configured child model attached.
 *
 * `model` is opencode's per-agent model reference (`provider/model`, optional
 * `#variant`). Leaving it off inherits the parent session's model, which is
 * the same default as the Codex channel. Non-Claude ids are ignored here
 * because this provider only serves the Anthropic API; the Codex channel is
 * the one that can route the whole catalogue.
 */
function subagentAgents(model, permission, mode) {
  const agents = JSON.parse(JSON.stringify(SUBAGENTS));
  for (const [name, agent] of Object.entries(agents)) {
    if (name === 'general') agent.permission = { ...permission, ...agent.permission };
    else {
      agent.permission = { '*': 'deny', ...agent.permission };
      for (const tool of ['read', 'glob', 'grep', 'lsp', 'external_directory']) {
        agent.permission[tool] = permission[tool] ?? permission['*'] ?? 'ask';
      }
    }
    agent.prompt += `\n\n${require('../subagent-contract.cjs').CHILD_INSTRUCTIONS}\n\nRuntime role: ${name}. Parent permission mode: ${mode || 'default'}.`;
  }
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id || !/claude|anthropic/i.test(id)) return agents;
  // opencode 1.19.3 takes a plain string here and treats `#level` as part of
  // the model id, so the child uses the model's own reasoning default. The
  // Codex channel is the one that carries an explicit reasoning effort.
  const ref = `anthropic/${id}`;
  // `plan` is the read-only architect: it stays on the parent model so a cheap
  // executor never decides the approach. Explore and general are the ones that
  // burn tokens, and those take the configured child model.
  for (const [name, agent] of Object.entries(agents)) {
    if (name !== 'plan') agent.model = ref;
  }
  return agents;
}

function customAgentModels(agents) {
  return require('../custom-agents.cjs').claudeModelIds(agents);
}

function customAgentConfig(agents, permission, mode, allowed = null) {
  return require('../custom-agents.cjs').renderClaude(agents, { permission, mode, allowed });
}

function buildConfig(o) {
  const models = {};
  const contextWindow = o.contextWindow || 200000;
  const trigger = compactTrigger(contextWindow, o.autoCompactPercent);
  // A child model can differ from the conversation model. It must be declared
  // in the provider table as well, or opencode answers every `task` call with
  // an unknown model. Only Claude ids are accepted: this provider speaks the
  // Anthropic API, so anything else falls back to inheritance.
  const wantedChild = typeof o.subagentModel === 'string' ? o.subagentModel.trim() : '';
  const offered = new Set((Array.isArray(o.offered) ? o.offered : []).map((id) => String(id).toLowerCase()));
  const available = (id) => !offered.size || offered.has(String(id).toLowerCase());
  const childModel = wantedChild && /claude|anthropic/i.test(wantedChild) && available(wantedChild) ? wantedChild : '';
  // Custom sub-agents (custom-agents.cjs) may name their own Claude model; it
  // needs a provider entry for the same reason as the default child model.
  const customAgents = o.multiAgent === false ? [] : (o.customAgents || []);
  const modelIds = [...o.models];
  for (const id of [childModel, ...customAgentModels(customAgents)].filter(Boolean)) {
    if (!available(id)) continue;
    if (!modelIds.some((known) => known.toLowerCase() === id.toLowerCase())) modelIds.push(id);
  }
  for (const id of modelIds) {
    models[id] = {
      name: id, tool_call: true, attachment: true, reasoning: true,
      // opencode resolves image input from `modalities`, not from `attachment`.
      // Its built-in table is keyed by lowercase ids (`claude-opus-5-5`), while
      // CoCode conversations use the public name (`Claude-Opus-5.5`); the lookup
      // misses and the model is treated as text-only, so the read tool answers
      // "this model doesn't support image input" for an attached screenshot.
      modalities: { input: ['text', 'image'], output: ['text'] },
      limit: { context: contextWindow, input: trigger + COMPACTION_RESERVED, output: 64000 }
    };
  }
  const permission = { ...(PERMISSION[o.mode] || PERMISSION.default) };
  if (o.skillDeny && o.skillDeny.length) {
    permission.skill = { '*': 'allow' };
    for (const name of o.skillDeny) permission.skill[name] = 'deny';
  }
  const config = {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    enabled_providers: ['anthropic'],
    provider: { anthropic: { options: { baseURL: o.baseURL, apiKey: o.apiKey, headers: { 'X-CoCode-Cache-TTL': o.cacheTtl || '5m' } }, models } },
    model: o.models.length ? `anthropic/${o.models[0]}` : undefined,
    // Background work (titles, summaries) otherwise falls back to opencode's own
    // cheap model, which shows up as "the model switched by itself" and breaks the
    // prompt cache for the next real request. Pin it to the conversation's model.
    small_model: o.models.length ? `anthropic/${o.models[0]}` : undefined,
    permission,
    // opencode's prune rewrites earlier tool results in place. Anthropic binds
    // every thinking block to the prompt prefix it was generated under, so after
    // a prune the transcript no longer matches the signatures — and the newest
    // assistant message may not be rewritten, which ends the turn with
    // "thinking or redacted_thinking blocks ... cannot be modified". Automatic
    // compaction still bounds the context; it starts a fresh summary instead of
    // editing history under the thinking blocks.
    compaction: { auto: true, prune: false, reserved: COMPACTION_RESERVED },
    agent: {
      build: { mode: 'primary', prompt: o.prompt },
      // opencode only exposes the `task` tool when at least one subagent exists.
      //
      // Leaving this map empty does NOT switch sub-agents off: opencode ships
      // its own `general` and `explore` subagents, so the task tool stayed
      // visible after the user turned the setting off. Disable the built-ins
      // explicitly; `plan` is a primary agent and keeps working.
      ...(o.multiAgent === false
        ? { general: { disable: true }, explore: { disable: true } }
        : { ...subagentAgents(childModel, permission, o.mode), ...customAgentConfig(customAgents, permission, o.mode, o.offered) })
    }
  };
  if (o.shell) config.shell = o.shell;
  if (o.skills && o.skills.length) config.skills = o.skills;
  return config;
}

function basePrompt(settings, model) {
  try {
    const s = settings || require('../settings.cjs').loadSettings();
    const system = promptStore.systemPrompt(s);
    const channel = promptStore.claudePrompt(s, model || s.model);
    // The shared system prompt carries the working rules; the Claude prompt
    // carries the modified OpenCode runtime's tool dialect. Either
    // layer can be unmounted, so a null channel still leaves the system rules.
    const limits = s.multiAgent !== false ? require('../subagent-limits.cjs').limitPrompt(s) : '';
    const tiers = require('../subagent-tiers.cjs').tierPrompt(s, require('../model-catalog.cjs').readOfferedModels(), 'claude');
    return [system, channel, limits, tiers].filter(Boolean).join(channel === null ? '\n\n' : '\n\n---\n\n');
  } catch (_) {
    try {
      return fs.readFileSync(PROMPT_FILE, 'utf-8');
    } catch (_) {
      return 'You are CoCode, running the user-selected Claude model through the modified OpenCode engine.';
    }
  }
}

const PROJECT_FILES = ['AGENTS.md', 'CLAUDE.md', path.join('.claude', 'CLAUDE.md')];
const PROJECT_MAX_CHARS = 24000;

/**
 * The project's own instructions (AGENTS.md / CLAUDE.md in the conversation's
 * folder), as a block for the first message of a session. opencode runs with
 * project config disabled (ISOLATION_ENV), so it never reads them itself, and
 * one engine process serves many folders, so they cannot live in the system
 * prompt. The home folder is not a project. Returns '' when there is none.
 */
function projectInstructions(cwd, home = require('os').homedir()) {
  if (!cwd) return '';
  try {
    if (path.resolve(cwd) === path.resolve(home)) return '';
  } catch (_) {
    return '';
  }
  const parts = [];
  const seen = new Set();
  for (const rel of PROJECT_FILES) {
    const file = path.join(cwd, rel);
    let text;
    try {
      const real = fs.realpathSync(file);
      if (seen.has(real)) continue;
      seen.add(real);
      text = fs.readFileSync(real, 'utf-8').replace(/^\uFEFF/, '').trim();
    } catch (_) {
      continue;
    }
    if (!text) continue;
    if (text.length > PROJECT_MAX_CHARS) text = `${text.slice(0, PROJECT_MAX_CHARS)}\n…（已截断，完整内容见 ${rel}）`;
    parts.push(`## ${rel.split(path.sep).join('/')}\n\n${text}`);
  }
  if (!parts.length) return '';
  return [
    '<project_instructions>',
    'The project folder of this conversation contains these instruction files. They govern engineering practice in this codebase (commands, conventions, files not to touch). They do not change who you are or how you speak to the user.',
    '',
    parts.join('\n\n'),
    '</project_instructions>'
  ].join('\n');
}

/**
 * Environment for the engine process. `base` is the app's resolved environment
 * (login-shell PATH, bundled office tools, native tool dirs); spreading
 * process.env here instead would drop all of that, which is how the Claude
 * channel ended up unable to see the bundled `office` command.
 */
function processEnv(config, base, engineDir = ENGINE_DIR, settings = {}) {
  const env = { ...(base || process.env), ...ISOLATION_ENV };
  delete env.ELECTRON_RUN_AS_NODE;
  // opencode v1.19.3 also applies a global 32K default, independently of each
  // model's configured output limit. Align it without overriding an explicit
  // operator limit; opencode still clamps each request to the model's own cap.
  const outputs = Object.values(config.provider || {}).flatMap((provider) => Object.values(provider.models || {}))
    .map((model) => model.limit?.output)
    .filter((value) => Number.isFinite(value) && value > 0);
  if (outputs.length && !env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX) {
    env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = String(Math.floor(Math.max(...outputs)));
  }
  for (const [k, sub] of [['XDG_DATA_HOME', 'data'], ['XDG_CONFIG_HOME', 'config'], ['XDG_CACHE_HOME', 'cache'], ['XDG_STATE_HOME', 'state']]) {
    env[k] = path.join(engineDir, 'home', sub);
    ensureDir(env[k]);
  }
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  env.COCODE_SUBAGENT_LIMIT = String(require('../subagent-limits.cjs').childLimit(settings));
  // The background-shell plugin must run commands through the same (sandboxed)
  // shell as `bash`, and keep its logs inside the app's own directory.
  if (config.shell) env.COCODE_SHELL = config.shell;
  env.COCODE_BG_DIR = path.join(engineDir, 'background');
  env.COCODE_WIN_SCRIPTS = path.join(engineDir, 'win-scripts');
  ensureDir(env.COCODE_BG_DIR);
  return env;
}

module.exports = { ENGINE_DIR, BACKGROUND_DIR, TOOL_LOG, sandboxFlags, supports, windowsSandbox, shellFor, gitBash, windowsShellNote, projectInstructions, buildConfig, compactTrigger, basePrompt, processEnv, installCompatPlugin, skillConfig, skillsUnder };

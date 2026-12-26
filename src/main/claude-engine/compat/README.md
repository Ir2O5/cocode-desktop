# Claude compatibility layer

The Claude channel runs on opencode over ACP. opencode is a capable harness, but
its tool names and argument spelling differ from the ones Claude was trained on,
and several Claude Code capabilities had no equivalent in the previous wiring.
This directory closes the gap that can be closed from the outside.

## Files

| File | Role |
| :--- | :--- |
| `prompt.md` | Operating instructions for the Claude channel. Section 0 names the current `bash`/`todowrite` tools and the snake_case file arguments. It also documents file-backed background jobs, bounded completion checks and the verification rule. |
| `agents.cjs` | `explore` / `plan` / `general` subagent definitions. opencode rejects every `task` call with "Unknown agent" unless at least one subagent exists in the config, so this is what makes context isolation work at all. |
| `plugin.mjs` | opencode plugin: guards both `bash` and the legacy `shell` alias; records argument keys, duration, timeout and slow-call flags without argument values. |
| `report.cjs` | Summarises that log. The headline number is the **snake_case rate** — how often the model falls back to its native spelling. |
| `NOTICE.md` | Provenance and licence notes. Everything here is original; no vendor prompt or schema is copied. |

## How it is wired

`runtime.cjs` does four things at engine start:

1. `basePrompt()` reads `prompt.md` and passes it as the primary agent's prompt.
2. `buildConfig()` merges `agents.cjs` into `config.agent`, adds the `skills`
   directory when the user has switched at least one skill on, and denies the
   rest through `permission.skill`.
3. `installCompatPlugin()` copies `plugin.mjs` into opencode's global plugin
   directory (`engines/opencode/home/config/opencode/plugins/`) together with a
   `package.json` marking it as ESM. That directory is the only plugin source
   that survives `OPENCODE_DISABLE_PROJECT_CONFIG`.
4. `processEnv()` merges the app's resolved environment instead of
   `process.env`, so the login-shell PATH and the bundled `office` / native-tool
   directories reach the engine. It also sets `OPENCODE_ENABLE_EXA=1` so the
   `websearch` tool exists. The global `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX`
   follows the highest configured model output limit unless explicitly set by
   the operator; otherwise v1.19.3 silently applies its default 32K cap.

## Verify

```bash
# after running a Claude conversation
node src/main/claude-engine/compat/report.cjs

# machine-readable
node src/main/claude-engine/compat/report.cjs --json
```

What to look at:

- **snake_case rate** — if it is high, the dialect table is not landing. Tighten
  section 0 of `prompt.md` before considering anything heavier.
- **failure rate per tool** — a single tool failing far more than others usually
  means a schema mismatch, not a model problem.
- **blocked** — should be rare. Frequent hits mean the model is attempting
  destructive commands and the prompt's safety section needs work.

Sanity-check the config without launching the app:

```bash
CODEX_AGENT_HOME=/tmp/cocode-check node -e "
const rt = require('./src/main/claude-engine/runtime.cjs');
const cfg = rt.buildConfig({ mode:'default', baseURL:'http://x', apiKey:'k',
  models:['Claude-Opus-5.5'], prompt:'P', skills:['./skills'], skillDeny:['office-pdf'] });
console.log(Object.keys(cfg.agent), cfg.permission);
"
```

## Limits

The kernel patch in `../opencode/` now gives the model snake_case arguments
(`file_path`, `old_string`, `replace_all`) while keeping opencode's internal
tool ids, so the prompt no longer has to translate on every call. Tool names
are still opencode's lowercase ids (`bash`, `read`, `edit`), not Claude Code's
`Bash`/`Read`/`Edit`: ACP tool kinds, permissions and the renderer key off those
ids. The remaining gap is smaller, but this is still a compatible harness, not
Claude Code itself.

The active prompt lives in this directory. Historical prompt comparisons are
not part of the source distribution or a fallback for this integration.

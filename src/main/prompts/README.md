# Prompt and skill contracts

## Assembly

- Every Codex family retains the shared `agent-instructions.md` (or the user's
  `prompts/system.md` override). `models/direct.base.md` is a supplement, not a
  replacement for identity, safety, file protection, skills, or delivery rules.
- Family notes follow the shared layer. Memory, user instructions, and the
  reasoning-language directive retain their existing order.
- Claude's active engine is the modified OpenCode runtime. Its tool contract is
  `../claude-engine/compat/prompt.md`; its user override remains
  `prompts/models/claude.md`. The Codex catalog must not load this contract.
- Legacy `claudeNative: false` cannot send Claude to the general engine.
  Unsupported native permissions are reported, not silently downgraded.
- The live tool list and schemas take precedence over examples in prompt text.
  An optional subagent, skill, or MCP tool must not be assumed present.
- Prompt mount switches are explicit user choices. Family selection alone must
  never silently unmount shared rules.
- Codex checks prompt signatures before a new turn; catalog restarts remain
  deferred while other turns are active. Resetting a prompt or changing a mount
  also invalidates the relevant caches.

## Families

`model-profiles.cjs` matches a model id to a family (first match wins) and
loads its notes from `models/`. Grok has its own `grok.md`; the Meta family
(Muse Spark / Wonder / Wonder Full / Glimmer, Llama) uses `default.md` until
its habits are measured.

## Context compaction

Families flagged `noSilentCompaction` (Gemini, DeepSeek) are compacted only at
the user's threshold or by 立即压缩: no compact-and-retry after an overflow
(`context-guard.cjs`), no dropped screenshots or truncated tool output in the
gateway (`account/request-guard.cjs`), and Gemini CLI's own tool-output masking
is patched off (`native-tools/patch-gemini-acp.cjs`).

## Skills

All three engines (codex, OpenCode for Claude, Gemini CLI) load CoCode's user skills, enabled bundled skills, and a configured
external directory. Installing `auto-skill-activator` in CoCode's user or selected
external directory opts into its SkillBall activation root (`~/.codex/skills`).
Disabling that coordinator removes the implicit bridge; explicitly configured
external directories remain explicit user choices. No external files are copied
or modified.

The shared instructions require matching a task to relevant skill descriptions,
loading their bodies before use, and announcing the selected workflow. Codex reads
the supplied `SKILL.md` path; OpenCode uses its `skill` tool when available.

Codex refreshes bridged sources before the next user turn, not every model tool
call. OpenCode includes the skill inventory signature in its connection cache key;
adding, removing, or editing a skill takes effect on the next connection attach
without terminating a busy connection. Within a running turn, read the exact
skill path returned by the manager rather than assuming discovery refreshed.

## Verification

Run with Node.js:

```sh
node test/prompt-contract.test.cjs
node test/skill-sources.test.cjs
node test/skill-refresh.test.cjs
node test/claude-skills.test.cjs
node test/run.cjs
```

The optional integration test runs the installed OpenCode against a local fake
Anthropic provider. It checks actual discovery and execution of `skill`, without
model credentials or paid inference:

```sh
node test/opencode-skills.integration.cjs /path/to/modified/opencode
```

These checks verify contracts and execution plumbing, not spontaneous skill
selection by every model. That requires separate repeated model evaluations.

## Office workflow regression checks

`node test/office-workflow.test.cjs` checks the assembled Windows GPT contract,
bounded Office recovery and short foreground tasks. It also runs the real Office
CLI and the skill's analysis example against generated workbooks, then verifies
format-preserving cleanup, formulas, record counts and an unchanged original.
On POSIX it exercises the `office-node` wrapper; on Windows the library smoke
check uses the runner directly, so `.cmd`/PowerShell launching still needs a
Windows integration run. These are deterministic checks, not a model latency or
tool-selection benchmark.

## Prompt research (2026-11-17)

The following public primary sources were inspected at pinned revisions. Stars
are a GitHub API snapshot, not a claim that popularity proves effectiveness.
Only workflow principles were adapted; no third-party prompt or tool dialect was
copied wholesale.

| Source | Revision / stars | Applied or deliberately excluded |
| --- | --- | --- |
| [OpenAI Codex](https://github.com/openai/codex/blob/e5839cbc591df02408d5009e287887c7d57a9167/codex-rs/core/gpt-5.2-codex_prompt.md) and its [base instructions](https://github.com/openai/codex/blob/e5839cbc591df02408d5009e287887c7d57a9167/codex-rs/protocol/src/prompts/base_instructions/default.md) | `e5839cbc591df02408d5009e287887c7d57a9167` / 135,513 | Scale planning to complexity; keep changes focused and validate from narrow checks outward. Do not import older hard-coded tool schemas. |
| [Cline ACT prompt](https://github.com/cline/cline/blob/146894b6a42a7a554c6ff37f7bb33fe5122cc33d/sdk/packages/shared/src/prompt/system/act.ts) | `146894b6a42a7a554c6ff37f7bb33fe5122cc33d` / 71,681 | Group independent tool work and verify results. Do not import its always-plan/long-planning wording or Cline-only tools. |
| [Aider base prompts](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_prompts.py) and [edit-block prompt](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_prompts.py) | `5dc9490bb35f9729ef2c95d00a19ccd30c26339c` / 50,143 | Stay within the request and keep edits small and exact. Do not import its ask-to-add-files workflow or SEARCH/REPLACE transport. |

Bundled defaults do not replace a user's `prompts/system.md` or model override.
Existing overrides need an explicit merge or the user's restore-default action.
Prompt changes ship in a client build; this change does not update an installed
client or restart any running service.

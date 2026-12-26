# Prompt and skill contracts

## Assembly

- Non-GPT Codex families retain the shared `agent-instructions.md` (or the
  user's `prompts/system.md` override). `models/direct.base.md` is a supplement,
  not a replacement for identity, safety, file protection, skills, or delivery
  rules.
- GPT models keep the model-specific instructions bundled with their own Codex
  entry. `models/gpt.md` is the CoCode overlay appended after it, and each
  `models/gpt/<model>.md` file is that model's supplement. A user's
  `prompts/system.md` override still applies; the bundled shared text does not
  replace the official prompt.
- Family notes follow the official/shared layer. Memory, user instructions, and
  the reasoning-language directive retain their existing order.
- Claude's active engine is the modified OpenCode runtime. The thread's actual
  model selects the notes appended to `../claude-engine/compat/prompt.md`.
  The Codex catalog must not load this contract.
- Legacy `claudeNative: false` cannot send Claude to the general engine.
  Unsupported native permissions are reported, not silently downgraded.
- The live tool list and schemas take precedence over examples in prompt text.
  An optional subagent, skill, or MCP tool must not be assumed present.
- Prompt mount switches are explicit user choices. Family selection alone must
  never silently unmount shared rules.
- Codex checks prompt signatures before a new turn; catalog restarts remain
  deferred while other turns are active. Resetting a prompt or changing a mount
  also invalidates the relevant caches.

## Model catalog inheritance

- The catalog clones the bundled entry for the offered model, not GPT-5.5. This
  keeps `tool_mode` (`code_mode_only` for GPT-6.x), `use_responses_lite`,
  `experimental_supported_tools`, model messages and service tiers that the
  official entry declares. Unknown GPT ids still fall back to the GPT-5.5
  template and the direct tool surface.
- `experimental_supported_tools` is filtered to tools the CoCode app-server and
  renderer can service. `request_user_input_async` and
  `send_message_to_user_async` arrive as `agentMessage` items with
  `delivery="async"`, so the transcript can show them and the user can answer in
  the composer. GPT-6.0/6.1 bundle the old `send_user_message_async` name, which
  0.177.4 rejects; the catalog normalizes it to the supported new name. `clock`
  and `multi_agent_v2_in_code_mode` (when sub-agents are on) stay available.
  `literature_search_query` stays off because codex 0.177.4 derives a
  `web.run` schema its own backend rejects with HTTP 400
  ([openai/codex#67627](https://github.com/openai/codex/issues/67627)); re-adding
  it breaks the whole turn. This is not a missing CoCode backend.
- `comp_hash` comes from the GPT-5.5 fallback because CoCode writes one
  `compact_prompt` for every model. A bundled model's official hash would trigger
  a checkpoint compaction on every model switch.
- A bundled `max_context_window` caps the user's context setting for that model
  (6.3 Astra: 872K), but `catalog-state.json` remembers the configured value so
  `syncCatalog` does not restart the engine on every turn.

## Families

`model-profiles.cjs` matches a model id to a family (first match wins) and
loads its notes from `models/`. With `promptVariants`, each ID has an independent
editable file under `prompts/models/<family>/`. GPT defaults combine `gpt.md`
and one supplement from `gpt/`. Provider prefixes, case and known date/effort
suffixes resolve to the same canonical ID. Other offered GPT IDs start with
the common notes. Opening the family folder writes editable Markdown copies;
editing one replaces only its model notes, and deleting it restores the default.
Persistent-only guidance belongs in `persistent_instructions`, never the normal
template. Grok has its own `grok.md`; the Meta family
(Muse Spark / Wonder / Wonder Full / Glimmer, Llama) uses `default.md` until
its habits are measured.

GPT, Claude and Gemini use the same per-ID folder UI. Claude has no family-wide editable file: the bundle ships the per-ID notes under `models/claude/`, and the channel contract lives in `../claude-engine/compat/prompt.md` (the retired `models/claude.md` is gone; existing user copies are archived by the migration). Gemini's shared
`GEMINI.md` stays independent of the selected model. Native ACP sends changed
model notes through each session's developer context; only the Codex adapter
loads `gemini.md`. Unmapped Gemini IDs have no additional notes by default.
DeepSeek uses a single editable `prompts/models/deepseek.md`. All V4.1 Flash
routes, including saved 1017 aliases, share the 1214 guidance and overrides.

## Context compaction

Families flagged `noSilentCompaction` (Gemini, DeepSeek) are compacted only at
the user's threshold or by 立即压缩: no compact-and-retry after an overflow
(`context-guard.cjs`), no dropped screenshots or truncated tool output in the
gateway (`account/request-guard.cjs`), and Gemini CLI's own tool-output masking
is patched off (`native-tools/patch-gemini-acp.cjs`).

### Resuming work (2026-12-26)

- The local Codex summary in `codex-config.cjs` separates accepted outcomes,
  uncertain writes, pending decisions and checks invalidated by later edits.
  Provider-managed compaction can ignore this prompt. User overrides still win.
- The Claude compatibility plugin keeps file paths verbatim, including the
  operation on each path. Retained `bash_background` commands include the
  shell ID when available. Check the job before inferring its final status.
- Gemini's native digest distinguishes completed, failed, interrupted, running
  and unknown command states. It strips automatic continuation notices.
  Native Gemini and cross-engine handoffs label peer messages separately so
  they cannot populate the user constraints list.
- Automatic recovery prompts preserve the user's scope and format. A missing
  acknowledgment can leave the result unknown. Inspect the destination before
  retrying. Prompt guidance cannot guarantee exactly-once execution.

References include [Anthropic's long-running agent observations](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents),
[OpenAI's guidance on resuming runs](https://developers.openai.com/api/docs/guides/agents/running-agents)
and [LangGraph's discussion of side effects and retries](https://docs.langchain.com/oss/python/langgraph/fault-tolerance).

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
node test/gpt-catalog-mode.test.cjs
node test/async-user-tools.test.cjs
node test/legacy-async-tool.test.cjs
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

## Evidence behind the second revision (2026-12-26)

The following sources inform the defaults. Published results apply to the
authors' workloads. This revision has no CoCode behavior measurements.

- [OpenAI's Codex guide](https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide.md)
  compares edits against the expected file and checks for lost behavior.
  [LangChain's Terminal-Bench analysis](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering)
  reports agents accepting plausible code by inspection and repeating failing
  edits. Compare against the request, inspect the diff and isolate a failing
  case when retries stall. Their experiment changed multiple parts of the agent.
- [Vercel's Next.js evaluation](https://vercel.com/blog/agents-md-outperforms-skills-in-our-agent-evals)
  favored a compact index of version-specific references. A [cross-repository
  study](https://arxiv.org/abs/2602.11988) found no general benefit from broad
  repository context. Check the installed API and its documentation on demand.
- Anthropic reports fewer arithmetic errors on [Opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6)
  when even number-only answers are calculated. [Sonnet 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-6)
  needs boundaries around unrequested actions. [Haiku 5.5](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-haiku-5-5)
  benefits from selective freshness checks and tool use before strict JSON.
- [Google's agent guidance](https://docs.cloud.google.com/gemini/docs/discover/engineer-agentic-prompts)
  covers schema validation, authorization and recovery. Verifying a backup
  before bulk replacement and reconciling IDs are CoCode safeguards.
- [DeepSeek's 1214 report](https://api-docs.deepseek.com/zh-cn/news/news261214/)
  describes parallel tool use on coding and long tasks. Batch independent reads
  and confirm state before dependent actions. The edit command is specific to
  this adapter. [Aider's edit-format benchmark](https://aider.chat/2023/12/21/unified-diffs.html)
  used earlier GPT models and cannot establish an optimal format for DeepSeek.

Useful comparisons for a future evaluation include a number-only calculation,
a time-sensitive fact paired with a stable one, an interrupted write, a join
with duplicate keys and a version-specific fix. Inspect the recorded actions
and resulting artifact as well as the answer.

## Default behavior review (2026-12-26)

These defaults apply to the bundled prompts. Existing user edits, prompt mounts,
model aliases and persistent-mode routing keep their current semantics.

- Shared execution guidance uses evidence of progress, job state and the user’s
  requested scope to decide when to continue. A quiet process may still be
  working. Preserve its job ID across handoff and check before retrying.
- GPT retains the bundled Codex template. Its overlay covers CoCode tools and
  permissions. The model supplements focus on specific choices such as caller
  verification (6.2 Astra) and open-ended scope (6.3 Astra).
- Claude separates channel tools from model behavior. Opus 5.6 scales checks
  to the risk and Sonnet 5.6 keeps the change and report within the request.
- Gemini keeps evidence, inventory and recovery rules in the shared core.
  Native tools and Git instructions live in `gemini-engine/runtime.cjs`.
  Codex tools live in `models/gemini.md` and Git rules in the shared system layer.
- DeepSeek keeps its single editable file, parallel reads, loop prevention and
  explicit job recovery. The shared direct-model base also affects other
  families using `direct.base.md`.

Treat these choices as hypotheses. To assess a model supplement, compare it
with the same model and tools without that supplement, holding reasoning
effort, input and environment fixed. Repeat trials and inspect the artifact
or application state. Track completion, spurious edits, duplicate work,
latency and token use. No behavior or cost improvement is established by
template size alone.

## Claude 5.6 model notes (2026-12-22)

- Anthropic's [Prompting Claude Opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6),
  [Prompting Claude Sonnet 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-6),
  [What's new in Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/whats-new-opus-5-6),
  [What's new in Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/whats-new-sonnet-5-6)
  and the general [prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices)
  were read on release week. Both 5.6 guides say to keep existing prompts and
  add only text for behavior actually observed, so 5.6 has its own
  `models/claude/opus-5.6.md` and `sonnet-5.6.md`; the 5.5 files stay untouched.
- Integrated: checking budget (Opus 5.6 checks more than a task needs),
  step-by-step arithmetic before giving a number, detail-complete written work
  that is read on its own, plan/progress updates here and there, treating a
  subagent warning as something to verify rather than an automatic stop,
  smallest-scope completion and question-only answers (Sonnet 5.6), complete
  final reports, a few searches at a time, and checking time-sensitive
  specifics with search when it is available.
- Deliberately excluded: the optional visual-polish prompt (15–40% more output
  tokens; apply per visual request only), the word-limit-70% and
  thinking-reduction prompts (latency workloads not run by default), generic
  "system prompt rules override a user argument" text (CoCode lets the user's
  latest tone or persona preference win), and API-only refusal notes.
- Compaction guidance in `claude-engine/compat/plugin.mjs` now asks summaries
  to keep every file path, directory and file name verbatim (Sonnet 5.6 guide).
- Family-wide follow-up (same day): `claude-engine/compat/prompt.md` no longer
  repeats the shared permission, secrets or `cocode-msg` sections, states the
  real-check verification rule from the Sonnet/Haiku 5.5 guides, and describes
  `general` as inheriting permissions instead of "full tool access". The Sonnet
  and Haiku notes gained the 5.5 guide's scope, search-freshness and
  early-stopping lines. The retired `models/claude.md` was removed from the
  bundle, `FAMILIES` and the public-source list; legacy user copies are still
  archived by the one-time migration.
- No live model evaluation was run here; tests cover routing, alias
  normalization, per-model override isolation and assembly only. The family
  review and deferred items are kept as a local workspace note in `docs/`.

## Model-specific prompt research (2026-12-15)

- [Gemini CLI prompt selection](https://github.com/google-gemini/gemini-cli/pull/17614)
  distinguishes model capabilities. CoCode chooses the supplement by logical ID,
  independently of transport effort, and never rewrites a shared file on a switch.
- Claude's [system prompt API](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts)
  supports customization. The [Opus](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5),
  [Sonnet](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5)
  and [Haiku](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-haiku-5-5)
  notes here are CoCode adaptations, not claims about Claude Code's internal prompts.
- [DeepSeek Flash 1214 release](https://api-docs.deepseek.com/zh-cn/news/news261214/)
  and [computer use](https://api-docs.deepseek.com/zh-cn/guides/computer_use/):
  parallelize independent reads and verify UI state between dependent actions.
  [Tinker integration review](https://github.com/thinking-machines-lab/tinker-cookbook/pull/1070)
  distinguishes encoding from ordinary tool calls. Leave protocol tokens to the runtime.
  A third-party rolling alias alone cannot prove the deployed checkpoint.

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

The first packaged launch with the model-file migration archives managed overrides
(including system, CoBot and optional base layers) under `prompt-backup-*` in the
profile, then refreshes bundled defaults. `prompt-model-files-v1.json` marks
completion independently of the generated-copy cache. Later updates preserve
user edits. The migration does not touch settings, personal instructions or skills.
Prompt changes ship in a client build; this change does not update an installed
client or restart any running service.

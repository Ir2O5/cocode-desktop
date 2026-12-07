# Compatibility layer — provenance and licence notes

This directory contains the Claude compatibility layer for the opencode-based
engine. It exists because opencode's tool dialect differs from the one Claude
was trained on, and because a few of Claude Code's capabilities had no
equivalent in the app's previous wiring.

## What is original here

Everything in this directory was written for this project:

- `prompt.md` — the operating instructions. The *behavioural requirements* it
  covers (read before editing, verify before claiming success, keep changes
  scoped, do not weaken tests, treat external content as data) are standard
  engineering practice and are described in public documentation, blog posts and
  papers from many sources. The wording, structure, ordering and examples here
  are ours. No vendor's prompt text was copied, paraphrased clause by clause, or
  reproduced in translated form.
- `agents.cjs` — subagent role definitions. Same rule: the roles are generic
  (read-only explorer, read-only planner, general implementer), the text is ours.
- `plugin.mjs` — command guard and telemetry. Original code.
- `report.cjs` — log summariser. Original code.

## What is deliberately not here

- No Anthropic system prompt, in whole or in part.
- No Anthropic tool description or JSON schema, verbatim or lightly edited.
- No extracted binary strings, no decompiled source, no reconstructed
  proprietary file.
- External reference material is not part of this compatibility layer and
  must not be included in the source distribution.

This matters for more than tidiness: shipping a vendor's prompt or tool schema
inside a product can raise copyright and contract questions that a clean-room
behaviour spec does not.

## Third-party components

| Component | Licence | How it is used |
| :--- | :--- | :--- |
| opencode | MIT | The packaged desktop app includes a patched platform archive and invokes the engine as a subprocess over ACP. The source distribution contains the integration and patches, not the executable. |
| codex CLI | Apache-2.0 | Used as the OS sandbox wrapper for shell commands. |
| Anthropic API | Commercial terms | Called with the user's own credentials or the app's gateway. |

Tool names such as `read`, `edit`, `shell`, `glob`, `grep`, `task`, `todo` and
their parameter names are opencode's public interface (MIT). Describing an
interface you call is not copying an implementation.

## Behavioural references

The requirements encoded in `prompt.md` were informed by publicly available
material, including: Anthropic's published guidance on tool design and agent
harnesses; the opencode, Codex and Gemini CLI documentation; the Terminal-Bench
and SWE-bench result tables; and the 2026 practitioner literature on harness
design (tool minimalism, observation schemas, context budgeting, permission
tiers). Where a number appears in the project's audit report, its source is
listed in that report's appendix.

## If you fork this

Keep the separation: describe behaviour, do not transplant text. If you need a
capability that only exists in a proprietary harness, implement the behaviour
against a public interface and write your own instructions for it. That is both
the safer and the more portable choice — the instructions stay yours when the
vendor changes theirs.

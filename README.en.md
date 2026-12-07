<div align="center">
  <img src="build/icon.png" width="108" height="108" alt="CoCode Desktop" />
  <h1>CoCode Desktop</h1>
  <p>Cross-platform desktop agent workbench for software development and everyday office work</p>
  <p><a href="README.md">简体中文</a> | English</p>
  <p>
    <a href="#interface-preview">Interface Preview</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#core-capabilities">Capabilities</a> ·
    <a href="#design-choices">Design Choices</a> ·
    <a href="#source-structure">Source Structure</a> ·
    <a href="#known-limitations">Known Limitations</a> ·
    <a href="#licenses-and-acknowledgements">Licenses &amp; Acknowledgements</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-informational?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Electron-33-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 33" />
    <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22" />
    <img src="https://img.shields.io/badge/License-Source--Available-lightgrey?style=flat-square" alt="Source-Available" />
  </p>
</div>

CoCode is an Electron-based desktop agent application (an independent product, not an official client of any model provider). It brings together multi-engine model adapters, cross-platform sandboxing, code and office document previews, an embedded browser, and multi-agent collaboration (CoBot) in a single workbench.

> [!NOTE]
> **Licensing & Repository Scope**: This repository is a **source-available** release tree of the CoCode desktop client. It does not include server-side services, account data, model weights, or prebuilt engine binaries.
> The official desktop client is free for individuals and organizations for everyday work and commercial project delivery, and supports using your own third-party API keys without purchasing platform credits. Commercial distribution, white-labeling, or redistributing modified versions with official commercial entrypoints, branding, or copyright notices removed or replaced is not permitted without prior written authorization. See [LICENSE.md](LICENSE.md) and [licenses/NOTICE.md](licenses/NOTICE.md) for details.

## Interface Preview

> Screenshots use a demo project and demo conversations; the UI is rendered by the real client.

<img width="100%" alt="Workbench and conversations" src="docs/screenshots/conversation.png">

**Projects, conversations, and the active chat live in one workbench.** The left column groups chats by project; opening a file, an output, or a web page never takes you away from the conversation. The project and messages shown are demo data.

<img width="100%" alt="File management and preview" src="docs/screenshots/file-preview.png">

**The file tree sits inside the right panel.** Open code or documents in place, then edit, reveal in folder, or open with the default app from the same row — no trip to Finder or an external editor.

<img width="100%" alt="Outputs panel" src="docs/screenshots/outputs.png">

**Files created or changed in each turn collect under Outputs.** New and modified files are labelled, and every item opens for review, preview, or annotation, so long sessions do not bury their own artifacts.

<img width="100%" alt="Models grouped by family" src="docs/screenshots/model-families.png">

**Models are grouped by family.** Claude, GPT, Gemini, DeepSeek, Qwen, Kimi, GLM, and MiniMax each have their own group; pick a family, then a model, and adjust reasoning effort in the same panel.

<img width="100%" alt="Per-family prompt mounts" src="docs/screenshots/prompts.png">

**Prompts mount per model family.** Shared system rules apply to every model; each family can override its tool dialect and workflow habits. The files are plain Markdown and take effect on the next conversation.

<img width="100%" alt="Cache hit and context breakdown" src="docs/screenshots/cache-hit.png">

**The context ring shows window usage, composition, and session cache hit rate.** Cache fields are only shown when the upstream reports them; an unreported cache is never presented as a zero hit, and the compaction threshold can be tuned per conversation.

<img width="100%" alt="CoBot workbench" src="docs/screenshots/cobot.png">

**Every CoBot has its own persona, avatar, workspace, and permission boundary.** Chat one-to-one or coordinate in a group; long-running work moves to the background without blocking the main conversation.

---

## Core Capabilities

### Native Multi-Engine Adapters & Cross-Engine Handoff

- **Codex General Channel**: Built on [Codex](https://github.com/openai/codex) `app-server`, supporting streaming reasoning display, workspace diff inspection, per-turn file change tracking, reasoning effort controls, and GPT priority/fast mode toggling.
- **Claude Native Channel**: Connects via ACP to a patched [opencode](https://github.com/anomalyco/opencode) runtime using the native `/v1/messages` API, with prompt caching, interleaved reasoning retention across tool calls, and Claude-style tool parameter mapping.
- **Gemini Native Channel**: Connects via ACP to a patched [Gemini CLI](https://github.com/google-gemini/gemini-cli), preserving native file and search tool semantics while adding mid-turn prompt injection (`session/inject`) and turn-boundary session forking (`session/fork`).
- **Handoff & Family Profiles**: Automatically applies model-family instructions, filters unsupported parameters, and manages context windows and compaction thresholds. When switching between models on different engines mid-thread, CoCode carries over a bounded conversation digest and touched-file summary into a fresh engine session.

### Sandboxing & Runtime Reliability Guards

- **Unified Three-Tier Sandbox**: Shell execution across all three engine channels is routed through the Codex cross-platform sandbox (macOS, Windows, and Linux), offering **Read-only**, **Default** (workspace-writable, sandbox network off by default), and **Full Access** modes, with interactive approvals for out-of-workspace edits and high-risk commands.
- **Runtime Guards**:
  - **Repeat-Loop & Dropped-Stream Continuation** (`repeat-guard` + `auto-continue`): Detects token/sentence-variant repetition loops and mid-reply network truncation, automatically issuing a continuation turn from the interruption point;
  - **Idle-Exploration & Error-Loop Guards** (`explore-guard` + `account/loop-guard`): Caps non-productive read-only exploration drift and repeated failing tool calls;
  - **Silence Watchdog** (`stall-guard`): Interrupts upstream turns that silently stall without error while backing off during active long-running commands;
  - **Window Learning & Overflow Recovery** (`context-guard` + `overflow`): Learns actual context limits from provider errors and performs bounded compaction retries when permitted; the local proxy also sniffs and retries malformed leading reasoning leaks (`stream-leak`).

### Developer Workflows & Office Workbench

- **Git Worktree Isolation**: Individual conversations can run inside isolated `git worktree` checkouts on `cocode/…` branches (carrying over local startup files such as `.env`), allowing parallel tasks in the same repository without touching the user's main working tree.
- **Cross-Thread Full-Text Search**: Indexes conversation histories across engines in a separate utility process, stripping tool noise and injected directives to surface actual Q&A matches.
- **Zero-Setup Office Runtime & Built-in CLI Tools**: Uses the bundled Electron runtime to power a pure-JS `office-runtime` (Word, Excel, PowerPoint, and PDF read/write), a main-process HTML-to-PDF render queue, and cross-platform CLI helpers (`websearch`, `webfetch`, `ocr`, `edit`, and `bgjob`) without requiring external Python, Node.js, or Microsoft Office installations.
- **Background Long-Running Tasks**: Long commands can move to the background, with status and output visible in the workbench while the main conversation stays responsive.
- **Multi-Format Preview & Region Annotation**: Automatically collects per-turn workspace outputs for side-panel or full-window viewing—CodeMirror 6 (with diffs), page-by-page PDF.js rendering, layout-preserved PPT slides, Word/Excel/Markdown, and offline KaTeX math. Holding the shortcut key lets you drag-select any region on a document or local web preview to attach a cropped screenshot, page number, and relative coordinates directly to your next prompt.
- **Embedded Browser Tabs**: Supports desktop and mobile (390px + mobile UA) viewport toggling. After user confirmation, the agent can open pages, read interactive elements and body text, and perform clicks, typing, scrolling, and screenshots through the built-in `cocode_browser` tools inside the workbench without hijacking the system browser; inactive tabs hibernate under a memory budget and restore on switch.

### Collaboration, Automation & Local Privacy

- **Sub-Agent Routing & Custom Roles**: Provides three-tier cross-channel routing (`quick` / `standard` / `deep`), supports custom role definitions under `~/.codex-agent/agents/*.md` (compatible with Claude Code and Gemini CLI role files), and enforces single-level delegation to prevent recursive spawning.
- **CoBot Workbench**: Supports multiple CoBots with distinct avatars, personas, versioned per-bot memories, workspace bounds, group chat coordination, identity-verified peer consultations, pre-run policy gates (`cobot-policy.json`), and local scheduled tasks (with a 6-hour catch-up window on restart).
- **Connectors & Extensions**: Hot-loads local stdio or Streamable HTTP MCP servers, integrates WeCom via QR-code authorization using `@wecom/cli`, and hosts sandboxed DeepSeek Harness plugins (`dsh`).
- **Local Privacy & Optional Desktop Control**: Includes offline voice input (`whisper-tiny` via Transformers.js + ONNX Runtime Web, transcribed locally), layered local memory with offline WordNet-derived lexicon recall, optional allowlisted background GUI control via [Cua Driver](https://github.com/trycua/cua) (gated behind Full Access and explicit confirmation), and non-intrusive global `Esc` cancellation.

---

## Design Choices

CoCode makes several deliberate architectural trade-offs for multi-model desktop workflows:

1. **Native Engine Adapters Over One-Size-Fits-All Schemas**: Rather than translating every model through a single tool format, each model family runs on an engine aligned with its native tool schemas and caching behavior, while a lightweight digest layer bridges cross-engine switches.
2. **Unified OS Sandboxing via Codex**: Because ACP backends and standalone CLIs vary in sandboxing coverage across operating systems, shell execution across all channels is wrapped into Codex's cross-platform sandbox primitives to keep permission boundaries consistent across macOS, Windows, and Linux.
3. **Bundled Electron-Backed CLI Helpers**: Inside restricted OS sandboxes (such as unelevated Windows sandboxes), standard network or scripting tools frequently fail on TLS or pipe constraints. Shipping `office`, `webfetch`, `edit`, and `bgjob` on top of the bundled Electron runtime keeps core workflows functional without external dependencies.
4. **Tight Preview-and-Annotate Feedback Loops**: Integrating document renderers, diffs, and a local browser with region-coordinate capture reduces context switching and manual screenshot pasting during iterative document and UI edits.

---

## Quick Start

### Prerequisites

- **Node.js**: 22.x
- **Package Manager**: `pnpm` (lockfile generated with pnpm 12.21.0)
- **Platforms**: macOS (arm64 / x64), Windows (x64 / arm64), Linux (x64 / arm64)

### Run from Source

```sh
# 1. Install dependencies (preserve the lockfile)
pnpm install --frozen-lockfile

# 2. Build bundled CodeMirror editor assets
pnpm editor:prepare

# 3. Run core smoke tests
pnpm test:smoke

# 4. Launch the desktop app
pnpm start
```

### Optional Setup & Full Test Suite

```sh
pnpm office:install    # Install pure-JS Office read/write dependencies (exceljs, docx, pdf-lib, pptxgenjs, etc.)
pnpm voice:prepare     # Download and verify offline speech runtime and whisper-tiny weights
pnpm test              # Run full Node test suite (platform-specific tests may require local binaries/environments)
```

> [!IMPORTANT]
> **Engine Requirements**: `pnpm start` launches the desktop UI and local configuration, but starting model conversations requires a compatible `codex` binary in `bin/<os>-<arch>/` or on your `PATH` (or configured native engine runtimes), along with an account login or valid API key.
> During development, set `CODEX_AGENT_HOME` to a separate directory so tests do not touch your everyday `~/.codex-agent` data.

---

## Source Structure

```text
src/
├── main.cjs                 # Electron entry point: windows, menus, lifecycle
├── preload.cjs              # Main-to-renderer IPC bridge
├── main/
│   ├── engine.cjs           # Codex app-server process lifecycle
│   ├── claude-engine/       # Claude native adapter (opencode ACP + sandbox wrappers)
│   ├── gemini-engine/       # Gemini native adapter (Gemini CLI ACP + sandbox wrappers)
│   ├── account/             # Account providers, local gateway proxy, stream/loop guards
│   ├── *-guard.cjs          # Repeat, exploration, stall, and context-overflow guards
│   ├── worktree.cjs         # Per-thread Git Worktree isolation
│   ├── thread-search.cjs    # Utility-process cross-thread full-text search
│   ├── cobot*.cjs           # CoBot personas, memories, group routing, policies, runner
│   ├── automations.cjs      # Local scheduled task runner
│   ├── custom-agents.cjs    # Cross-channel custom sub-agent definitions
│   ├── browser-agent.cjs    # Embedded browser agent backend
│   ├── outputs.cjs          # Turn output scanner, preview, and region annotation
│   ├── plugin-*.cjs         # DeepSeek Harness plugin installer and sandboxed host
│   ├── memory*.cjs          # Layered local memory and offline lexicon recall
│   ├── wecom.cjs            # On-demand WeCom CLI QR-code integration
│   ├── esc-watch.cjs        # Non-intrusive global Esc key watcher
│   └── screen-control.cjs   # Cua Driver integration and allowlisted GUI tool filter
├── renderer/                # Chat UI, side tabs, editor, previews, handoff, voice input
├── plugin-host/             # Isolated plugin backend runner
├── plugin-stage/            # Isolated plugin UI container
└── shared/                  # Shared protocols and text utilities
tools/                       # Bundled CLI helpers (websearch, webfetch, ocr, edit, bgjob, dsh)
hooks/                       # Pre/post tool execution hooks
office-runtime/              # Pure-JS Office document runtime
skills/                      # Built-in agent skills
native-tools/                # Native CLI patches and manifests
scripts/release/             # Asset preparation, privacy checks, and packaging scripts
test/                        # Node unit tests and Electron integration tests
licenses/                    # Third-party license texts and inventory
```

---

## Known Limitations

- **Claude Native Channel**: Does not yet support mid-turn steering (`turn/steer`), editing previously sent user messages, or engine-side native session forking (forking copies local history only). Using your own API key requires an endpoint compatible with `/v1/messages`; otherwise disable the Claude native engine in Settings to fall back to the general engine.
- **Experimental Screen Control**: Available only under Full Access mode after explicit confirmation, automatically disabled when leaving Full Access, and intentionally excludes process termination, clipboard reading, file transfer, and arbitrary script execution tools.
- **Platform OCR Dependencies**: macOS and Windows use built-in/system OCR components; Linux requires a local `tesseract` installation.
- **Source vs. Official Installers**: Packaging scripts (`dist:*`) require platform-matched, checksum-verified engine archives, helper binaries, and model manifests that are intentionally excluded from this source-visible tree.

---

## Licenses and Acknowledgements

CoCode Desktop combines original code with third-party open-source components:

- [openai/codex](https://github.com/openai/codex) (Apache-2.0) — Core agent engine and cross-platform sandbox
- [anomalyco/opencode](https://github.com/anomalyco/opencode) (MIT) — ACP base for the Claude native channel
- [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli) (Apache-2.0) — ACP base for the Gemini native channel
- [trycua/cua](https://github.com/trycua/cua) (MIT) — Optional background desktop control
- [WecomTeam/wecom-cli](https://github.com/WecomTeam/wecom-cli) (MIT) — WeCom connector CLI
- [Transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) & [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT) — Local offline speech-to-text
- [PDF.js](https://github.com/mozilla/pdf.js), [CodeMirror 6](https://codemirror.net/), [KaTeX](https://katex.org/), [office-runtime](office-runtime/package.json) libraries, and UI interaction ideas inspired by [CherryHQ/cherry-studio](https://github.com/CherryHQ/cherry-studio).

Full component versions, provenance, and license texts are listed in [licenses/NOTICE.md](licenses/NOTICE.md). Original CoCode code and distribution terms are governed by [LICENSE.md](LICENSE.md).

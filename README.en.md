<div align="center">
  <img src="build/icon.png" width="108" height="108" alt="CoCode Desktop" />
  <h1>CoCode Desktop</h1>
  <p>Cross-platform desktop agent workbench for software development and everyday office work</p>
  <p><a href="README.md">简体中文</a> | English</p>
  <p>
    <a href="#cocode-in-action">Demos</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#core-capabilities">Capabilities</a> ·
    <a href="#design-choices">Design Choices</a> ·
    <a href="#source-structure">Source Structure</a> ·
    <a href="#known-limitations">Known Limitations</a> ·
    <a href="#licenses-and-acknowledgements">Licenses &amp; Acknowledgements</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-informational?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Electron-43-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 43" />
    <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22" />
    <img src="https://img.shields.io/badge/License-Source--Available-lightgrey?style=flat-square" alt="Source-Available" />
  </p>
</div>

<p align="center">
  <a href="docs/animations/full/light/panel-sidebar.gif"><img src="docs/animations/full/light/panel-sidebar.gif" width="100%" alt="CoCode shows a sales report conversation beside the project’s monthly spreadsheets"></a>
</p>

CoCode is an Electron-based desktop agent application (an independent product, not an official client of any model provider). It brings together multi-engine model adapters, cross-platform sandboxing, code and office document previews, an embedded browser, and multi-agent collaboration (CoBot) in a single workbench.

> [!NOTE]
> **Licensing & Repository Scope**: This repository is a **source-available** release tree of the CoCode desktop client. It does not include server-side services, account data, model weights, or prebuilt engine binaries.
> The official desktop client is free for individuals and organizations for everyday work and commercial project delivery, and supports using your own third-party API keys without purchasing platform credits. Commercial distribution, white-labeling, or redistributing modified versions with official commercial entrypoints, branding, or copyright notices removed or replaced is not permitted without prior written authorization. See [LICENSE.md](LICENSE.md) and [licenses/NOTICE.md](licenses/NOTICE.md) for details.

## CoCode in action

These clips show the desktop app in its light theme, using sample projects and conversations. Select a preview to open the full-size GIF.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/new-message.gif"><img src="docs/animations/preview/light/new-message.gif" width="100%" alt="A new message bubble appears in the conversation"></a><br>
      <strong>Sending a message</strong>
    </td>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/streaming.gif"><img src="docs/animations/preview/light/streaming.gif" width="100%" alt="CoCode checks sales figures and streams the results"></a><br>
      <strong>Streaming a reply</strong>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/panel-sidebar.gif"><img src="docs/animations/preview/light/panel-sidebar.gif" width="100%" alt="Monthly spreadsheets open in the project panel beside the conversation"></a><br>
      <strong>Browsing project files</strong>
    </td>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/scroll-to-latest.gif"><img src="docs/animations/preview/light/scroll-to-latest.gif" width="100%" alt="The conversation scrolls back to the latest reply"></a><br>
      <strong>Jumping to the latest reply</strong>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/glow-rainbow.gif"><img src="docs/animations/preview/light/glow-rainbow.gif" width="100%" alt="A rainbow travels along the screen edges during screen control"></a><br>
      <strong>Rainbow glow</strong> · <a href="docs/animations/full/light/glow-rainbow.mp4">HD video (MP4)</a>
    </td>
    <td width="50%" align="center">
      <a href="docs/animations/full/light/glow-orange.gif"><img src="docs/animations/preview/light/glow-orange.gif" width="100%" alt="An amber glow pulses around the screen during screen control"></a><br>
      <strong>Amber glow</strong> · <a href="docs/animations/full/light/glow-orange.mp4">HD video (MP4)</a>
    </td>
  </tr>
</table>

**Screenshots**　[Chat](docs/screenshots/conversation.png) · [File preview](docs/screenshots/file-preview.png) · [Outputs](docs/screenshots/outputs.png) · [Models](docs/screenshots/model-families.png) · [Prompts](docs/screenshots/prompts.png) · [Cache usage](docs/screenshots/cache-hit.png) · [CoBot](docs/screenshots/cobot.png)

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
- **Multi-Format Preview & Region Annotation**: Automatically collects per-turn workspace outputs for side-panel or full-window viewing—CodeMirror 6 (with diffs), page-by-page PDF.js rendering, layout-preserved PPT slides, Word/Excel/Markdown, and offline KaTeX math. Holding the shortcut key lets you drag-select any region on a document or local web preview to attach a cropped screenshot, page number, and relative coordinates directly to your next prompt.
- **Embedded Browser Tabs**: Supports desktop and mobile (390px + mobile UA) viewport toggling. After user confirmation, the agent can inspect and interact with pages via `cocode_browser` inside the workbench without hijacking the system browser; inactive tabs hibernate under a memory budget and restore on switch.

### Collaboration, Automation & Local Privacy

- **Sub-Agent Routing & Custom Roles**: Provides three-tier cross-channel routing (`quick` / `standard` / `deep`), supports custom role definitions under `~/.codex-agent/agents/*.md` (compatible with Claude Code and Gemini CLI role files), and enforces single-level delegation to prevent recursive spawning.
- **CoBot Workbench**: Supports multiple CoBots with distinct avatars, personas, versioned per-bot memories, workspace bounds, group chat coordination, identity-verified peer consultations, pre-run policy gates (`cobot-policy.json`), and local scheduled tasks (with a 6-hour catch-up window on restart).
- **Connectors & Extensions**: Hot-loads local stdio or Streamable HTTP MCP servers, integrates WeCom via QR-code authorization using `@wecom/cli`, and hosts sandboxed DeepSeek Harness plugins (`dsh`).
- **Local Privacy & Optional Desktop Control**: Includes offline voice input (`SenseVoice-Small` via sherpa-onnx WASM for Chinese, English, Japanese, Korean and Cantonese, transcribed locally), layered local memory with offline WordNet-derived lexicon recall, optional allowlisted background GUI control via [Cua Driver](https://github.com/trycua/cua) (gated behind Full Access and explicit confirmation), and non-intrusive global `Esc` cancellation.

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
pnpm voice:prepare     # Download and verify offline speech runtime and SenseVoice-Small weights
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
- [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0) & [SenseVoice-Small](https://github.com/FunAudioLLM/SenseVoice) (FunASR Model License) — Local offline speech-to-text
- [Noto Sans SC](https://github.com/notofonts/noto-cjk) (SIL OFL 1.1) — Bundled UI font for Windows and Linux; macOS keeps native PingFang SC
- [PDF.js](https://github.com/mozilla/pdf.js), [CodeMirror 6](https://codemirror.net/), [KaTeX](https://katex.org/), [office-runtime](office-runtime/package.json) libraries, and UI interaction ideas inspired by [CherryHQ/cherry-studio](https://github.com/CherryHQ/cherry-studio).

Full component versions, provenance, and license texts are listed in [licenses/NOTICE.md](licenses/NOTICE.md). Original CoCode code and distribution terms are governed by [LICENSE.md](LICENSE.md).

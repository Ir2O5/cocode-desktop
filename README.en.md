This repository publishes a source snapshot for each desktop release. The full development history is maintained in a private repository.

<div align="center">
  <img src="build/icon.png" width="108" height="108" alt="CoCode Desktop" />
  <h1>CoCode Desktop</h1>
  <p>Cross-platform desktop client for AI-assisted development and document work</p>
  <p><strong>Free client · Bring your own API key, or run on CoCode credits</strong></p>
  <p>
    <a href="https://github.com/Ir2O5/cocode-desktop/releases/latest"><strong>Download the latest release</strong></a>
    ·
    <a href="#get-started">First launch: use your API key</a>
  </p>
  <p><a href="README.md">简体中文</a> | English</p>
  <p>
    <a href="#interface-preview">Interface Preview</a> ·
    <a href="#features">Features</a> ·
    <a href="#architecture-notes">Architecture Notes</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#source-structure">Source Structure</a> ·
    <a href="#current-limitations">Current Limitations</a> ·
    <a href="#licenses-and-acknowledgements">Licenses &amp; Acknowledgements</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-informational?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Electron-43-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 43" />
    <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22" />
    <img src="https://img.shields.io/badge/License-Source--Available-lightgrey?style=flat-square" alt="Source-Available" />
    <img src="https://img.shields.io/badge/BYOK-supported-2ea44f?style=flat-square" alt="Bring your own API key" />
  </p>
</div>

CoCode is an Electron-based desktop agent client. It combines Codex, Claude, and Gemini CLI engines, cross-platform sandboxing, code and Office document previews, an embedded browser, and multi-role automation (CoBot) inside one window, avoiding constant context switching across terminals, editors, and document viewers.

## Get started

1. Download the installer for your platform from [Releases](https://github.com/Ir2O5/cocode-desktop/releases/latest) (macOS / Windows / Linux).
2. Open CoCode. On the welcome screen, switch to the **API Key** tab and enter your own API URL, key, and model — or sign in to use CoCode credits.

> Building from source? See [Quick Start](#quick-start).

## Interface Preview

> Screenshots are captured from the actual client using demo projects and sample conversations.

<img width="100%" alt="Projects and conversations" src="docs/screenshots/conversation.png">

Conversations are grouped by project on the left while keeping the active thread in view. Files, generated outputs, and web pages open in side tabs without leaving the current workspace.

<img width="100%" alt="File tree and in-place preview" src="docs/screenshots/file-preview.png">

The workspace file tree sits inside the right panel, supporting inline code and document previews alongside quick actions to edit, reveal in folder, or open with the default system app.

<img width="100%" alt="Per-turn outputs panel" src="docs/screenshots/outputs.png">

Files created or modified in each turn are collected automatically under Outputs with status labels, making them easy to inspect or annotate in long sessions.

<img width="100%" alt="Model selector grouped by family" src="docs/screenshots/model-families.png">

Models are organized by family (Claude, GPT, Gemini, DeepSeek, Qwen, Kimi, GLM, MiniMax), with reasoning effort controls available in the same selector panel.

<img width="100%" alt="Per-family prompt overrides" src="docs/screenshots/prompts.png">

Shared system instructions apply across all models, while each model family can mount its own Markdown prompt file for specific tool conventions and workflows. Changes take effect on the next new thread.

<img width="100%" alt="Context window and cache hit indicator" src="docs/screenshots/cache-hit.png">

The context ring tracks window usage, token composition, and session cache hits. When an upstream API omits cache metrics, the field stays unset rather than showing 0%. Compaction thresholds can be adjusted per thread.

<img width="100%" alt="CoBot workspace" src="docs/screenshots/cobot.png">

CoBots have independent personas, avatars, workspaces, and permission boundaries. They work in direct chats or group threads, and long-running tasks run in the background without blocking the main chat.

---

## Animation Demos

> Light-theme previews captured from the real client renderer. Click any image for the full-size GIF; the complete assets are in [Animation demos](docs/animations/README.md).

<table>
<tr>
<td width="50%" align="center"><a href="docs/animations/full/light/new-message.gif"><img src="docs/animations/preview/light/new-message.gif" width="100%" alt="Light · new message bubble"></a><br><sub>New message bubble</sub></td>
<td width="50%" align="center"><a href="docs/animations/full/light/streaming.gif"><img src="docs/animations/preview/light/streaming.gif" width="100%" alt="Light · streaming reply"></a><br><sub>Streaming reply</sub></td>
</tr>
<tr>
<td width="50%" align="center"><a href="docs/animations/full/light/panel-sidebar.gif"><img src="docs/animations/preview/light/panel-sidebar.gif" width="100%" alt="Light · right panel and project files"></a><br><sub>Right panel &amp; project files</sub></td>
<td width="50%" align="center"><a href="docs/animations/full/light/scroll-to-latest.gif"><img src="docs/animations/preview/light/scroll-to-latest.gif" width="100%" alt="Light · jump to latest"></a><br><sub>Jump to latest</sub></td>
</tr>
<tr>
<td width="50%" align="center"><a href="docs/animations/full/light/glow-rainbow.gif"><img src="docs/animations/preview/light/glow-rainbow.gif" width="100%" alt="Light · screen glow rainbow"></a><br><sub>Screen glow · rainbow · <a href="docs/animations/full/light/glow-rainbow.mp4">MP4</a></sub></td>
<td width="50%" align="center"><a href="docs/animations/full/light/glow-orange.gif"><img src="docs/animations/preview/light/glow-orange.gif" width="100%" alt="Light · screen glow amber"></a><br><sub>Screen glow · amber · <a href="docs/animations/full/light/glow-orange.mp4">MP4</a></sub></td>
</tr>
</table>

---

## Features

### Multi-Engine Support & Handoff

Because different model families rely on different tool schemas and reasoning conventions, CoCode connects to native engines per family and manages transitions between them:

- **Codex Channel**: Built on [Codex](https://github.com/openai/codex) `app-server`, providing streaming reasoning blocks, workspace diffs, per-turn file change tracking, reasoning effort controls, and GPT priority/fast mode.
- **Claude Native Channel**: Connects over ACP to a patched [opencode](https://github.com/anomalyco/opencode) runtime targeting `/v1/messages` directly, preserving prompt caching, interleaved reasoning across tool calls, and native Claude tool semantics.
- **Gemini Native Channel**: Connects over ACP to a patched [Gemini CLI](https://github.com/google-gemini/gemini-cli), keeping native file and search semantics while adding mid-turn prompt injection (`session/inject`) and turn-boundary forking (`session/fork`).
- **Family Profiles & Handoff**: Automatically appends family-specific instructions, strips unsupported parameters, and manages context limits and compaction. Switching to a model on a different engine mid-thread carries a summary of prior turns and touched files into a fresh engine session.

### Sandboxing & Runtime Guards

- **Unified Three-Tier Sandbox**: Shell commands from all three engines run inside the Codex cross-platform sandbox (macOS, Windows, and Linux), enforcing **Read-only**, **Default** (workspace-writable, network disabled by default), and **Full Access** modes, with interactive confirmation for high-risk commands or edits outside the workspace.
- **Stream & Loop Protections**: The runtime monitors model output to stop repetitive token loops, resumes dropped streams automatically after transient network errors, caps unproductive read-only loops and repeated failing tool calls, and interrupts silent upstream stalls (backing off while long local commands are running).
- **Context Limit Learning & Proxy Checks**: When a third-party provider rejects a request for exceeding its context limit, CoCode records the effective cap and retries once after compacting according to family rules. The local proxy also detects and retries malformed reasoning text leaked at the start of a response.

### Developer Workflows & Document Tools

- **Git Worktree Isolation**: Individual threads can run in dedicated `git worktree` checkouts on `cocode/…` branches (copying local files such as `.env`), allowing parallel tasks in the same repository without altering the main working tree.
- **Cross-Thread Search**: Indexes conversation history across engines in a background utility process, stripping tool noise and system prompts for fast Q&A search.
- **Zero-Setup Office & CLI Helpers**: Uses the bundled Electron runtime to run a pure-JS `office-runtime` (Word, Excel, PowerPoint, and PDF read/write), an HTML-to-PDF render queue, and built-in tools (`websearch`, `webfetch`, `ocr`, `edit`, `bgjob`) without requiring system Python, Node.js, or Microsoft Office. Long commands can move to the background while keeping the chat responsive.
- **Multi-Format Previews & Region Annotation**: Side tabs and full-window previews support CodeMirror 6 (with diffs), page-by-page PDF.js rendering, layout-preserved PPT slides, Word/Excel/Markdown, and offline KaTeX math. Holding the shortcut key lets you drag-select any region on a document or local web preview to attach a cropped screenshot, page number, and relative coordinates directly to your next prompt.
- **Embedded Browser Tabs**: Supports desktop and 390px mobile viewports. Once approved by the user, the agent can navigate pages, inspect interactive elements, click, type, scroll, and capture screenshots via `cocode_browser`; inactive tabs hibernate under a memory budget and restore on switch.

### Collaboration, Scheduling & Local Extensions

- **Sub-Agent Routing & Custom Roles**: Includes three-tier cross-channel routing (`quick`, `standard`, `deep`), supports custom roles in `~/.codex-agent/agents/*.md` (compatible with Claude Code and Gemini CLI role files), and enforces single-level delegation to prevent recursive spawning.
- **CoBot & Local Scheduling**: Supports multiple CoBots with separate personas, versioned memories, workspace limits, and `cobot-policy.json` pre-run approval rules. CoBots support group coordination, identity-verified peer consultations, and scheduled runs (missed runs are caught up within a 6-hour window on restart).
- **Connectors & Plugins**: Hot-loads local stdio and Streamable HTTP MCP servers, integrates WeCom via QR-code login (`@wecom/cli`), and runs sandboxed DeepSeek Harness plugins (`dsh`).
- **Local Speech & Optional Desktop Control**: Includes offline voice transcription (`whisper-tiny` via Transformers.js and ONNX Runtime Web) and layered local memory with offline WordNet-derived lexicon matching. Under Full Access mode with explicit confirmation, users can enable allowlisted background GUI actions via [Cua Driver](https://github.com/trycua/cua), paired with a global `Esc` key listener to stop execution at any time.

---

## Architecture Notes

Several design decisions shape how CoCode handles multi-model desktop workflows:

1. **Native Engine Adapters Over a Single Universal Schema**: Model families are trained against distinct tool schemas and reasoning conventions. Rather than translating everything through one wrapper, CoCode runs Codex, opencode, and Gemini CLI close to their native formats and bridges cross-engine switches with a compact handoff summary.
2. **Routing All Shell Commands Through the Codex Sandbox**: Built-in isolation varies widely across standalone CLIs and operating systems. Wrapping shell execution across all channels into Codex's sandbox primitives (macOS Seatbelt, Linux namespaces, and Windows restricted tokens) keeps permission boundaries consistent across platforms.
3. **Bundling Basic CLI Helpers with Electron**: Inside restricted OS sandboxes—especially on Windows—standard network and scripting binaries often fail on TLS or permission checks. Running `office`, `webfetch`, `edit`, and `bgjob` on top of the bundled Electron Node runtime avoids external environment issues.
4. **Keeping Previews and Annotations Inside the App**: Iterative document formatting and UI tweaks involve constant visual checks. Putting document renderers, local browser tabs, and coordinate-aware region capture in the same window removes the back-and-forth of manual screenshots.

---

## Quick Start

### Prerequisites

- **Node.js**: 22.x
- **Package Manager**: `pnpm` (lockfile generated with `12.21.0`)
- **Supported Platforms**: macOS (arm64 / x64), Windows (x64 / arm64), Linux (x64 / arm64)

### Run from Source

```sh
# 1. Install dependencies
pnpm install --frozen-lockfile

# 2. Build bundled CodeMirror editor assets
pnpm editor:prepare

# 3. Run core smoke tests
pnpm test:smoke

# 4. Launch the desktop app
pnpm start
```

### Optional Setup & Full Tests

```sh
pnpm office:install    # Install pure-JS Office read/write dependencies (exceljs, docx, pdf-lib, pptxgenjs, etc.)
pnpm voice:prepare     # Download and verify offline speech runtime and whisper-tiny weights
pnpm test              # Run the Node test suite (some platform tests require local binaries or native environments)
```

> [!IMPORTANT]
> **Engine Requirements**: `pnpm start` opens the UI and local configuration, but running model conversations requires a compatible `codex` binary in `bin/<os>-<arch>/` or on your `PATH` (or configured native engine runtimes), along with an account login or API key.
> During development, set `CODEX_AGENT_HOME` to an isolated directory so tests do not touch your everyday `~/.codex-agent` data.

---

## Source Structure

```text
src/
├── main.cjs                 # Electron entry point: windows, menus, and lifecycle
├── preload.cjs              # Main-to-renderer IPC bridge
├── main/
│   ├── engine.cjs           # Codex app-server lifecycle management
│   ├── claude-engine/       # Claude native channel (opencode ACP + sandbox wrappers)
│   ├── gemini-engine/       # Gemini native channel (Gemini CLI ACP + sandbox wrappers)
│   ├── account/             # Account providers, local gateway proxy, stream compatibility
│   ├── *-guard.cjs          # Repeat, idle-exploration, stall, and context-overflow guards
│   ├── worktree.cjs         # Per-thread Git Worktree isolation
│   ├── thread-search.cjs    # Utility-process cross-thread full-text search
│   ├── cobot*.cjs           # CoBot personas, memories, group routing, policies, scheduler
│   ├── automations.cjs      # Local scheduled task runner
│   ├── custom-agents.cjs    # Cross-engine custom sub-agent definitions
│   ├── browser-agent.cjs    # Embedded browser control backend
│   ├── outputs.cjs          # Turn output scanner, preview, and region annotation
│   ├── plugin-*.cjs         # DeepSeek Harness plugin installer and sandboxed host
│   ├── memory*.cjs          # Layered local memory and offline lexicon recall
│   ├── wecom.cjs            # On-demand WeCom CLI QR-code integration
│   ├── esc-watch.cjs        # Non-intrusive global Esc cancellation listener
│   └── screen-control.cjs   # Cua Driver integration and allowlisted GUI tool filter
├── renderer/                # Chat UI, side tabs, editor, previews, handoff, voice input
├── plugin-host/             # Isolated plugin backend runner
├── plugin-stage/            # Isolated plugin UI container
└── shared/                  # Shared protocols and text utilities
tools/                       # Bundled CLI helpers (websearch, webfetch, ocr, edit, bgjob, dsh)
hooks/                       # Pre/post tool execution hooks
office-runtime/              # Pure-JS Office document runtime
skills/                      # Built-in agent skills
native-tools/                # Native CLI patches and build manifests
scripts/release/             # Asset preparation, privacy checks, and packaging scripts
test/                        # Node unit tests and Electron integration tests
licenses/                    # Third-party license texts and inventory
```

---

## Current Limitations

- **Claude Native Channel**: Mid-turn steering (`turn/steer`), editing previously sent user messages, and engine-side native session forking are not yet supported (forking copies local history only). Bring-your-own API keys must target an endpoint supporting `/v1/messages`; otherwise disable the Claude native engine in Settings to fall back to the general engine.
- **Experimental Screen Control**: Available only under Full Access mode after explicit confirmation, automatically disabled when switching back, and intentionally omits high-risk actions such as process termination, clipboard reading, file transfers, and arbitrary script execution.
- **OCR Dependencies**: macOS and Windows use built-in system OCR; Linux requires a local `tesseract` installation.
- **Source Tree vs. Official Installers**: Packaging commands (`dist:*`) expect platform-specific, checksum-verified engine archives, helper binaries, and model manifests that are intentionally excluded from this source-visible tree.

---

## Licenses and Acknowledgements

CoCode Desktop is released as source-available, not as an OSI open-source project. This repository excludes server-side code, account data, model weights, and prebuilt engine binaries.

The client is free for personal and commercial use, works with your own third-party API key, and does not require platform credits. Redistribution, white-labeling, or removing branding and copyright notices requires written permission. See [LICENSE.md](LICENSE.md) for the full terms.

CoCode Desktop combines original code with the following open-source projects:

- [openai/codex](https://github.com/openai/codex) (Apache-2.0) — Core agent engine and cross-platform sandbox
- [anomalyco/opencode](https://github.com/anomalyco/opencode) (MIT) — ACP base for the Claude native channel
- [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli) (Apache-2.0) — ACP base for the Gemini native channel
- [trycua/cua](https://github.com/trycua/cua) (MIT) — Optional background desktop control
- [WecomTeam/wecom-cli](https://github.com/WecomTeam/wecom-cli) (MIT) — WeCom connector CLI
- [Transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) & [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT) — Local offline speech-to-text
- [PDF.js](https://github.com/mozilla/pdf.js), [CodeMirror 6](https://codemirror.net/), [KaTeX](https://katex.org/), [office-runtime](office-runtime/package.json) libraries, and UI interaction patterns inspired by [CherryHQ/cherry-studio](https://github.com/CherryHQ/cherry-studio).

Full component versions, provenance, and license texts are listed in [licenses/NOTICE.md](licenses/NOTICE.md). Original CoCode code and distribution terms are governed by [LICENSE.md](LICENSE.md).

# tools/

Command-line tools that ship with CoCode and are added to the agent's `PATH`.

The wrappers run on the **Electron binary bundled with the app**, not on a
system Node/Python. That is why they need `CODEXAGENT_ELECTRON` in the
environment — the app injects it, and running them from a plain terminal will
fail with `请在 CoCode 中使用此命令`. To test by hand:

```sh
CODEXAGENT_ELECTRON=$(which node) ./tools/bin/ocr shot.png
```

---

## What is here

| Command | What it does | Needs |
|---|---|---|
| `websearch` | Search the web. Default chain: anonymous Exa MCP → CoCode `/v1/search` (DeepSeek, only when the app has set `COCODE_SEARCH_URL` + `COCODE_SEARCH_TOKEN` for a signed-in account, via the loopback gateway) → Bing RSS. A personal key skips the account service: Exa from `EXA_API_KEY` or `<config dir>/exa.json`, DeepSeek from `DEEPSEEK_API_KEY`; Settings also injects `COCODE_SEARCH_PROVIDER` + `COCODE_SEARCH_OWN_KEY`. Supports `--since/--until`, `--lang/--country`, `--json`, `-o FILE`, and repeated `-q` / `--queries FILE` for batch searches. Returns titles, URLs, page excerpts. | `[sandbox_workspace_write] network_access = true` |
| `literature` | Search scholarly literature. PubMed is the default (free, no key, strong nutrition/medicine coverage); `--source openalex` adds citation counts and abstracts, `all` merges both. Returns title, authors, journal, year, DOI/PMID and URL. | same as `websearch` |
| `webfetch` | Read one page as plain text (`--start N` for the next part, `-o FILE` to save raw bytes such as a PDF). Runs on the bundled Electron's OpenSSL, so it works inside the Windows sandbox where Schannel-based `curl.exe` / `Invoke-WebRequest` cannot finish HTTPS, and it never stops for input. | same as `websearch` |
| `ocr` | Read text out of an image using the OS OCR engine. | system OCR language pack on Windows; `tesseract` on Linux |
| `edit` | Replace an exact substring in a file. Refuses zero or multiple matches. | nothing |
| `bgjob` | Background jobs for every channel, shaped like the Claude channel's `bash_background` / `bash_output` / `bash_kill`: `bgjob start` returns a job id at once, `bgjob output ID --until-exit / --wait-for REGEX` reads new output with the exit code, `bgjob kill`, `bgjob list`. Jobs are recorded in the shared jobs.json (`COCODE_BG_DIR`) the app's background panel reads. Works inside the Windows sandbox (no IPC or pipes, supervisor started through Start-Process). | `COCODE_BG_DIR` writable |
| `dsh` | DeepSeek Harness plugin commands (`dsh plugin add github:owner/repo`, `list`, `update`, `remove`). Hands the request to the app, which downloads, asks the user and installs (`src/main/plugin-installer.cjs`). | the app running; not in read-only mode |

`websearch`, `literature` and `webfetch` exist for the same reason: **codex's own hosted tools do not work on
third-party channels.** `web_search` is an OpenAI-hosted capability with no
backend elsewhere, and MCP tools are wrapped in an OpenAI-only `namespace` shape
the router will not accept from a flattened channel. A shell command has neither
problem — every model, on every channel, already has `exec_command`.

`edit` covers the third gap: `apply_patch` is a free-form tool, and the account
gateway serialises free-form arguments as JSON, so codex rejects the call. Any
family whose channel cannot carry that payload is otherwise stuck rewriting a
whole file to change one line. The command is deliberately strict — a patch whose
anchor matches twice is an error, not a "replace the first one".

---

## Layout

```
tools/
  bin/                 what goes on PATH
    websearch          sh wrapper (macOS / Linux)
    websearch.cmd      cmd wrapper (Windows)
    literature         sh wrapper (macOS / Linux)
    literature.cmd     cmd wrapper (Windows)
    ocr                sh wrapper (macOS / Linux)
    ocr.cmd            cmd wrapper (Windows)
    edit               sh wrapper (macOS / Linux)
    edit.cmd           cmd wrapper (Windows)
    ocr-macos          prebuilt arm64 binary, Vision framework
    ocr-macos-x64      prebuilt x86_64 binary, Vision framework
    office-pdf-windows.exe  WinRT PDF and image OCR helper (AnyCPU)
  lib/
    websearch.cjs      search implementation (Exa, Bing RSS fallback)
    literature.cjs     PubMed / OpenAlex scholarly search
    edit.cjs           exact-string replace, atomic write
    ocr.cjs            platform dispatcher for OCR
    ocr-windows.ps1    legacy manual diagnostic, not used by `ocr`
  src/
    ocr-macos.swift    source for the two macOS binaries
```

---

## Rebuilding the macOS OCR binary

**The two binaries in `bin/` are committed. You only need this when
`src/ocr-macos.swift` changes, or when bumping the minimum macOS version.**

Run on a Mac with Xcode or the Command Line Tools (`swiftc` must exist):

```sh
cd <repo root>

swiftc -O -target arm64-apple-macos11 \
  -o tools/bin/ocr-macos \
  tools/src/ocr-macos.swift \
  -framework Vision -framework AppKit

swiftc -O -target x86_64-apple-macos11 \
  -o tools/bin/ocr-macos-x64 \
  tools/src/ocr-macos.swift \
  -framework Vision -framework AppKit
```

Verify both slices:

```sh
file tools/bin/ocr-macos tools/bin/ocr-macos-x64
# both should say "Mach-O 64-bit executable", one arm64, one x86_64
```

A universal binary (`-target arm64-apple-macos11 -target x86_64-…` in one pass)
also works but is ~2× the size for no benefit — `ocr.cjs` picks the slice from
`process.arch`.

### Why not compile at runtime

`swiftc` is not present on a stock Mac (it comes with Xcode / CLT). Compiling on
first use would fail for most users, and the failure would look like "OCR is
broken" rather than "install developer tools". Prebuilding is the only option
that works out of the box.

---

## Windows

### Background processes

`bgjob start [--desc TEXT] [--log FILE] -- PROGRAM ARGS...` (or `--shell "LINE"`,
`--node SCRIPT ARGS...`) hands the command to a small detached supervisor and
returns `{"id","pid","log"}` at once. The supervisor appends stdout/stderr to the
log (CoCode's background folder unless `--log`), records the job in jobs.json and
writes the exit code when it ends. `bgjob output ID [--until-exit | --wait-for RE]
[--timeout S]` prints what is new since the last call, `bgjob kill ID` stops the job
tree, `bgjob list` shows this conversation's jobs. Jobs inherit the current OS
sandbox; a started job is running, not ready.

Windows sandbox constraints, measured 2026-11-07 on Windows 11 ARM64: the
unelevated sandbox refuses to create pipes (IPC and `execFile` fail with spawn
EPERM), ends a tool call's non-detached children when the call returns, and
waits for every process holding the call's output pipe. So the supervisor is
started through `Start-Process` (ShellExecute inherits no handles), reports
through files only, and `bgjob kill` waits for `taskkill` before returning.

`bgjob wait --file .tmp/watch.log --contains WATCH-DONE --timeout 90` reads at most
the final 64 KiB and returns as soon as the marker appears. Use a fresh log per
run. Exit code 3 means the marker was not observed; a marker by itself is not a
passing test. Preserve assertions and stop only your own test processes by PID.

These commands do not replace foreground shell execution and do not silently
rewrite shell commands. Existing sessions use the tools/prompt shipped with
their running app and need a later app update to receive them.

### Image OCR and PDF page rendering

`ocr`, `office pdf text` and `office pdf images` use
`bin/office-pdf-windows.exe`, an AnyCPU .NET Framework helper for Windows x64
and ARM64. Image OCR inherits the caller's output handles instead of opening
new pipes in the sandbox. It reads the image without writing a temporary file.
`--json` emits rows with a `text` field, or `[]` when no text is detected.
Without `--lang`, recognition uses the Windows user profile; an explicit
language list is tried in order against the installed OCR packs.

Rebuild from `src/office-pdf-windows.cs` on Windows 10/11 and run the reader
regression tests:

```powershell
powershell -NoProfile -File tools\src\build-office-pdf-windows.ps1
node test\office-readers.test.cjs
```

---

## Linux

`ocr.cjs` shells out to `tesseract` and, if it is missing, prints the install
command for the common distros. There is no bundled engine because the smallest
usable tesseract build with Chinese data is ~50 MB, and shipping it would double
the app size for a feature most Linux users can install in one line.

`--json` is not supported by this backend; it prints a warning and returns plain
text.

---

## Output contract

Keep the three backends byte-compatible. The model is told nothing about
platforms, so any divergence becomes a mysterious failure on one OS.

**`ocr` default** — plain text, one recognised line per row, no header:

```
上下文窗口
34%
319K /950K tokens
```

**`ocr --json`** (macOS only for now) — array, coordinates normalised 0-1 with
origin at bottom-left, matching Vision:

```json
[{"text": "上下文窗口", "confidence": 0.94, "box": {"x": 0.62, "y": 0.91, "w": 0.18, "h": 0.02}}]
```

**`literature`** — numbered papers with authors, journal, year, DOI/PMID,
citation count when OpenAlex supplied it, and an abstract when the source has
one. PubMed is the default; `--source openalex` adds citation-ranked results,
`--year 2020-2026` bounds the publication date:

```
literature search -n 5 "ultra-processed food obesity"
literature search --source all --year 2020-2026 "ultra-processed food obesity"
literature search --type review --format bibtex -o review.bib "ultra-processed food"
```

`--type review|meta-analysis|rct|clinical-trial` filters PubMed publication
types; OpenAlex uses its `review` type and title/abstract keywords. `--format
json|bibtex|ris` with `-o FILE` exports references for Zotero, EndNote or a
reference manager; `--no-abstract` trims abstracts from text and export output.
Set `NCBI_API_KEY` to raise PubMed's unauthenticated rate limit.

**`websearch`** — numbered list, then a one-line reminder that these are sources
and not an answer. For research-style gathering, limit the date range and export
JSON or a batch file:

```
websearch --since 2024 --lang zh --json -o news.json "AI 芯片"
websearch --queries queries.txt -n 8 -o results.json
```

`--since` accepts `2024`, `2024-06`, `2024-06-01` or `30d`. `--until` accepts
the same date forms. Exa does not expose a date/language parameter through its
MCP schema, so `--since/--until` filter the returned dates locally and keep
results whose date is missing; `--lang/--country` apply to the Bing fallback.
The same output follows:

```
2 条结果（Exa）

1. <title>
   <url>
   <snippet>
```

Errors go to **stderr** with a non-zero exit; stdout stays clean so a caller can
pipe it.

---

## Adding a new tool

1. Put the implementation in `lib/<name>.cjs` (CommonJS — it runs under
   `ELECTRON_RUN_AS_NODE`).
2. Add `bin/<name>` and `bin/<name>.cmd` wrappers that exec
   `$CODEXAGENT_ELECTRON "$DIR/lib/<name>.cjs" "$@"`.
3. `chmod +x` the sh wrapper. Windows ignores the bit, macOS does not.
4. Nothing else: `engine.cjs` already puts `tools/bin` on the agent's `PATH`,
   and `package.json` already ships the whole directory via `extraResources`.
5. Tell the model it exists. A tool the prompt does not mention may as well not
   be installed — see `src/main/prompts/agent-instructions.md`.

---

## Gotchas collected the hard way

- **`ELECTRON_RUN_AS_NODE` must be set to `1`**, not to any other truthy value.
- **The wrappers must not depend on the user's shell profile.** The app resolves
  a login-shell `PATH` for the agent, but a tool invoked from a sub-shell may not
  see it; use absolute paths inside the wrapper.
- **`codex exec -i <FILE>...` is variadic.** Putting it before the positional
  prompt makes clap swallow the prompt as another filename. Append images after
  the prompt.
- **Do not add a tool that needs network without checking `allowNetwork`.** The
  setting writes `network_access` into `[sandbox_workspace_write]`; with it off
  the sandbox drops the socket and the tool fails with `ENOTFOUND`, which the
  model cannot tell apart from a real outage.

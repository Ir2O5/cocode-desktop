# Agent guide

This file is for coding agents (Codex, Claude Code, Cursor, Copilot and similar) working in this
repository. Read it before editing.

## Project

CoCode Desktop is an Electron agent application. `src/main.cjs` and `src/main/` hold the main
process, engine adapters, sessions and local permissions. `src/renderer/` is the UI, built from
plain scripts loaded by `src/renderer/index.html`. `src/preload.cjs` is the IPC bridge.
`tools/`, `hooks/`, `office-runtime/` and `skills/` ship with the app. `test/` contains Node
tests. This tree is a source-visible release snapshot; it does not contain server code, mobile
apps, account data, prebuilt engines or installers.

## Setup and checks

Use Node.js 22 and pnpm 12.21.0.

```sh
pnpm install --frozen-lockfile
pnpm editor:prepare
pnpm test:smoke
```

`pnpm test` runs the full suite but needs platform resources (OCR binaries, Windows sandbox
helpers, private deployment scripts) and is not expected to be fully green in a bare checkout.
CI runs `pnpm test:smoke`. Do not delete or weaken a failing assertion to make a check pass; if
a test contradicts the requested behavior, leave the code correct and explain the conflict.

## Engineering rules

- Follow the structure and style already in the file. Prefer small, reviewable commits.
- Do not reformat unrelated code or introduce dependencies without a concrete need.
- Keep comments only where the code cannot explain itself.
- Never commit secrets, tokens, `.env` files, account data, `node_modules/`, `dist/`, or generated
  vendor bundles.
- Do not change `LICENSE.md`, `licenses/`, branding policy, or packaging checks as part of an
  unrelated change.
- This repository is source-visible, not OSI open source. Do not relicense code or copy in
  third-party assets without checking `licenses/NOTICE.md`.

## Pull requests

Describe the problem, the change and the verification commands. Mention unverified behavior and
any platform you could not test.

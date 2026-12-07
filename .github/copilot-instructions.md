# Copilot instructions

CoCode Desktop is an Electron desktop agent. The main process lives in `src/main.cjs` and
`src/main/`; the renderer is plain JavaScript in `src/renderer/`. Tests are Node test files in
`test/`. The repository is a source-visible release tree, not a reproducible build of the
official installer.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm editor:prepare   # generates src/renderer/vendor/text-editor (gitignored)
pnpm test:smoke       # the suite that CI runs
pnpm test             # full suite; needs platform resources, see below
```

## Change rules

- Keep changes small and scoped to the reported issue. Do not refactor unrelated code.
- Preserve the existing CommonJS/ESM split and naming. Do not add dependencies without need.
- Never change `LICENSE.md`, `licenses/`, or the distribution boundary described there.
- Never add credentials, tokens, local paths, account data, or build outputs.
- Do not restore branded model icons or the original application artwork; this tree uses neutral assets.
- Desktop packaging scripts under `scripts/release/` expect private engine artifacts. Do not
  weaken their checks to make a build pass in this repository.
- Full `pnpm test` has environment-dependent failures (OCR binaries, Windows sandbox helpers,
  private deployment scripts). CI runs `pnpm test:smoke`; report other failures honestly instead
  of deleting or weakening assertions.

## Pull requests

State what changed and why, list the commands you ran, and call out anything you could not verify.

'use strict';

const { CODEX_HOME, ensureDir, findCodexBinary } = require('./paths.cjs');

/*
 * Windows counterpart of the `bash` shim used on macOS/Linux.
 *
 * `codex sandbox` on Windows runs the command under a restricted token and
 * ACL-based write roots. `windows.sandbox="unelevated"` is passed explicitly:
 * it needs no administrator rights and creates no machine-wide accounts,
 * whereas the default mode tries to set those up on first use.
 *
 * Verified on Windows 11 ARM64 (codex 0.162.0-alpha.17.2):
 *   read-only        → writes inside and outside the workspace are denied
 *   workspace-write  → the working directory is writable, other folders and
 *                      the network are not
 * The sandboxed workspace is the working directory of the process that starts
 * it, so the engine must start the command in the project folder.
 */

const WINDOWS_SANDBOX = ['-c', 'windows.sandbox="unelevated"'];

/** Arguments for `codex sandbox`, kept separate from locating the executable. */
function sandboxArgs(flags = [], extraWritable = []) {
  const writable = extraWritable.length
    ? ['-c', `sandbox_workspace_write.writable_roots=[${extraWritable.map((p) => JSON.stringify(p)).join(',')}]`]
    : [];
  return ['sandbox', ...flags, ...WINDOWS_SANDBOX, ...writable];
}

/**
 * `{ executable, args, codexHome }` for wrapping one command as
 * `executable ...args -- <command>`.
 */
function wrapperFor(app, flags, extraWritable = []) {
  const codex = findCodexBinary(app);
  if (!codex) throw new Error('找不到 codex 沙箱程序');
  ensureDir(CODEX_HOME);
  return { executable: codex, args: sandboxArgs(flags, extraWritable), codexHome: CODEX_HOME };
}

module.exports = { wrapperFor, sandboxArgs };

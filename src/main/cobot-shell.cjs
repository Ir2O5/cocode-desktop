'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { CODEX_HOME, ensureDir, findCodexBinary, writeFileAtomic } = require('./paths.cjs');
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function installShell(app, dir) {
  const codex = findCodexBinary(app);
  if (!codex) throw new Error('CoBot sandbox unavailable');
  ensureDir(CODEX_HOME);
  ensureDir(dir);
  const file = path.join(dir, 'bash');
  const script = `#!/bin/sh
set -eu
# Only a validated path and a restricted option string reach this built-in.
if [ "\${COCODE_INSPECT_KIND:-}" = ls ]; then
  if [ -n "\${COCODE_INSPECT_FLAGS:-}" ]; then exec /bin/ls "$COCODE_INSPECT_FLAGS" -- "$COCODE_INSPECT_PATH"; fi
  exec /bin/ls -- "$COCODE_INSPECT_PATH"
fi
[ -n "\${COCODE_CMD_FILESYSTEM:-}" ] || { printf '%s\\n' 'CoBot: command scope was not validated.' >&2; exit 126; }
if [ "\${COCODE_INSPECT_KIND:-}" = git ]; then
  set -- /usr/bin/git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false --no-optional-locks -C "$COCODE_INSPECT_PATH" status
  if [ -n "\${COCODE_INSPECT_FLAGS:-}" ]; then set -- "$@" "$COCODE_INSPECT_FLAGS"; fi
else
  set -- /bin/bash --noprofile --norc -c "\${2:?No command}"
fi
exec /usr/bin/env -i PATH="$PATH" HOME="\${HOME:-/}" LANG="\${LANG:-C}" CODEX_HOME=${quote(CODEX_HOME)} GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 ${quote(codex)} sandbox -c 'default_permissions="cobot_command"' -c "permissions.cobot_command.filesystem=$COCODE_CMD_FILESYSTEM" -c 'permissions.cobot_command.network.enabled=false' -- "$@"
`;
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== script) writeFileAtomic(file, script, 0o700);
  return file;
}
module.exports = { installShell };

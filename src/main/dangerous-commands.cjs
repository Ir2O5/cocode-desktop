'use strict';

/**
 * Commands that still ask in 完全访问. That mode has no sandbox, so the only
 * thing between a model's mistake and the user's files is this check; codex
 * applies its own equivalent (measured: `rm -rf` asks under danger-full-access
 * with approval on-request). Used by the Gemini engine, which has no such check.
 *
 * Deliberately narrow: recursive / forced deletes, history rewrites that lose
 * work, privilege escalation, disk formatting and power state. Ordinary writes
 * anywhere do not ask.
 */
const PATTERNS = [
  /(^|[;&|(\s])rm\s+(-\w*[rRf]|--recursive|--force)/,
  /(^|[;&|(\s])sudo\s/,
  /(^|[;&|(\s])git\s+reset\s+--hard/,
  /(^|[;&|(\s])git\s+push\b[^;&|]*(\s-f\b|--force)/,
  /(^|[;&|(\s])git\s+clean\s+-\w*[fdx]/,
  /(^|[;&|(\s])(mkfs(\.\w+)?|diskutil\s+(erase|partition)|shutdown|reboot|halt)\b/,
  /(^|[;&|(\s])dd\s+[^;&|]*\bof=/,
  /Remove-Item\b[^;&|]*-Recurse/i,
  /(^|[;&|(\s])(rd|rmdir)\s+\/s/i,
  /(^|[;&|(\s])del\s+[^;&|]*\/s/i,
  /(^|[;&|(\s])format\s+[a-z]:/i
];

function isDangerousCommand(command) {
  const text = String(command || '');
  return PATTERNS.some((re) => re.test(text));
}

module.exports = { isDangerousCommand };

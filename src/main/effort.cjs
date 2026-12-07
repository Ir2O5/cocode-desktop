'use strict';

/*
 * Reasoning-effort translation.
 *
 * Three vocabularies are in play and they do not agree:
 *   - codex (the general engine) accepts model-advertised non-empty strings;
 *   - opencode (the Claude-native engine) exposes low / medium / high / xhigh /
 *     max / default for Claude models, verified through ACP `session/new`;
 *   - each model family has its own native set, which is what the picker should
 *     offer (see `levels` in model-profiles.cjs).
 *
 * The renderer therefore stores the model's *native* value and each engine maps it
 * on the way out. Keeping the mapping here — one file both engines require — is
 * what stops the two from drifting apart again.
 */

/** Known Codex levels, not an allowlist: the protocol also accepts custom levels. */
const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

/** opencode's `effort` config option for anthropic models. */
const OPENCODE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'default'];

/** Preserve the model's advertised level; only translate legacy UI aliases. */
function forCodex(effort) {
  if (typeof effort !== 'string' || !effort.trim()) return null;
  const value = effort.trim();
  const e = value.toLowerCase();
  if (e === 'default') return null;
  if (e === 'off') return 'none';
  return CODEX_EFFORTS.includes(e) ? e : value;
}

/** Nearest opencode level for a value it does not know. */
function forOpencode(effort) {
  if (!effort) return null;
  const e = String(effort).toLowerCase();
  if (OPENCODE_EFFORTS.includes(e)) return e;
  if (e === 'minimal' || e === 'none' || e === 'off') return 'low';
  if (e === 'ultra') return 'max';
  return null;
}

module.exports = { CODEX_EFFORTS, OPENCODE_EFFORTS, forCodex, forOpencode };

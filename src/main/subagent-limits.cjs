'use strict';

const DEFAULT_CONCURRENCY = 4;

function normalizeConcurrency(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(2, Math.floor(n)))
    : DEFAULT_CONCURRENCY;
}

function childLimit(settings) {
  return settings?.subagentLimitEnabled === true
    ? normalizeConcurrency(settings.subagentConcurrency) - 1
    : 0;
}

function codexThreadLimit(settings) {
  // Codex requires a positive integer: omission restores its built-in cap and
  // zero is rejected. Its budget counts children, not the root (wire-tested).
  // Use the largest exactly representable integer when off.
  return settings?.subagentLimitEnabled === true
    ? childLimit(settings)
    : Number.MAX_SAFE_INTEGER;
}

function limitPrompt(settings) {
  const limit = childLimit(settings);
  return limit
    ? `Sub-agents are enabled in this session (up to ${limit + 1} agent threads including this one). This limit applies to the whole conversation tree; wait for a running child to finish before launching another when all slots are occupied.`
    : 'Sub-agents are enabled in this session without a configured concurrency limit. Launch as many independent sub-agents as the task needs; each consumes additional tokens and system resources.';
}

module.exports = { normalizeConcurrency, childLimit, codexThreadLimit, limitPrompt };

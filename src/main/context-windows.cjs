'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, writeFileAtomic } = require('./paths.cjs');

/*
 * Real context windows, learned from the provider.
 *
 * Every model is registered with the window from Settings (1M by default), and
 * auto-compaction fires at a percentage of it. A user's own API endpoint may
 * serve a model with a much smaller window (128K, 200K…): the conversation then
 * hits the provider's limit long before the compaction point, and codex fails
 * the turn instead of compacting (measured on 0.162: no automatic recovery).
 *
 * Providers usually say the real limit in the rejection ("maximum context length
 * is 131072 tokens"). The local gateway reads it, this module remembers it per
 * model, and thresholds are computed against min(configured, learned) from then
 * on. The renderer applies the same rule (app.js · effectiveWindow).
 */

const FILE = () => path.join(process.env.CODEX_AGENT_HOME || CONFIG_DIR, 'context-windows.json');

// Rate limits also talk about tokens ("tokens per minute"); they are not overflows.
const NOT_OVERFLOW = /per[ _-]?min|per[ _-]?day|rate[ _-]?limit|\bTPM\b|\bRPM\b|quota|insufficient|余额|限流|频率/i;
const OVERFLOW = [
  /context[ _-]?length[ _-]?exceeded/i,
  /maximum context length/i,
  /context[ _-]?window/i,
  /prompt is too long/i,
  /input (?:is )?too long/i,
  /too many (?:input )?tokens/i,
  /exceeds? (?:the )?(?:model'?s? )?(?:maximum |max )?(?:context|input|token)/i,
  /reduce the length of the (?:messages|input|prompt)/i,
  /request too large for model/i,
  /input tokens? (?:exceed|limit)/i,
  /token count.{0,40}exceeds/i, // Gemini: "The input token count (N) exceeds the maximum number of tokens allowed (M)"
  /(?:上下文|输入).{0,12}(?:超出|超过|过长|太长|上限)/
];

/** Does this provider error say the request did not fit the model's context? */
function isOverflow(message) {
  const text = String(message || '');
  if (!text || NOT_OVERFLOW.test(text)) return false;
  return OVERFLOW.some((re) => re.test(text));
}

const LIMIT_PATTERNS = [
  /maximum context length is\s*([\d,]+)/i, // OpenAI / vLLM / DeepSeek
  /maximum number of tokens allowed\s*\(([\d,]+)\)/i, // Gemini
  /context (?:window|length) (?:of|is)\s*([\d,]+)/i,
  /tokens?\s*>\s*([\d,]+)\s*maximum/i, // Anthropic: "prompt is too long: 210000 tokens > 200000 maximum"
  /(?:limit|maximum|max)(?: input)?(?: tokens?)? (?:of|is)\s*([\d,]+)/i,
  /([\d,]+)\s*tokens? (?:limit|maximum|context)/i,
  /最大(?:上下文|输入)?(?:长度)?(?:为|是)?\s*([\d,]+)/
];

/** The model's real window, when the message states it (4K–20M), else null. */
function parseLimit(message) {
  const text = String(message || '');
  for (const re of LIMIT_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const n = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 4000 && n <= 20000000) return n;
  }
  return null;
}

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE(), 'utf-8'));
    return data && typeof data === 'object' ? data : {};
  } catch (_) {
    return {};
  }
}

/** Remember `tokens` as `model`'s window. Keeps the smallest value seen. Returns true when it changed. */
function learn(model, tokens) {
  if (!model || !Number.isFinite(tokens)) return false;
  const all = load();
  const prev = all[model] && all[model].tokens;
  if (prev && prev <= tokens) return false;
  all[model] = { tokens: Math.round(tokens), at: Date.now() };
  try {
    writeFileAtomic(FILE(), JSON.stringify(all, null, 2));
  } catch (err) {
    console.error('[context-windows]', err.message);
  }
  return true;
}

/** { model: tokens } for every model with a learned window. */
function all() {
  const out = {};
  for (const [model, v] of Object.entries(load())) if (v && Number.isFinite(v.tokens)) out[model] = v.tokens;
  return out;
}

// The engine rebuilds its catalog on startup. Keep model caps separate from
// provider rejections so an upgrade can raise a bundled limit again.
let catalogCaps = {};
function setCatalogCaps(caps) {
  catalogCaps = caps;
}

function limits() {
  const out = all();
  for (const [model, cap] of Object.entries(catalogCaps)) {
    out[model] = Math.min(out[model] || cap, cap);
  }
  return out;
}

/**
 * Per-thread codex config: window + auto-compaction point, exactly what
 * Settings › 模型服务 shows (95% of the window, times the threshold). No model
 * gets a hidden lower trigger: compaction the user did not set is compaction
 * they cannot see. Same rule as the renderer (context-ring.js · threadConfig)
 * and the native engines (claude-engine compactTrigger, gemini-engine
 * compressionThreshold). Both the catalog and the provider may cap the window.
 */
function threadConfig(settings, model) {
  const s = settings || {};
  const learned = limits()[model] || null;
  const configured = s.contextWindow || null;
  const window = learned && configured ? Math.min(learned, configured) : (learned || configured);
  const pct = s.autoCompactPercent || 80;
  const cfg = {};
  if (window) {
    cfg.model_context_window = window;
    cfg.model_auto_compact_token_limit = Math.round(window * 0.95 * pct / 100);
  }
  return cfg;
}

module.exports = { isOverflow, parseLimit, learn, all, setCatalogCaps, limits, threadConfig, FILE };

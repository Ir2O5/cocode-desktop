'use strict';

/*
 * Built-in sub-agent tiers: quick / standard / deep.
 *
 * A tier is a role, not a model. Each channel resolves the same tier to a
 * model that channel actually offers, so a Claude conversation never receives
 * a Gemini id and a third-party API only ever sees models from its own
 * `/v1/models` list. An empty mapping means "inherit the main model" — the
 * runtime never invents a model id just to fill a tier.
 */

const CHANNELS = ['codex', 'claude', 'gemini'];
const TIER_NAMES = ['quick', 'standard', 'deep'];

const TIERS = [
  {
    name: 'quick',
    description: 'Fast, low-cost executor for bounded mechanical work: searching, reading many files, bulk summaries, format conversion, and simple verification. Use when the task is well-specified and easy to check.',
    prompt: 'You are the quick execution tier. Handle only the assigned, well-specified subtask. Work efficiently, use the parent conversation\'s tools and permissions, and do not expand the scope or make product decisions. Return the result, the evidence you checked, and any blocker to the lead.'
  },
  {
    name: 'standard',
    description: 'Balanced executor for ordinary implementation, analysis, and first drafts. Use when the task needs solid reasoning but not deep architectural judgement.',
    prompt: 'You are the standard execution tier. Carry the assigned subtask through to a verified result using the parent conversation\'s tools and permissions. Follow the parent\'s plan and scope; explain any assumption you had to make. Return the result, the evidence, and any blocker to the lead.'
  },
  {
    name: 'deep',
    description: 'Strong executor for architecture, hard debugging, user-facing long-form writing, and final review. Use sparingly when the subtask needs the strongest reasoning.',
    prompt: 'You are the deep execution tier. Take the assigned subtask that needs careful reasoning or user-facing quality. Work from evidence, check the result before returning it, and do not expand the scope without saying so. Return the result, the evidence, and any blocker to the lead.'
  }
];

const QUICK_RE = /(flash[\s._-]?lite|haiku|\beco\b|\bfree\b|\bmini\b|\bair\b|\blight\b)/i;
// Google has announced this one for retirement; keep it usable when selected
// explicitly, but never auto-recommend it for a tier.
const RETIRED_RE = /gemini-3\.8-flash/i;
const DEEP_RE = /(opus|\bpro\b|\bmax\b|ultra|neon|hydrogen)/i;
const STANDARD_RE = /(sonnet|flash|carbon|argon)/i;

const isClaudeModel = (id) => /claude|anthropic/i.test(String(id || ''));
const isGeminiModel = (id) => /gemini/i.test(String(id || ''));

/** Which channel a bare model id belongs to. Codex can route the whole list. */
function channelOfModel(id) {
  if (isClaudeModel(id)) return 'claude';
  if (isGeminiModel(id)) return 'gemini';
  return 'codex';
}

/** The channel the main conversation runs on. */
function channelOfMain(model) {
  return channelOfModel(model);
}

function slugs(models) {
  return (Array.isArray(models) ? models : [])
    .map((m) => (typeof m === 'string' ? m : m && (m.slug || m.id)))
    .filter(Boolean);
}

function modelsForChannel(models, channel) {
  const list = slugs(models);
  if (channel === 'claude') return list.filter(isClaudeModel);
  if (channel === 'gemini') return list.filter(isGeminiModel);
  return list;
}

function autoPick(models, tier) {
  const list = slugs(models).filter((model) => !RETIRED_RE.test(model));
  if (!list.length) return '';
  if (tier === 'quick') {
    return list.find((m) => QUICK_RE.test(m)) || list[0];
  }
  if (tier === 'deep') {
    const deep = list.filter((m) => DEEP_RE.test(m));
    return deep.length ? deep[deep.length - 1] : list[list.length - 1];
  }
  const standard = list.filter((m) => /(sonnet|flash)/i.test(m) && !QUICK_RE.test(m) && !DEEP_RE.test(m));
  if (standard.length) return standard[0];
  const rest = list.filter((m) => !QUICK_RE.test(m) && !DEEP_RE.test(m));
  return rest.length ? rest[Math.min(1, rest.length - 1)] : list[0];
}

function allowedModel(channel, model, list) {
  const value = String(model || '').trim();
  if (!value) return '';
  // A real provider list is authoritative: a saved id it no longer contains
  // must not be sent just because the name has the right family prefix.
  let canonical = value;
  if (list.length) {
    const candidates = modelsForChannel(list, channel);
    canonical = candidates.find((id) => id.toLowerCase() === value.toLowerCase()) || '';
    if (!canonical) return '';
  }
  if (channel === 'claude') return isClaudeModel(canonical) ? canonical : '';
  if (channel === 'gemini') return isGeminiModel(canonical) ? canonical : '';
  return canonical;
}

/** Resolve every tier to one model per channel. Configured values win; blanks are auto-picked. */
function resolveTierModels(settings, models) {
  const configured = settings && settings.subagentTiers && typeof settings.subagentTiers === 'object'
    ? settings.subagentTiers
    : {};
  const list = slugs(models);
  const out = {};
  for (const tier of TIER_NAMES) {
    const row = configured[tier] && typeof configured[tier] === 'object' ? configured[tier] : {};
    out[tier] = {};
    for (const channel of CHANNELS) {
      out[tier][channel] = allowedModel(channel, row[channel], list)
        || autoPick(modelsForChannel(list, channel), tier);
    }
  }
  return out;
}

/** Built-in role objects, ready for the shared renderers. Empty when the user turned tiers off. */
function resolveTierAgents(settings, models) {
  const configured = settings && settings.subagentTiers;
  if (configured && configured.enabled === false) return [];
  if (settings && settings.multiAgent === false) return [];
  const resolved = resolveTierModels(settings, models);
  return TIERS.map((tier) => ({
    name: tier.name,
    description: tier.description,
    prompt: tier.prompt,
    access: 'inherit',
    model: '',
    models: { ...resolved[tier.name] },
    enabled: true,
    builtin: true
  }));
}

/** Prompt section for the main model. Lists only the current channel's resolved ids. */
function tierPrompt(settings, models) {
  const configured = settings && settings.subagentTiers;
  if (configured && configured.enabled === false) return '';
  if (settings && settings.multiAgent === false) return '';
  const channel = channelOfMain(settings && settings.model);
  const resolved = resolveTierModels(settings, models);
  const rows = TIERS.map((tier) => {
    const model = resolved[tier.name][channel];
    return `- \`${tier.name}\`${model ? ` (model \`${model}\`)` : ' (inherits your model)'}: ${tier.description}`;
  });
  return `## Sub-agent model tiers

The runtime exposes three sub-agent tiers. Choose by task difficulty and pass the tier as the sub-agent type (\`agent_type\` on Codex, \`subagent_type\` on Claude, \`agent_name\` on Gemini). Never name a model from another channel: each tier is mapped to a model this channel actually offers.

${rows.join('\n')}

If a tier shows no model, it inherits your model. If the tier tool is not available on this channel, use the default sub-agent model.`;
}

module.exports = {
  CHANNELS,
  TIER_NAMES,
  TIERS,
  isClaudeModel,
  isGeminiModel,
  channelOfModel,
  channelOfMain,
  modelsForChannel,
  autoPick,
  resolveTierModels,
  resolveTierAgents,
  tierPrompt
};

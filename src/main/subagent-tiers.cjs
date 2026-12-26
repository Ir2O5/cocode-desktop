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
    description: 'For bounded mechanical work: searching, reading many files, bulk summaries, format conversion, and simple verification. Use when the task is well-specified and easy to check.',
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

const SECTIONS = ['value', 'mainstream', 'flagship'];
// These remain available for explicit selection, even on older server lists.
const MANUAL_ONLY = /(?:^|\/)gemini-3\.(?:8-flash|5-flash-lite)$/i;
const NON_CHAT = /(?:^|[-_./\s:])(?:images?|img|banana|videos?|veo|sora|seedance|kling|vidu|runway|pika|t2v|i2v|imagine|embed(?:ding)?s?|whisper|tts|moderation|rerank(?:er)?|transcribe|transcription|bge)(?=$|[-_./\s:\d])/i;

// Keep only routing metadata. Legacy id-only caches have no recommendations.
function routingModels(models) {
  const rows = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    const id = typeof model === 'string' ? model : model?.id || model?.slug;
    if (typeof id !== 'string' || !id || rows.has(id)) continue;
    const tags = Array.isArray(model.sections) ? model.sections : [model.section];
    const excluded = model.isImage || model.isVideo || model.imageOptions || model.videoOptions
      || NON_CHAT.test(id + ' ' + (model.displayName || '')) || MANUAL_ONLY.test(id);
    rows.set(id, { id, sections: excluded ? [] : SECTIONS.filter((tag) => tags.includes(tag)) });
  }
  return [...rows.values()];
}

// Transient provider errors affect automatic picks only, never manual pins.
const unavailableUntil = new Map();
function recordChildFailure(id, status) {
  if (typeof id !== 'string' || !id || id === '-' || ![404, 429, 502, 503, 504].includes(status)) return;
  unavailableUntil.set(id.toLowerCase(), Date.now() + 5 * 60_000);
}

function pruneFailures() {
  const now = Date.now();
  for (const [id, until] of unavailableUntil) if (until <= now) unavailableUntil.delete(id);
}

function coolingModels() {
  pruneFailures();
  return [...unavailableUntil.keys()];
}

function candidates(rows, tier) {
  pruneFailures();
  for (const section of SECTIONS.slice(TIER_NAMES.indexOf(tier))) {
    const pool = rows.filter((m) => m.sections.includes(section) && !unavailableUntil.has(m.id.toLowerCase()));
    if (pool.length) return pool.map((m) => m.id);
  }
  return [];
}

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
  return candidates(routingModels(models), tier)[0] || '';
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

function resolvePools(settings, models) {
  const rows = routingModels(models);
  const ids = slugs(rows);
  const pools = {};
  for (const tier of TIER_NAMES) {
    pools[tier] = {};
    for (const channel of CHANNELS) {
      const pin = allowedModel(channel, settings?.subagentTiers?.[tier]?.[channel], ids);
      const local = rows.filter(({ id }) => channel === 'codex' || channelOfModel(id) === channel);
      pools[tier][channel] = pin ? [pin] : candidates(local, tier);
    }
  }
  return pools;
}

function resolveTierModels(settings, models) {
  const pools = resolvePools(settings, models);
  return Object.fromEntries(TIER_NAMES.map((tier) => [
    tier, Object.fromEntries(CHANNELS.map((ch) => [ch, pools[tier][ch][0] || '']))
  ]));
}

// Model-specific role names also work on native engines without a model override.
function resolveTierAgents(settings, models, channel = channelOfMain(settings?.model)) {
  if (settings?.subagentTiers?.enabled === false || settings?.multiAgent === false) return [];
  const pools = resolvePools(settings, models);
  return TIERS.flatMap((tier) => {
    const pool = pools[tier.name];
    return Array.from({ length: Math.max(1, pool[channel].length) }, (_, index) => {
      const model = pool[channel][index];
      const description = index ? 'Alternative for ' + tier.name + ' tasks.' : tier.description;
      return {
        name: index ? tier.name + '_' + (index + 1) : tier.name,
        description: model ? description + ' Model: ' + model + '.' : description,
        prompt: tier.prompt,
        access: 'inherit',
        model: '',
        models: Object.fromEntries(CHANNELS.map((ch) => [ch, pool[ch][index] || ''])),
        enabled: true,
        builtin: true
      };
    });
  });
}

function tierPrompt(settings, models, channel = channelOfMain(settings?.model)) {
  const agents = resolveTierAgents(settings, models, channel);
  if (!agents.length) return '';
  const rows = agents.map((agent) => '- `' + agent.name + '`: ' + agent.description
    + (agent.models[channel] ? '' : ' No model override.'));
  return `## Sub-agent model tiers

Choose by task difficulty. Pass the role name as the sub-agent type (\`agent_type\` on Codex, \`subagent_type\` on Claude, \`agent_name\` on Gemini). Numbered roles are same-tier alternatives. Choose the best fit for the task, respecting user choices. Use only these roles for automatic model selection. An empty tier uses the conversation default.

${rows.join('\n')}

If a model fails, avoid it for the rest of this task. Check for partial work before retrying. Prefer a different same-tier role, then a stronger tier, then the parent. Never repeat a completed side effect.`;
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
  routingModels,
  recordChildFailure,
  coolingModels,
  clearFailures: () => unavailableUntil.clear(),
  autoPick,
  resolveTierModels,
  resolveTierAgents,
  tierPrompt
};

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, ensureAppDirs, writeFileAtomic } = require('./paths.cjs');

const FILE = path.join(CONFIG_DIR, 'cobot-policy.json');
const TARGET_RULES = ['desktop', 'calendar', 'reminders', 'contacts', 'mail', 'messages'];
const RULES = ['workspaceRead', 'workspaceWrite', 'shell', 'network', 'externalDirectory', 'botRead', 'botState', 'communication', 'taskAssignment', ...TARGET_RULES];

function rulesOf(input) {
  const overrides = ruleOverrides(input);
  return Object.fromEntries(RULES.map((key) => [key, overrides[key] || 'ask']));
}

function ruleOverrides(input) {
  return Object.fromEntries(RULES.flatMap((key) => {
    const value = input?.[key];
    return value === 'deny' || value === 'ask' || (value === 'allow' && !TARGET_RULES.includes(key)) ? [[key, value]] : [];
  }));
}

function updateRules(previous, input, { review = false, allowInherit = false } = {}) {
  const next = { ...previous };
  const changes = ruleOverrides(input);
  for (const key of RULES) {
    if (!Object.hasOwn(input || {}, key)) continue;
    if (review && changes[key] !== 'deny' && previous[key] !== 'deny' && key !== 'taskAssignment' && !TARGET_RULES.includes(key)) continue;
    if (changes[key]) next[key] = changes[key];
    else if (allowInherit && input[key] === 'inherit') delete next[key];
  }
  return next;
}

function botOverrides(bot) {
  if (bot.accessOverrides) return ruleOverrides(bot.accessOverrides);
  // Old inherited profiles copied global rules without recording which were intentional.
  const rules = bot.accessMode === 'ask' ? ruleOverrides(bot.accessRules) : {};
  delete rules.taskAssignment;
  return { ...rules, ...ruleOverrides({ taskAssignment: bot.taskAssignmentOverride }) };
}

function globalPolicy(input) {
  if (input === undefined) {
    try {
      const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      return { mode: saved.mode === 'review' ? 'review' : 'ask', rules: rulesOf(saved.rules) };
    } catch (_) {
      return { mode: 'ask', rules: rulesOf() };
    }
  }
  const mode = input.mode === 'review' ? 'review' : 'ask';
  const rules = updateRules(globalPolicy().rules, input.rules, { review: mode === 'review' });
  const value = { mode, rules };
  ensureAppDirs();
  writeFileAtomic(FILE, JSON.stringify(value, null, 2), 0o600);
  return value;
}

function effectivePolicy(bot, global = globalPolicy()) {
  const mode = ['ask', 'review'].includes(bot.accessMode) ? bot.accessMode : global.mode;
  const rules = { ...rulesOf(global.rules), ...botOverrides(bot) };
  for (const key of RULES) if (global.rules?.[key] === 'deny') rules[key] = 'deny';
  return { mode, rules };
}

const denied = (policy, key) => policy.rules?.[key] === 'deny';
const shellDenied = (policy) => ['shell', 'workspaceRead', 'workspaceWrite'].some((key) => denied(policy, key));

function policyMayTighten(before, after) {
  // The two modes have different tradeoffs (e.g. file prompts vs. writable shell).
  if (before.mode !== after.mode) return true;
  return RULES.some((key) => (denied(after, key) && !denied(before, key)) ||
    ((after.mode === 'ask' || key === 'taskAssignment') && before.rules?.[key] === 'allow' && after.rules?.[key] === 'ask'));
}

function botToolDenied(policy, name, scope) {
  if (name === 'cobot_status') return false;
  if (scope === 'management') return denied(policy, 'botRead') || denied(policy, 'botState');
  return denied(policy, scope || 'botRead');
}

function toolPermissions(policy, { draft = false, privateReply = false, omitExternal = false, allowNetwork = true } = {}) {
  if (privateReply) return { '*': 'deny' };
  const ask = (name, auto) => denied(policy, name) ? 'deny' : policy.mode === 'review' ? auto : (policy.rules?.[name] === 'allow' ? 'allow' : 'ask');
  const read = ask('workspaceRead', 'allow');
  return {
    '*': 'deny', read: { '*': read, '.env*': 'deny', '*/.env*': 'deny', '*.pem': 'deny', '*.key': 'deny' },
    glob: read, grep: read, list: read, todowrite: ask('botState', 'allow'),
    edit: draft || read === 'deny' ? 'deny' : ask('workspaceWrite', 'allow'),
    bash: draft || shellDenied(policy) ? 'deny' : {
      // Arbitrary shell programs can read or change files as well as run commands.
      // Never silently substitute a shell grant for a missing file/directory grant.
      '*': policy.mode === 'review' || ['workspaceRead', 'workspaceWrite', 'shell'].every((rule) => ask(rule, 'ask') === 'allow') ? 'allow' : 'ask',
      // These synthetic commands are issued only by the native plugin after
      // parsing a literal ls/git-status invocation. No user shell is evaluated.
      'cobot-inspect-local *': ['shell', 'workspaceRead'].every((s) => ask(s, 'allow') === 'allow') ? 'allow' : 'ask',
      'cobot-inspect-external *': denied(policy, 'externalDirectory') ? 'deny' :
        ['shell', 'workspaceRead', 'externalDirectory'].every((s) => ask(s, 'allow') === 'allow') ? 'allow' : 'ask',
      ...(policy.mode === 'review' || ask('shell', 'deny') === 'allow' ? { pwd: 'allow', date: 'allow', whoami: 'allow' } : {}),
      'rm *': 'deny', 'sudo *': 'deny', 'git push *': 'deny', 'git reset --hard *': 'deny',
      'git clean *': 'deny', 'Remove-Item *': 'deny', 'diskutil *': 'deny'
    },
    webfetch: draft || !allowNetwork ? 'deny' : ask('network', 'allow'),
    websearch: draft || !allowNetwork ? 'deny' : ask('network', 'allow'),
    external_directory: draft || omitExternal ? 'deny' : ask('externalDirectory', 'allow'),
    question: 'deny'
  };
}

module.exports = { globalPolicy, updateRules, botOverrides, effectivePolicy, denied, shellDenied, policyMayTighten, botToolDenied, toolPermissions };

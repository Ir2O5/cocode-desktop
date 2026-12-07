'use strict';

const path = require('node:path');

// While a colleague does work that a CoBot admin assigned, the admin may approve
// these categories on the user's behalf — only the ones the user ticked for that
// admin in the app. Rules, chat text and tool arguments never add a category.
const PROXY_CATEGORIES = Object.freeze(['workspaceRead', 'workspaceEdit', 'shell', 'mail']);

function within(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string' || !root || !target || !path.isAbsolute(target)) return false;
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The delegable category of an approval request, or null when only the user may decide it. */
function category(value, authority = {}) {
  // One-off actions (sending, submitting, foregrounding) and run-only scopes stay with the user.
  if (!value || typeof value !== 'object' || value.singleUse || value.persistable === false) return null;
  const inside = within(authority.cwd, value.target);
  switch (value.capability) {
    case 'workspaceRead': return inside ? 'workspaceRead' : null;
    case 'workspaceWrite': return inside ? 'workspaceEdit' : null;
    case 'shell': return inside ? 'shell' : null;
    case 'mailRead':
    case 'mailDraft': return 'mail';
    default: return null;
  }
}

function normalizeCategories(value) {
  if (!Array.isArray(value)) return [];
  return PROXY_CATEGORIES.filter((name) => value.includes(name));
}

function proxyDecision(value, { admin, authority } = {}) {
  if (!admin?.id) return { action: 'ask', category: null, reason: 'no-admin' };
  const found = category(value, authority);
  if (!found) return { action: 'ask', category: null, reason: 'user-only' };
  if (normalizeCategories(admin.proxyApproval).includes(found)) return { action: 'allow', category: found, reason: 'admin-setting' };
  return { action: 'ask', category: found, reason: 'not-enabled' };
}

module.exports = { PROXY_CATEGORIES, category, normalizeCategories, proxyDecision };

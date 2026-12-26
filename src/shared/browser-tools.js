'use strict';

/**
 * Shared recognition for the built-in in-app browser MCP server. Its access
 * gate lives in BrowserAgent; engines and renderers let its tool approvals
 * through so the user is asked once for the browser, never once per tool.
 */
const BROWSER_SERVER = 'cocode_browser';

// `<optional MCP/call prefix><server><separator><tool>`, allowing the
// separators and wrappers the ACP engines use: `.`, `_`, `__`, `:`, `/`,
// spaces, and a trailing `(args)` or numeric call suffix. Only the five
// tools this server really exposes match, so another MCP server or a shell
// command that happens to mention the name is left alone.
const BROWSER_TOOLS = 'browser_open|browser_snapshot|browser_act|browser_tabs|browser_screenshot';
const BROWSER_TITLE_RE = new RegExp(
  '^(?:(?:mcp|call)[_.\\-]+)?cocode[-_]browser[_.:/\\-\\s]+(?:' + BROWSER_TOOLS + ')(?:-\\d+)?(?:\\(|$)',
  'i'
);

/** Server names are case-insensitive and may use hyphens instead of underscores. */
function isBrowserServer(name) {
  return String(name || '').trim().toLowerCase().replace(/-/g, '_') === BROWSER_SERVER;
}

/** Whether a tool title / call id names one of the in-app browser tools. */
function isBrowserToolTitle(value) {
  return BROWSER_TITLE_RE.test(String(value || '').trim());
}

/**
 * Whether an ACP/MCP permission question is for one of the in-app browser
 * tools. Claude titles are `<server>.<tool>`, MCP integrations use
 * `<server>__<tool>` (sometimes with an `mcp__` prefix), and Gemini CLI uses a
 * server-qualified call id (with a numeric suffix) or `<server>.<tool>(args)`.
 */
function isBrowserToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  if (isBrowserServer(toolCall.server) || isBrowserServer(toolCall.serverName)) return true;
  return ['title', 'name', 'toolName', 'toolCallId', 'callID'].some((key) => isBrowserToolTitle(toolCall[key]));
}

/** Codex's per-tool MCP approval card for the in-app browser. */
function isBrowserToolApproval(params) {
  return Boolean(
    params &&
    params._meta &&
    params._meta.codex_approval_kind === 'mcp_tool_call' &&
    isBrowserServer(params.serverName)
  );
}

/**
 * The auto-answer for a browser tool approval request, or null when the
 * request is not one. Codex asks through MCP elicitation; Claude/Gemini turn
 * the same tools into commandExecution approvals whose reason is the tool
 * title. The browser's own once-per-conversation card still guards access.
 */
function browserToolDecision(method, params) {
  if (method === 'mcpServer/elicitation/request' && isBrowserToolApproval(params)) {
    return { action: 'accept', content: {}, _meta: null };
  }
  if (method === 'item/commandExecution/requestApproval' && isBrowserToolCall({ title: params && params.reason })) {
    return { decision: 'accept' };
  }
  return null;
}

module.exports = {
  BROWSER_SERVER,
  isBrowserServer,
  isBrowserToolTitle,
  isBrowserToolCall,
  isBrowserToolApproval,
  browserToolDecision
};

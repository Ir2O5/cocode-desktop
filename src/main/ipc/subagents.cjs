'use strict';

const custom = require('../custom-agents.cjs');
const { ensureDir } = require('../paths.cjs');

/*
 * IPC for Settings › Models › Custom sub-agents (custom-agents.cjs).
 *
 * Validation problems are thrown as AgentError: `handle` turns them into a
 * rejected call whose message is already written for the user.
 *
 * Every change that touches the stored definitions ends in `onChange`, which the
 * app wires to "rewrite config.toml, restart Codex when idle, and drop the
 * Claude / Gemini connections": new conversations then see the new roster.
 */

/**
 * @param {{ handle: Function, shell: object, onChange: Function }} deps
 */
function registerSubagentIpc({ handle, shell, onChange }) {
  const changed = () => {
    try { onChange(); } catch (err) { console.error('[subagents] apply failed:', err.message); }
  };
  const text = (value) => String(value ?? '');

  handle('subagents:list', () => custom.listAgents());
  handle('subagents:save', (input, original) => {
    const agent = custom.saveAgent(input || {}, { original: text(original) });
    changed();
    return agent;
  });
  handle('subagents:remove', (name) => {
    const removed = custom.removeAgent(text(name));
    if (removed) changed();
    return removed;
  });
  handle('subagents:set-enabled', (name, enabled) => {
    const agent = custom.setEnabled(text(name), enabled === true);
    changed();
    return agent;
  });
  handle('subagents:scan', () => custom.scanImportable());
  handle('subagents:import', (ids) => {
    const result = custom.importAgents(Array.isArray(ids) ? ids.map(text) : []);
    if (result.imported.length) changed();
    return result;
  });
  handle('subagents:open-folder', async () => {
    ensureDir(custom.agentsDir());
    const failure = await shell.openPath(custom.agentsDir());
    if (failure) throw new Error(failure);
    return true;
  });
}

module.exports = { registerSubagentIpc };

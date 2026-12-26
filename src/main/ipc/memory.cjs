'use strict';

const path = require('path');
const {
  appendMemory, hasMemory, createMemoryLookup, suggestionStatuses, markSuggestion, libraryFile, listNotes, changeNote,
} = require('../memory.cjs');

function registerMemoryIpc({ handle, projects, home }) {
  function memoryScope(scope) {
    if (scope === 'global' || scope === 'global-local' || projects.getProject(scope)) return scope;
    throw new Error('Unknown memory scope');
  }

  const cardHome = (projectId) => !projectId ? home : path.dirname(libraryFile(home, memoryScope(projectId)));

  handle('memory:add', (text, projectId, threadId, replaces) => {
    const target = cardHome(projectId);
    const note = String(text || '');
    if (!note.trim()) return 'empty';
    const written = appendMemory(target, note, { threadId, replaces: typeof replaces === 'string' ? replaces : '' });
    if (!written && !hasMemory(target, note)) return 'failed';
    markSuggestion(target, note, 'accepted');
    return written ? 'written' : 'present';
  });

  // Card decisions can outlive the corresponding note, so check active text separately.
  handle('memory:check', (list) => (Array.isArray(list) ? list : [list])
    .filter((text) => typeof text === 'string' && text.trim())
    .map(createMemoryLookup(home)));

  handle('memory:status', (list, projectId) => {
    const target = cardHome(projectId);
    const all = suggestionStatuses(home, list);
    if (target === home) return all;
    return suggestionStatuses(target, list).map((local, i) => local === 'new' ? all[i] : local);
  });
  handle('memory:dismiss', (text) => markSuggestion(home, String(text || ''), 'dismissed'));
  handle('memory:list', (scope) => listNotes(home, memoryScope(scope)));
  handle('memory:change', (scope, edit) => changeNote(home, memoryScope(scope), edit));
}

module.exports = { registerMemoryIpc };

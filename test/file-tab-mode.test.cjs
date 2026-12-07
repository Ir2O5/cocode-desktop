'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const tmp = fs.mkdtempSync(path.join(__dirname, '..', '.tmp', 'file-tab-mode-'));
process.env.CODEX_AGENT_HOME = tmp;
const settings = require('../src/main/settings.cjs');
try {
  assert.strictEqual(settings.updateSettings({ fileOpenMode: 'preview', fileOpenModePanelDefault: true }).fileOpenMode, 'panel');
  assert.strictEqual(settings.updateSettings({ fileOpenMode: 'system', fileOpenModePanelDefault: true }).fileOpenMode, 'system');
  assert.strictEqual(settings.updateSettings({ fileOpenMode: 'ask', fileOpenModePanelDefault: true }).fileOpenMode, 'ask');

  const actions = [];
  const window = { Features: {}, Panel: { openOutputs: (_view, file) => actions.push(['panel', file]) } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/features/open-targets.js'), 'utf8'), { window });
  const S = { settings: { fileOpenMode: 'preview' }, views: new Map(), activeThreadId: 't' };
  const api = { openPath: async (file) => { actions.push(['system', file]); } };
  const controls = window.Features.openTargets({ S, api, contextMenu() {}, toast() {}, tr: (s) => s });
  controls.openFile('/tmp/note.md');
  assert.deepStrictEqual(actions, [['panel', '/tmp/note.md']]);
  S.settings.fileOpenMode = 'system';
  controls.openFile('/tmp/note.md');
  assert.deepStrictEqual(actions[1], ['system', '/tmp/note.md']);
  console.log('ok: legacy preview mode migrates to tabs without changing system or ask choices');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

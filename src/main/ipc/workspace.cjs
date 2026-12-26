'use strict';

const { CODEX_HOME } = require('../paths.cjs');
const projects = require('../projects.cjs');
const outputs = require('../outputs.cjs');
const { loadSettings, updateSettings } = require('../settings.cjs');
const { registerAttachmentIpc } = require('./attachments.cjs');
const { registerFileIpc } = require('./files.cjs');
const { registerMemoryIpc } = require('./memory.cjs');
const { registerOutputIpc } = require('./outputs.cjs');
const { registerProjectIpc } = require('./projects.cjs');

// These modules only receive a main-frame registrar. Detached previews reuse the
// services below, never the unrestricted set of operations exposed by preload.cjs.
function registerWorkspaceIpc({ handle, getMainWindow, app, dialog, shell, clipboard, windowDialogs, localPreviewServer, writeConfig }) {
  const mainOnly = (channel, fn) => handle(channel, fn, { mainFrameOnly: true, senderError: 'Invalid workspace sender' });
  const previewOnly = (channel, fn) => handle(channel, fn, { mainFrameOnly: true, senderError: 'Invalid preview sender' });

  registerProjectIpc({ handle: mainOnly, app, projects, loadSettings, updateSettings, windowDialogs, writeConfig });
  registerMemoryIpc({ handle: mainOnly, home: CODEX_HOME, projects });
  registerAttachmentIpc({ handle: mainOnly, app, clipboard, windowDialogs });
  registerOutputIpc({ handle: previewOnly, projectRoots: projects.projectRoots, outputs });
  const preview = registerFileIpc({ handle: previewOnly, app, dialog, shell, getMainWindow, projects, outputs, localPreviewServer });
  return { outputs, ...preview };
}

module.exports = { registerWorkspaceIpc };

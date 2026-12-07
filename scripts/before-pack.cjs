'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { auditSource, enforce } = require('./release/privacy.cjs');
const { screenBundle } = require('./release/screen-bundle.cjs');
const { claudeBundle } = require('./release/claude-bundle.cjs');
const { prepareVoice: prepareVoiceAssets } = require('./release/prepare-voice.cjs');
const { prepareEditor } = require('./release/prepare-editor.cjs');

exports.default = async function beforePack(context, { prepareVoice = prepareVoiceAssets, claudeBundleCheck = claudeBundle } = {}) {
  const os = { darwin: 'mac', win32: 'win', linux: 'linux' }[context.electronPlatformName];
  const arch = typeof context.arch === 'string' ? context.arch : ['ia32', 'x64', 'armv7l', 'arm64', 'universal'][context.arch];
  if (!os || !arch) throw new Error('Unknown release target');
  screenBundle(context);
  claudeBundleCheck(context);
  await prepareVoice(context.packager.projectDir);
  if (fs.existsSync(path.join(context.packager.projectDir, 'scripts/release/text-editor-entry.mjs'))) {
    await prepareEditor(context.packager.projectDir);
  }
  enforce(auditSource(context.packager.projectDir, { os, arch }));
};

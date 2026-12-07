'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

function screenBundle(context) {
  const { electronPlatformName: platform, arch, packager } = context;
  const target = `${platform}-${typeof arch === 'string' ? arch : ['ia32', 'x64', 'armv7l', 'arm64', 'universal'][arch]}`;
  const out = path.join(packager.projectDir, 'native-tools', 'out');
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(out, '..', 'tools.json'), 'utf8'));
  const tool = manifest.tools.find((entry) => entry.id === 'cua-driver');
  const expected = config.tools.find((entry) => entry.id === 'cua-driver');
  const file = tool?.files[target] || (target === 'darwin-universal' && tool?.files['darwin-arm64']);
  const expectedName = expected?.assets?.[target] || (target === 'darwin-universal' && expected?.assets?.['darwin-arm64']);
  const relative = expectedName && `cua-driver/${expected.version}/${expectedName}`;
  if (!file || tool.version !== expected.version || file.url !== relative || !fs.existsSync(path.join(out, relative))) {
    throw new Error(`Missing Cua Driver bundle for ${target}; run node native-tools/build.cjs --only cua-driver`);
  }
  return { archive: path.join(out, relative), relative, file };
}

async function copyScreenBundle(context, resources) {
  const { archive, relative, file } = screenBundle(context);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== file.sha256) throw new Error('Cua Driver bundle checksum mismatch');
  const dest = path.join(resources, 'engines', relative);
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.copyFile(archive, dest);
}

module.exports = { screenBundle, copyScreenBundle };

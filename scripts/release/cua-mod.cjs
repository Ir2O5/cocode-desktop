'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Keep the historical macOS arm64 path. Other targets must never pick up
// the packaging host's executable, including when cross-packaging on a Mac.
function cuaModRelative(platform, arch) {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) return null;
  const bin = platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const dir = platform === 'darwin' && arch === 'arm64' ? '' : `${platform}-${arch}/`;
  return `native-tools/cua-mod/dist/${dir}${bin}`;
}

const modInputs = ['darwin', 'linux', 'win32'].flatMap(platform =>
  ['arm64', 'x64'].map(arch => cuaModRelative(platform, arch)));

function cuaModBundle(context) {
  const arch = typeof context.arch === 'string' ? context.arch : ['ia32', 'x64', 'armv7l', 'arm64', 'universal'][context.arch];
  const relative = cuaModRelative(context.electronPlatformName, arch);
  if (!relative) return null;
  const source = path.join(context.packager.projectDir, relative);
  return fs.statSync(source, { throwIfNoEntry: false })?.isFile() ? source : null;
}

async function copyCuaMod(context, resources) {
  const source = cuaModBundle(context);
  if (!source) {
    console.warn(`[cua-mod] no enhanced driver for ${context.electronPlatformName}/${context.arch}, using stock bundle`);
    return;
  }
  const dest = path.join(resources, 'engines', 'cua-mod', path.basename(source));
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.copyFile(source, dest);
  await fs.promises.chmod(dest, 0o755);
}

module.exports = { cuaModBundle, copyCuaMod, modInputs };

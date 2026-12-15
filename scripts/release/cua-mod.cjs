'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * CoCode's patched cua-driver (macOS arm64) lets the embedded direct MCP runtime
 * host the AppKit agent-cursor overlay. It is built from the MIT upstream tag
 * cua-driver-rs-v0.73.7 with native-tools/cua-mod/build.sh.
 */
function cuaModBundle(context) {
  const arch = typeof context.arch === 'string' ? context.arch : ['ia32', 'x64', 'armv7l', 'arm64', 'universal'][context.arch];
  if (context.electronPlatformName !== 'darwin' || arch !== 'arm64') return null;
  const source = path.join(context.packager.projectDir, 'native-tools', 'cua-mod', 'dist', 'cua-driver');
  return fs.existsSync(source) ? source : null;
}

async function copyCuaMod(context, resources) {
  const source = cuaModBundle(context);
  if (!source) {
    if (context.electronPlatformName === 'darwin') {
      console.warn('[cua-mod] native-tools/cua-mod/dist/cua-driver not found; packaging without the cursor-overlay patch');
    }
    return;
  }
  const dest = path.join(resources, 'engines', 'cua-mod', 'cua-driver');
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.copyFile(source, dest);
  await fs.promises.chmod(dest, 0o755);
}

module.exports = { cuaModBundle, copyCuaMod };

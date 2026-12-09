'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** Merge into the live manifest; never manufacture a link to an absent build. */
function buildManifest(previous, version, files) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version');
  const fastBase = new URL('.', previous.url);
  if (fastBase.protocol !== 'https:') throw new Error('HTTPS download base required');
  if (/\/releases\/\d+\.\d+\.\d+\/$/.test(fastBase.pathname)) {
    fastBase.pathname = fastBase.pathname.replace(/[^/]+\/$/, `${version}/`);
  }
  const platforms = {}, updaters = {}, background = {}, sha256 = {};
  for (const platform of ['mac', 'win', 'linux']) {
    for (const arch of ['arm64', 'x64']) {
      const key = `${platform}-${arch}`;
      const name = platform === 'mac' ? `CoCode-${version}-mac-${arch}.dmg`
        : platform === 'win' ? `CoCode-${version}-win-${arch}.zip`
          : `CoCode-${version}-linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`;
      const installer = platform === 'win' ? `CoCode-Setup-${version}-win-${arch}.exe` : name;
      for (const file of [name, installer]) {
        if (!/^[a-f0-9]{64}$/.test(files[file] || '')) throw new Error(`Missing artifact or checksum: ${file}`);
      }
      platforms[key] = new URL(name, fastBase).toString();
      updaters[key] = new URL(installer, fastBase).toString();
      background[key] = `/downloads/${installer}`;
      sha256[key] = files[installer];
    }
  }
  return { ...previous, version, url: platforms['mac-arm64'], platforms, updaters, background, sha256 };
}

async function main() {
  const [liveFile, dir, version, output] = process.argv.slice(2);
  if (!output) throw new Error('Usage: node update-manifest.cjs <live-latest.json> <release-dir> <version> <new-output.json>');
  const previous = JSON.parse(fs.readFileSync(liveFile, 'utf8'));
  const files = {};
  for (const name of fs.readdirSync(dir).filter((f) => f.startsWith('CoCode-') && f.includes(`-${version}-`))) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(path.join(dir, name))) hash.update(chunk);
    files[name] = hash.digest('hex');
  }
  fs.writeFileSync(output, `${JSON.stringify(buildManifest(previous, version, files), null, 2)}\n`, { flag: 'wx' });
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exitCode = 1; });
module.exports = { buildManifest };

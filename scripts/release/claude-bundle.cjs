'use strict';

/*
 * The Claude channel runs a patched opencode: tools.patch + claude-compat.ts
 * expose Claude Code's snake_case tool arguments. The upstream release does not
 * contain that patch, so the installer must carry the patched binary itself;
 * the server copy is only a fallback for a damaged or missing bundle.
 *
 * beforePack refuses a build whose target archive is missing, has the wrong
 * hash, or is the upstream build. afterPack copies the verified archive into
 * resources/engines/opencode/, where NativeTools.bundled('opencode') finds it.
 */

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');

const PATCH_MARKER = 'COCODE_CLAUDE_COMPAT';

function targetOf(context) {
  const { electronPlatformName: platform, arch, packager } = context;
  const archName = typeof arch === 'string' ? arch : ['ia32', 'x64', 'armv7l', 'arm64', 'universal'][arch];
  return {
    target: `${platform}-${archName}`,
    out: path.join(packager.projectDir, 'native-tools', 'out')
  };
}

function claudeBundle(context) {
  const { target, out } = targetOf(context);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(out, '..', 'tools.json'), 'utf8'));
  const tool = manifest.tools.find((entry) => entry.id === 'opencode');
  const expected = config.tools.find((entry) => entry.id === 'opencode');
  const file = tool && tool.files && tool.files[target];
  const asset = (expected && (expected.assets || {})[target]) || '';
  const revision = (expected && expected.revision) ? `-${expected.revision}` : '';
  const patched = asset.replace(/(\.zip|\.tar\.gz)$/, `${revision}$1`);
  const expectedUrl = expected && `opencode/${expected.version}/${patched}`;
  if (!file) {
    throw new Error(`Missing Claude engine bundle for ${target}; build the patched opencode and put it in native-tools/out/opencode/`);
  }
  if (!expected || tool.version !== expected.version || file.url !== expectedUrl) {
    throw new Error(`Claude engine manifest for ${target} does not match tools.json (${expectedUrl})`);
  }
  const archive = path.join(out, ...String(file.url).split('/'));
  if (!fs.existsSync(archive)) {
    throw new Error(`Claude engine archive is missing: ${file.url}; build the patched opencode first`);
  }
  const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  if (digest !== file.sha256) {
    throw new Error(`Claude engine archive checksum mismatch for ${target}; update out/manifest.json after rebuilding`);
  }
  const args = file.format === 'zip' ? ['-p', archive, file.entry] : ['-xzOf', archive, file.entry];
  const binary = execFileSync(file.format === 'zip' ? 'unzip' : 'tar', args, { maxBuffer: 256 * 1024 * 1024 });
  if (!binary.includes(Buffer.from(PATCH_MARKER))) {
    throw new Error(`Claude engine ${target} is the upstream build (no ${PATCH_MARKER}); rebuild the patched opencode from src/main/claude-engine/opencode/README.md`);
  }
  return { archive, relative: file.url, file };
}

async function copyClaudeBundle(context, resources) {
  const { archive, relative, file } = claudeBundle(context);
  const dest = path.join(resources, 'engines', ...String(relative).split('/'));
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.copyFile(archive, dest);
  const digest = createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
  if (digest !== file.sha256) throw new Error('Claude engine bundle checksum mismatch after copy');
}

module.exports = { claudeBundle, copyClaudeBundle };

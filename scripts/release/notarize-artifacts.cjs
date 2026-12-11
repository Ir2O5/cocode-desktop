'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

/*
 * Submit the built disk images to Apple's notary service and staple the ticket.
 *
 * electron-builder calls this after every artifact is written. Notarization is
 * optional for local builds: without a stored notary profile the step is a
 * no-op, so `npm run dist:mac-arm64` still works offline. Release builds set
 * COCODE_NOTARY_PROFILE (created with `xcrun notarytool store-credentials`)
 * and COCODE_NOTARY_REQUIRED=1 so a missing profile fails instead of silently
 * shipping an un-notarized build.
 */

/**
 * Refuse to ship an ad-hoc macOS build from a release pipeline. ad-hoc bundles
 * have no TeamIdentifier, so macOS treats every update as a different app and
 * silently drops Screen Recording / Accessibility grants. Local builds may set
 * COCODE_ALLOW_ADHOC=1 to opt out; a release must set COCODE_REQUIRE_DEVELOPER_ID=1.
 */
function checkMacSigning(outDir) {
  if (!outDir || !fs.existsSync(outDir)) return;
  const apps = [];
  for (const dir of fs.readdirSync(outDir)) {
    if (!dir.startsWith('mac')) continue;
    const full = path.join(outDir, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const name of fs.readdirSync(full)) {
      if (name.endsWith('.app')) apps.push(path.join(full, name));
    }
  }
  const required = process.env.COCODE_REQUIRE_DEVELOPER_ID === '1';
  const allowed = process.env.COCODE_ALLOW_ADHOC === '1';
  for (const app of apps) {
    const run = spawnSync('codesign', ['-dv', '--verbose=4', app], { encoding: 'utf8' });
    const text = `${run.stdout || ''}\n${run.stderr || ''}`;
    const adhoc = /Signature=adhoc/.test(text) || /flags=0x[0-9a-f]*\(adhoc\)/i.test(text);
    const team = (/TeamIdentifier=(\S+)/.exec(text) || [])[1];
    const signed = !adhoc && team && team !== 'not' && team !== 'set';
    if (signed) {
      console.log(`[signing] ${path.basename(app)} signed by team ${team}`);
      continue;
    }
    if (required && !allowed) {
      throw new Error(`[signing] refusing to ship an ad-hoc build: ${app}\nInstall a Developer ID Application certificate, or set COCODE_ALLOW_ADHOC=1 to override.`);
    }
    console.warn(`[signing] ad-hoc build: ${app}\nmacOS will drop Screen Recording / Accessibility after each update.`);
  }
}

exports.default = async function notarizeArtifacts(buildResult) {
  if (process.platform !== 'darwin') return [];

  checkMacSigning(buildResult && buildResult.outDir);

  const artifacts = (buildResult.artifactPaths || [])
    .filter((file) => /\.(dmg|pkg)$/i.test(file));
  if (!artifacts.length) return [];

  const profile = (process.env.COCODE_NOTARY_PROFILE || '').trim();
  if (!profile) {
    if (process.env.COCODE_NOTARY_REQUIRED === '1') {
      throw new Error('COCODE_NOTARY_PROFILE is required for this release build');
    }
    console.log('[notarize] COCODE_NOTARY_PROFILE not set — skipping notarization');
    return [];
  }

  for (const artifact of artifacts) {
    console.log(`[notarize] submitting ${path.basename(artifact)}`);
    execFileSync('xcrun', ['notarytool', 'submit', artifact, '--keychain-profile', profile, '--wait'], { stdio: 'inherit' });
    console.log(`[notarize] stapling ${path.basename(artifact)}`);
    execFileSync('xcrun', ['stapler', 'staple', artifact], { stdio: 'inherit' });
    execFileSync('xcrun', ['stapler', 'validate', artifact], { stdio: 'inherit' });
  }
  return [];
};

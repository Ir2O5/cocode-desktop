'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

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
exports.default = async function notarizeArtifacts(buildResult) {
  if (process.platform !== 'darwin') return [];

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

'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const { auditResources, enforce } = require('./release/privacy.cjs');
const { enforceCacheIntegrity } = require('./release/cache-integrity.cjs');
const { copyScreenBundle } = require('./release/screen-bundle.cjs');
const { copyClaudeBundle } = require('./release/claude-bundle.cjs');
const { copyCuaMod } = require('./release/cua-mod.cjs');

/**
 * electron-builder skips signing when no Developer ID is available, and macOS
 * ties notification permission to the code signature: an unsigned bundle never
 * appears in System Settings › Notifications. An ad-hoc signature is enough for
 * local builds — it binds the bundle id so the app registers correctly.
 *
 * The Info.plist edit must happen before signing, hence both live here.
 */
exports.default = async function afterPack(context, { copyClaude = copyClaudeBundle } = {}) {
  const resources = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  enforce(auditResources(context.packager.projectDir, resources));
  enforceCacheIntegrity(context.packager.projectDir, resources);
  await copyScreenBundle(context, resources);
  await copyCuaMod(context, resources);
  await copyClaude(context, resources);
  // Plist edits and codesign only make sense for a macOS bundle built on a Mac.
  // Windows and Linux targets built from this Mac must be left alone: there is
  // no .app to edit, and the old host-only check ran codesign on a missing path.
  if (process.platform !== 'darwin' || context.electronPlatformName !== 'darwin') return;
  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  const infoPlist = path.join(appPath, 'Contents', 'Info.plist');
  const id = context.packager.appInfo.id || 'com.cocode.desktop';

  // A session-wide NODE_OPTIONS (some dev tools export one) makes Electron
  // preload a module into the app and crash before the first window. Pin it
  // empty for LaunchServices launches of this bundle only.
  try {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Delete :LSEnvironment', infoPlist], { stdio: 'ignore' });
  } catch (_) {}
  try {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Add :LSEnvironment dict', infoPlist], { stdio: 'ignore' });
    execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Add :LSEnvironment:NODE_OPTIONS string ""', infoPlist], { stdio: 'ignore' });
  } catch (err) {
    console.error('[after-pack] could not pin NODE_OPTIONS:', err.message);
  }

  /*
   * Sign with a real certificate when one is available, ad-hoc only as a last
   * resort.
   *
   * An ad-hoc signature has no certificate, so its designated requirement is
   * `cdhash H"…"` — a hash of this exact build. macOS matches keychain ACLs
   * against that requirement, so every rebuild looks like a brand-new app and
   * the "CoCode Safe Storage" password prompt comes back even after the user
   * picked 始终允许. Signing with a certificate makes the requirement
   *   identifier "com.cocode.desktop" and certificate leaf[subject.CN] = "…"
   * which is identical for every build: one approval sticks.
   *
   * COCODE_SIGN_IDENTITY overrides the lookup; otherwise the first valid
   * code-signing identity in the login keychain is used.
   */
  const identity = pickIdentity();
  if (identity) {
    try {
      // Hardened Runtime needs the JIT/audio/Apple-Events entitlements, or the
      // app crashes on launch after notarization.
      const entitlements = path.join(__dirname, '..', 'build', 'entitlements.mac.plist');
      execFileSync('codesign', ['--force', '--deep', '--sign', identity, '--identifier', id, '--options', 'runtime', '--timestamp', '--entitlements', entitlements, appPath], { stdio: 'inherit' });
      execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
      console.log(`[after-pack] signed ${appName} with "${identity}" — keychain approvals will survive rebuilds`);
      return;
    } catch (err) {
      console.error(`[after-pack] signing with "${identity}" failed, falling back to ad-hoc:`, err.message);
    }
  }
  if (process.env.COCODE_NOTARY_REQUIRED === '1') {
    throw new Error('[after-pack] no Developer ID Application certificate; refusing to build an un-notarizable release');
  }
  try {
    // Ad-hoc builds carry the same entitlements as a signed one: JIT, unsigned
    // executable memory, library validation off (native modules are not signed
    // by us), audio input and Apple Events. Without them a hardened or future
    // signed build would crash or lose microphone access.
    const entitlements = path.join(__dirname, '..', 'build', 'entitlements.mac.plist');
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--identifier', id, '--entitlements', entitlements, appPath], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
    console.warn(`[after-pack] ad-hoc signed ${appName} (${id}) — no certificate found, so the keychain will ask again after every rebuild`);
  } catch (err) {
    console.error('[after-pack] ad-hoc signing failed:', err.message);
  }
};

/** The certificate to sign with: explicit override, else the first valid one. */
function pickIdentity() {
  const explicit = (process.env.COCODE_SIGN_IDENTITY || '').trim();
  if (explicit) return explicit;
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf-8' });
    // Lines look like:  1) HASH "iPhone Distribution: Name (TEAM)"
    const names = [...out.matchAll(/\d+\)\s+[0-9A-F]{40}\s+"([^"]+)"/g)].map((m) => m[1]);
    // A Mac app can only be notarized with a Developer ID Application
    // certificate. Prefer it whenever it exists.
    const developerId = names.find((name) => name.startsWith('Developer ID Application:'));
    if (developerId) return developerId;
    // Without one, a local distribution certificate still beats ad-hoc signing:
    // an ad-hoc designated requirement is a hash of this exact build, so every
    // update looks like a new app and macOS drops Screen Recording and
    // Accessibility. A certificate keeps the requirement stable and the user
    // grants those once. It cannot notarize, so a release build still refuses
    // without a Developer ID (COCODE_NOTARY_REQUIRED).
    return names.find((name) => name.startsWith('iPhone Distribution:')) || '';
  } catch (_) {
    return '';
  }
}

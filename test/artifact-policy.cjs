'use strict';

/*
 * Public source snapshots do not ship binaries or private deployment configs;
 * the release checkout does. Tests use this switch so public CI still verifies
 * the client-side contracts while a release checkout fails when an artifact
 * it must ship is missing.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
let cached;

function isReleaseCheckout() {
  if (cached !== undefined) return cached;
  const channel = process.env.COCODE_TEST_CHANNEL;
  if (channel === 'release') return (cached = true);
  if (channel === 'public') return (cached = false);
  try {
    const tracked = execFileSync('git', ['ls-files', '--', 'scripts/release/verify-build.py'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    });
    cached = tracked.split(/\r?\n/).includes('scripts/release/verify-build.py');
  } catch (_) {
    cached = fs.existsSync(path.join(ROOT, 'scripts/release/verify-build.py'));
  }
  return cached;
}

module.exports = { isReleaseCheckout };

'use strict';

const vault = require('./local-vault.cjs');

/*
 * Where secrets (the account session, an API key) are encrypted.
 *
 * These used to go through Electron's `safeStorage`, i.e. the macOS Keychain.
 * That was the source of a prompt the user saw after every single rebuild: the
 * Keychain protects the master key with an ACL listing allowed applications,
 * and it matches each one by its code-signing designated requirement. An ad-hoc
 * signature's requirement is `cdhash H"…"`, a hash of one exact build, so every
 * rebuild looked like a stranger and asked for the login password again. On this
 * machine the ACL had piled up nine dead entries.
 *
 * `local-vault.cjs` derives a key from the machine and user instead: no prompt,
 * ever, and the file is still useless on another machine or in a backup. See the
 * comment there for the trade-off.
 *
 * The old prefixes stay readable so an existing profile does not lose its
 * session: `enc:` values are decrypted through safeStorage when the Keychain
 * happens to allow it, and re-encrypted into the new format on the next write.
 */
const ENC_PREFIX = 'enc:';
const PLAIN_PREFIX = 'b64:';
const VAULT_PREFIX = 'v1:';

function encryptSecret(value) {
  if (!value) return '';
  return vault.encrypt(value);
}

function decryptSecret(stored) {
  if (!stored) return '';
  if (stored.startsWith(VAULT_PREFIX)) return vault.decrypt(stored);
  try {
    if (stored.startsWith(ENC_PREFIX)) {
      // Legacy keychain format. Loaded lazily and defensively: if the Keychain
      // refuses, the user simply signs in again instead of the app failing.
      const { safeStorage } = require('electron');
      if (!safeStorage.isEncryptionAvailable()) return '';
      return safeStorage.decryptString(Buffer.from(stored.slice(ENC_PREFIX.length), 'base64'));
    }
    if (stored.startsWith(PLAIN_PREFIX)) {
      return Buffer.from(stored.slice(PLAIN_PREFIX.length), 'base64').toString('utf-8');
    }
  } catch (err) {
    console.error('[secrets] failed to decrypt secret:', err.message);
  }
  return '';
}

/** True for a value written by the current scheme (no migration needed). */
function isCurrentFormat(stored) {
  return typeof stored === 'string' && stored.startsWith(VAULT_PREFIX);
}

module.exports = { encryptSecret, decryptSecret, isCurrentFormat };

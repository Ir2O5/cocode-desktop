'use strict';

const crypto = require('crypto');
const os = require('os');
const { execFileSync } = require('child_process');

/*
 * Encryption that never asks for permission.
 *
 * Secrets used to go through Electron's `safeStorage`, which stores the master
 * key as a Keychain item and protects it with an ACL listing the applications
 * allowed to read it. That ACL is matched against each app's *designated
 * requirement*, and an ad-hoc signature's requirement is `cdhash H"…"` — a hash
 * of one exact build. Every rebuild produced a new hash, macOS saw an unknown
 * application, and the "CoCode Safe Storage" password prompt appeared again.
 * Measured on this machine: the ACL had accumulated nine dead cdhash entries,
 * all `status -2147415734`.
 *
 * Signing with a certificate fixes the requirement but not the design: the ACL
 * entry is keyed to the bundle's *path* as well, so moving the app or building
 * to a new folder asks once more.
 *
 * So secrets are encrypted here instead, with a key derived from this machine
 * and this user. Nothing prompts, ever. The trade-off is deliberate and worth
 * stating: a key derived from machine identity is weaker than a Keychain-held
 * one — code running as this user on this machine could re-derive it. What it
 * still buys over plaintext is real: the file is useless when copied to another
 * machine, in a backup, or in a sync folder.
 *
 * Format: `v1:<iv-b64>:<tag-b64>:<ciphertext-b64>` — AES-256-GCM, so tampering
 * is detected rather than silently producing garbage.
 */

const VERSION = 'v1';
const SALT = 'cocode-local-vault-v1';
const ITERATIONS = 120000;

let cachedKey = null;

/** Stable per-machine identifier. Falls back to hostname if ioreg is missing. */
function machineId() {
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf-8',
        timeout: 4000
      });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (m) return m[1];
    } catch (_) {
      /* fall through */
    }
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf-8',
        timeout: 4000
      });
      const m = out.match(/MachineGuid\s+REG_SZ\s+(\S+)/);
      if (m) return m[1];
    } catch (_) {
      /* fall through */
    }
  }
  // Linux and any fallback: /etc/machine-id is the standard stable id.
  try {
    const id = require('fs').readFileSync('/etc/machine-id', 'utf-8').trim();
    if (id) return id;
  } catch (_) {
    /* fall through */
  }
  return os.hostname();
}

function key() {
  if (cachedKey) return cachedKey;
  let user = '';
  try {
    user = os.userInfo().username || '';
  } catch (_) {
    user = process.env.USER || process.env.USERNAME || '';
  }
  const material = `${SALT}|${machineId()}|${user}|${os.homedir()}`;
  cachedKey = crypto.pbkdf2Sync(material, SALT, ITERATIONS, 32, 'sha256');
  return cachedKey;
}

function encrypt(value) {
  if (!value) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(String(value), 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), body.toString('base64')].join(':');
}

function decrypt(stored) {
  if (!stored || typeof stored !== 'string') return '';
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) return '';
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const body = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf-8');
  } catch (err) {
    // Wrong machine, wrong user, or a tampered file. Callers treat this as
    // "no secret" and ask the user to sign in again.
    return '';
  }
}

module.exports = { encrypt, decrypt, machineId };

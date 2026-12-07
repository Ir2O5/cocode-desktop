'use strict';

/*
 * Secrets must never trigger a Keychain prompt.
 *
 * The regression this guards is the "password after every rebuild" loop: secrets
 * went through Electron's safeStorage, whose Keychain ACL is matched against the
 * app's designated requirement. An ad-hoc signature's requirement is a cdhash —
 * different for every build — so macOS asked for the login password each time,
 * and the ACL accumulated one dead entry per build (nine of them on this machine).
 *
 * The replacement derives a key from machine + user and encrypts with
 * AES-256-GCM. These tests pin the properties that matter: no electron
 * dependency, real encryption, tamper detection, and a legacy path that still
 * reads what older builds wrote.
 *
 * Run: node test/secrets.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-secrets-'));

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

const VAULT_SRC = fs.readFileSync(path.join(ROOT, 'src/main/local-vault.cjs'), 'utf-8');
const SECRETS_SRC = fs.readFileSync(path.join(ROOT, 'src/main/secrets.cjs'), 'utf-8');

console.log('\nsecrets: no keychain, still encrypted');

test('the vault does not depend on electron at all', () => {
  assert.ok(
    !/require\(['"]electron['"]\)/.test(VAULT_SRC),
    'requiring electron is what pulled the Keychain in'
  );
});

test('a secret round-trips', () => {
  const vault = require(path.join(ROOT, 'src/main/local-vault.cjs'));
  const plain = JSON.stringify({ accessToken: 'tok-abc', refreshToken: 'ref-xyz' });
  assert.strictEqual(vault.decrypt(vault.encrypt(plain)), plain);
});

test('the ciphertext carries no plaintext and uses the v1 tag', () => {
  const vault = require(path.join(ROOT, 'src/main/local-vault.cjs'));
  const enc = vault.encrypt('super-secret-value');
  assert.ok(enc.startsWith('v1:'), 'versioned format so a future scheme can migrate');
  assert.ok(!enc.includes('super-secret'), 'must not leak the value');
});

test('the same value encrypts differently every time', () => {
  const vault = require(path.join(ROOT, 'src/main/local-vault.cjs'));
  assert.notStrictEqual(vault.encrypt('same'), vault.encrypt('same'), 'a fresh IV each time');
});

test('tampering is detected instead of returning garbage', () => {
  const vault = require(path.join(ROOT, 'src/main/local-vault.cjs'));
  const enc = vault.encrypt('value');
  const broken = `${enc.slice(0, -4)}AAAA`;
  assert.strictEqual(vault.decrypt(broken), '', 'GCM auth tag must reject it');
});

test('a foreign string is treated as "no secret"', () => {
  const vault = require(path.join(ROOT, 'src/main/local-vault.cjs'));
  assert.strictEqual(vault.decrypt('not-a-vault-value'), '');
  assert.strictEqual(vault.decrypt(''), '');
  assert.strictEqual(vault.decrypt(null), '');
});

test('the machine id is stable across calls', () => {
  const vault = require(path.join(ROOT, 'src/main/local-vault.cjs'));
  assert.strictEqual(vault.machineId(), vault.machineId());
  assert.ok(vault.machineId().length > 0);
});

test('secrets.cjs writes the new format by default', () => {
  const { encryptSecret } = require(path.join(ROOT, 'src/main/secrets.cjs'));
  assert.ok(encryptSecret('abc').startsWith('v1:'), 'new writes must not use the Keychain');
});

test('legacy base64 values still decrypt', () => {
  const { decryptSecret } = require(path.join(ROOT, 'src/main/secrets.cjs'));
  const legacy = `b64:${Buffer.from('old-key', 'utf-8').toString('base64')}`;
  assert.strictEqual(decryptSecret(legacy), 'old-key');
});

test('legacy keychain values are recognised but not rewritten in place', () => {
  // The `enc:` branch must exist (so an old profile can still log in) but must
  // not be the write path any more.
  assert.ok(/ENC_PREFIX\)/.test(SECRETS_SRC), 'legacy read path stays');
  assert.ok(!/return ENC_PREFIX \+/.test(SECRETS_SRC), 'must never write a new keychain value');
});

test('isCurrentFormat distinguishes migrated values', () => {
  const { encryptSecret, isCurrentFormat } = require(path.join(ROOT, 'src/main/secrets.cjs'));
  assert.ok(isCurrentFormat(encryptSecret('x')));
  assert.ok(!isCurrentFormat('enc:abc'));
  assert.ok(!isCurrentFormat('b64:abc'));
  assert.ok(!isCurrentFormat(''));
});

test('both the session and the API key migrate at startup', () => {
  const MAIN = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf-8');
  assert.ok(/accountManager\.migrateSecretFormat\(\)/.test(MAIN), 'account session');
  assert.ok(/migrateApiKeyFormat\(\)/.test(MAIN), 'api key');
});

if (failures.length) {
  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.error(`\n${f.name}\n${f.err.stack}`);
  process.exit(1);
}
console.log(`\n${passed} passed`);

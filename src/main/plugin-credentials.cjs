'use strict';

/*
 * `credentials` for DSH plugin back-ends (@deepseek-ai/dsh-credentials).
 *
 * Both halves of the DSH seam, per plugin:
 *   - references: an environment-variable name → a secret string
 *     (resolve / describe / set / unset);
 *   - records: `<scope>/<id>` → an api-key record or an opaque grant payload
 *     (readRecord / describeRecord / listRecords / writeRecord / deleteRecord;
 *     the runner builds DSH's modifyRecord on top, serialised per key).
 *
 * Values live in the main process, in CoCode's own folder where the plugin
 * cannot read or write, encrypted with the OS keychain (Electron safeStorage)
 * when it is available. A plugin sees only its own entries. DSH's ambient
 * fallbacks (process environment, .env files) are not offered: the sandboxed
 * plugin must not read the user's environment through this door.
 */

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, writeFileAtomic } = require('./paths.cjs');
const capabilities = require('./plugin-capabilities.cjs');

const STORE_FILE = path.join(CONFIG_DIR, 'plugin-credentials.json');
const REF = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEY_SEGMENT = /^[a-z][a-z0-9-]*$/;
const MAX_VALUE = 64 * 1024;
const MAX_ENTRIES = 200;
const SOURCE = 'cocode';

function defaultCipher() {
  let safe = null;
  try { safe = require('electron').safeStorage; } catch (_) {}
  if (!safe || typeof safe.isEncryptionAvailable !== 'function') return null;
  return {
    available: () => { try { return safe.isEncryptionAvailable(); } catch (_) { return false; } },
    encrypt: (text) => safe.encryptString(text).toString('base64'),
    decrypt: (b64) => safe.decryptString(Buffer.from(b64, 'base64'))
  };
}

function assertRef(ref) {
  if (typeof ref !== 'string' || !REF.test(ref)) {
    const err = new TypeError(`credential ref "${ref}" must match ${String(REF)}`);
    err.code = 'BAD_REF';
    throw err;
  }
  return ref;
}

function assertKey(key) {
  const parts = typeof key === 'string' ? key.split('/') : [];
  if (parts.length !== 2 || !parts.every((s) => KEY_SEGMENT.test(s))) {
    const err = new TypeError(`credential key "${key}" must be "<scope>/<id>"`);
    err.code = 'BAD_KEY';
    throw err;
  }
  return key;
}

/** A record as DSH defines it, or a TypeError. */
function checkRecord(record) {
  if (!record || typeof record !== 'object') throw new TypeError('credential record must be an object');
  if (record.kind === 'api-key') {
    const out = { kind: 'api-key' };
    if (record.key !== undefined) {
      if (typeof record.key !== 'string' || !record.key) throw new TypeError('api-key record key must be a non-empty string');
      out.key = record.key;
    }
    if (record.env !== undefined) {
      if (!record.env || typeof record.env !== 'object' || Array.isArray(record.env)) throw new TypeError('api-key record env must be an object');
      out.env = {};
      for (const [k, v] of Object.entries(record.env)) {
        if (!REF.test(k) || typeof v !== 'string') throw new TypeError(`api-key record env ${k} is not a name → string pair`);
        out.env[k] = v;
      }
    }
    return out;
  }
  if (record.kind === 'grant') return { kind: 'grant', payload: JSON.parse(JSON.stringify(record.payload ?? null)) };
  throw new TypeError(`unknown credential record kind ${record && record.kind}`);
}

class PluginCredentials {
  /**
   * @param {object} [deps]
   * @param {string} [deps.file]
   * @param {{ available: () => boolean, encrypt: (s: string) => string, decrypt: (s: string) => string } | null} [deps.cipher]
   */
  constructor(deps = {}) {
    this.file = deps.file || STORE_FILE;
    this.cipher = deps.cipher === undefined ? defaultCipher() : deps.cipher;
    this.data = this.load(); // dir -> { refs: { name: sealed }, records: { key: sealed } }
    this.off = capabilities.register('credentials', (ctx, method, args) => this.handle(ctx.dir, method, args));
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      return j && typeof j.plugins === 'object' && j.plugins ? j.plugins : {};
    } catch (_) {
      return {};
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, plugins: this.data }, null, 2), 0o600);
  }

  seal(text) {
    if (this.cipher && this.cipher.available()) return { enc: 'os', v: this.cipher.encrypt(text) };
    return { enc: 'none', v: text };
  }

  open(sealed) {
    if (!sealed || typeof sealed.v !== 'string') return undefined;
    if (sealed.enc === 'none') return sealed.v;
    if (!this.cipher || !this.cipher.available()) throw Object.assign(new Error('系统钥匙串暂时不可用，读不到这个插件保存的凭据'), { code: 'LOCKED' });
    return this.cipher.decrypt(sealed.v);
  }

  bucket(dir, create) {
    let b = this.data[dir];
    if (!b && create) b = this.data[dir] = { refs: {}, records: {} };
    return b || { refs: {}, records: {} };
  }

  /** The user removed the plugin: its credentials go with it. */
  forget(dir) {
    if (!this.data[dir]) return;
    delete this.data[dir];
    this.save();
  }

  /** How many entries a plugin keeps, for the settings page (never values). */
  countOf(dir) {
    const b = this.data[dir];
    return b ? Object.keys(b.refs).length + Object.keys(b.records).length : 0;
  }

  room(b, map, name) {
    if (!(name in map) && Object.keys(b.refs).length + Object.keys(b.records).length >= MAX_ENTRIES) {
      throw new Error(`一个插件最多保存 ${MAX_ENTRIES} 条凭据`);
    }
  }

  handle(dir, method, args) {
    const a = Array.isArray(args) ? args : [];
    switch (method) {
      case 'resolve': {
        const b = this.bucket(dir);
        const value = this.open(b.refs[assertRef(a[0])]);
        return value ? { value, source: SOURCE } : null;
      }
      case 'describe': {
        const b = this.bucket(dir);
        const sealed = b.refs[assertRef(a[0])];
        return sealed ? { configured: true, source: SOURCE, writable: true } : { configured: false, writable: true };
      }
      case 'set': {
        const ref = assertRef(a[0]);
        const value = a[1];
        if (typeof value !== 'string' || !value) throw new TypeError('credential value must be a non-empty string (use unset)');
        if (value.length > MAX_VALUE) throw new Error('凭据太长');
        const b = this.bucket(dir, true);
        this.room(b, b.refs, ref);
        b.refs[ref] = this.seal(value);
        this.save();
        return true;
      }
      case 'unset': {
        const ref = assertRef(a[0]);
        const b = this.data[dir];
        if (b && b.refs[ref]) {
          delete b.refs[ref];
          this.save();
        }
        return true;
      }
      case 'readRecord': {
        const raw = this.open(this.bucket(dir).records[assertKey(a[0])]);
        return raw === undefined ? null : JSON.parse(raw);
      }
      case 'describeRecord': {
        const raw = this.open(this.bucket(dir).records[assertKey(a[0])]);
        if (raw === undefined) return { configured: false, writable: true };
        return { configured: true, kind: JSON.parse(raw).kind, writable: true };
      }
      case 'listRecords': {
        const out = [];
        for (const [key, sealed] of Object.entries(this.bucket(dir).records)) {
          try { out.push({ key, kind: JSON.parse(this.open(sealed)).kind }); } catch (_) {}
        }
        return out.sort((x, y) => x.key.localeCompare(y.key));
      }
      case 'writeRecord': {
        const key = assertKey(a[0]);
        const text = JSON.stringify(checkRecord(a[1]));
        if (text.length > MAX_VALUE) throw new Error('凭据记录太大');
        const b = this.bucket(dir, true);
        this.room(b, b.records, key);
        b.records[key] = this.seal(text);
        this.save();
        return true;
      }
      case 'deleteRecord': {
        const key = assertKey(a[0]);
        const b = this.data[dir];
        if (b && b.records[key]) {
          delete b.records[key];
          this.save();
        }
        return true;
      }
      default:
        throw new Error(`unknown credentials method ${method}`);
    }
  }
}

module.exports = { PluginCredentials, checkRecord, STORE_FILE };
